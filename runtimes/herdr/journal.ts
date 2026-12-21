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
export function exit(
  store: RuntimeStore,
  p: Registration,
  reason?: string,
  times?: EventTimes,
  pending?: { turnId: string; deliveries: string[] },
) {
  for (const id of p.requests) withdraw(store, p, id);
  p.state = 'exited';
  delete p.turn;
  delete p.continuation;
  store.append(p, { type: 'exited', reason, ...times, ...pending });
}

function apply(
  store: RuntimeStore,
  p: Registration,
  id: SourceId,
  e: Record<string, unknown>,
  waiting: AgentRequest[],
  gap: unknown,
) {
  requireFact(
    p.state === 'live' && (e.session_id === p.session || (!p.session && e.type === 'exited' && !e.session_id)),
  );
  const times = {
    sourceAt: seq(e.source_at_ms) ? e.source_at_ms : null,
    observedAt: seq(e.observed_at_ms) ? e.observed_at_ms : null,
    committedAt: seq(e.committed_at_ms) ? e.committed_at_ms : null,
  };
  if (e.type === 'exited') {
    requireFact(typeof e.drain_complete === 'boolean');
    const offset = e.gap_from_byte ?? gap;
    if (!e.drain_complete || offset != null) {
      requireFact(offset == null || seq(offset));
      store.append(p, {
        type: 'journal',
        status: 'gap',
        reason: 'incomplete_exit',
        ...(seq(offset) && { gapFromByte: offset }),
        ...times,
      });
    }
    // Native input IDs belong to the CLI. Only the still-open local turn
    // can supply delivery IDs, including prompts queued after the last reply.
    let pending;
    if (p.kind !== 'codex' && named(e.turn_id) && Array.isArray(e.inputs)) {
      const turn = e.inputs.length && !p.continuation ? p.turn : undefined;
      pending = { turnId: e.turn_id, deliveries: deliveryIds(turn) };
    }
    exit(store, p, p.cleanup, times, pending);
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
        Array.isArray(e.inputs) &&
        !e.inputs.length &&
        !p.continuation &&
        !p.turn?.id,
    );
    p.continuation = { id: turnId, parent };
    store.append(p, { type: 'turn.started', turnId, continuesTurnId: parent, deliveries: [], ...times });
    return;
  }
  const late = e.type === 'tool' && e.inputs === null;
  const continuation = late ? undefined : p.continuation;
  if (continuation) {
    requireFact(continuation.id === turnId, 'turn_mismatch');
    if (!hook) requireFact(Array.isArray(e.inputs) && e.inputs.length === 0);
  } else if (!late) {
    if (!p.turn) {
      p.turn = { joined: [] };
      store.append(p, { type: 'turn.started', turnId, ...times });
    }
    requireFact(!p.turn.id || p.turn.id === turnId, 'turn_mismatch');
    p.turn.id = turnId;
  }
  const turn = late || continuation ? undefined : p.turn;
  const deliveries = deliveryIds(turn);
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
    requireFact(
      e.type === 'turn.ended' &&
        id[5] === null &&
        id[6] === null &&
        (e.reason === 'completed' || e.reason === 'cancelled' || e.reason === 'unconfirmed') &&
        e.continues_turn_id === continuation?.parent &&
        (e.background_pending === undefined || typeof e.background_pending === 'boolean') &&
        (e.final === null || key(e.final)),
    );
    const evidence = e.evidence;
    requireFact(named(evidence));
    // A new input can also close a previously confirmed or cancelled turn.
    // Isolation supplies no evidence for either outcome.
    if (p.kind === 'codex') {
      requireFact(
        e.reason !== 'unconfirmed' && evidence === (e.reason === 'completed' ? 'task_complete' : 'turn_aborted'),
      );
    } else if (e.reason === 'unconfirmed') {
      requireFact(evidence === 'next_input' || evidence === 'isolated');
    } else {
      requireFact(evidence === 'status_idle' || evidence === 'next_input');
    }
    if (e.final !== null)
      requireFact(
        e.final[3] === 'reply' &&
          e.reason === 'completed' &&
          store.db
            .prepare('select 1 from sources where log=? and identity=? and turn=?')
            .get(p.log!, JSON.stringify(e.final), turnId),
        'unknown_final',
      );
    for (const request of p.requests) withdraw(store, p, request, 'withdrawn', times);
    emit({
      type: 'turn.ended',
      reason: e.reason,
      ...(continuation && { continuesTurnId: continuation.parent }),
      ...(e.background_pending !== undefined && { backgroundPending: e.background_pending }),
      evidence,
      final: e.final,
      input: turn?.input,
      ...(turn?.joined.length && { joined: turn.joined }),
    });
    // An explicit end already accounts for isolation. The page's pause
    // must not withdraw a new input accepted while this turn was closing.
    if (evidence === 'isolated') p.isolated = true;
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
  const isolated = page.paused === 'waiting_for_clean_turn';
  if (events.length || isolated !== !!p.isolated)
    store.tx(() => {
      for (const item of events) {
        requireFact(isRecord(item) && item.seq === p.position + 1, 'journal_gap');
        requireFact(key(item.source_id) && isRecord(item.event));
        // A retired log may already be absent from the active stream list.
        if (!p.session && named(item.event.session_id)) bindSession(store, p, item.event.session_id);
        p.position++;
        if (store.remember(log_id, p.position, item.source_id, item.event))
          apply(store, p, item.source_id, item.event, waiting, page.gap_from_byte);
      }
      // The source quarantines an incomplete turn. Its next input starts
      // a clean turn, even if the earlier turn never produced an end record.
      if (through === last_seq && p.state === 'live') {
        if (isolated && !p.isolated) {
          store.append(p, {
            type: 'journal',
            status: 'gap',
            reason: 'waiting_for_clean_turn',
            turnId: p.continuation?.id ?? p.turn?.id,
            deliveries: !p.continuation && p.turn ? [...(p.turn.input ? [p.turn.input] : []), ...p.turn.joined] : [],
          });
          if (p.continuation) delete p.continuation;
          else delete p.turn;
          for (const request of p.requests) withdraw(store, p, request);
        }
        p.isolated = isolated;
      }
      store.save(p);
    });
  return through < last_seq;
}
