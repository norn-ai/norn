import { answerable } from '../sessions/requests.ts';
import { clip, title } from '../feishu/request-cards.ts';
import type { Ask } from '../asks/contracts.ts';
import type { Topic } from '../topics/contracts.ts';
import type { Attachment, DocRole } from '../feishu/outbound-cards.ts';
import type { Facts } from '../feishu/schedule-cards.ts';
import type { AgentRequest } from '../sessions/session-types.ts';
import type { Caller, Commands } from '../capabilities/commands.ts';
import type { Topics } from '../topics/topics.ts';
import type { ApiRuns } from '../topics/api-runs.ts';
import type { Schedules } from '../schedules/schedules.ts';
import type { Asks } from '../asks/asks.ts';
import type { OwnerWaits, Reading } from './owner-waits.ts';
import { upstreamBlock } from './upstream.ts';

// What waits on the owner, and what the owner waits on. Each kind of item is found by the module that keeps its records, which answers for
// those records alone: the drafts by Messages, the schedules that wait to be confirmed by AgentSchedules, what the agents of topics wait on,
// the open topics of the owner's direct chats and the requests of norn task ask to topics by TopicViews, and what the agents of background
// asks wait on and those asks by Asks. OwnerWaits puts them together for the two readers: Waiting, for norn task waiting, which an agent
// reads, and ApiPending, for the web page on which the owner decides (see server/api-pending.ts). Nothing here is stored: a view comes from the
// records on every call, so it can never disagree with them, and it holds no rule of when to remind the owner of anything: the agent that
// reads it judges that. What the agent reads of it are the lines of waiting-lines.ts, which the command line loads without this module.
//
// What the view of an agent holds is the owner's: the text of messages drafted in the owner's name and the names of colleagues. A topic of a
// group where every member may @ the bot (see openToMembers) is no source of it, and an agent whose output such people read may not read it
// (see allowCaller).

// What waits on the owner, as the module that keeps its record finds it, at topic topic, with since when it waits:
// - a draft that its agent wrote to go out in the owner's name and that waits for the owner to send it: the id of its delivery, the version
//   that the page gives back when the owner sends it (see versionOf in messages/messages.ts), and what its card tells (see draftCard in
//   feishu/outbound-cards.ts): whom it goes to (the chat, by its id in the owner channel, and its name, or that of the other person of a
//   direct chat), its text, what goes out in front of it (prefix), the message that it answers, if it answers one,
//   and whether it goes into a thread, its attachments, the role on its docs that the chat gets, the notes on how it goes out and whom it
//   mentions besides (see draftNotes there), the line on what the judge made of it, and why its last send failed when it did; and whether its
//   text can still change. since is when the agent drafted it;
// - a permission or a question of its agent, whose session is session, that can be answered now (see topics/session-requests.ts), and whether
//   the thread of its topic shows a card for it; without since when the session does not know when it opened;
// - its agent, which waits in its terminal for something that only the owner can do there; without since in the same way;
// - a schedule that its agent submitted, which waits to be confirmed: the id of the proposal, what its card tells of it (see factsOf in
//   feishu/schedule-cards.ts), with the task before it for a change (current, none for a new schedule), its next runs, its task, when its card
//   went out (since) and when it expires.
export type DraftWait = {
  kind: 'draft';
  topic: Pick<Topic, 'id' | 'bindingId' | 'title'>;
  draftId: string;
  version: string;
  to: { chatId: string; name: string; direct: boolean };
  text: string;
  prefix?: string;
  replyTo?: { sender: string; text: string; at: number };
  thread?: true;
  attachments: Omit<Attachment, 'id'>[];
  docAccess?: DocRole;
  notes?: string[];
  judgment?: string;
  failure?: string;
  editable: boolean;
  since: number;
};
export type RequestWait = {
  kind: 'request';
  topic: Topic | Ask;
  session: string;
  request: AgentRequest;
  card?: true;
  since?: number;
};
export type BlockedWait = { kind: 'blocked'; topic: Topic | Ask; since?: number };
export type ProposalWait = {
  kind: 'proposal';
  topic: DraftWait['topic'];
  proposalId: string;
  current?: NonNullable<Facts['current']> & { task: string };
  next: number[];
  task: string;
  since: number;
  expiresAt: number;
} & Omit<Facts, 'current'>;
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

// What waits on the owner as the view tells it to an agent, which needs to know that it waits and not all that it says:
// - a draft with the beginning of its text;
// - a request by the title of its card, and with what its agent waits on (see requestWords) when no card can take the answer: that of a
//   background ask and one whose card Feishu refused, which the web page can still take (onWeb, see ApiPending), and one that only the
//   terminal can answer (see answerable);
// - a proposal with the short id of the schedule that it changes, when it changes one, and the beginning of its task.
type Told =
  | (Omit<DraftWait, 'version' | 'to' | 'replyTo' | 'notes' | 'attachments' | 'editable'> & {
      to: string;
      direct: boolean;
    })
  | { kind: 'request'; topic: Topic | Ask; request: string; waitsOn?: string; onWeb?: true }
  | BlockedWait
  | (Pick<ProposalWait, 'kind' | 'topic' | 'name' | 'schedule' | 'task' | 'since' | 'expiresAt'> & { change?: string });

// A topic or a background ask as the view names it: its id, which norn task history and ask --topic take, its title, and the name of its
// chat, which is empty for a background ask.
export type Place = { topicId: string; title: string; chat: string };
// An item as the view shows it: its topics named by their places.
export type Shown<T> = T extends unknown
  ? Omit<T, 'topic' | 'askers'> & { topic: Place } & (T extends { askers: unknown[] } ? { askers: Place[] } : unknown)
  : never;
// One group of the view: at most maxListed items, how many more there are, and the kinds of items of which some could not be read, when there
// are any (see OwnerWaits).
export type Listed<T> = { items: T[]; more: number; missing?: string[] };
// What norn task waiting answers.
export type WaitingView = { onOwner: Listed<Shown<Told>>; ownerOn: Listed<Shown<OwnerOn>> };

// How many items of each group the view lists, so that what an agent reads of it stays short.
const maxListed = 20;
// How many characters of the text of a draft and of the task of a proposal it shows: enough to tell them apart.
const textShown = 80;

// waits has the items of both groups; the plugins whose sessions hold agents say whether a session of theirs holds the caller.
type Deps = {
  waits: Pick<OwnerWaits, 'onOwner' | 'ownerOn'>;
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
    const { waits } = this.deps;
    return {
      onOwner: this.listed(await waits.onOwner(), (item) => this.shown(told(item))),
      ownerOn: this.listed(await waits.ownerOn(), (item) => this.shown(item)),
    };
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

  // The items of reading whose topics all count, as show shows them: what holds an agent now first, then the newest first, at most maxListed
  // of them.
  listed<T extends OnOwner | OwnerOn, S>({ items: read, missing }: Reading<T>, show: (item: T) => S): Listed<S> {
    const items = read.filter((item) => topicsOf(item).every((t) => this.counts(t))).sort(newestFirst);
    return {
      items: items.slice(0, maxListed).map(show),
      more: Math.max(0, items.length - maxListed),
      ...(missing.length && { missing }),
    };
  }

  // Item as the view shows it, its topics named by their places.
  shown<T extends Told | OwnerOn>(item: T): Shown<T> {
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
// Item as the view tells it to an agent (see Told).
function told(item: OnOwner): Told {
  const { kind, topic } = item;
  switch (kind) {
    case 'draft': {
      const { draftId, to, text, failure, since } = item;
      const failed = failure === undefined ? {} : { failure };
      return { kind, topic, draftId, to: to.name, direct: to.direct, text: clip(text, textShown), ...failed, since };
    }
    case 'request': {
      const { request, card } = item;
      const onWeb = answerable(request) && { onWeb: true as const };
      const onCard = card && onWeb;
      return { kind, topic, request: title(request), ...(!onCard && { waitsOn: requestWords(request), ...onWeb }) };
    }
    case 'blocked':
      return { kind, topic };
    case 'proposal': {
      const { name, schedule, current, task, since, expiresAt } = item;
      const change = current && { change: current.id };
      return { kind, topic, ...change, name, schedule, task: clip(task, textShown), since, expiresAt };
    }
  }
}
// What an agent that waits on request waits on, where nothing shows the request itself.
export function requestWords(request: AgentRequest) {
  if (request.kind === 'question') {
    const asked = request.questions?.[0]?.question;
    return '在等一个提问的回答' + (asked ? `（${asked}）` : '');
  }
  return `在等一个权限请求的回答（${request.toolName}）`;
}

// The place of an item in its group: when it began to wait, or last did something; a request and an agent stuck in its terminal, which hold an
// agent now, come first.
function timeOf(item: OnOwner | OwnerOn) {
  if (item.kind === 'request' || item.kind === 'blocked') return Infinity;
  return item.kind === 'topic' ? item.activeAt : item.since;
}
// The order of the items of a group: the later time first; two items that hold an agent keep the order of their sources.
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
