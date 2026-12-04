import { oneOf, isRecord } from './core.ts';
import { promptLimit } from './platform.ts';
import { clip } from './request-cards.ts';
import { postRoot, beginPrompted } from './api-topics.ts';
import type { Store } from './core.ts';
import type { App, Binding, Machine, Topic } from './state.ts';
import type { Topics } from './topics.ts';
import type { Tasks } from './task-core.ts';
import type { Outcome } from './task-types.ts';
import type { Platforms } from './platform.ts';
// What the agent of a Feishu topic asks of Bridge with bridge-task (see task-command.ts). The agent is known as it is to bridge-schedule and
// bridge-message: by the machine whose client passed its request on and by the reference of the agent (see Topics.caller).
//
// end ends the task of its topic. Only the agent can tell that the goal of the task is met, so it ends the task itself; the end is not applied
// here but recorded on the topic, because the agent usually writes a last reply after running the command, and that reply is an output of the
// task, which the core refuses once the task has ended. Topics.sync applies the end when the agent's turn has ended and its replies have gone out.
//
// chats and bind are for an agent that no topic holds, which has no topic to run the others in. chats lists the chats that are bound
// to Bridge, and bind opens a topic in one of them with the agent linked to it, as if the owner had adopted the agent from a card (see
// Topics.bind): the one way an agent gets a topic by its own doing.
// What every request carries: the reference of the agent, as its runtime gave it (see Runtime.caller).
export type AgentRequestFields = { agent?: string };
// What bridge-task sends through the client of its machine to end a task: how it ends and why.
export type TaskRequest = AgentRequestFields & { outcome?: string; reason?: string };
// What end resolves to, for bridge-task to print: the task, and how and why it is going to end.
export type EndAnswer = { task: string; outcome: Outcome; reason: string };
// A chat that is bound to Bridge, as chats lists it: the binding's name, whether the chat is a group or the owner's direct chat (p2p), and
// whether the binding is enabled; a topic can only be opened in an enabled one.
export type ChatEntry = { name: string; chatType: Binding['chatType']; enabled: boolean };
export type ChatsAnswer = { chats: ChatEntry[] };
// What bind asks: the exact name of the binding of the chat, and the title of the topic.
export type BindRequest = AgentRequestFields & { chat?: unknown; title?: unknown };
// What bind resolves to: the topic, the name of its chat, its title and the id of its root message.
export type BindAnswer = { topicId: string; chat: string; title: string; rootMessageId: string };
// What open asks: the exact name of the binding of the chat (the owner's direct chat when absent), the title of the topic and the prompt that
// is the first message of its agent.
export type OpenRequest = AgentRequestFields & { chat?: unknown; title?: unknown; prompt?: unknown };
// What open resolves to: the topic, the name of its chat, its title and the id of its root message.
export type OpenAnswer = BindAnswer;
const outcomes: readonly Outcome[] = ['achieved', 'dropped'];
const ops = ['end', 'chats', 'bind', 'open'] as const;
export type TaskOps = {
  end: { request: TaskRequest; answer: EndAnswer };
  chats: { request: AgentRequestFields; answer: ChatsAnswer };
  bind: { request: BindRequest; answer: BindAnswer };
  open: { request: OpenRequest; answer: OpenAnswer };
};
// The longest title of a topic that an agent binds; a longer one is cut.
const titleLimit = 60;
type Deps = {
  topics: Pick<
    Topics,
    'queue' | 'alive' | 'caller' | 'callerAgent' | 'topicOfAgent' | 'bind' | 'begin' | 'task' | 'update'
  >;
  tasks: Pick<Tasks, 'get'>;
  app: (id: string) => App;
  send: Platforms['send'];
};
export class AgentTasks {
  declare store: Store;
  declare deps: Deps;
  // topics resolve the caller and keep its end request; tasks is the task core; app(id) returns an app or throws; send(app,chatId,{card})
  // posts a message of the bot into a chat outside any thread and resolves to its id, which is the root of a bound topic.
  constructor(store: Store, deps: Deps) {
    this.store = store;
    this.deps = deps;
  }
  // Request op of the agent agent on machine m, the machine whose client passed the request on.
  // Resolves to what the agent reads, and rejects with what to tell it.
  call<K extends keyof TaskOps>(m: Machine, op: K, request: unknown): Promise<TaskOps[K]['answer']>;
  call(m: Machine, op: string, request: unknown): Promise<TaskOps[keyof TaskOps]['answer']>;
  async call(m: Machine, op: string, request: unknown): Promise<TaskOps[keyof TaskOps]['answer']> {
    if (!oneOf(ops, op)) throw Error('未知的操作：' + op);
    if (!isRecord(request)) throw Error('请求内容无效');
    switch (op) {
      case 'end':
        return this.endTask(m, request);
      case 'chats':
        return this.chats(m, request);
      case 'bind':
        return this.bind(m, request);
      case 'open':
        return this.open(m, request);
    }
  }
  // end: checks the outcome and the reason, then records the end on the agent's topic, in the topic's queue.
  async endTask(m: Machine, request: Record<string, unknown>): Promise<EndAnswer> {
    const { outcome, reason } = request;
    if (!oneOf(outcomes, outcome)) throw Error('结果无效，应为 achieved（已完成）或 dropped（已放弃）');
    if (typeof reason !== 'string' || !reason.trim()) throw Error('需要说明原因：用一两句话写结果，或者为什么放弃');
    const t = await this.deps.topics.caller(m, request, 'bridge-task');
    return this.deps.topics.queue(t, () => this.end(t, outcome, reason.trim()));
  }
  // In the queue of topic t: records the end on the topic, with the state_change_seq of the agent that asks, whose turn it ends with. The latest
  // request of a turn wins. A task that has ended cannot end again, and an achieved task has no draft waiting for the owner or still being sent.
  async end(t: Topic, outcome: Outcome, reason: string): Promise<EndAnswer> {
    const task = this.deps.topics.task(t),
      view = this.deps.tasks.get(task);
    if (view.state !== 'open') throw Error('任务已经结束，不用再结束');
    if (outcome === 'achieved' && view.deliveries.some((d) => d.state === 'awaiting' || d.state === 'sending'))
      throw Error('还有草稿在等所有者确认：等所有者处理完再以 achieved 结束，或者所有者说不要了就用 dropped');
    const agent = await this.deps.topics.alive(this.deps.app(t.appId), t);
    this.deps.topics.update(t, { endRequest: { outcome, reason, stateSeq: agent?.stateSeq ?? null } });
    return { task, outcome, reason };
  }
  // chats: the bindings, in store order, as the agent reads them to choose a chat. The agent is checked only so that a request that does not
  // come from an agent of a connected machine is refused like any other.
  chats(m: Machine, request: Record<string, unknown>): ChatsAnswer {
    this.deps.topics.callerAgent(m, request, 'bridge-task');
    return {
      chats: this.store.data.bindings.map((b) => ({ name: b.name, chatType: b.chatType, enabled: b.enabled })),
    };
  }
  // bind: opens a topic in the chat of the binding that request.chat names exactly, titled request.title, for the agent of the request: its
  // root message says that an agent works there, and the topic is linked to the agent (see Topics.bind). Nothing is left behind when a
  // check fails or the bot cannot post.
  async bind(m: Machine, request: Record<string, unknown>): Promise<BindAnswer> {
    const agent = this.deps.topics.callerAgent(m, request, 'bridge-task');
    const name = text(request.chat, 'chat（聊天的名称，bridge-task chats 里列出的）'),
      title = clip(text(request.title, 'title（话题的标题）'), titleLimit);
    const b = this.binding(name);
    const a = this.deps.app(b.appId);
    const t = await this.deps.topics.bind(a, b, m, agent, {
      title,
      post: () => postRoot(this.store, this.deps.send, a, b.chatId, rootText(title)),
    });
    return { topicId: t.id, chat: b.name, title, rootMessageId: t.rootId };
  }
  // open: opens a topic with a new agent for the work that request.prompt describes, in the chat of the binding that request.chat names
  // exactly or else the owner's direct chat, as if the owner had written the prompt there as a new message (see beginPrompted). The calling
  // agent is only identified: it need not be without a topic, and it is not linked to the new one. The new topic has the opener of the topic
  // that the agent works in, when it works in one that has an opener, so that what a member's agent opens stays a member's (see
  // Topics.openedByOwner); otherwise it has none and counts as opened by the owner. Nothing is left behind when a check fails or the bot
  // cannot post.
  async open(m: Machine, request: Record<string, unknown>): Promise<OpenAnswer> {
    const agent = this.deps.topics.callerAgent(m, request, 'bridge-task');
    const opener = this.deps.topics.topicOfAgent(m, agent)?.opener;
    const title = clip(text(request.title, 'title（话题的标题）'), titleLimit),
      prompt = promptOf(request.prompt);
    const b =
      request.chat == null
        ? this.ownerChat()
        : this.binding(text(request.chat, 'chat（聊天的名称，bridge-task chats 里列出的）'), '开话题');
    const a = this.deps.app(b.appId);
    const root = await postRoot(this.store, this.deps.send, a, b.chatId, rootText(title));
    const topic = beginPrompted(this.deps.topics, a, b, root, { title, prompt, opener });
    this.store.log('开话题', `${b.name}：Agent 开了话题「${title}」`);
    return { topicId: topic.id, chat: b.name, title, rootMessageId: root };
  }
  // The owner's direct chat, when there is exactly one enabled binding of a direct chat: the app does not say whose it is, so with none or
  // several the agent is told to name the chat.
  ownerChat(): Binding {
    const direct = this.store.data.bindings.filter((b) => b.chatType === 'p2p' && b.enabled);
    if (direct.length === 1) return direct[0];
    const found = direct.length ? `有 ${direct.length} 个单聊（${names(direct)}），不能确定是哪一个` : '没有可用的单聊';
    throw Error(`${found}：用 --chat 指定聊天。现有的聊天：${names(this.store.data.bindings)}`);
  }
  // The one enabled binding named name exactly. Throws with the names that can be chosen when none or several are named so, and when the
  // binding is disabled.
  binding(name: string, doing = '绑定'): Binding {
    const { bindings } = this.store.data;
    const named = bindings.filter((b) => b.name === name);
    if (!named.length) throw Error(`没有名为「${name}」的聊天。现有的聊天：${names(bindings)}`);
    if (named.length > 1)
      throw Error(`有 ${named.length} 个聊天叫「${name}」，不能确定是哪一个。现有的聊天：${names(bindings)}`);
    if (!named[0].enabled) throw Error(`「${name}」已停用，不能${doing}。现有的聊天：${names(bindings)}`);
    return named[0];
  }
}
// The root message of a topic that an agent bound: it says that an agent works on title.
const rootText = (title: string) => `Agent：${title}`;
// The names of bindings, as the agent is told to choose from them; a disabled one is marked.
const names = (bindings: Binding[]) =>
  bindings.map((b) => `「${b.name}」${b.enabled ? '' : '（已停用）'}`).join('、') || '没有';
// The prompt of a request: a text that is not blank, trimmed, of at most promptLimit characters. Line breaks are kept.
function promptOf(v: unknown) {
  if (typeof v !== 'string' || !v.trim()) throw Error('需要 prompt（新 Agent 的第一条消息，写清楚要做什么）');
  const prompt = v.trim();
  if (prompt.length > promptLimit) throw Error(`prompt 超过 ${promptLimit} 个字符，缩短后再试`);
  return prompt;
}
// Field v of a request, a text that is not blank, trimmed and with its whitespace collapsed. Throws naming what the field is.
function text(v: unknown, what: string) {
  if (typeof v !== 'string' || !v.trim()) throw Error(`需要 ${what}`);
  return v.replace(/\s+/g, ' ').trim();
}
