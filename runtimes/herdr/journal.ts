import { isRecord } from '../../store/core.ts';
import type { EventTimes, AgentRequest, RuntimeEventBody, SourceId, ToolEvent } from '../../machines/agent-runtime.ts';
import type { Registration, RuntimeStore } from './runtime-store.ts';

const seq = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const named = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const key = (v: unknown): v is SourceId =>
  Array.isArray(v) && v.length > 0 && v.every((x) => x === null || seq(x) || named(x));
function requireFact(ok: unknown, reason = 'invalid_event'): asserts ok {
  if (!ok) throw Error(reason);
}
export function withdraw(
  store: RuntimeStore,
  p: Registration,
  id: string,
  how: 'answered' | 'withdrawn' = 'withdrawn',
  times?: EventTimes,
) {
  if (!p.requests.includes(id)) return;
  p.requests = p.requests.filter((v) => v !== id);
  store.append(p, { type: 'request.closed', request: id, how, ...times });
}
export function opened(store: RuntimeStore, p: Registration, r: AgentRequest, times?: EventTimes) {
  if (p.requests.includes(r.id)) return;
  p.requests.push(r.id);
  store.append(p, { type: 'request.opened', request: r, ...times });
}
function deliveryIds(turn: Registration['turn']) {
  return turn ? [...(turn.input === undefined ? [] : [turn.input]), ...turn.joined] : [];
}
export function outstanding(p: Registration) {
  return [...(p.continuation?.joined ?? []), ...deliveryIds(p.turn)];
}

// Native inputs are cumulative. Consume only newly observed slots, in
// delivery order. A later prompt may already be queued for the next turn.
function joinContinuation(p: Registration, inputs: unknown) {
  const c = p.continuation!;
  requireFact(Array.isArray(inputs) && inputs.every(named));
  const added = inputs.length - c.observed;
  if (added <= 0) return;
  c.observed = inputs.length;
  const queue = deliveryIds(p.turn);
  c.joined.push(...queue.splice(0, added));
  if (queue.length) p.turn = { input: queue[0], joined: queue.slice(1), deferred: true };
  else delete p.turn;
}

export function exit(store: RuntimeStore, p: Registration, reason?: string, times?: EventTimes, turnId?: string) {
  for (const id of p.requests) withdraw(store, p, id);
  const deliveries = outstanding(p);
  p.state = 'exited';
  delete p.turn;
  delete p.continuation;
  store.append(p, {
    type: 'exited',
    reason,
    ...times,
    turnId,
    deliveries: turnId || deliveries.length ? deliveries : undefined,
  });
}

// Without a reader Herdr can identify the session only in the exit key.
// The empty session is valid solely for a launch with no known binding.
function readerless(id: unknown, e: Record<string, unknown>, p: Registration): id is SourceId {
  return (
    e.type === 'exited' &&
    e.session_id === undefined &&
    e.drain_complete === false &&
    Array.isArray(id) &&
    id.length === 2 &&
    id[0] === 'exit' &&
    typeof id[1] === 'string' &&
    (!p.session || id[1] === p.session)
  );
}

function apply(
  store: RuntimeStore,
  p: Registration,
  id: SourceId,
  e: Record<string, unknown>,
  waiting: AgentRequest[],
  gap: unknown,
) {
  requireFact(p.state === 'live' && (readerless(id, e, p) || (named(e.session_id) && e.session_id === p.session)));
  const times = {
    sourceAt: seq(e.source_at_ms) ? e.source_at_ms : null,
    observedAt: seq(e.observed_at_ms) ? e.observed_at_ms : null,
    committedAt: seq(e.committed_at_ms) ? e.committed_at_ms : null,
  };
  if (e.type === 'exited') {
    requireFact(typeof e.drain_complete === 'boolean');
    const offset = e.gap_from_byte ?? gap;
    if (!e.drain_complete || offset != null || e.tail_excluded === true) {
      requireFact(offset == null || seq(offset));
      store.append(p, {
        type: 'journal',
        status: 'gap',
        reason: 'incomplete_exit',
        ...(seq(offset) && { gapFromByte: offset }),
        ...times,
      });
    }
    exit(store, p, p.cleanup, times, named(e.turn_id) ? e.turn_id : undefined);
    return;
  }
  const turnId = e.turn_id;
  requireFact(named(turnId));
  const hook = e.type === 'integration';
  if (hook) {
    requireFact(id[0] === 'hook' && id[1] === p.session && id[2] === turnId && id[3] === e.id && id[4] === e.action);
    if (e.action === 'request_open' || e.action === 'request_withdraw') {
      requireFact(seq(e.request_id));
      const request = String(e.request_id);
      const detail = waiting.find((r) => r.id === request);
      if (e.action === 'request_open' && detail) opened(store, p, detail, times);
      else withdraw(store, p, request, 'withdrawn', times);
      return;
    }
    // A hook can supply evidence but can never settle a turn or supply reply text.
    if (e.action === 'completed' || e.action === 'cancelled') return;
    requireFact(['tool_start', 'tool_success', 'tool_failure'].includes(String(e.action)));
  } else {
    requireFact(id.length === 7 && id[0] === 'file' && id[1] === p.kind && id[2] === p.session && id[3] === e.type);
    requireFact(e.source === p.kind || (e.type === 'stuck' && e.source === 'terminal'));
    requireFact(id[4] === (p.kind === 'codex' || e.type === 'turn.started' || e.type === 'turn.ended' ? turnId : null));
  }
  if (e.type === 'turn.started') {
    const parent = e.continues_turn_id;
    requireFact(
      p.kind !== 'codex' &&
        id[5] === null &&
        id[6] === null &&
        named(parent) &&
        parent !== turnId &&
        !p.continuation &&
        !p.turn?.id,
    );
    p.continuation = { id: turnId, parent, joined: [], observed: 0 };
    joinContinuation(p, e.inputs);
    store.append(p, {
      type: 'turn.started',
      turnId,
      continuesTurnId: parent,
      deliveries: [...p.continuation.joined],
      ...times,
    });
    return;
  }
  const late = e.type === 'tool' && e.inputs === null;
  const continuation = late ? undefined : p.continuation;
  if (continuation) {
    requireFact(continuation.id === turnId, 'turn_mismatch');
    if (!hook) joinContinuation(p, e.inputs);
  } else if (!late) {
    if (!p.turn || p.turn.deferred) {
      p.turn ??= { joined: [] };
      delete p.turn.deferred;
      store.append(p, { type: 'turn.started', turnId, input: p.turn.input, ...times });
    }
    requireFact(!p.turn.id || p.turn.id === turnId, 'turn_mismatch');
    p.turn.id = turnId;
  }
  const turn = late || continuation ? undefined : p.turn;
  const deliveries = deliveryIds(continuation ?? turn);
  const joined = (continuation ?? turn)?.joined;
  const emit = (body: RuntimeEventBody) => store.append(p, { ...body, turnId, deliveries, ...times });
  if (e.type === 'reply') {
    requireFact(
      named(e.id) &&
        id[5] === e.id &&
        id[6] === (e.apiBlockIndex ?? null) &&
        named(e.text) &&
        (e.phase === 'progress' || (p.kind === 'codex' && e.phase === 'final')),
    );
    emit({
      type: 'reply',
      text: e.text,
      sourceId: id,
      phase: e.phase,
      ...(e.truncated === true && { truncated: true }),
      sourceTruncated: e.source_truncated === true,
      displayTruncated: e.display_truncated === true,
    });
  } else if (e.type === 'tool' || hook) {
    const phase = hook ? (e.action === 'tool_start' ? 'start' : 'end') : e.phase;
    const result = hook
      ? e.action === 'tool_failure'
        ? 'failed'
        : e.action === 'tool_success'
          ? 'success'
          : 'unknown'
      : e.result;
    requireFact(named(e.id) && (phase === 'start' || phase === 'end') && (hook || (named(e.name) && id[5] === e.id)));
    requireFact(result === undefined || ['success', 'failed', 'cancelled', 'unknown'].includes(String(result)));
    emit({
      type: 'tool',
      call: e.id,
      name: hook ? '' : String(e.name),
      evidence: hook ? 'hook' : p.kind,
      phase,
      result: (result ?? 'unknown') as ToolEvent['result'],
      ...(result === 'failed' && { failed: true }),
      ...(seq(e.started_at_ms) && { startedAt: e.started_at_ms }),
      ...(seq(e.ended_at_ms) && { endedAt: e.ended_at_ms }),
    });
  } else if (e.type === 'stuck') {
    if (!p.requests.length) emit({ type: 'stuck' });
  } else {
    // Codex publishes an isolation boundary without a conclusion field.
    // No other missing final is evidence of settlement.
    const final =
      p.kind === 'codex' && e.reason === 'unconfirmed' && e.evidence === 'isolated' && e.final === undefined
        ? null
        : e.final;
    requireFact(
      e.type === 'turn.ended' &&
        id[5] === null &&
        id[6] === null &&
        (e.reason === 'completed' || e.reason === 'cancelled' || e.reason === 'unconfirmed') &&
        e.continues_turn_id === continuation?.parent &&
        (e.background_pending === undefined || typeof e.background_pending === 'boolean') &&
        (final === null || key(final)),
    );
    const evidence = e.evidence;
    requireFact(named(evidence));
    // A new input can also close a previously confirmed or cancelled turn.
    // Isolation supplies no evidence for either outcome.
    if (p.kind === 'codex') {
      requireFact(
        e.reason === 'unconfirmed'
          ? evidence === 'isolated'
          : evidence === (e.reason === 'completed' ? 'task_complete' : 'turn_aborted'),
      );
    } else if (e.reason === 'unconfirmed') {
      requireFact(evidence === 'next_input' || evidence === 'isolated');
    } else {
      requireFact(evidence === 'status_idle' || evidence === 'next_input');
    }
    if (final !== null)
      requireFact(
        final[3] === 'reply' &&
          e.reason === 'completed' &&
          store.db
            .prepare('select 1 from sources where log=? and identity=? and turn=?')
            .get(p.log!, JSON.stringify(final), turnId),
        'unknown_final',
      );
    for (const request of p.requests) withdraw(store, p, request, 'withdrawn', times);
    emit({
      type: 'turn.ended',
      reason: e.reason,
      ...(continuation && { continuesTurnId: continuation.parent }),
      ...(e.background_pending !== undefined && { backgroundPending: e.background_pending }),
      evidence,
      final,
      input: turn?.input,
      ...(joined?.length && { joined }),
    });
    if (continuation) delete p.continuation;
    else delete p.turn;
  }
}

export function bindSession(store: RuntimeStore, p: Registration, session: string) {
  requireFact(!p.session && p.name && !p.resume && p.binding && named(session), 'binding_changed');
  p.session = session;
  p.binding = { ...p.binding, session };
  store.append(p, { type: 'resume', resume: session });
}

// Waiting for input or for a takeover boundary is normal. A storage
// history conflict is handled separately as a local verification failure.
export function streamFault(reason?: string) {
  if (
    !reason ||
    [
      'awaiting_records',
      'awaiting_metadata',
      'waiting_for_clean_turn',
      'waiting_for_idle',
      'history_conflict',
    ].includes(reason)
  )
    return;
  return reason;
}

export function commitPage(
  store: RuntimeStore,
  p: Registration,
  page: Record<string, unknown>,
  waiting: AgentRequest[],
) {
  const { log_id, after_seq, through, last_seq, events, ack, floor } = page;
  requireFact(log_id === p.log && named(log_id), 'log_identity');
  requireFact(
    seq(floor) &&
      seq(ack) &&
      floor <= ack &&
      ack <= p.position &&
      ack >= p.ack &&
      after_seq === p.position &&
      seq(through) &&
      seq(last_seq) &&
      through <= last_seq &&
      Array.isArray(events) &&
      through === p.position + events.length &&
      (events.length || through === last_seq),
    'journal_gap',
  );
  requireFact(page.paused === null || named(page.paused));
  const pause = page.paused ?? undefined;
  const atTail = through === last_seq && page.gap_from_byte == null;
  if (events.length || pause !== p.streamPause || (p.awaitingIdle && !pause && atTail))
    store.tx(() => {
      for (const item of events) {
        requireFact(isRecord(item) && item.seq === p.position + 1, 'journal_gap');
        requireFact(isRecord(item.event) && (key(item.source_id) || readerless(item.source_id, item.event, p)));
        // A retired log may already be absent from the active stream list.
        if (!p.session && named(item.event.session_id)) bindSession(store, p, item.event.session_id);
        if (!p.session && readerless(item.source_id, item.event, p) && named(item.source_id[1]))
          bindSession(store, p, item.source_id[1]);
        p.position++;
        if (store.remember(log_id, p.position, item.source_id, item.event))
          apply(store, p, item.source_id, item.event, waiting, page.gap_from_byte);
      }
      // The sampled status belongs to the tail, not to an earlier page.
      // Only a turn.ended record can settle an isolated input. Repeated
      // empty pages must leave a newly queued delivery alone.
      if (atTail && p.state === 'live') {
        if (!p.name) {
          if (pause === 'waiting_for_idle') p.awaitingIdle = true;
          else if (!pause) delete p.awaitingIdle;
        }
        const before = streamFault(p.streamPause);
        const after = streamFault(pause);
        if (before !== after) {
          if (after) store.append(p, { type: 'journal', status: 'paused', reason: after });
          else if (before) store.append(p, { type: 'journal', status: 'resumed', reason: before });
        }
        p.streamPause = pause;
      }
      store.save(p);
    });
  return through < last_seq;
}
