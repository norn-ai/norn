import type { CallerOf, Commands } from '../capabilities/commands.ts';
import type { Asks } from '../asks/asks.ts';
import type { Schedules } from '../schedules/schedules.ts';
import type { Topics } from '../topics/topics.ts';
import type { TopicViews } from '../topics/topic-views.ts';
import { upstreamBlock } from '../tasks/upstream.ts';
import type { Goal, GoalStore } from './store.ts';
import { answerOf, goalOf, idOf, line, linkOf, nameOf, todoOf } from './values.ts';

type Deps = {
  topics: Pick<
    Topics,
    'topicOf' | 'actingMember' | 'residentSessions' | 'chats' | 'topicOfConsumer' | 'replyFollowers' | 'find'
  >;
  asks: Pick<Asks, 'askOf' | 'originTopic' | 'find'>;
  runs: Pick<Schedules, 'inDirectChat'>;
  views: Pick<TopicViews, 'activity' | 'recentMessages'>;
};
const operations = [
  'show',
  'new',
  'head',
  'todo',
  'done',
  'link',
  'end',
  'list',
  'topics',
  'join',
  'leave',
  'merge',
  'rename',
] as const;
export type Operation = (typeof operations)[number];
type Body = Record<string, unknown>;
export type Result =
  | { goals: Goal[] }
  | {
      topics: {
        topicId: string;
        title: string;
        chatName: string;
        lastAt: number;
        goals: { id: string; name: string }[];
        messages: ReturnType<TopicViews['recentMessages']>;
      }[];
      nextOffset?: number;
    };
const restricted = ['list', 'topics', 'join', 'leave', 'merge', 'rename'];
function integer(v: unknown, max = Number.MAX_SAFE_INTEGER) {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0 || v > max) throw Error('时间或分页参数无效');
  return v;
}

export class AgentGoals {
  #store: GoalStore;
  #deps: Deps;
  constructor(store: GoalStore, deps: Deps) {
    this.#store = store;
    this.#deps = deps;
  }
  register(commands: Commands) {
    for (const op of operations)
      commands.register('goals', op, {
        needs: 'session',
        words: 'norn goal',
        run: (caller, body) => this.run(caller, op, body),
      });
  }

  #origin(caller: CallerOf<'agent'>) {
    const ask = this.#deps.asks.askOf(caller);
    return ask ? this.#deps.asks.originTopic(ask) : this.#deps.topics.topicOf(caller);
  }
  opened(caller: CallerOf<'agent'>, child: string) {
    const parent = this.#origin(caller);
    if (parent && caller.session)
      this.#store.inherit(
        { session: caller.session },
        parent.id,
        child,
        this.#deps.topics.residentSessions.holds(parent),
      );
  }
  endNote(topicId: string) {
    return this.#store
      .ids(topicId)
      .map((id) => {
        const g = this.#store.read(id);
        const left = g.todos.filter((t) => !t.done).map((t) => t.text);
        return (
          '这个话题属于任务「' +
          g.name +
          '」（' +
          id +
          '），' +
          (left.length ? '未完成：' + left.join('、') : '没有未完成的待办') +
          '。' +
          (g.state === 'open'
            ? '目标也达成并交付了就运行 norn goal end --id ' + id + ' --achieved --reason <结果>。'
            : '任务已经结束。')
        );
      })
      .join('\n');
  }

  async run(caller: CallerOf<'session'>, op: Operation, b: Body): Promise<Result> {
    const { topics, runs } = this.#deps;
    const store = this.#store;
    const topic = this.#origin(caller);
    const member = !!(topic && (await topics.actingMember(topic)));
    const organize =
      !member &&
      (runs.inDirectChat(caller) ||
        !!(
          topic &&
          topics.topicOf(caller) &&
          !upstreamBlock(this.#deps, { topic }, (t) => topics.chats.of(t)?.chatType === 'p2p')
        ));
    if (!organize && (!topic || restricted.includes(op)))
      throw Error('只有所有者单聊里的话题、常驻 Agent 和该单聊的自动化任务运行能整理任务');
    const actor = { session: caller.session };
    const local = topic ? store.ids(topic.id) : [];
    const show = (ids: string[]) => ({
      goals: ids.map((id) => {
        const g = store.read(id);
        g.topicIds = g.topicIds.filter((topicId) => topics.find(topicId));
        return g;
      }),
    });
    if (op === 'list') return show(store.list(b.all === true));
    if (op === 'topics') return this.#changed(b);
    if (op === 'new') {
      const id = store.create(
        actor,
        { name: nameOf(b.name), goal: goalOf(b.goal), head: b.head === undefined ? undefined : line(b.head, '现状') },
        topic?.id,
      );
      return show([id]);
    }
    if (op === 'show' && b.id === undefined) return show(local);
    if (b.id === undefined && (local.length !== 1 || restricted.includes(op))) {
      if (!local.length) throw Error('这个话题没有任务，请先用 norn goal new，整理时用 --id 指定任务');
      throw Error('用 --id 指定任务：' + local.map((id) => store.read(id).name + '（' + id + '）').join('、'));
    }
    const id = store.resolve(b.id === undefined ? local[0] : idOf(b.id));
    if (!organize && !local.includes(id)) throw Error('找不到任务');
    switch (op) {
      case 'head':
        store.edit(actor, id, { head: line(b.text, '现状') });
        break;
      case 'rename':
        store.edit(actor, id, { name: nameOf(b.name) });
        break;
      case 'link':
        store.link(actor, id, linkOf(b));
        break;
      case 'todo': {
        const who = line(b.who, '待办负责人', 40);
        if (!organize && b.topic !== undefined) throw Error('只有整理时可以指定提问的话题');
        const source = organize && b.topic !== undefined ? idOf(b.topic) : local.includes(id) ? topic?.id : undefined;
        if (source && (!topics.find(source) || !store.ids(source).includes(id)))
          throw Error('提问的话题不属于这个任务，请先用 join 加入');
        store.add(
          actor,
          id,
          todoOf(b, who === 'owner' || who === 'agent' ? { kind: who } : { kind: 'person', name: who }, source),
        );
        break;
      }
      case 'done':
        store.finish(actor, id, idOf(b.todo), answerOf(b.answer), member);
        break;
      case 'end':
        if (member) throw Error('替群成员做事时不能结束任务');
        if (b.outcome !== 'achieved' && b.outcome !== 'dropped') throw Error('请选择完成或放弃');
        store.state(actor, id, b.outcome === 'achieved' ? 'done' : 'dropped', line(b.reason, '原因', 500));
        break;
      case 'join': {
        const target = idOf(b.topic);
        if (!topics.find(target)) throw Error('话题不存在');
        store.join(actor, id, target);
        break;
      }
      case 'leave':
        store.move(actor, id, idOf(b.topic), null);
        break;
      case 'merge':
        store.merge(actor, id, idOf(b.into));
        break;
    }
    return show([id]);
  }
  #changed(b: Body): Result {
    const since = integer(b.since),
      offset = integer(b.offset ?? 0),
      limit = integer(b.limit ?? 20, 50);
    if (!limit) throw Error('每页至少 1 条');
    const rows = this.#deps.views
      .activity()
      .filter((r) => r.lastAt > since)
      .sort((a, b) => b.lastAt - a.lastAt || a.topic.id.localeCompare(b.topic.id));
    const topics = rows.slice(offset, offset + limit).map(({ topic, lastAt }) => ({
      topicId: topic.id,
      title: topic.title,
      lastAt,
      chatName: this.#deps.topics.chats.of(topic)?.name ?? '',
      goals: this.#store.ids(topic.id).map((id) => ({ id, name: this.#store.read(id).name })),
      messages: this.#deps.views.recentMessages(topic),
    }));
    return { topics, ...(offset + limit < rows.length && { nextOffset: offset + limit }) };
  }
}
