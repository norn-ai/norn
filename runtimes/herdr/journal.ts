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
export function outstanding(p: Registration) {
  return (p.pending ?? []).map((item) => item.input);
}

type OpenTurn = NonNullable<Registration['turn'] | Registration['continuation']>;

// The deliveries of open turn open: the one that started it first, then those that joined it, in the order in which they did.
function members(open: OpenTurn) {
  return [...('input' in open && open.input !== undefined ? [open.input] : []), ...open.joined];
}

// The deliveries of process p that no turn has taken yet, in the order in which they were typed. A process has at most one open
// turn, a root turn or a continuation.
function unclaimed(p: Registration) {
  const open = p.continuation ?? p.turn;
  const taken = open ? members(open) : [];
  return (p.pending ?? []).filter((item) => !taken.includes(item.input));
}

// When a turn started, by the clock of the machine: when the agent says it did, or when herdr saw it.
function startOf(times: EventTimes) {
  return seq(times.sourceAt) ? times.sourceAt : seq(times.observedAt) ? times.observedAt : undefined;
}

// A root turn starts, with its root turn.started or, in a journal without one, with its first record. It takes every delivery that no
// turn has taken: those typed while the agent was free, and those typed while it worked before this turn started. A delivery typed into
// the agent's work after the turn started joins it only at a reply written after it (see joinAtReply). Without a start time the turn
// takes them all. No record of the agent says which delivery a turn answers: the order in which the deliveries were typed and when tell it,
// and docs/sessions.md describes the mistakes that this can make.
function claimAtStart(p: Registration, turn: NonNullable<Registration['turn']>, startedAt: number | undefined) {
  for (const item of unclaimed(p)) {
    if (item.typedIntoWork !== undefined && startedAt !== undefined && item.typedIntoWork > startedAt) continue;
    if (turn.input === undefined) turn.input = item.input;
    else turn.joined.push(item.input);
  }
}

// herdr types each prompt at once, also while the agent works, and the agent's own queue takes it. Claude takes a prompt typed while it
// works into the running turn as an attachment, which the journal does not read. A delivery typed into the agent's work joins the open turn
// at the first reply written after it was typed (writtenAt, the source time of the reply): that turn answers after it, so it ends with that
// turn and has its final reply. A reply written before it was typed cannot answer it; it waits for the next one. A continuation, a turn
// that the agent starts on its own when background work ends, takes only deliveries typed after it started: one typed before belongs to the
// turn that the agent starts for it, not to the report of the background work. A delivery typed while the agent was free is left to the
// root turn that it starts (see claimAtStart). A turn that ends without taking a delivery leaves it to a later turn or to the quiet window
// (see #reconcile in durable-runtime.ts).
function joinAtReply(p: Registration, open: OpenTurn, writtenAt: unknown) {
  const since = 'parent' in open ? open.startedAt : undefined;
  for (const item of unclaimed(p)) {
    if (item.typedIntoWork === undefined) continue;
    if (seq(writtenAt) && writtenAt < item.typedIntoWork) continue;
    if (since !== undefined && item.typedIntoWork < since) continue;
    open.joined.push(item.input);
  }
}

// Up to ad87d5b the runtime matched each delivery to its turn by a marker that herdr typed in front of the prompt and named again on the
// boundaries of the turn. It kept the native inputs that it had matched (native_inputs) and the replies that waited for a boundary
// (pending_replies), and on the records the digests of the markers (digest, unmarked), what the native inputs of a turn were matched to
// (bindings) and the deliveries that joined a turn because it answered after they were typed (typed). A runtime.db of that release goes
// on by the rules above. An open root turn takes the deliveries typed while the agent was free that it has not taken, which only its
// boundary would have named. Each waiting reply settles at once with reply.attributed for the deliveries of its turn, so that a control
// plane of that release, during an update or after a rollback, still hands it on. A client of that release opens the result again: it
// creates both tables anew, and the fields that it reads from the records have defaults.
export function forgetMarkers(store: RuntimeStore) {
  const tables = store.db
    .prepare("select name from sqlite_master where type='table' and name in ('native_inputs','pending_replies')")
    .all()
    .map((row) => row.name);
  if (!tables.length) return;
  store.tx(() => {
    const records = new Map<string, Registration>();
    for (const row of store.db.prepare('select record from processes').all()) {
      const before = String(row.record);
      const p: Registration = JSON.parse(before);
      withoutMarkers(p);
      records.set(p.process, p);
      if (JSON.stringify(p) !== before) store.save(p);
    }
    const waiting = tables.includes('pending_replies')
      ? store.db.prepare('select seq,process from pending_replies order by seq').all()
      : [];
    for (const row of waiting) {
      const p = records.get(String(row.process));
      const reply = store.db.prepare('select body from events where seq=?').get(row.seq);
      if (!p || !reply) continue;
      const turnId = JSON.parse(String(reply.body)).turnId;
      const open = p.continuation ?? p.turn;
      store.append(p, {
        type: 'reply.attributed',
        turnId,
        replyCursor: store.stream + ':' + row.seq,
        deliveries: open && open.id === turnId ? members(open) : [],
      });
    }
    store.db.exec('drop table if exists pending_replies; drop table if exists native_inputs');
  });
}

function withoutMarkers(p: Registration) {
  for (const item of p.pending ?? []) {
    const marked = item as { digest?: string; unmarked?: true };
    delete marked.digest;
    delete marked.unmarked;
  }
  for (const open of [p.turn, p.continuation]) {
    if (!open) continue;
    const matched = open as { bindings?: unknown; typed?: string[] };
    for (const input of matched.typed ?? []) if (!members(open).includes(input)) open.joined.push(input);
    delete matched.typed;
    delete matched.bindings;
  }
  const turn = p.turn;
  if (!turn) return;
  for (const item of unclaimed(p)) {
    if (item.typedIntoWork !== undefined) continue;
    if (turn.input === undefined) turn.input = item.input;
    else turn.joined.push(item.input);
  }
}

export function finishRetired(store: RuntimeStore, p: Registration) {
  for (const id of p.requests) withdraw(store, p, id);
  const remaining = outstanding(p);
  if (remaining.length || p.turn || p.continuation)
    store.append(p, {
      type: 'turn.ended',
      turnId: p.turn?.id ?? p.continuation?.id,
      reason: 'unconfirmed',
      evidence: 'binding_changed',
      final: null,
      input: remaining[0],
      joined: remaining.slice(1),
      deliveries: remaining,
    });
  delete p.pending;
  delete p.turn;
  delete p.continuation;
}

export function exit(store: RuntimeStore, p: Registration, reason?: string, times?: EventTimes, turnId?: string) {
  for (const id of p.requests) withdraw(store, p, id);
  const deliveries = outstanding(p);
  p.state = 'exited';
  delete p.closePending;
  delete p.cleanup;
  delete p.pending;
  delete p.unverified;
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

// herdr publishes the root turn.started of a Claude or agy turn as soon as the transcript shows its prompt, when the open of the journal
// asked for it (turn_started). The turn takes its deliveries then, before any reply, so that its replies carry them as they come.
function startRoot(store: RuntimeStore, p: Registration, turnId: string, times: EventTimes) {
  requireFact(!p.continuation && (!p.turn || p.turn.id === turnId), 'turn_mismatch');
  // Another record of the turn, such as a hook, can reach the journal first and open the turn. That took the deliveries typed until
  // then; the start takes those typed since, without starting the turn again.
  if (p.turn) {
    claimAtStart(p, p.turn, startOf(times));
    return;
  }
  // A start that comes after the end of its turn would open a turn that never ends. It tells nothing that the end did not.
  const end = JSON.stringify(['file', p.kind, p.session, 'turn.ended', turnId, null, null]);
  if (store.db.prepare('select 1 from sources where log=? and identity=?').get(p.log!, end)) return;
  openRoot(store, p, turnId, times);
}

// Opens root turn turnId with the deliveries that it takes at its start. A turn of a journal without root turn.started starts with its
// first record.
function openRoot(store: RuntimeStore, p: Registration, turnId: string, times: EventTimes) {
  const turn: NonNullable<Registration['turn']> = { id: turnId, joined: [] };
  claimAtStart(p, turn, startOf(times));
  p.turn = turn;
  store.append(p, { type: 'turn.started', turnId, input: turn.input, deliveries: members(turn), ...times });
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
    if (!p.cleanup && (e.reason === 'binding_changed' || (e.reason === 'detached' && p.replacement))) {
      p.retired = true;
      delete p.unverified;
      if (!p.replacement) {
        p.recovery = 'new_binding';
        p.streamPause = 'binding_changed';
        store.append(p, { type: 'journal', status: 'paused', reason: 'binding_changed', recovery: 'new_binding' });
      }
      return;
    }
    const offset = e.gap_from_byte ?? gap;
    if (!e.drain_complete || offset != null || e.tail_excluded === true) {
      requireFact(offset == null || seq(offset));
      store.append(p, {
        type: 'journal',
        status: 'gap',
        reason: e.reason === 'detached' ? 'detached' : 'incomplete_exit',
        ...(seq(offset) && { gapFromByte: offset }),
        ...times,
      });
    }
    exit(
      store,
      p,
      e.reason === 'detached' ? 'detached' : e.reason === 'binding_changed' ? e.reason : p.cleanup,
      times,
      named(e.turn_id) ? e.turn_id : undefined,
    );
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
    requireFact(p.kind !== 'codex' && id[5] === null && id[6] === null);
    if (parent === undefined && p.features?.includes('turn_started')) {
      startRoot(store, p, turnId, times);
      return;
    }
    requireFact(named(parent) && parent !== turnId && !p.continuation && !p.turn?.id);
    // A continuation takes no delivery at its start: the agent starts it on its own (see joinAtReply).
    p.continuation = { id: turnId, parent, joined: [], startedAt: startOf(times) ?? Date.now() };
    store.append(p, { type: 'turn.started', turnId, continuesTurnId: parent, deliveries: [], ...times });
    return;
  }
  const late = e.type === 'tool' && e.inputs === null;
  const continuation = late ? undefined : p.continuation;
  if (continuation) requireFact(continuation.id === turnId, 'turn_mismatch');
  else if (!late) {
    if (!p.turn) openRoot(store, p, turnId, times);
    requireFact(p.turn!.id === turnId, 'turn_mismatch');
  }
  const turn = late || continuation ? undefined : p.turn;
  const open = continuation ?? turn;
  if (e.type === 'reply' && open) joinAtReply(p, open, e.source_at_ms);
  const deliveries = open ? members(open) : [];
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
      requireFact(
        evidence === 'status_idle' ||
          evidence === 'next_input' ||
          evidence === 'exit' ||
          (p.kind === 'agy' && evidence === 'background_stop'),
      );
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
      ...(open?.joined.length && { joined: open.joined }),
    });
    p.pending = p.pending?.filter((item) => !deliveries.includes(item.input));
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

// The reason is diagnostic. Only the worker knows which pauses a new
// prompt can resolve. Future recovery classes wait for a fresh sample.
export function streamFault(p: Registration) {
  if (p.unverified) return 'continuity_unverified';
  return p.recovery && p.recovery !== 'next_turn' ? (p.streamPause ?? 'unknown_recovery') : undefined;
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
  const recovery = page.recovery === null && !pause ? undefined : named(page.recovery) ? page.recovery : 'unknown';
  // A retired stream with a gap is intentionally unverified. Drain its
  // remaining pages through the exit, including replies before the gap.
  if (page.continuity_verified !== true && page.gap_from_byte == null) {
    if (!p.unverified)
      store.tx(() => {
        p.unverified = true;
        store.append(p, { type: 'journal', status: 'paused', recovery: 'retry', reason: 'continuity_unverified' });
        store.save(p);
      });
    return false;
  }
  const atTail = through === last_seq && (page.gap_from_byte == null || recovery === 'new_binding');
  if (
    events.length ||
    p.unverified ||
    recovery !== p.recovery ||
    pause !== p.streamPause ||
    (p.awaitingIdle && !pause && atTail)
  )
    store.tx(() => {
      if (events.length || pause !== p.streamPause) delete p.unmatchedSince;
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
      if (atTail && p.state === 'live' && !p.retired) {
        if (!p.name) {
          if (pause === 'waiting_for_idle') p.awaitingIdle = true;
          else if (!pause) delete p.awaitingIdle;
        }
        const before = streamFault(p);
        const category = p.unverified ? 'retry' : p.recovery;
        delete p.unverified;
        p.recovery = recovery;
        p.streamPause = pause;
        p.faultOffset = recovery === 'new_binding' && seq(page.gap_from_byte) ? page.gap_from_byte : undefined;
        if (!pause && events.length) delete p.replacedFault;
        const after = streamFault(p);
        if (before !== after || (after && category !== recovery)) {
          if (after) store.append(p, { type: 'journal', status: 'paused', reason: after, recovery });
          else if (before) store.append(p, { type: 'journal', status: 'resumed', reason: before });
        }
      }
      store.save(p);
    });
  return through < last_seq;
}
