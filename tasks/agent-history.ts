import { isAgentKind, kinds } from '../capabilities/agent-configs.ts';
import { identify } from '../capabilities/commands.ts';
import type { Store } from './storage.ts';
import type { Binding } from '../feishu/contracts.ts';
import type { Machine } from '../capabilities/contracts.ts';
import type { Topic } from '../topics/contracts.ts';
import type { ProcessInfo } from '../capabilities/machine-agents.ts';
import type { TranscriptEntry, TranscriptResult } from '../capabilities/machine-files.ts';
import type { MachineFiles } from '../capabilities/machine-files.ts';
import type { Topics } from '../topics/topics.ts';
import type { AgentRequestFields } from './agent-tasks.ts';
import type { Asks } from '../asks/asks.ts';
import type { Schedules } from '../schedules/schedules.ts';
import type { Sessions } from '../sessions/sessions.ts';
import type { FeishuLinks } from '../topics/feishu-links.ts';
import type { Caller, Commands } from '../capabilities/commands.ts';

// norn task agents and history: what an agent reads of the other agents that Bridge sees, to know what they are doing. agents lists the
// agents of the machines whose client is online, each with the id that history takes; history reads the recent conversation of the current
// session of one of them from the transcript file on its machine, through the client method readTranscript (see transcript.ts), which is also
// what the console shows of a topic. Both give the link that opens a topic in Feishu (see FeishuLinks), for an agent to pass on to the
// owner when it speaks of the topic.
//
// What an agent reads here may be said by it where its output goes, so who may ask depends on where that is. An agent in a topic of the owner's
// direct chat, which includes every session of the resident agent, may: only the owner reads that chat. An agent that no topic or run of an
// automation task holds, such as one in the owner's terminal, a helper of Bridge's own or the agent of a run through the interface, may too,
// and so may a command that the runtime could not tell the agent of (a helper that runs in another session of the runtime than the client
// drives): anything that runs as the user of the machine can read the transcript files anyway. An agent in a topic of a group chat may not,
// whoever opened it, as the people of the group read what it posts there; nor may the agent of a background ask, which another agent
// asked and whose output goes back to that agent, or one of an automation run, whose output goes to the chat of the automation task.

// The most entries that history reads and its default, which is also what a transcript read gives without a limit of its own.
const historyDefault = 10;
const historyMost = 100;
// How long the control plane waits for the client to read the transcript.
const readTimeoutMs = 15000;

// An agent as agents lists it. id is what history takes: the id of its topic when it works in one, the id of its background ask when it
// works in one (with the ask as its topic, in the chat 后台), else its machine's name and its reference as the runtime gives it, joined by a
// slash. A topic's agent has its topic; another has its name and directory when the runtime knows them.
export type AgentEntry = {
  id: string;
  machine: string;
  kind: string;
  status: string;
  // url opens the topic in Feishu; it is absent on a background ask, a resident topic and a topic whose thread is not known.
  topic?: { title: string; chat: string; topicId: string; task: string; url?: string };
  name?: string;
  cwd?: string;
};
export type AgentsAnswer = { agents: AgentEntry[] };
// What history asks: the id of a topic or of an agent, and how many entries at most (1 to 100, 10 when absent).
export type HistoryRequest = AgentRequestFields & { target?: unknown; limit?: unknown };
// What history resolves to: the id asked, the machine and the kind of the agent, and its latest entries, oldest first, each text cut by the
// client at a length it says so with truncated. incomplete says that the client did not read far enough back to find that many entries.
export type HistoryAnswer = {
  id: string;
  machine: string;
  kind: string;
  // The link that opens the topic in Feishu, when id names a topic that has one.
  url?: string;
  entries: TranscriptEntry[];
  incomplete: boolean;
};

// What an agent is doing, as agents says it. Done and idle both mean that it waits for a message.
const statusWords: Record<ProcessInfo['status'], string> = {
  idle: '空闲',
  done: '空闲',
  working: '工作中',
  blocked: '等待操作',
  unknown: '状态未知',
};
const kindName = (kind: string | undefined) => (kind && kinds[kind]) || kind || '未知类型';

type Deps = {
  // The topics, the runs of automation tasks and the background asks, which say whose session holds an agent; a topic and an ask also how
  // it stands, and where its conversation is read.
  topics: Pick<Topics, 'topicOf' | 'find' | 'topicOfSession' | 'described' | 'transcriptOf' | 'chats'>;
  runs: Pick<Schedules, 'runOf'>;
  asks: Pick<Asks, 'holds' | 'described' | 'transcriptOf'>;
  // Which session holds an agent that agents lists.
  sessions: Pick<Sessions, 'caller'>;
  // The agents that machine m lists, from its current snapshot.
  agentsOf: (m: Machine) => ProcessInfo[] | Promise<ProcessInfo[]>;
  links: Pick<FeishuLinks, 'threadUrls'>;
  online: (m: Machine) => boolean;
  readTranscript: MachineFiles['readTranscript'];
};

export class AgentHistory {
  declare store: Store;
  declare deps: Deps;
  constructor(store: Store, deps: Deps) {
    this.store = store;
    this.deps = deps;
  }
  // Registers agents and history, which any request of a machine that Bridge uses may run, also one that names no agent (see the top of this
  // file), unless allowCaller refuses its agent.
  register(commands: Commands) {
    commands.register('tasks', 'agents', {
      needs: 'machine',
      words: 'norn task',
      run: (caller) => this.agents(caller),
    });
    commands.register('tasks', 'history', {
      needs: 'machine',
      words: 'norn task',
      run: (caller, body) => this.history(caller, body),
    });
  }
  // agents: every agent of an enabled machine whose client is online, in the order of the machines and of their lists, as caller may list.
  async agents(caller: Caller): Promise<AgentsAnswer> {
    this.allowCaller(caller);
    const agents: AgentEntry[] = [];
    for (const machine of this.store.data.machines) {
      if (!machine.enabled || !this.deps.online(machine)) continue;
      for (const agent of await this.deps.agentsOf(machine)) agents.push(await this.entry(machine, agent));
    }
    const urls = await this.deps.links.threadUrls(agents.flatMap((a) => this.deps.topics.find(a.id) ?? []));
    for (const { id, topic } of agents) {
      const url = urls.get(id);
      if (topic && url) topic.url = url;
    }
    return { agents };
  }
  // history: the latest entries of the session of the agent that request.target names, which is a topic's id or an agent's (see AgentEntry),
  // read on the machine that runs it. Rejects with what to tell the agent.
  async history(caller: Caller, request: HistoryRequest): Promise<HistoryAnswer> {
    this.allowCaller(caller);
    const limit = limitOf(request.limit);
    const target = await this.resolve(request.target);
    if (!this.deps.online(target.machine)) throw offline(target.machine);
    const topic = this.deps.topics.find(target.id);
    const reading = this.deps
      .readTranscript(
        target.machine,
        { kind: target.kind, sessionId: target.session, ...(target.cwd && { cwd: target.cwd }), limit },
        { timeoutMs: readTimeoutMs },
      )
      .catch((e) => {
        if (e.code === 'client_offline') throw offline(target.machine);
        throw e;
      });
    // Both are awaited together, so that a failed read is told at once and the link never goes unheard.
    const [result, urls]: [TranscriptResult, Map<string, string>] = await Promise.all([
      reading,
      this.deps.links.threadUrls(topic ? [topic] : []),
    ]);
    if (!result.found) throw Error(`没有找到这个会话的对话记录：${target.id} 的会话文件不在 ${target.machine.name} 上`);
    // The binding may have been removed while the conversation was read.
    const url = this.deps.topics.find(target.id) && urls.get(target.id);
    return {
      id: target.id,
      machine: target.machine.name,
      kind: kindName(target.kind),
      ...(url && { url }),
      entries: result.entries,
      incomplete: result.incomplete,
    };
  }
  // Throws unless the caller may read other agents (see the top of this file). A plain terminal can read without an agent.
  // The client rejects errors and stale identities before dispatch.
  allowCaller(caller: Caller) {
    const topic = this.deps.topics.topicOf(caller);
    if (topic) return this.allowTopic(topic);
    if (this.deps.runs.runOf(caller)) throw refusal('自动化任务运行里', '发到自动化任务的聊天里');
    if (this.deps.asks.holds(caller)) throw refusal('后台会话里', '交给提请求的 Agent');
  }
  allowTopic(topic: Topic) {
    const refused = readingRefusal(this.deps.topics.chats.of(topic));
    if (refused) throw refusal(refused.where, refused.risk);
  }
  // The agent as agents lists it, on machine m.
  async entry(m: Machine, agent: ProcessInfo): Promise<AgentEntry> {
    const base = { machine: m.name, kind: kindName(agent.kind), status: statusWords[agent.status] };
    let held: Caller = { machine: m };
    try {
      held = identify(this.deps.sessions, m, agent.attached ? { process: agent.process } : { agent: agent.ref });
    } catch (e) {
      if (e.code !== 'process_not_found') throw e;
    }
    const ask = this.deps.asks.holds(held) ? await this.deps.asks.described(held.session!) : undefined;
    if (ask) return { id: ask.id, ...base, topic: { title: ask.title, chat: '后台', topicId: ask.id, task: ask.task } };
    const topic = this.deps.topics.topicOf(held);
    if (topic) return { id: topic.id, ...base, topic: this.deps.topics.described(topic) };
    return {
      id: agentId(m, agent.displayRef),
      ...base,
      ...(agent.title && { name: agent.title }),
      ...(agent.cwd && { cwd: agent.cwd }),
    };
  }
  // Where the session of the agent that id names is read: a topic's id or the id of one of its sessions first, then a background ask's, else
  // an agent's, which names its machine and its reference.
  async resolve(id: unknown) {
    if (typeof id !== 'string' || !id.trim()) throw Error('需要话题 ID 或 Agent ID（norn task agents 列出的 ID）');
    const wanted = id.trim();
    const topic = this.deps.topics.find(wanted) ?? (await this.deps.topics.topicOfSession(wanted));
    if (topic) return this.ofTopic(topic);
    const ask = await this.deps.asks.transcriptOf(wanted);
    if (ask) return this.ofAsk(wanted, ask);
    for (const machine of this.store.data.machines) {
      const prefix = machine.name + '/';
      if (!wanted.startsWith(prefix)) continue;
      const agent = (await this.deps.agentsOf(machine)).find((a) => a.displayRef === wanted.slice(prefix.length));
      if (agent) return this.ofAgent(machine, agent, wanted);
    }
    throw Error(`没有这个话题或 Agent：${wanted}。用 norn task agents 看有哪些，照列出的 ID 写`);
  }
  // Where the conversation of the agent of topic is read: the conversation of its session, or the one it kept once it ended (see
  // Topics.conversationOf).
  async ofTopic(topic: Topic) {
    const where = await this.deps.topics.transcriptOf(topic);
    const machine = this.store.data.machines.find((x) => x.id === where.machineId);
    if (!machine) throw Error(`话题 ${topic.id} 所在的机器已经不存在`);
    if (!where.kind || !where.conversation) throw Error(`话题 ${topic.id} 的 Agent 还没有会话，没有对话可读`);
    return { id: topic.id, machine, kind: where.kind, session: where.conversation, cwd: where.cwd };
  }
  ofAsk(id: string, ask: NonNullable<Awaited<ReturnType<Asks['transcriptOf']>>>) {
    const machine = this.store.data.machines.find((x) => x.id === ask.machineId);
    if (!machine) throw Error(`后台会话 ${id} 所在的机器已经不存在`);
    if (!ask.kind || !ask.conversation) throw Error(`后台会话 ${id} 的 Agent 还没有会话，没有对话可读`);
    return { id, machine, kind: ask.kind, session: ask.conversation, cwd: ask.cwd };
  }
  ofAgent(machine: Machine, agent: ProcessInfo, id: string) {
    if (!isAgentKind(agent.kind))
      throw Error(`${id} 是 ${kindName(agent.kind)}：只能读 Claude、Codex 和 Antigravity 的对话`);
    if (!agent.resume) throw Error(`${id} 还没有会话，没有对话可读`);
    return { id, machine, kind: agent.kind, session: agent.resume, cwd: agent.cwd };
  }
}
// What keeps the agent of a topic whose binding is binding from reading other agents (see the top of this file): where the agent is and
// who might read what it says there; nothing when it may read them.
export function readingRefusal(binding: Pick<Binding, 'chatType'> | undefined) {
  if (binding?.chatType !== 'p2p') return { where: '群聊的话题里', risk: '发到群里' };
  return undefined;
}
// The id of an agent that works in no topic: its machine's name and its reference.
const agentId = (m: Machine, ref: string) => `${m.name}/${ref}`;
const offline = (m: Machine) => Error(`机器 ${m.name} 的客户端不在线，读不了它上面的对话`);
// Tagged with where, the kind of agent that is refused, so that a caller that reuses allowCaller for a reason of its own (see
// AgentTasks.messagingTopic) can tell what was refused apart from any other error and word its own refusal around it.
const refusal = (where: string, risk: string) =>
  Object.assign(Error(`${where}的 Agent 不能用 agents 和 history：读到的内容可能被${risk}`), { where });
// The number of entries that history asks, within 1 and historyMost.
function limitOf(v: unknown) {
  if (v === undefined) return historyDefault;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > historyMost)
    throw Error(`limit 要在 1 到 ${historyMost} 之间`);
  return v;
}
