import { linkOf, matchRefs } from './ref-links.ts';
import { askHolder, holderOf, refsPerHolder, topicHolder } from './task-refs.ts';
import { topicConsumer } from '../topics/topics.ts';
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
import type { Input } from '../sessions/session-types.ts';

// The links that tasks hold, from the side of the agents and of the plugins that hand events over. The agent of a topic or of a background
// ask attaches the link of an outside thing that it looks after with norn task ref, such as a merge request that it opened, removes it with
// unref and lists what it holds with refs. A plugin that receives an event from outside asks holdersOf which holders get it, by the links
// of the event, and hands each of them its input with deliver; the composition root gives it those two operations, so that it knows
// neither the records nor the kinds of holder.
//
// A link counts while its holder can do something with an event: a topic while its task is open, the topic takes input (see
// Topics.takesInput) and its chat lets only the owners @ the bot; a background ask while it is open and what it concludes reaches only such
// a chat (see askingTopic). It is checked whenever a link is matched, from the records of the topics, the tasks and the asks, so it never
// disagrees with them. The events that reach a link first are notices in the owner's direct chats, which are the owner's alone, so a group
// where every member may @ the bot gets none of them: its members could attach the owner's merge request to an agent there and read the
// notices in its thread. A link of a topic whose task ended stays and counts again once the task opens again; one of a background ask goes
// once the ask ended, as the next match or count finds (see liveHolders), and one of a topic goes once the record of the topic does (see
// TaskRefs.forgetTopic). The resident agent holds none, as its task never ends (see Topics.register), and nor do the runs of automation
// tasks and through the interface, whose agents close when the run ends.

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
// which get the same events.
export type RefAnswer = RefsAnswer & { url: string; shared: number };
// What unref answers besides: how many links went.
export type UnrefAnswer = RefsAnswer & { removed: number };
// A holder that the links of an event find, as holdersOf answers: who holds the link (kept as it is, for deliver), and the link that it
// holds that matched, with its label.
export type RefMatch = { holder: string; url: string; label?: string };

// What becomes of the links of a holder now: they count; they do not, and stay; or the holder is gone, and they go.
type Standing = 'live' | 'idle' | 'gone';
// The topic or the background ask whose task the agent of a command works on.
type Place = { topic: Topic } | { ask: Ask };

const runRefusal =
  '自动化任务的独立运行里的 Agent 不能挂链接：这次运行结束时 Agent 就关掉了，挂上也收不到事件。要跟进一个外部对象，先用 norn task bind 绑定一个话题，再在话题里挂';
const apiRunRefusal = '接口运行里的 Agent 不能挂链接：这次运行结束时 Agent 就关掉了，挂上也收不到事件';
const noTaskRefusal =
  '这个 Agent 不属于任何进行中的飞书话题或后台会话：链接要挂在话题或后台会话的任务上。要跟进一个外部对象，先用 norn task bind 绑定一个话题';
const endedRefusal = '任务已经结束，挂上也收不到事件';
const askEndedRefusal = '这个后台会话已经结束，挂上也收不到事件';
const membersRefusal =
  '群里所有人都能 @ 机器人的群里的话题不能挂链接：交来的事件是所有者私聊里的通知，群里的人会在线程里看到';
const membersAskerRefusal = (who: string) =>
  `${who}在群里所有人都能 @ 机器人的群里，这个后台会话不能挂链接：交来的事件是所有者私聊里的通知，你的结论会让群里的人看到`;
const noAskerRefusal = '找不到这个后台会话的提请求的一方，交来的事件没有地方去，不能挂链接';

type Deps = {
  topics: Pick<Topics, 'topicOf' | 'find' | 'takesInput' | 'topicOfConsumer' | 'handOff' | 'withTask' | 'chats'>;
  topicTasks: Pick<TopicTasks, 'idFor'>;
  tasks: Pick<Tasks, 'get'>;
  asks: Pick<Asks, 'askOf' | 'find' | 'handOff'>;
  runs: Pick<Schedules, 'runOf'>;
  apiRuns: Pick<ApiRuns, 'holds'>;
  now?: () => number;
};

export class AgentRefs {
  #refs: TaskRefs;
  #deps: Deps;
  #now: () => number;

  // refs are the records of the links. topics, asks, runs and apiRuns say what the agent of a command works in, and topics and asks take
  // what is handed to a holder; topicTasks and tasks say whether the task of a topic is open.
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
    const attach = (task?: string) => this.#attach(place, url, link, label, task);
    if ('topic' in place) return this.#deps.topics.withTask(place.topic.id, async (task) => attach(task));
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
  // specifically, each holder once, with the link of its own that matched. A value of links that is not a whole link takes no part.
  holdersOf(links: readonly string[]): RefMatch[] {
    const live = this.#liveHolders();
    const matched = matchRefs(
      this.#refs.all().filter((ref) => live.has(ref.holder)),
      links,
    );
    const found = new Map<string, RefMatch>();
    for (const { holder, url, label } of matched)
      if (!found.has(holder)) found.set(holder, { holder, url, ...(label !== undefined && { label }) });
    return [...found.values()];
  }

  // Hands input to holder, as holdersOf found it, as what Bridge has for its agent: a topic gets it as what another session hands it, which
  // its thread says nothing of and which opens again a topic whose session closed for want of activity (see Topics.handOff); a background ask
  // as an input that names no consumer (see Asks.handOff). urls are the links of holder that the events in input matched, which keep when
  // they last got an event. Resolves to whether the holder took it: never once its links stopped counting, as when the task of a topic ended
  // since holdersOf found it, so that the caller hands the event elsewhere.
  async deliver(holder: string, urls: readonly string[], input: Input): Promise<boolean> {
    const place = holderOf(holder);
    if (!place || this.#standing(holder) !== 'live') return false;
    const taken =
      'topic' in place
        ? await this.#deps.topics.handOff({ external: topicConsumer(place.topic) }, input)
        : await this.#deps.asks.handOff(place.ask, input);
    if (taken) this.#refs.delivered(holder, keysOf(urls), this.#now());
    return taken;
  }

  // In the queue of the topic of place when it is one, with task, the id of its task: attaches url, whose link is link, with label to place,
  // unless it may not hold links now. Throws with what to tell the agent.
  #attach(place: Place, url: string, link: Link, label: string | undefined, task?: string): RefAnswer {
    const refusal = this.#refusal(place, task);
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

  // Why place may not hold a link now, in words for its agent; nothing when it may. task is the id of the task of a topic.
  #refusal(place: Place, task?: string): string | undefined {
    if ('topic' in place) {
      if (this.#deps.tasks.get(task!).state !== 'open') return endedRefusal;
      if (!this.#deps.topics.chats.ownersOnly(place.topic)) return membersRefusal;
      return undefined;
    }
    const { ask } = place;
    if (ask.state !== 'open') return askEndedRefusal;
    const asker = this.#askingTopic(ask);
    if (!asker) return noAskerRefusal;
    if (!this.#deps.topics.chats.ownersOnly(asker))
      return membersAskerRefusal(ask.delegation ? '交办这件事的话题' : '提请求的话题');
    return undefined;
  }

  // What becomes of the links of holder now (see the top of this file).
  #standing(holder: string): Standing {
    const place = holderOf(holder);
    if (!place) return 'gone';
    if ('topic' in place) {
      const t = this.#deps.topics.find(place.topic);
      return t && this.#topicCounts(t) ? 'live' : 'idle';
    }
    const ask = this.#deps.asks.find(place.ask);
    if (ask?.state !== 'open') return 'gone';
    const asker = this.#askingTopic(ask);
    return asker && this.#deps.topics.chats.ownersOnly(asker) ? 'live' : 'idle';
  }

  // Whether the links of topic t count: it takes input, its chat lets only the owners @ the bot, and its task is open.
  #topicCounts(t: Topic) {
    if (!this.#deps.topics.takesInput(t) || !this.#deps.topics.chats.ownersOnly(t)) return false;
    const task = this.#deps.topicTasks.idFor(t.id);
    return task !== undefined && this.#deps.tasks.get(task).state === 'open';
  }

  // The topic that what background ask ask concludes reaches in the end: who asked it, or who delegated it for a delegation, and when that is
  // another background ask, who asked that one, and so on. Nothing when the chain ends nowhere: an asker that is gone, or none.
  #askingTopic(ask: Ask, seen = new Set<string>()): Topic | undefined {
    const asker = ask.delegation?.delegator ?? ask.asker;
    if (!asker || seen.has(ask.id)) return undefined;
    if ('external' in asker) return this.#deps.topics.topicOfConsumer(asker);
    seen.add(ask.id);
    const outer = this.#deps.asks.find(asker.session);
    return outer && this.#askingTopic(outer, seen);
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
// or a password (see linkOf). Throws with what to tell the agent.
function heldLink(url: unknown) {
  if (url == null || url === '') throw Error('需要 url（要挂的链接，完整的 http 或 https 地址）');
  if (typeof url !== 'string') throw Error('url 要是一个链接');
  if (url.length > urlLimit) throw Error(`url 超过 ${urlLimit} 个字符，挂不上`);
  const link = linkOf(url);
  if (!link) throw Error('url 要是一个完整的 http 或 https 链接：前后和中间不能有空白，不能带用户名和密码');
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
