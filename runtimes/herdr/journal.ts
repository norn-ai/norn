import { isRecord } from '../../store/core.ts';
import type { EventTimes, AgentRequest, RuntimeEventBody, SourceId, ToolEvent } from '../../machines/agent-runtime.ts';
import type { Registration, RuntimeStore, TurnBinding } from './runtime-store.ts';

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

// Only native boundaries carry request digests. Look ahead within the
// transaction so earlier replies on the same page can share that evidence.
// Never delay a progress reply waiting for a later page.
function attribution(store: RuntimeStore, p: Registration, events: unknown[]) {
  const matches = new Map<string, { turn: string; input: string; primary: boolean }>();
  const boundaries = new Set<string>();
  const active = p.continuation?.id ?? p.turn?.id;
  for (const [native, input] of p.continuation?.bindings ?? [])
    matches.set(native, { turn: p.continuation!.id, input, primary: false });
  // A root turn.started bound the inputs of the open turn on an earlier page (see startRoot).
  const root = p.turn;
  if (root?.id)
    for (const [native, input, primary] of root.bindings ?? []) matches.set(native, { turn: root.id, input, primary });
  const insert = store.db.prepare('insert or ignore into native_inputs values(?,?)');
  const assigned = new Set<string>();
  const marked = (digest: string) => {
    if (assigned.has(digest)) return;
    const prompt = p.pending?.find((item) => item.digest === digest);
    if (prompt) assigned.add(digest);
    return prompt;
  };
  // The unmarked prompts that no turn has claimed yet, in the order they were
  // typed (see #unmarked in durable-runtime.ts). A native input without a
  // prompt ID in a root turn.started is the prompt that started the turn. It is
  // one of these, unless someone typed into the hidden pane of the agent while
  // they were outstanding. Continuations and later boundaries never claim
  // them: their inputs without a prompt ID are the agent's own or were typed
  // in the terminal.
  const claimed = new Set([...matches.values()].map((match) => match.input));
  const unmarked = (p.pending ?? []).filter((item) => item.unmarked && !claimed.has(item.input));
  for (const item of events) {
    if (!isRecord(item) || !isRecord(item.event)) continue;
    const e = item.event;
    if (e.type !== 'turn.started' && e.type !== 'turn.ended' && e.type !== 'exited') continue;
    if (e.type === 'exited' && e.prompt_ids == null) continue;
    const { inputs, prompt_ids, turn_id } = e;
    requireFact(
      Array.isArray(inputs) &&
        inputs.every(named) &&
        Array.isArray(prompt_ids) &&
        prompt_ids.length === inputs.length &&
        (named(turn_id) || (e.type === 'exited' && !inputs.length)),
    );
    if (!named(turn_id)) continue;
    if (e.type !== 'turn.started') boundaries.add(turn_id);
    const opensRoot =
      e.type === 'turn.started' && e.continues_turn_id === undefined && p.features?.includes('turn_started');
    for (const [i, native] of inputs.entries()) {
      const digest = prompt_ids[i];
      requireFact(digest === null || (named(digest) && /^[0-9a-f]{64}$/.test(digest)));
      if (!insert.run(p.process, native).changes) continue;
      const prompt = digest !== null ? marked(digest) : opensRoot ? unmarked.shift() : undefined;
      if (!prompt) continue;
      matches.set(native, { turn: turn_id, input: prompt.input, primary: i === 0 && !e.continues_turn_id });
    }
  }
  function identify(turn: string, inputs: unknown) {
    let input: string | undefined;
    const joined: string[] = [];
    if (Array.isArray(inputs))
      for (const native of new Set(inputs)) {
        const match = matches.get(native);
        if (match?.turn !== turn) continue;
        if (match.primary) input = match.input;
        else joined.push(match.input);
      }
    return { input, joined };
  }
  // A process has at most one open turn. Resolve its earlier segments before any
  // new text on the boundary page. Each segment saw only a prefix of the inputs.
  if (active && boundaries.has(active)) {
    const typed = (p.continuation ?? p.turn)?.typed ?? [];
    const rows = store.db.prepare('select seq,inputs from pending_replies where process=? order by seq');
    for (const row of rows.iterate(p.process)) {
      const { input, joined } = identify(active, JSON.parse(String(row.inputs)));
      store.append(p, {
        type: 'reply.attributed',
        turnId: active,
        replyCursor: store.stream + ':' + row.seq,
        deliveries: withTyped(input === undefined ? joined : [input, ...joined], typed),
      });
    }
    clearReplies(store, p);
  }
  return { identify, boundaries, matches };
}

function clearReplies(store: RuntimeStore, p: Registration) {
  store.db.prepare('delete from pending_replies where process=?').run(p.process);
}

type OpenTurn = NonNullable<Registration['turn'] | Registration['continuation']>;

// herdr types each prompt at once, also while the agent works, and the agent's own queue takes it. Claude
// takes a prompt typed while it works into the running turn as an attachment, which the journal does not
// read, so no record may ever name it. A prompt typed into a working agent that no record has claimed joins
// the open turn at the first reply written after it was typed: that turn answers after it, so it ends with
// that turn and has its final reply, never waiting for a record or the quiet window (see #reconcile in
// durable-runtime.ts). A reply written before it was typed cannot answer it; it waits for the next one. A
// record that names it first still claims it, and once it ended with a turn no later record can. A prompt
// typed into a free agent is left to the turn that it starts, and so is an unmarked one (see #unmarked).
function joinTyped(p: Registration, open: OpenTurn, writtenAt: unknown, matches: Matches) {
  const claimed = new Set([...matches.values()].map((match) => match.input));
  for (const item of p.pending ?? []) {
    if (item.unmarked || item.typedIntoWork === undefined || claimed.has(item.input)) continue;
    if (('input' in open && open.input === item.input) || open.joined.includes(item.input)) continue;
    if (open.typed?.includes(item.input)) continue;
    if (seq(writtenAt) && writtenAt < item.typedIntoWork) continue;
    (open.typed ??= []).push(item.input);
  }
}

// deliveries, followed by those of typed that it does not have yet.
function withTyped(deliveries: string[], typed: string[]) {
  return [...deliveries, ...typed.filter((input) => !deliveries.includes(input))];
}

// Records what the native inputs of a turn were matched to on this page. The joined inputs only grow.
function bindTurn(turn: NonNullable<Registration['turn']>, attributed: Attributed) {
  if (attributed.input !== undefined) turn.input = attributed.input;
  for (const input of attributed.joined) if (!turn.joined.includes(input)) turn.joined.push(input);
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
  clearReplies(store, p);
}

export function exit(store: RuntimeStore, p: Registration, reason?: string, times?: EventTimes, turnId?: string) {
  for (const id of p.requests) withdraw(store, p, id);
  const deliveries = outstanding(p);
  clearReplies(store, p);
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

type Matches = ReturnType<typeof attribution>['matches'];
type Attributed = ReturnType<ReturnType<typeof attribution>['identify']>;

// The deliveries that the native inputs of a turn.started of turnId were matched to on this page.
function boundAtStart(matches: Matches, turnId: string, inputs: unknown) {
  const bound: TurnBinding[] = [];
  if (Array.isArray(inputs))
    for (const native of inputs) {
      const match = matches.get(native);
      if (match?.turn === turnId) bound.push([native, match.input, match.primary]);
    }
  return bound;
}

// herdr publishes the root turn.started of a Claude or agy turn as soon as the
// transcript shows its prompt, when the open of the journal asked for it
// (turn_started). It binds the prompt to its delivery before any reply, so the
// replies of the turn are attributed as they come rather than at its end. The
// binding stays with the turn: its native inputs are recorded now, so the later
// boundaries of the turn cannot match them again.
function startRoot(
  store: RuntimeStore,
  p: Registration,
  turnId: string,
  attributed: Attributed,
  bound: TurnBinding[],
  times: EventTimes,
) {
  requireFact(!p.continuation && (!p.turn || p.turn.id === turnId), 'turn_mismatch');
  // Another record of the turn, such as a hook, can reach the journal first and
  // open the turn. Bind its prompt without starting it again.
  if (p.turn) {
    p.turn.bindings = [...(p.turn.bindings ?? []), ...bound];
    bindTurn(p.turn, attributed);
    return;
  }
  // A start that comes after the end of its turn would open a turn that never
  // ends. It tells nothing that the end did not.
  const end = JSON.stringify(['file', p.kind, p.session, 'turn.ended', turnId, null, null]);
  if (store.db.prepare('select 1 from sources where log=? and identity=?').get(p.log!, end)) return;
  p.turn = { id: turnId, ...attributed, bindings: bound };
  store.append(p, { type: 'turn.started', turnId, input: p.turn.input, ...times });
}

function apply(
  store: RuntimeStore,
  p: Registration,
  id: SourceId,
  e: Record<string, unknown>,
  waiting: AgentRequest[],
  gap: unknown,
  { identify, boundaries, matches }: ReturnType<typeof attribution>,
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
  const attributed = identify(turnId, e.inputs);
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
    const bound = boundAtStart(matches, turnId, e.inputs);
    if (parent === undefined && p.features?.includes('turn_started')) {
      startRoot(store, p, turnId, attributed, bound, times);
      return;
    }
    requireFact(named(parent) && parent !== turnId && !p.continuation && !p.turn?.id);
    const bindings = bound.map(([native, input]): [string, string] => [native, input]);
    p.continuation = { id: turnId, parent, joined: attributed.joined, bindings };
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
    for (const input of attributed.joined) if (!continuation.joined.includes(input)) continuation.joined.push(input);
  } else if (!late) {
    if (!p.turn) {
      p.turn = { id: turnId, ...attributed };
      store.append(p, { type: 'turn.started', turnId, input: p.turn.input, ...times });
    }
    requireFact(p.turn.id === turnId, 'turn_mismatch');
    bindTurn(p.turn, attributed);
  }
  const turn = late || continuation ? undefined : p.turn;
  const open = continuation ?? turn;
  if (e.type === 'reply' && open) joinTyped(p, open, e.source_at_ms, matches);
  const typed = open?.typed ?? [];
  const joined = open && withTyped(open.joined, typed).filter((input) => input !== turn?.input);
  const deliveries = [...(turn?.input === undefined ? [] : [turn.input]), ...(joined ?? [])];
  const emit = (body: RuntimeEventBody) => store.append(p, { ...body, turnId, deliveries, ...times });
  if (e.type === 'reply') {
    requireFact(
      named(e.id) &&
        id[5] === e.id &&
        id[6] === (e.apiBlockIndex ?? null) &&
        named(e.text) &&
        (e.phase === 'progress' || (p.kind === 'codex' && e.phase === 'final')),
    );
    const inputs = e.inputs;
    requireFact(Array.isArray(inputs) && inputs.every(named));
    const pending =
      p.pending?.length && !boundaries.has(turnId) && inputs.some((native) => matches.get(native)?.turn !== turnId);
    const position = store.append(p, {
      type: 'reply',
      turnId,
      ...times,
      ...(pending
        ? { attributionPending: true }
        : {
            deliveries: withTyped(
              attributed.input === undefined ? attributed.joined : [attributed.input, ...attributed.joined],
              typed,
            ),
          }),
      text: e.text,
      sourceId: id,
      phase: e.phase,
      ...(e.truncated === true && { truncated: true }),
      sourceTruncated: e.source_truncated === true,
      displayTruncated: e.display_truncated === true,
    });
    if (pending)
      store.db.prepare('insert into pending_replies values(?,?,?)').run(p.process, position, JSON.stringify(inputs));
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
      ...(joined?.length && { joined }),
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
      const attributionPage = attribution(store, p, events);
      for (const item of events) {
        requireFact(isRecord(item) && item.seq === p.position + 1, 'journal_gap');
        requireFact(isRecord(item.event) && (key(item.source_id) || readerless(item.source_id, item.event, p)));
        // A retired log may already be absent from the active stream list.
        if (!p.session && named(item.event.session_id)) bindSession(store, p, item.event.session_id);
        if (!p.session && readerless(item.source_id, item.event, p) && named(item.source_id[1]))
          bindSession(store, p, item.source_id[1]);
        p.position++;
        if (store.remember(log_id, p.position, item.source_id, item.event))
          apply(store, p, item.source_id, item.event, waiting, page.gap_from_byte, attributionPage);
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
