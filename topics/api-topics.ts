import { visibleTopics } from './storage.ts';
import { enqueue, publicText, oneOf } from '../store/core.ts';
import { brief } from './notices.ts';
import { normalizeBinding, chatLabel, groupLabel, promptLimit } from '../feishu/platform.ts';
import { notice } from '../feishu/message-cards.ts';
import { clip } from '../feishu/request-cards.ts';
import { titleOf } from '../feishu/attachments.ts';
import type { Store } from './storage.ts';
import type { App, Binding, Person } from '../feishu/contracts.ts';
import type { Subscriber, Topic } from './contracts.ts';
import type { Consumer } from '../sessions/session-types.ts';
import type { Topics } from './topics.ts';
import type { Platforms } from '../feishu/platform.ts';
// Topics that a trusted caller opens in a chat through POST /api/topics/open, such as an assistant starting the work of a group that the
// owner joined. The bot posts the root message into the chat, the caller's root text or else its title, as it is (Bridge adds no words
// of its own), and the topic opens under it with the prompt as its first message (see Topics.begin), as the run of a schedule does. The
// topic, its tab and its task are named by the title only: the root text is what the people in the chat read. A chat without a
// binding gets one first, with the project that the caller chose and the chat's name, like one made from the binding card; a bound chat
// keeps its own. The agent configuration of the topic is routed like that of any topic (see Lifecycle.route). What to start and where, and
// what the root message says, is the caller's, who holds more context than Bridge has.
// The codes of a refusal, which the caller reacts to, with the HTTP status of each. Only bot_cannot_post may pass by itself: the bot is
// not in the chat yet, or its app is not connected, so the caller may send the same request again a little later.
const statuses = { invalid_request: 400, unknown_project: 404, bot_cannot_post: 409 };
type Refusal = keyof typeof statuses;
const refusals = Object.keys(statuses) as Refusal[];
// An error that refuses a request with code, as answer reads it; the bindings' own checks refuse with the same codes (see defaults in
// platform.ts).
const refused = (code: Refusal, message: string) => Object.assign(Error(message), { code });
export const invalid = (message: string) => refused('invalid_request', message);
// The longest key, title and root text; a longer title or root text is cut, since it only names the topic or heads it.
const keyLimit = 200,
  titleLimit = 60,
  rootTextLimit = 100;
// The first line of what failed, for a log line and the refusal.
// v, a field of the request that is a text when given: undefined when it is absent or null.
export function optional(name: string, v: unknown) {
  if (v == null) return undefined;
  if (typeof v !== 'string') throw invalid(name + ' 应为文字');
  return v;
}
// A request once checked: the chat, the prompt trimmed, the title of the topic, the text of its root message, and the key and project when
// given.
type Checked = {
  chatId: string;
  prompt: string;
  title: string;
  rootText: string;
  key?: string;
  projectId?: string;
};
// The app that a request names by Bridge's id of the app or by its App ID, or without a name the only app there is. Throws with the code
// invalid_request.
export function appOf(apps: readonly App[], appId: unknown) {
  const id = optional('appId', appId);
  if (id == null) {
    if (apps.length === 1) return apps[0];
    throw invalid(apps.length ? 'Bridge 有多个应用，需要用 appId 指明' : 'Bridge 还没有应用');
  }
  const a = apps.find((x) => x.id === id || x.appId === id);
  if (!a) throw invalid('应用不存在：' + id);
  return a;
}
// What the caller gets for topic t: the topic, its binding, the root message, and whether this request opened it.
export type Opened = { topicId: string; bindingId: string; rootMessageId: string; created: boolean };
const opened = (t: Topic, created: boolean): Opened => ({
  topicId: t.id,
  bindingId: t.bindingId,
  rootMessageId: t.rootId,
  created,
});
// Posts card as the bot into chat chatId of app a, outside any thread, and resolves to the id of the message, which is the root of a topic.
// Rejects with the code bot_cannot_post when the bot cannot: it is not in the chat yet, or its app is not connected.
export async function postRoot(
  store: Pick<Store, 'log'>,
  send: Platforms['send'],
  a: App,
  chatId: string,
  card: object,
) {
  try {
    return await send(a, chatId, { card });
  } catch (e) {
    store.log('开话题', `${a.name}：未能在聊天 ${chatId} 里发出话题的根消息，${brief(e)}`, 'error');
    throw refused('bot_cannot_post', '机器人未能在这个聊天里发消息：' + brief(e));
  }
}
// Begins the topic of binding b of app a under root, the root message that the bot posted, with prompt as its first message, as one that a
// person's message opens does (see Topics.begin): the project comes from the binding, and the branch and the agent configuration from
// Bridge's routing. The one way into a topic that a caller of the API (see ApiTopics) and an agent (see AgentTasks) share, after each has
// posted the root with postRoot. key, when given, is kept on the topic as openKey. opener, when given, is kept on the topic as its opener:
// it goes in the fields and not in the message, so that the prompt is not signed with it (see Topics.signed), as it is the prompt of an
// agent and not of that person. An agent that asks (see AgentTasks.ask) passes the consumer of its session as asker: the first message is
// the asker's, which the agent reads tagged as such, and what comes of it goes to the asker. An agent that opens a topic (see
// AgentTasks.open) passes who it is as openedBy, which norn task list shows the topic to. subscribers are the sessions that follow the
// topic (see Topic.subscribers). Either agent passes the project and the agent configuration that it chose, which routing then takes as
// they are (see Lifecycle.route).
export function beginPrompted(
  topics: Pick<Topics, 'begin'>,
  a: App,
  b: Binding,
  root: string,
  {
    title,
    prompt,
    source,
    key,
    opener,
    asker,
    openedBy,
    subscribers,
    projectId,
    agentConfigId,
  }: {
    title: string;
    prompt: string;
    source: 'agent' | 'bridge';
    key?: string;
    opener?: Person;
    asker?: Consumer;
    openedBy?: Topic['openedBy'];
    subscribers?: Subscriber[];
    projectId?: string;
    agentConfigId?: string;
  },
) {
  return topics.begin(a, b, root, {
    title,
    msg: { messageId: root, content: prompt, source, ...(asker && { fromAsker: true as const }) },
    ...(asker && { replyTo: asker }),
    fields: {
      ...(key != null && { openKey: key }),
      ...(opener && { opener }),
      ...(openedBy && { openedBy }),
      ...(subscribers?.length && { subscribers }),
      ...(projectId && { projectId }),
      ...(agentConfigId && { agentConfigId }),
    },
  }).topic;
}
type Deps = { topics: Pick<Topics, 'begin'>; send: Platforms['send']; chatName: Platforms['chatName'] };
export class ApiTopics {
  declare store: Store;
  declare topics: Deps['topics'];
  declare send: Deps['send'];
  declare chatName: Deps['chatName'];
  declare queues: Map<string, Promise<unknown>>;
  // topics are the topics of the bindings (see topics.ts); send(app,chatId,{card}) posts a message of the bot into a chat outside any
  // thread and resolves to its id; chatName(app,chatId) resolves to the name of a group in Feishu.
  constructor(store: Store, { topics, send, chatName }: Deps) {
    this.store = store;
    this.topics = topics;
    this.send = send;
    this.chatName = chatName;
    this.queues = new Map();
  }
  // The answer of POST /api/topics/open: 200 with what open resolves to, or the status of a refusal with {error, code}. Any other failure
  // rejects, for the server to answer like every other.
  async answer(request: Record<string, unknown>) {
    try {
      return { status: 200, body: await this.open(request) };
    } catch (e) {
      const code: unknown = e.code;
      if (!oneOf(refusals, code)) throw e;
      return { status: statuses[code], body: { error: publicText(e.message).slice(0, 1200), code } };
    }
  }
  // Opens a topic in chat chatId of an app with prompt as its first message (see the README for the fields of request). Resolves to
  // {topicId, bindingId, rootMessageId, created}, without waiting for the agent, whose start the topic reports in its thread. A request
  // with the key of an earlier one that opened a topic resolves to the result of that one, with created false, and opens nothing. Rejects
  // with the code invalid_request, unknown_project or bot_cannot_post (see statuses); a request that is refused leaves nothing behind.
  async open(request: Record<string, unknown>): Promise<Opened> {
    const r = this.check(request),
      a = appOf(this.store.data.apps, request.appId);
    // One request after the other: one with the key of a request still under way, or for a chat that one is binding, finds what that one made.
    return enqueue(this.queues, 'open', () => this.start(a, r));
  }
  // The fields of request, checked before anything goes to Feishu: chatId is an open chat id, prompt a text of at most promptLimit characters,
  // and title, rootText, key and projectId are texts when given. A title is cut to 60 characters, and without one the topic is named like
  // one that a message opens (see titleOf); a root text is cut to 100, and without one the root message is the title. Any other field is
  // not read. Throws with the code invalid_request.
  check(request: Record<string, unknown>): Checked {
    const { chatId, prompt } = request;
    if (typeof chatId !== 'string' || !/^oc_[a-zA-Z0-9]+$/.test(chatId))
      throw invalid('chatId 应为聊天的 open chat id（oc_…）');
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.trim().length > promptLimit)
      throw invalid(`prompt 为空或超过 ${promptLimit} 个字符`);
    const text = (name: string) => optional(name, request[name])?.replace(/\s+/g, ' ').trim();
    const title = text('title'),
      rootText = text('rootText'),
      key = optional('key', request.key);
    if (key != null && (!key || key.length > keyLimit)) throw invalid(`key 应为 1 到 ${keyLimit} 个字符`);
    const projectId = optional('projectId', request.projectId);
    const named = title ? clip(title, titleLimit) : titleOf({ content: prompt });
    return {
      chatId,
      prompt: prompt.trim(),
      title: named,
      rootText: rootText ? clip(rootText, rootTextLimit) : named,
      key,
      projectId,
    };
  }
  // In the queue: the request that r checked, of app a. The binding that a chat without one gets is checked before the root message is posted
  // and stored after it, so that a request that the bot cannot post leaves nothing; a chat that got a binding meanwhile keeps that one.
  async start(a: App, r: Checked): Promise<Opened> {
    const repeated = r.key != null && visibleTopics(this.store.data).find((t) => t.openKey === r.key);
    if (repeated) return opened(repeated, false);
    const chat = { appId: a.id, chatId: r.chatId, chatType: 'group' } as const;
    const bound = () => this.store.data.bindings.find((x) => x.appId === a.id && x.chatId === r.chatId);
    const post = () => postRoot(this.store, this.send, a, r.chatId, notice(r.rootText));
    let b = bound();
    let root: string;
    if (b) {
      root = await post();
    } else {
      if (!r.projectId) throw invalid('这个聊天还没有会话绑定，需要 projectId');
      const pending = normalizeBinding(
        { name: chatLabel('group'), defaultProjectId: r.projectId },
        chat,
        this.store.data,
      );
      this.store.pendingBindings.add(pending);
      try {
        root = await post();
        const name = await groupLabel(this.store, this.chatName, a, r.chatId);
        // The project may have been merged and the chat may have been bound while Feishu answered.
        b = bound() ?? this.store.addBinding({ name, defaultProjectId: pending.defaultProjectId }, chat);
      } finally {
        this.store.pendingBindings.delete(pending);
      }
    }
    // The project of the request only made the binding of a chat that had none: a bound chat keeps its own.
    const topic = beginPrompted(this.topics, a, b, root, {
      title: r.title,
      prompt: r.prompt,
      key: r.key,
      source: 'bridge',
    });
    this.store.log('开话题', `${b.name}：经接口开了话题「${r.title}」`);
    return opened(topic, true);
  }
}
