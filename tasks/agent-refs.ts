import { linkOf, matchRefs } from './ref-links.ts';
import { askHolder, holderOf, refsPerHolder, topicHolder } from './task-refs.ts';
import { topicConsumer } from '../topics/topics.ts';
import { upstreamBlock } from './upstream.ts';
import type { TaskRef, TaskRefs } from './task-refs.ts';
import type { Link } from './ref-links.ts';
import type { TopicTasks } from './task-topic.ts';
import type { Tasks } from './task-core.ts';
import type { Ask } from '../asks/contracts.ts';
import type { Asks } from '../asks/asks.ts';
import type { Topic } from '../topics/contracts.ts';
import type { Topics } from '../topics/topics.ts';
import type { ApiRuns } from '../topics/api-runs.ts';
import type { Schedules } from '../schedules/schedules.ts';
import type { Commands, CallerOf } from '../capabilities/commands.ts';
import type { SessionCaller, SessionInput } from '../sessions/session-types.ts';

// The links that tasks hold, from the side of the agents and of the plugins that hand events over. The agent of a topic or of a background
// ask attaches the link of an outside thing that it looks after with norn task ref, such as a merge request that it opened, removes it with
// unref and lists what it holds with refs. A plugin that receives an event from outside asks holdersOf which holders get it, by the links
// of the event, and hands each of them its input with deliver; the composition root gives it those two operations, so that it knows
// neither the records nor the kinds of holder.
//
// A link counts while its holder can do something with an event: a topic while it takes input (see Topics.takesInput) and its task is open
// and not reported as ending with the turn under way (see TopicTasks.ended); a background ask while it is open and what it concludes has
// somewhere to go, all the way up (see upstreamBlock). It is checked whenever a link is matched, and again in the queue of the topic or the
// ask as an event is handed over, from the records of the topics, the tasks and the asks, so it never disagrees with them. A link of a
// topic whose task ended stays and counts again once the task opens again; one of a background ask goes once the ask ended, and one of a
// topic once the record of the topic is gone, as the next match or count finds (see liveHolders), or as the records of a topic that is
// forgotten go (see TaskRefs.forgetTopic). The resident agent holds none, as its task never ends (see Topics.register), and nor do the runs
// of automation tasks and through the interface, whose agents close when the run ends.
//
// What an event says is a notice in the owner's direct chats, which are the owner's alone. An agent reads it only while what the agent
// concludes reaches only chats that let only the owners @ the bot, all the way up (see upstreamBlock): the chat of a topic and the agents
// that follow its replies, the asker or the delegator of a background ask, and theirs in turn. In a group open to its members, a member
// could attach the owner's merge request to an agent there and read the notices in its thread, or in what an agent that it asked replies.
// Such an agent hears only that its own links changed, and looks at the source itself: it can still follow what it works on, and learns
// nothing there that it could not have looked up before. Each input of events comes with both texts under one id (see SessionInput), and
// the session asks readsFull which one the agent gets, as the input goes to it: the access of a chat and the followers of a topic may
// change while an input waits, for a cooldown, in the queue of a topic, for a session to open, behind a request of the agent or for its
// machine, also over a restart.

// The longest link that a task holds, and the longest label of one.
const urlLimit = 2000;
const labelLimit = 60;

// A link as norn task prints it: as the agent gave it, its label, when it was attached and when an event on it was last handed over.
export type RefView = { url: string; label?: string; at: number; deliveredAt?: number };
// What ref asks: the link, and a label of a few words that says what it is.
export type RefRequest = { url?: unknown; label?: unknown };
// What unref asks: the link to remove, or all of them.
export type UnrefRequest = { url?: unknown; all?: unknown };
// What refs answers: the links that the task of the agent holds, in the order attached.
export type RefsAnswer = { refs: RefView[] };
// What ref answers besides: the link that the task holds now, as it was first attached, and how many other tasks hold the same link,
// which get the same events; withoutContent when the agent hears only that the link changed, not what the events say, as things stand now
// (see readsFull).
export type RefAnswer = RefsAnswer & { url: string; shared: number; withoutContent?: true };
// What unref answers besides: how many links went.
export type UnrefAnswer = RefsAnswer & { removed: number };
// A holder that the links of an event find, as holdersOf answers: who holds the links (kept as it is, for deliver), and every link of its own
// that matched, with its label, in the order attached.
export type RefMatch = { holder: string; refs: { url: string; label?: string }[] };

// What becomes of the links of a holder now: they count; they do not, and stay; or the holder is gone, and they go.
type Standing = 'live' | 'idle' | 'gone';
// The topic or the background ask whose task the agent of a command works on.
type Place = { topic: Topic } | { ask: Ask };

const runRefusal =
  '自动化任务的独立运行里的 Agent 不能挂链接：这次运行结束时 Agent 就关掉了，挂上也收不到事件。要跟进一个外部对象，先用 norn task bind 绑定一个话题，再在话题里挂';
const apiRunRefusal = '接口运行里的 Agent 不能挂链接：这次运行结束时 Agent 就关掉了，挂上也收不到事件';
const noTaskRefusal =
  '这个 Agent 不属于任何进行中的飞书话题或后台会话：链接要挂在话题或后台会话的任务上。要跟进一个外部对象，先用 norn task bind 绑定一个话题';
const endedRefusal = '任务已经结束，或者已经用 norn task end 报告了结束，挂上也收不到事件';
const askEndedRefusal = '这个后台会话已经结束，挂上也收不到事件';
const goneUpstreamRefusal =
  '这个后台会话的结论要交给的一方（提请求或者交办的话题、后台会话）已经不在或者已经结束，交来的事件没有地方去，不能挂链接';

type Deps = {
  topics: Pick<
    Topics,
    'topicOf' | 'find' | 'takesInput' | 'topicOfConsumer' | 'replyFollowers' | 'handOff' | 'withTask' | 'chats'
  >;
  topicTasks: Pick<TopicTasks, 'idFor' | 'ended'>;
  tasks: Pick<Tasks, 'state'>;
  asks: Pick<Asks, 'askOf' | 'find' | 'handOff'>;
  runs: Pick<Schedules, 'runOf'>;
  apiRuns: Pick<ApiRuns, 'holds'>;
  now?: () => number;
};

export class AgentRefs {
  #refs: TaskRefs;
  #deps: Deps;
  #now: () => number;

  // refs are the records of the links. topics, asks, runs and apiRuns say what the agent of a command works in, topics and asks where what
  // it concludes goes, and topics and asks take what is handed to a holder; topicTasks and tasks say whether the task of a topic ended.
  constructor(refs: TaskRefs, deps: Deps) {
    this.#refs = refs;
    this.#deps = deps;
    this.#now = deps.now ?? Date.now;
  }

  // Registers norn task ref, unref and refs, for the agents of sessions.
  register(commands: Commands) {
    const words = 'norn task';
    commands.register('tasks', 'ref', { needs: 'session', words, run: (caller, body) => this.ref(caller, body) });
    commands.register('tasks', 'unref', {
      needs: 'session',
      words,
      run: async (caller, body) => this.unref(caller, body),
    });
    commands.register('tasks', 'refs', { needs: 'session', words, run: async (caller) => this.refs(caller) });
  }

  // ref: attaches the link in request.url, with the label in request.label, to the task of the topic or the background ask of the agent,
  // which must be able to hold links now (see refusal). A link that the task holds already, however it is written, only takes the label. For a
  // topic in its queue, so that the task of a topic that an adoption just linked is the one checked.
  async ref(caller: CallerOf<'session'>, request: Record<string, unknown>): Promise<RefAnswer> {
    const { url, link } = heldLink(request.url);
    const label = labelOf(request.label);
    const place = this.#placeOf(caller);
    const attach = () => this.#attach(place, url, link, label);
    if ('topic' in place) return this.#deps.topics.withTask(place.topic.id, async () => attach());
    return attach();
  }

  // unref: removes the link in request.url from the task of the agent, however it is written, or every link with request.all.
  unref(caller: CallerOf<'session'>, request: Record<string, unknown>): UnrefAnswer {
    const all = request.all === true;
    if (all === (request.url != null))
      throw Error('要给出 url（去掉这一个链接）或者 all（去掉这个任务挂着的全部链接），两个只给一个');
    const holder = holderAt(this.#placeOf(caller));
    if (all) return { removed: this.#refs.detach(holder), refs: [] };
    const { url, link } = heldLink(request.url);
    const removed = this.#refs.detach(holder, link.key);
    if (!removed) throw Error(`这个任务没有挂这个链接：${url}。用 norn task refs 看挂着哪些`);
    return { removed, refs: this.#refs.of(holder).map(viewOf) };
  }

  // refs: the links that the task of the agent holds.
  refs(caller: CallerOf<'session'>): RefsAnswer {
    return { refs: this.#refs.of(holderAt(this.#placeOf(caller))).map(viewOf) };
  }

  // The holders that an event with links gets (see matchRefs): of the links that count now, those that cover one of links most
  // specifically, each holder once with every link of its own that matched. A value of links that is not a whole link takes no part.
  holdersOf(links: readonly string[]): RefMatch[] {
    const live = this.#liveHolders();
    const matched = matchRefs(
      this.#refs.all().filter((ref) => live.has(ref.holder)),
      links,
    );
    const found = new Map<string, RefMatch>();
    for (const { holder, url, label } of matched) {
      const match = found.get(holder) ?? found.set(holder, { holder, refs: [] }).get(holder)!;
      match.refs.push({ url, ...(label !== undefined && { label }) });
    }
    return [...found.values()];
  }

  // Hands input to holder, as holdersOf found it, as what Bridge has for its agent, with its full text only for an agent that may read what
  // the events say by the time that it gets the input (see readsFull): a topic gets it as what another session hands it, which
  // its thread says nothing of and which opens again a topic whose session closed for want of activity (see Topics.handOff); a background ask
  // as an input that names no consumer, on which a delegation owes a report again (see Asks.handOff). urls are the links of holder that the
  // events in input matched, which keep when they last got an event. Resolves to whether the holder took it: never once its links stopped
  // counting, as when the task of a topic ended since holdersOf found it, so that the caller hands the event elsewhere. That is checked again
  // in the queue of the topic or the ask, just before its agent gets the input, since what goes before in the queue may end it. The topic and
  // the session take an input once by its id, whichever text its agent got or will get, so the caller may hand it over again when it does
  // not know whether the holder took it.
  async deliver(holder: string, urls: readonly string[], input: SessionInput): Promise<boolean> {
    const place = holderOf(holder);
    if (!place || this.#standing(holder) !== 'live') return false;
    const taken =
      'topic' in place
        ? await this.#deps.topics.handOff({ external: topicConsumer(place.topic) }, input, (t) => this.#topicCounts(t))
        : await this.#deps.asks.handOff(place.ask, input, (ask) => this.#askCounts(ask));
    if (taken) this.#refs.delivered(holder, keysOf(urls), this.#now());
    return taken;
  }

  // Whether the agent of session, which holds links as the agent of a topic or of a background ask, may read what the events on them say, as
  // things stand now (see the top of this file). An agent of anything else may not.
  readsFull(session: SessionCaller): boolean {
    const ask = this.#deps.asks.askOf(session);
    if (ask) return !upstreamBlock(this.#deps, { ask });
    const topic = this.#deps.topics.topicOf(session);
    return topic !== undefined && !upstreamBlock(this.#deps, { topic });
  }

  // In the queue of the topic of place when it is one, which has a task then (see Topics.withTask): attaches url, whose link is link, with
  // label to place, unless it may not hold links now. Throws with what to tell the agent.
  #attach(place: Place, url: string, link: Link, label: string | undefined): RefAnswer {
    const refusal = this.#refusal(place);
    if (refusal) throw Error(refusal);
    const holder = holderAt(place);
    try {
      this.#refs.attach(holder, { url, key: link.key, ...(label !== undefined && { label }) }, this.#now());
    } catch (e) {
      if (e.code !== 'too_many') throw e;
      throw Error(`一个任务最多挂 ${refsPerHolder} 个链接：先用 norn task unref 去掉不再跟进的，再挂这一个`);
    }
    const held = this.#refs.of(holder);
    return {
      url: held.find((ref) => ref.key === link.key)!.url,
      shared: this.#shared(holder, link.key),
      ...(upstreamBlock(this.#deps, place) && { withoutContent: true as const }),
      refs: held.map(viewOf),
    };
  }

  // The topic or the background ask whose task the agent of caller works on. Throws with what to tell the agent of a run of an automation
  // task or of a run through the interface, whose agent closes when the run ends, and of anything else that is neither.
  #placeOf(caller: CallerOf<'session'>): Place {
    if (this.#deps.runs.runOf(caller)) throw Error(runRefusal);
    if (this.#deps.apiRuns.holds(caller)) throw Error(apiRunRefusal);
    const ask = this.#deps.asks.askOf(caller);
    if (ask) return { ask };
    const topic = this.#deps.topics.topicOf(caller);
    if (topic) return { topic };
    throw Error(noTaskRefusal);
  }

  // Why place may not hold a link now, in words for its agent; nothing when it may.
  #refusal(place: Place): string | undefined {
    if ('topic' in place) {
      if (this.#deps.topicTasks.ended(place.topic.id, this.#deps.tasks)) return endedRefusal;
    } else if (place.ask.state !== 'open') return askEndedRefusal;
    if (upstreamBlock(this.#deps, place) === 'gone') return goneUpstreamRefusal;
    return undefined;
  }

  // What becomes of the links of holder now (see the top of this file): a holder whose record is gone, or a background ask that ended, takes
  // its links with it.
  #standing(holder: string): Standing {
    const place = holderOf(holder);
    if (!place) return 'gone';
    if ('topic' in place) {
      const t = this.#deps.topics.find(place.topic);
      if (!t) return 'gone';
      return this.#topicCounts(t) ? 'live' : 'idle';
    }
    const ask = this.#deps.asks.find(place.ask);
    if (ask?.state !== 'open') return 'gone';
    return this.#askCounts(ask) ? 'live' : 'idle';
  }

  // Whether the links of background ask ask, which is open, count: what its agent concludes has somewhere to go, all the way up.
  #askCounts(ask: Ask) {
    return upstreamBlock(this.#deps, { ask }) !== 'gone';
  }

  // Whether the links of topic t count: it takes input, and its task is open and not reported as ending.
  #topicCounts(t: Topic) {
    if (!this.#deps.topics.takesInput(t) || this.#deps.topicTasks.idFor(t.id) === undefined) return false;
    return !this.#deps.topicTasks.ended(t.id, this.#deps.tasks);
  }

  // The holders whose links count now; the links of the holders that are gone go on the way.
  #liveHolders() {
    const live = new Set<string>();
    const gone = new Set<string>();
    for (const holder of new Set(this.#refs.all().map((ref) => ref.holder))) {
      const standing = this.#standing(holder);
      if (standing === 'live') live.add(holder);
      if (standing === 'gone') gone.add(holder);
    }
    this.#refs.forgetHolders(gone);
    return live;
  }

  // How many holders other than holder hold a link whose normalised form is key and whose links count now.
  #shared(holder: string, key: string) {
    const live = this.#liveHolders();
    const others = new Set(
      this.#refs
        .all()
        .filter((ref) => ref.key === key && ref.holder !== holder)
        .map((ref) => ref.holder),
    );
    return [...others].filter((other) => live.has(other)).length;
  }
}

// The holder that place is, as the records keep it.
const holderAt = (place: Place) => ('topic' in place ? topicHolder(place.topic.id) : askHolder(place.ask.id));

// A record as norn task prints it.
const viewOf = ({ url, label, at, deliveredAt }: TaskRef): RefView => ({
  url,
  ...(label !== undefined && { label }),
  at,
  ...(deliveredAt !== undefined && { deliveredAt }),
});

// The normalised forms of the links among urls.
const keysOf = (urls: readonly string[]) => urls.map(linkOf).flatMap((link) => (link ? [link.key] : []));

// The link in field url of a request, which a task can hold: a whole http or https link of at most urlLimit characters, without a user name
// or a password (see linkOf), that names more than a site: a held link covers every link under it, so one with neither a path nor a query,
// once normalised, would get every event of its site. Throws with what to tell the agent.
function heldLink(url: unknown) {
  if (url == null || url === '') throw Error('需要 url（要挂的链接，完整的 http 或 https 地址）');
  if (typeof url !== 'string') throw Error('url 要是一个链接');
  if (url.length > urlLimit) throw Error(`url 超过 ${urlLimit} 个字符，挂不上`);
  const link = linkOf(url);
  if (!link) throw Error('url 要是一个完整的 http 或 https 链接：前后和中间不能有空白，不能带用户名和密码');
  if (!link.segments.length && !link.query.length)
    throw Error('url 只有站点的地址，没有路径和查询参数：挂上会收到这个站点的所有事件，挂具体对象的链接');
  return { url, link };
}

// The label in field label of a request: one line, its blanks collapsed, of at most labelLimit characters; nothing when it is not given.
// Throws with what to tell the agent.
function labelOf(label: unknown) {
  if (label == null) return undefined;
  if (typeof label !== 'string') throw Error('label 要是一行文字');
  const line = label.replace(/\s+/g, ' ').trim();
  if (!line) throw Error('label 不能为空：不需要说明就不写 --label');
  if ([...line].length > labelLimit) throw Error(`label 超过 ${labelLimit} 个字，写短一些`);
  return line;
}
