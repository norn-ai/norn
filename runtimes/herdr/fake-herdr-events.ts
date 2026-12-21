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
    log_id: 'journal',
    journal: { journal_id: 'journal', error: null, streams: [] },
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
    cwd: '/example',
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
export async function journalServer(env: NodeJS.ProcessEnv) {
  const waits = new Map<string, () => void>();
  class Pages extends Map<string, Json[]> {
    override set(log: string, page: Json[]) {
      super.set(log, page);
      waits.get(log)?.();
      return this;
    }
  }
  const state = {
    waits,
    info: capabilities(),
    agents: [] as ReturnType<typeof agent>[],
    inputs: [] as string[],
    closed: [] as string[],
    pages: new Pages(),
    acks: new Map<string, number>(),
    bindings: new Map<string, Json>(),
    requests: [] as Json[],
    before: (_method: string, _params: Json): Json => undefined,
    after: (_method: string, _result: Json): Json => undefined,
  };
  function answer(method: string, p: Json) {
    const a = state.agents.find(
      (a) => a.name === p.target || a.pane_id === (p.pane_id ?? p.target) || a.terminal_id === p.target,
    );
    const stream = (stream: object) => ({ result: { type: 'agent_events', stream } });
    const log = p.log_id;
    const events = state.pages.get(log) ?? [];
    const ack = state.acks.get(log) ?? 0;
    switch (method) {
      case 'agent.events.info':
        return { result: { type: 'agent_events_info', info: state.info } };
      case 'session.snapshot':
        return {
          result: { type: 'session_snapshot', snapshot: { agents: state.agents, panes: [], tabs: [], workspaces: [] } },
        };
      case 'agent.start_in_new_workspace': {
        const started = { ...agent(state.agents.length + 1, p.name), agent: p.kind };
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
      case 'agent.prompt':
        state.inputs.push(p.text);
        return { result: { type: 'agent_prompted', agent: a } };
      case 'agent.requests':
        return { result: { type: 'agent_requests', requests: state.requests } };
      case 'agent.answer':
        state.requests = [];
        return { result: { type: 'agent_request_answered' } };
      case 'agent.send_keys':
        break;
      case 'agent.events.open': {
        const existing = state.bindings.get(p.instance);
        if (existing && existing.terminal !== a?.terminal_id) return { error: { code: 'instance_conflict' } };
        const id = 'log-' + a!.terminal_id;
        const binding = {
          cli: a!.agent,
          session: p.session_id ?? (a!.agent_session?.value || undefined),
          start: p.start,
          pid: 42,
          start_ticks: 3,
          epoch: 1,
          boot: 'boot',
          child: 2,
          born: 1,
        };
        state.bindings.set(p.instance, { terminal: a!.terminal_id, binding });
        return stream({
          log_id: id,
          binding,
          instance: p.instance,
          ack: state.acks.get(id) ?? 0,
          floor: 0,
          last_seq: state.pages.get(id)?.length ?? 0,
        });
      }
      case 'agent.events': {
        const page = events.slice(p.after_seq, p.after_seq + 64);
        return stream({
          log_id: log,
          ack,
          floor: 0,
          after_seq: p.after_seq,
          through: p.after_seq + page.length,
          last_seq: events.length,
          events: page,
          paused: null,
          gap_from_byte: null,
        });
      }
      case 'agent.ack':
        state.acks.set(log, p.through);
        return stream({ log_id: log, ack: p.through, floor: 0 });
      case 'agent.events.retire_reader':
        return { error: { code: 'last_reader' } };
      default:
        throw Error(method);
    }
    return { result: { type: 'ok' } };
  }
  const api = await fakeHerdrApi(herdrSocket('default', env), {
    answer: async ({ method, params }, connection) => {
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
        if ((state.pages.get(log)?.length ?? 0) === params.after_seq) {
          await new Promise<void>((resolve) => {
            const wake = () => {
              clearTimeout(timer);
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
      const result = structuredClone(answer(method, params));
      const changed = state.after(method, result);
      return changed === undefined ? result : changed;
    },
  });
  return { state, api };
}
