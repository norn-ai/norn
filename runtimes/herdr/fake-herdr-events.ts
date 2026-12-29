import type net from 'node:net';
import { fakeHerdrApi } from './fake-herdr-api.ts';
import { herdrSocket } from './relay.ts';

const base = {
  ready: true,
  ownership: true,
  owner_evidence: 'writer',
  public_messages: true,
  format: 'record',
  identity: ['id'],
  progress: true,
  failures: [],
  answerable: [],
};
export const progress = {
  ...base,
  mode: 'interactive',
  final: false,
  complete: false,
  complete_paused: 'status_evidence_and_transcript_drain_pending',
  tools: false,
  cancel: false,
};
function statusSettlement(kind: 'claude' | 'agy') {
  return {
    ...base,
    mode: 'interactive',
    final: 'turn.ended.final',
    complete: 'status',
    continuation: 'turn.started.continues_turn_id',
    background: 'turn.ended.background_pending',
    end_reasons: ['completed', 'cancelled', 'unconfirmed'],
    tools: false,
    cancel: kind === 'claude' ? 'interrupted_message_and_idle' : 'canceled_step_and_idle',
  };
}
export function capabilities() {
  return {
    server_instance: 'a',
    generation: 2,
    control: 'agent.control',
    max_wait_ms: 25000,
    wait_while_paused: true,
    log_id: 'journal',
    journal: { journal_id: 'journal', error: null, streams: [] as Json[] },
    ready: true,
    replay_range: null,
    registered: [],
    active: [],
    retiring: [],
    durable_accept: true,
    continuous_replay: true,
    ack: true,
    handoff: true,
    integrations: {
      codex: {
        ...base,
        complete: 'task_complete',
        final: 'final_answer + task_complete',
        cancel: 'turn_aborted',
        tools: 'CommandExecution',
      },
      claude: statusSettlement('claude'),
      agy: statusSettlement('agy'),
    },
  };
}

export function agent(n: number, name = 'manual') {
  return {
    agent: 'codex',
    name,
    pane_id: 'w' + n + ':p1',
    terminal_id: 'term' + n,
    workspace_id: 'w' + n,
    tab_id: 'tab',
    cwd: import.meta.dirname,
    agent_status: 'idle',
    agent_session: { value: 'session-' + n },
    remote_answers: false,
  };
}
export function fact(seq: number, event: Record<string, unknown>, session = 'session-1') {
  return {
    seq,
    source_id: ['file', 'codex', session, event.type, 'turn', event.id ?? null, null],
    event: { session_id: session, source: 'codex', turn_id: 'turn', inputs: ['native'], ...event },
  };
}
export const reply = (seq: number, id = 'message') =>
  fact(seq, { type: 'reply', id, phase: 'progress', text: 'hello' });
export const end = (seq: number) =>
  fact(seq, { type: 'turn.ended', reason: 'completed', evidence: 'task_complete', final: reply(1).source_id });
type Json = any;
// The conversation that the launch arguments of an agent resume, which the agent then reports as its own.
function resumed(args: string[] = []) {
  if (args[0] === 'resume') return args.at(-1);
  const option = args.findIndex((arg) => arg === '--resume' || arg === '--conversation');
  return option < 0 ? undefined : args[option + 1];
}
export async function journalServer(env: NodeJS.ProcessEnv, session = 'default') {
  const waits = new Map<string, () => void>();
  // The connections of the requests that herdr has not answered yet: long reads that wait for the next record, and launches.
  const waiting = new Set<net.Socket>();
  // The kind of each agent that herdr launched, which herdr lists only once it recognizes the program.
  const kinds = new WeakMap<object, string>();
  let restarts = 0;
  class Pages extends Map<string, Json[]> {
    override set(log: string, page: Json[]) {
      super.set(log, page);
      waits.get(log)?.();
      return this;
    }
  }
  // The worker publishes a single sample to both APIs. A page read must
  // never consult the independently serialized global response.
  const staleIdle = new Set<string>();
  const pauses = new Map<string, string | null>();
  const gaps = new Map<string, number>();
  function recovery(log: string) {
    const reason = pauses.get(log);
    if (!reason) return null;
    if (
      [
        'not_sampled',
        'checking',
        'awaiting_records',
        'awaiting_metadata',
        'agy_help_unavailable',
        'agy_launch_excluded',
        'ownership_unverified',
        'writer_conflict',
        'writer_check_failed',
        'read_failed',
        'agent_suspended',
        'awaiting_metadata_timeout',
        'writer_busy',
        'retry_storage',
        'checkpoint_changed',
        'takeover_pending',
        'waiting_for_idle',
      ].includes(reason)
    )
      return 'retry';
    if (
      [
        'invalid_assistant_format',
        'invalid_input_format',
        'invalid_planner_format',
        'invalid_truncated_fields',
        'waiting_for_clean_turn',
        'missing_block',
        'missing_block_index',
        'missing_step',
        'missing_identity',
        'missing_start',
        'missing_input',
        'unknown_phase',
        'unknown_content',
        'missing_content',
        'invalid_text',
        'too_many_pending_blocks',
        'unsettled_turn',
        'turn_mismatch',
        'final_mismatch',
        'input_after_completion',
        'unexpected_continuation',
      ].includes(reason)
    )
      return 'next_turn';
    return 'new_binding';
  }
  const unverified = new Set<string>();
  // The logs that no poll has sampled yet, which the health of the journal leaves out. A page of such a takeover says waiting_for_idle, as
  // it does later while the agent works.
  const unsampled = new Set<string>();
  const hooks = new Map<number, string>();
  let replySeq = 100;
  function requestEvent(log: string, request_id: number, action: string) {
    const session_id = [...state.bindings.values()].find((b) => b.id === log)!.binding.session;
    const rows = state.pages.get(log) ?? [];
    const id = 'request-' + request_id;
    const turn_id = 'request-' + request_id;
    state.pages.set(log, [
      ...rows,
      {
        seq: rows.length + 1,
        source_id: ['hook', session_id, turn_id, id, action],
        event: { type: 'integration', id, turn_id, session_id, request_id, action },
      },
    ]);
  }
  const state = {
    unverified,
    holdSamples: false,
    // The first sample of a takeover that holdSamples held, which finds log paused for reason, or readable and the agent free (null).
    sample(log: string, reason: string | null) {
      unsampled.delete(log);
      state.pause(log, reason);
    },
    reservation: undefined as 'server_unavailable' | 'agent_busy' | undefined,
    interrupt(log: string) {
      Object.assign(state.info.journal, { transfer: 'handoff_interrupted' });
      unverified.add(log);
      waits.get(log)?.();
    },
    verify(log: string) {
      unverified.delete(log);
      if (!unverified.size) Object.assign(state.info.journal, { transfer: 'recovered' });
      waits.get(log)?.();
    },
    report(log: string, detail: Json) {
      if (hooks.has(detail.id)) return;
      hooks.set(detail.id, log);
      state.requests.push(detail);
      requestEvent(log, detail.id, 'request_open');
    },
    // The Stop hook of the agent on terminal reports its final reply text, which agent.replies keeps under the next seq of the server.
    replied(terminal: string, text: string) {
      state.replies.push({ terminal, seq: ++replySeq, text, truncated: false });
      const a: Json = state.agents.find((a) => a.terminal_id === terminal);
      a.reply_seq = replySeq;
    },
    withdraw(id: number) {
      const log = hooks.get(id);
      if (!log) return;
      hooks.delete(id);
      state.requests = state.requests.filter((r) => r.id !== id);
      requestEvent(log, id, 'request_withdraw');
    },
    waits,
    // herdr has its layout in memory and on disk. It writes the disk 5 seconds after a change (see SESSION_SAVE_DEBOUNCE in src/app/mod.rs
    // of herdr), so after a power cut a pane can be missing that was opened right before, and one can be back that was closed right before.
    // A test calls saveLayout where those 5 seconds passed. An agent whose launch is still pending is saved with the conversation that its
    // arguments resume, but without its name (see capture_tab in src/persist/snapshot.rs of herdr).
    layout: [] as Json[],
    saveLayout() {
      state.layout = state.agents.map((a: Json) => ({
        ...a,
        name: a.launch_pending ? undefined : a.name,
        agent: a.agent ?? kinds.get(a),
      }));
    },
    // herdr's server starts anew, as after a reboot: no agent process goes on, and the server restores the panes of the layout on disk (see
    // restore_tab in src/persist/restore.rs of herdr). A restored pane keeps its pane ID and gets a new terminal ID (TerminalId::alloc)
    // without remote answers (TerminalState::new). When its agent had reported a conversation, herdr resumes that by itself a little
    // later, and from the first answer on it lists the pane with the kind, the conversation and the name that were saved
    // (with_pending_agent_resume_plan, set_persisted_agent_session, restore_managed_agent). Any other pane, and a second pane on the same
    // conversation (see pane_restore_startup), becomes a nameless shell, which is no agent.
    // While the agent starts there, the detection of the server may find neither the conversation nor the kind for a while; the name stays
    // until the agent exits (see reconcile_managed_agent_at in src/terminal/state.rs). A test changes the restored agent itself for that.
    // The replies that agent.replies keeps are gone with the server before, and the new one numbers those that agents report from 1 again
    // (next_agent_reply_seq in src/app/state.rs).
    restart() {
      state.succeed('+');
      delete (state.info.journal as Json).transfer;
      const conversations = new Set<string>();
      restarts++;
      replySeq = 0;
      state.replies = [];
      state.agents = state.layout.flatMap(({ launch_pending, reply_seq, ...a }) => {
        const conversation = a.agent_session?.value;
        if (!conversation || conversations.has(conversation)) return [];
        conversations.add(conversation);
        const terminal_id = a.terminal_id.replace(/-restored\d*$/, '') + '-restored' + (restarts > 1 ? restarts : '');
        return [{ ...a, terminal_id, agent_status: 'idle', remote_answers: false }];
      });
      state.endLogs();
    },
    // The journal ends the log of each process that is gone, also of those that ended with the server before (see retire and close_unread in
    // src/app/transcripts/durable.rs of herdr).
    endLogs() {
      for (const { id, binding, process } of state.bindings.values()) {
        if (state.agents.includes(process)) continue;
        const rows = state.pages.get(id) ?? [];
        if (rows.some((row) => row.event.type === 'exited')) continue;
        const session_id = binding.session;
        const drained = { drain_complete: true, drain_error: null };
        const unread = { drain_complete: false, drain_error: 'ownership_unverified', gap_from_byte: 0 };
        state.pages.set(id, [
          ...rows,
          {
            seq: rows.length + 1,
            source_id: session_id ? ['file', binding.cli, session_id, 'exited', null, null, null] : ['exit', ''],
            event: { type: 'exited', turn_id: null, ...(session_id ? { session_id, ...drained } : unread) },
          },
        ]);
      }
    },
    // herdr hands its terminals to a new server while the agents go on (see perform_live_handoff in src/server/headless/lifecycle.rs of
    // herdr). Each terminal keeps its ID, its pane ID and its remote answers (see from_handoff_fd in restore_tab). The names go over in the
    // same snapshot of the layout as on disk, so an agent whose launch is still pending loses its name, and the new server no longer knows
    // that it starts. It takes the kind from the conversation. Without one it knows nothing of the agent until it recognizes the program
    // in the terminal: it lists the pane, but no agent there (see is_agent_terminal in src/terminal/state.rs), which is unrecognized here.
    handoff() {
      state.succeed('>');
      Object.assign(state.info.journal, { transfer: 'verified' });
      for (const a of state.agents as Json[]) {
        if (!a.launch_pending) continue;
        delete a.name;
        delete a.launch_pending;
        Object.assign(a, a.agent_session ? { agent: kinds.get(a) } : { unrecognized: true });
      }
    },
    // Another server answers from now on.
    succeed(mark: string) {
      state.disconnect();
      state.info.server_instance += mark;
    },
    // The connections that wait end without an answer.
    disconnect() {
      for (const connection of waiting) connection.destroy();
      waiting.clear();
    },
    // Until when a launched agent is not ready for prompts. herdr answers the launch once it is. Before that it lists the agent under its
    // name with launch_pending (see begin_managed_agent and start_agent_in_new_workspace), at first without a kind, since it has not
    // recognized the program yet (see effective_agent_label), and without a conversation unless the arguments resume one.
    ready: undefined as Promise<void> | undefined,
    invalidateIdle(log: string) {
      staleIdle.add(log);
    },
    pause(log: string, reason: string | null) {
      if (reason === null) staleIdle.delete(log);
      if ((pauses.get(log) ?? null) === reason) return;
      pauses.set(log, reason);
      waits.get(log)?.();
    },
    loseReader(log: string, reader: string) {
      state.readers.delete(readerKey(log, reader));
      waits.get(log)?.();
    },
    gap(log: string, offset: number) {
      gaps.set(log, offset);
      waits.get(log)?.();
    },
    initialized: true,
    readers: new Map<string, { offered: number; ack: number }>(),
    floors: new Map<string, number>(),
    info: capabilities(),
    agents: [] as ReturnType<typeof agent>[],
    inputs: [] as string[],
    closed: [] as string[],
    pages: new Pages(),
    acks: new Map<string, number>(),
    bindings: new Map<string, Json>(),
    requests: [] as Json[],
    replies: [] as Json[],
    before: (_method: string, _params: Json): Json => undefined,
    after: (_method: string, _result: Json): Json => undefined,
  };
  // By default the first sample is ready before the next RPC. Tests can
  // hold it across requests and explicitly release the long waiter.
  function initialSample(log: string) {
    state.pause(log, 'not_sampled');
    if (!state.holdSamples)
      queueMicrotask(() => {
        if (pauses.get(log) === 'not_sampled') pauses.delete(log);
      });
  }
  let server = 'a';
  const verified = new Set<string>();
  function health() {
    const info: Json = structuredClone(state.info);
    if (!state.initialized) {
      Object.assign(info, {
        generation: 1,
        log_id: null,
        journal: { error: 'journal_not_open' },
        durable_accept: false,
        continuous_replay: false,
        ack: false,
        handoff: false,
      });
      info.integrations.claude = info.integrations.agy = { ...progress };
    }
    if (state.initialized)
      for (const { id, binding } of state.bindings.values()) {
        if (unsampled.has(id)) continue;
        if (
          !pauses.has(id) &&
          !gaps.has(id) &&
          !unverified.has(id) &&
          info.journal.streams.some((r: Json) => r.log_id === id)
        )
          continue;

        const row = info.journal.streams.find((s: Json) => s.log_id === id) ?? { log_id: id, cli: binding.cli };
        row.paused = pauses.get(id) ?? null;
        row.recovery = recovery(id);
        row.continuity_verified = !unverified.has(id) && !gaps.has(id);
        row.gap_from_byte = gaps.get(id) ?? null;
        if (!info.journal.streams.includes(row)) info.journal.streams.push(row);
      }
    for (const kind of ['codex', 'claude', 'agy']) {
      const integration = info.integrations[kind];
      for (const row of info.journal.streams ?? []) {
        if (
          row.cli === kind &&
          typeof row.paused === 'string' &&
          !['awaiting_records', 'awaiting_metadata'].includes(row.paused)
        )
          integration.failures = [...integration.failures, { log_id: row.log_id, reason: row.paused }];
      }
      integration.ready =
        state.initialized &&
        verified.has(kind) &&
        !integration.failures.length &&
        !info.journal.streams.some((s: Json) => s.cli === kind && s.paused != null);
    }
    info.ready = Object.values(info.integrations).every((i: Json) => i.ready);
    return info;
  }
  const readerKey = (log: string, reader: string) => JSON.stringify([log, reader]);
  function answer(method: string, p: Json) {
    const a = state.agents.find(
      (a) => a.pane_id === (p.pane_id ?? p.target) || (p.target && (a.name === p.target || a.terminal_id === p.target)),
    );
    const stream = (stream: object) => ({ result: { type: 'agent_events', stream } });
    const log = p.log_id;
    const events = state.pages.get(log) ?? [];
    const reader = state.readers.get(readerKey(log, p.reader));
    const floor = state.floors.get(log) ?? 0;
    const ack = reader?.ack ?? 0;
    if ((method === 'agent.events' || method === 'agent.ack') && !reader)
      return { error: { code: 'unknown_reader', message: 'rejected' } };
    switch (method) {
      // herdr's server answers a ping itself, without its app or the journal (see handle_request in src/api/server.rs).
      case 'ping':
        return { result: { type: 'pong', version: 'test', protocol: 1 } };
      case 'agent.events.info':
        return { result: { type: 'agent_events_info', info: health() } };
      case 'session.snapshot':
        return {
          result: {
            type: 'session_snapshot',
            snapshot: {
              agents: state.agents.filter((a: Json) => !a.unrecognized),
              panes: state.agents.map(({ pane_id, terminal_id }) => ({ pane_id, terminal_id })),
              tabs: [],
              workspaces: [],
            },
          },
        };
      case 'agent.start_in_new_workspace': {
        const started = { ...agent(state.agents.length + 1, p.name), agent: p.kind };
        const conversation = resumed(p.args);
        if (conversation) started.agent_session.value = conversation;
        state.agents.push(started);
        return { result: { type: 'agent_started', agent: started } };
      }
      case 'pane.set_remote_answers':
        a!.remote_answers = p.enabled;
        break;
      case 'pane.close':
        state.closed.push(a!.terminal_id);
        state.agents.splice(state.agents.indexOf(a!), 1);
        break;
      case 'agent.prompt': {
        const current = [...state.bindings.values()].findLast((b) => b.terminal === a?.terminal_id);
        if (
          current?.binding.start === 'takeover' &&
          (pauses.get(current.id) === 'waiting_for_idle' || staleIdle.has(current.id))
        )
          return { error: { code: 'agent_busy', message: 'waiting for idle after journal takeover' } };
        if (state.reservation) return { error: { code: state.reservation } };
        state.inputs.push(p.text);
        return { result: { type: 'agent_prompted', agent: a } };
      }
      case 'agent.requests':
        if (!a || (p.target !== a.name && p.target !== a.pane_id)) return { error: { code: 'agent_not_found' } };
        return { result: { type: 'agent_requests', agent: a, requests: state.requests } };
      case 'agent.replies': {
        if (!a) return { error: { code: 'agent_not_found' } };
        const retained = state.replies.filter((r) => r.terminal === a.terminal_id).slice(-8);
        const replies = retained.filter((r) => r.seq > (p.after_seq ?? 0)).map(({ terminal, ...r }) => r);
        return { result: { type: 'agent_replies', agent: a, replies } };
      }
      case 'agent.answer':
        if (hooks.has(p.request_id)) state.withdraw(p.request_id);
        else state.requests = [];
        return { result: { type: 'agent_request_answered' } };
      case 'agent.send_keys':
        break;
      case 'agent.events.open': {
        if (!a) return { error: { code: 'agent_not_found' } };
        if (p.start === 'takeover' && !p.session_id) return { error: { code: 'session_required' } };
        const existing = state.bindings.get(p.instance);
        if (existing && existing.terminal !== a?.terminal_id) return { error: { code: 'instance_conflict' } };
        // Each agent object represents one CLI lifetime, even if the next
        // process reuses its pane, terminal ID and session.
        const session = p.session_id ?? (a.agent_session?.value || undefined);
        for (const [instance, other] of state.bindings) {
          if (
            instance !== p.instance &&
            other.process === a &&
            other.binding.cli === a.agent &&
            (!session || !other.binding.session || other.binding.session === session) &&
            !['source_changed', 'source_conflict', 'file_truncated', 'history_conflict', 'binding_changed'].includes(
              pauses.get(other.id) ?? '',
            ) &&
            !state.pages.get(other.id)?.some((row) => row.event.type === 'exited')
          )
            return { error: { code: 'instance_conflict', message: 'rejected' } };
        }
        // A terminal may host a new instance after exit. Its reader and
        // sequence number belong to a fresh log, including on a reused pane.
        const base = 'log-' + a.terminal_id;
        const used = [...state.bindings.values()].some((b) => b.id === base);
        const id = existing?.id ?? (used ? base + '-' + p.instance : base);
        const binding = {
          cli: a!.agent,
          session,
          start: p.start,
          pid: 42,
          start_ticks: 3,
          epoch: 1,
          boot: 'boot',
          child: 2,
          born: 1,
        };
        state.initialized = true;
        if (!existing && p.start === 'process' && !pauses.has(id)) initialSample(id);
        if (!existing && p.start === 'takeover') state.pause(id, 'waiting_for_idle');
        if (!existing && p.start === 'takeover' && state.holdSamples) unsampled.add(id);
        state.bindings.set(p.instance, { process: a, terminal: a!.terminal_id, binding, id });
        const key = readerKey(id, p.reader);
        const lower = state.floors.get(id) ?? 0;
        if (!state.readers.has(key)) state.readers.set(key, { offered: lower, ack: lower });
        return stream({
          log_id: id,
          binding,
          instance: p.instance,
          ack: state.readers.get(key)!.ack,
          floor: lower,
          last_seq: state.pages.get(id)?.length ?? 0,
        });
      }
      case 'agent.events.close': {
        const entry = [...state.bindings.entries()].find(([, b]) => b.id === log);
        if (!entry) return { error: { code: 'unknown_log', message: 'rejected' } };
        if (entry[0] !== p.instance) return { error: { code: 'instance_mismatch', message: 'rejected' } };
        if (!events.some((row) => row.event.type === 'exited')) {
          const session = entry[1].binding.session ?? '';
          const tail = events.findLast((row) => Array.isArray(row.event.inputs))?.event;
          const active = tail && tail.type !== 'turn.ended' && session;
          const context = active ? { session_id: session, turn_id: tail.turn_id, inputs: tail.inputs } : {};
          for (const [id, owner] of hooks) if (owner === log) state.withdraw(id);
          const published = state.pages.get(log) ?? [];
          const offset = gaps.get(log) ?? 0;
          state.gap(log, offset);
          state.pause(log, null);
          state.pages.set(log, [
            ...published,
            {
              seq: published.length + 1,
              source_id: active
                ? ['file', entry[1].binding.cli, session, 'exited', null, null, null]
                : ['exit', session],
              event: { ...context, type: 'exited', reason: 'detached', drain_complete: false, gap_from_byte: offset },
            },
          ]);
        }
        return stream({ log_id: log, instance: p.instance, closed: true });
      }
      case 'agent.events': {
        const after = p.after_seq ?? ack;
        if (after < floor) return { error: { code: 'cursor_expired', message: 'rejected' } };
        if (after > reader!.offered) return { error: { code: 'cursor_not_delivered', message: 'rejected' } };
        const page = events.slice(after, after + 64);
        reader!.offered = Math.max(reader!.offered, after + page.length);
        const binding = [...state.bindings.values()].find((b) => b.id === log)?.binding;
        if (
          binding &&
          page.some(
            (e) => e.seq > (first.get(log) ?? 0) && e.event.type === 'turn.ended' && e.event.reason === 'completed',
          )
        )
          verified.add(binding.cli);
        return stream({
          log_id: log,
          ack,
          floor,
          after_seq: after,
          through: after + page.length,
          last_seq: events.length,
          events: page,
          paused: pauses.get(log) ?? null,
          recovery: recovery(log),
          continuity_verified: !unverified.has(log) && !gaps.has(log),
          gap_from_byte: gaps.get(log) ?? null,
        });
      }
      case 'agent.ack':
        if (p.through > reader!.offered) return { error: { code: 'cursor_not_delivered', message: 'rejected' } };
        reader!.ack = Math.max(ack, p.through);
        state.acks.set(log, reader!.ack);
        return stream({ log_id: log, ack: reader!.ack, floor });
      case 'agent.events.retire_reader':
        return { error: { code: 'last_reader' } };
      default:
        throw Error(method);
    }
    return { result: { type: 'ok' } };
  }
  const first = new Map<string, number>();
  const api = await fakeHerdrApi(herdrSocket(session, env), {
    answer: async ({ method, params }, connection) => {
      if (server !== state.info.server_instance) {
        server = state.info.server_instance;
        verified.clear();
        for (const { id } of state.bindings.values()) if (!pauses.get(id) && !gaps.has(id)) initialSample(id);
        for (const [log, page] of state.pages) first.set(log, page.length);
      }
      if (method === 'agent.control') {
        const refusal = state.before(method, params);
        if (refusal !== undefined) return refusal;
        const target = params.params.target ?? params.params.pane_id;
        const current = state.agents.find((a) => a.pane_id === target);
        if (!current || current.terminal_id !== params.terminal_id) return { error: { code: 'instance_mismatch' } };
        method = params.operation;
        params = params.params;
      }
      if (method === 'agent.events' && params.wait_ms) {
        if (params.wait_ms > 25000) return { error: { code: 'invalid_request' } };
        const log = params.log_id;
        const reader = state.readers.get(readerKey(log, params.reader));
        if (
          reader &&
          (pauses.get(log) ?? null) === (params.wait_while_paused ?? null) &&
          !gaps.has(log) &&
          params.after_seq >= (state.floors.get(log) ?? 0) &&
          reader.offered >= params.after_seq &&
          (state.pages.get(log)?.length ?? 0) === params.after_seq
        ) {
          // Enforce the adapter's single-waiter invariant without overwriting
          // the pending connection and losing its next notification.
          if (waits.has(log)) return { error: { code: 'journal_busy' } };
          waiting.add(connection);
          await new Promise<void>((resolve) => {
            const wake = () => {
              clearTimeout(timer);
              waiting.delete(connection);
              connection.off('close', wake);
              if (waits.get(log) === wake) waits.delete(log);
              resolve();
            };
            const timer = setTimeout(wake, params.wait_ms);
            connection.once('close', wake);
            waits.set(log, wake);
          });
          if (connection.destroyed) return null;
        }
      }
      const forced = state.before(method, params);
      if (forced !== undefined) return forced;
      const answered = answer(method, params);
      if (method === 'agent.start_in_new_workspace' && state.ready) {
        const started: Json = state.agents.at(-1);
        const { agent, agent_session } = started;
        kinds.set(started, agent);
        delete started.agent;
        if (!resumed(params.args)) delete started.agent_session;
        Object.assign(started, { launch_pending: true, agent_status: 'unknown' });
        const ready = state.ready.then(() => {
          delete started.launch_pending;
          delete started.unrecognized;
          Object.assign(started, { agent, agent_session, agent_status: 'idle' });
        });
        waiting.add(connection);
        await Promise.race([ready, new Promise((resolve) => connection.once('close', resolve))]);
        waiting.delete(connection);
        if (connection.destroyed) return null;
      }
      const result = structuredClone(answered);
      const changed = state.after(method, result);
      return changed === undefined ? result : changed;
    },
  });
  return { state, api };
}

// File replies keep their block identity. Only turn boundaries include the turn ID in the source key.
export function statusFact(kind: 'claude' | 'agy', seq: number, turn: string, event: Record<string, unknown>) {
  const boundary = event.type === 'turn.started' || event.type === 'turn.ended';
  return {
    seq,
    source_id: [
      'file',
      kind,
      'session-1',
      event.type,
      boundary ? turn : null,
      event.id ?? null,
      event.apiBlockIndex ?? null,
    ],
    event: { source: kind, session_id: 'session-1', turn_id: turn, inputs: [], ...event },
  };
}
export function continuation(kind: 'claude' | 'agy', seq: number, parent: string, turn: string, inputs: string[] = []) {
  const start = statusFact(kind, seq, turn, { type: 'turn.started', continues_turn_id: parent });
  const reply = statusFact(kind, seq + 1, turn, {
    type: 'reply',
    phase: 'progress',
    id: 'message-' + seq,
    text: 'follow-up',
    inputs,
  });
  const end = statusFact(kind, seq + 2, turn, {
    type: 'turn.ended',
    continues_turn_id: parent,
    inputs,
    reason: 'completed',
    evidence: 'status_idle',
    background_pending: false,
    final: reply.source_id,
  });
  return [start, reply, end] as const;
}

// The journal only includes inputs when a status turn is still open at exit.
// A queued input need not have appeared on a reply before the process exited.
export function statusExit(kind: 'claude' | 'agy', seq: number, pending?: { turn_id: string; inputs: string[] }) {
  return {
    seq,
    source_id: ['file', kind, 'session-1', 'exited', null, null, null],
    event: {
      type: 'exited',
      session_id: 'session-1',
      turn_id: null,
      ...pending,
      code: null,
      signal: null,
      drain_complete: true,
      drain_error: null,
    },
  };
}

export function readerlessExit(session: string) {
  return {
    seq: 1,
    source_id: ['exit', session],
    event: {
      type: 'exited',
      turn_id: null,
      drain_complete: false,
      gap_from_byte: 12,
      drain_error: 'ownership_unverified',
    },
  };
}
