import type { Ask } from '../asks/contracts.ts';
import type { Topic } from '../topics/contracts.ts';
import type { Caller, Commands } from '../capabilities/commands.ts';
import type { Topics } from '../topics/topics.ts';
import type { ApiRuns } from '../topics/api-runs.ts';
import type { Schedules } from '../schedules/schedules.ts';
import type { Asks } from '../asks/asks.ts';
import { upstreamBlock } from './upstream.ts';

// What waits on the owner, and what the owner waits on: what norn task waiting tells an agent. Each kind of item is found by the module that
// keeps its records, which answers for those records alone: the drafts by Messages, the request cards by RequestCards, the schedules that
// wait for a click by AgentSchedules, the agents of topics stuck in their terminal, the open topics of the owner's direct chats and the
// requests of norn task ask to topics by TopicViews, and the requests of norn task ask in the background and their stuck agents by Asks. The
// composition root hands their answers to Waiting (see server.ts), which puts them together. Nothing here
// is stored: the view comes from the records on every call, so it can never disagree with them, and it holds no rule of when to remind the
// owner of anything: the agent that reads it judges that. What the agent reads of it are the lines of waiting-lines.ts, which the command
// line loads without this module.
//
// What the view holds is the owner's: the text of messages drafted in the owner's name and the names of colleagues. A topic of a group where
// every member may @ the bot (see openToMembers) is no source of it, and an agent whose output such people read may not read it (see
// allowCaller).

// What waits on the owner, as the module that keeps its record finds it, at topic topic:
// - a draft that its agent wrote to go out in the owner's name and that waits for an owner to click 发送 on its card: the id of its delivery,
//   whom it goes to (to, the name of a chat, or of the other person of a direct chat when direct), the beginning of its text, why its last
//   send failed when it did, and since when it waits: when the agent drafted it;
// - a permission or question card of its agent that nobody answered yet, by its title; Bridge does not record when the card went out;
// - its agent, which waits in its terminal for something that only the owner can do there, since a notice in the topic said so; Bridge
//   does not record when the agent began to wait;
// - a schedule that its agent submitted, whose card waits for a click: the id of the schedule that it changes (none for a new one), the
//   schedule's name as people read it (see schedules/names.ts), when it runs, its task, when its card went out (since) and when the card
//   expires.
export type DraftWait = {
  kind: 'draft';
  topic: Pick<Topic, 'id' | 'bindingId' | 'title'>;
  draftId: string;
  to: string;
  direct: boolean;
  text: string;
  failure?: string;
  since: number;
};
export type RequestWait = { kind: 'request'; topic: Topic; request: string };
export type BlockedWait = { kind: 'blocked'; topic: Topic | Ask; waitsOn?: string };
export type ProposalWait = {
  kind: 'proposal';
  topic: DraftWait['topic'];
  change?: string;
  name: string;
  schedule: string;
  task: string;
  since: number;
  expiresAt: number;
};
export type OnOwner = DraftWait | RequestWait | BlockedWait | ProposalWait;
// What the owner waits on, as the module that keeps its record finds it, at topic topic:
// - the topic, one of a direct chat of the owner whose task has not ended: what its agent is doing (see statusWords in opened-topics.ts) and
//   when it last did something;
// - a request that the agents of askers, topics or background asks, made of it with norn task ask, whose answer has not come back: what its
//   agent is doing, and since when, the last time that something was given to it. A request in the background is at its background ask
//   (see asks/asks.ts) instead of a topic.
export type OpenTopic = { kind: 'topic'; topic: Topic; status: string; activeAt: number };
export type UnansweredAsk = { kind: 'ask'; topic: Topic | Ask; askers: (Topic | Ask)[]; status: string; since: number };
export type OwnerOn = OpenTopic | UnansweredAsk;

// A topic or a background ask as the view names it: its id, which norn task history and ask --topic take, its title, and the name of its
// chat, which is empty for a background ask.
export type Place = { topicId: string; title: string; chat: string };
// An item as the view shows it: its topics named by their places.
export type Shown<T> = T extends unknown
  ? Omit<T, 'topic' | 'askers'> & { topic: Place } & (T extends { askers: unknown[] } ? { askers: Place[] } : unknown)
  : never;
// One group of the view: at most maxListed items, and how many more there are.
export type Listed<T> = { items: Shown<T>[]; more: number };
// What norn task waiting answers.
export type WaitingView = { onOwner: Listed<OnOwner>; ownerOn: Listed<OwnerOn> };

// How many items of each group the view lists, so that what an agent reads of it stays short.
const maxListed = 20;

// The sources of each group, asked in their order (see server.ts), each of which may answer at once or later; and the plugins whose
// sessions hold agents, which say whether a session of theirs holds the caller.
type Source<T> = () => T[] | Promise<T[]>;
type Deps = {
  onOwner: Source<OnOwner>[];
  ownerOn: Source<OwnerOn>[];
  topics: Pick<Topics, 'topicOf' | 'chats' | 'topicOfConsumer' | 'replyFollowers'>;
  runs: Pick<Schedules, 'runOf'>;
  apiRuns: Pick<ApiRuns, 'holds'>;
  asks: Pick<Asks, 'holds' | 'find'>;
};

export class Waiting {
  declare private deps: Deps;

  constructor(deps: Deps) {
    this.deps = deps;
  }

  // The view: the items of the sources whose topics all count (see counts), each group newest first.
  async view(): Promise<WaitingView> {
    return { onOwner: await this.listed(this.deps.onOwner), ownerOn: await this.listed(this.deps.ownerOn) };
  }

  // Registers norn task waiting, for the agents of sessions.
  register(commands: Commands) {
    commands.register('tasks', 'waiting', { needs: 'session', words: 'norn task', run: (caller) => this.read(caller) });
  }

  // norn task waiting from caller: the view, for an agent that may read it (see allowCaller).
  read(caller: Caller): Promise<WaitingView> {
    this.allowCaller(caller);
    return this.view();
  }

  // Throws unless the agent of caller may read the view: the agent of an open topic of the owner's direct chat, which includes the resident
  // agent, or of a group whose binding lets only the owners @ the bot, whose replies no agent of a group open to its members follows, all the
  // way up (see upstreamBlock). Whatever an agent reads may go where its output goes: the agent of a group open to its members posts where
  // every member reads it, that of a topic that another agent asked in a chat replies to that agent too, that of a background ask answers
  // the agent that asked it, that of an automation run posts into the chat of its task, and that of a run through the interface answers the
  // service that asked for it. An agent that no topic holds has no output that Bridge knows of.
  allowCaller(caller: Caller) {
    if (this.deps.runs.runOf(caller)) throw refusal('自动化任务运行里', '发到自动化任务的聊天里');
    if (this.deps.apiRuns.holds(caller)) throw refusal('接口运行里', '交给发起运行的服务');
    if (this.deps.asks.holds(caller)) throw refusal('后台会话里', '交给提请求的 Agent');
    const topic = this.deps.topics.topicOf(caller);
    if (!topic) throw Error(noTopic);
    if (!this.counts(topic)) throw refusal('群成员都能 @机器人 的群的话题里', '群里的每个成员看到');
    if (upstreamBlock(this.deps, { topic }) === 'members') throw Error(followedRefusal);
  }

  // Whether topic or background ask t is a source of the view: its chat is there and lets only the owners @ the bot (see Chats.ownersOnly).
  counts(t: { bindingId: string }) {
    return this.deps.topics.chats.ownersOnly(t);
  }

  // The items of sources whose topics all count, the newest first and those without a time before the rest (what holds an agent now), at
  // most maxListed of them.
  async listed<T extends OnOwner | OwnerOn>(sources: Source<T>[]): Promise<Listed<T>> {
    const answers = await Promise.all(sources.map((source) => source()));
    const items = answers
      .flat()
      .filter((item) => topicsOf(item).every((t) => this.counts(t)))
      .sort(newestFirst);
    const shown = items.slice(0, maxListed).map((item) => this.shown(item));
    return { items: shown, more: items.length - shown.length };
  }

  // Item as the view shows it, its topics named by their places.
  shown<T extends OnOwner | OwnerOn>(item: T): Shown<T> {
    const { topic, ...fields } = item;
    const askers = 'askers' in item ? { askers: item.askers.map((t) => this.place(t)) } : {};
    return { ...fields, topic: this.place(topic), ...askers } as Shown<T>;
  }

  place(t: DraftWait['topic'] | Ask): Place {
    const chat = 'askers' in t ? '' : (this.deps.topics.chats.of(t)?.name ?? '');
    return { topicId: t.id, title: t.title, chat };
  }
}

// The topics that an item names.
const topicsOf = (item: OnOwner | OwnerOn) => [item.topic, ...('askers' in item ? item.askers : [])];
// When an item began to wait, or last did something; an item without a time is what holds an agent now, which comes first.
function timeOf(item: OnOwner | OwnerOn) {
  if ('since' in item) return item.since;
  if ('activeAt' in item) return item.activeAt;
  return Infinity;
}
// The order of the items of a group: the later time first; two items without a time keep the order of their sources.
function newestFirst(x: OnOwner | OwnerOn, y: OnOwner | OwnerOn) {
  if (timeOf(x) === timeOf(y)) return 0;
  return timeOf(x) > timeOf(y) ? -1 : 1;
}

// What an agent that may not read the view is told: where it works, and who could read the view there.
const refusal = (where: string, risk: string) =>
  Error(`${where}的 Agent 不能用 norn task waiting：里面有以所有者身份起草的消息和同事的名字，可能被${risk}`);
const followedRefusal =
  '这个话题的回复会转到群成员都能 @机器人 的群里的话题，它的 Agent 不能用 norn task waiting：里面有以所有者身份起草的消息和同事的名字，可能被群里的每个成员看到';
const noTopic =
  '这个 Agent 不属于任何进行中的飞书话题：norn task waiting 只能由所有者的单聊里的话题、常驻 Agent 和只有所有者能 @机器人 的群里的话题的 Agent 运行';
