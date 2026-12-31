import type { CallerOf, Commands } from '../capabilities/commands.ts';
import type { Asks } from '../asks/asks.ts';
import type { Schedules } from '../schedules/schedules.ts';
import type { Topic } from '../topics/contracts.ts';
import type { Topics } from '../topics/topics.ts';
import type { TopicViews } from '../topics/topic-views.ts';
import { ownerTurn, retryOwner, type Missing } from '../topics/owner-turn.ts';
import { privateOutput } from '../tasks/upstream.ts';
import type { Goal, GoalStore } from './store.ts';
import { line } from '../store/core.ts';
import { answerOf, conventionOf, goalOf, idOf, labelOf, linkOf, nameOf, todoOf } from './values.ts';

type Deps = {
  topics: Pick<
    Topics,
    | 'topicOf'
    | 'turnSender'
    | 'actingMember'
    | 'residentSessions'
    | 'chats'
    | 'topicOfConsumer'
    | 'replyFollowers'
    | 'find'
  >;
  asks: Pick<Asks, 'askOf' | 'originTopic' | 'find'>;
  runs: Pick<Schedules, 'inDirectChat'>;
  views: Pick<TopicViews, 'activity' | 'recentMessages'>;
};
const operations = [
  'show',
  'lead',
  'unlead',
  'new',
  'head',
  'todo',
  'done',
  'link',
  'end',
  'list',
  'topics',
  'join',
  'label',
  'leave',
  'merge',
  'rename',
] as const;
export type Operation = (typeof operations)[number];
type Body = Record<string, unknown>;
type Access = {
  actor: { session: string; topicId?: string };
  topicId?: string;
  member: boolean;
  pendingOwner: boolean;
  // Who runs the command itself: a background session acts for its originating topic, but decides on its own.
  decider: 'resident' | 'agent';
  organize: boolean;
  privateOutput: boolean;
  local: string[];
};
export type VisibleGoal = Omit<Goal, 'labels'> & {
  places: { topicId: string; title: string; label?: string; lead?: true }[];
  otherTodoCount?: number;
  privateTopicCount?: number;
};
export type Result =
  | { goals: VisibleGoal[]; note?: string }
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
// Why an agent may not make its topic lead a goal, or stop leading it (see ownerTurn).
const leadRefusals: Record<Missing, string> = {
  place: '请在所有者单聊的话题中指定或取消负责会话，回复还会转给群里的话题也不能指定',
  pending: retryOwner,
  owner: '请等所有者亲自在这个话题里提出要求，混有群成员消息或没有所有者消息时不能指定或取消负责会话',
};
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
        { session: caller.session, topicId: parent.id },
        parent.id,
        child,
        this.#deps.topics.residentSessions.holds(parent),
      );
  }
  #privateOutput(topic: Topic) {
    return privateOutput(this.#deps, { topic });
  }

  async #access(caller: CallerOf<'session'>, op: Operation): Promise<Access> {
    if (op === 'lead' || op === 'unlead') {
      const turn = await ownerTurn(this.#deps, caller);
      if ('missing' in turn) throw Error(leadRefusals[turn.missing]);
    }
    const topic = this.#origin(caller);
    const { topics } = this.#deps;
    const sender = topic && (await topics.turnSender(topic));
    const member = sender === 'member' || (sender !== 'owner' && Boolean(topic && (await topics.actingMember(topic))));
    const privateOutput = topic ? this.#privateOutput(topic) : this.#deps.runs.inDirectChat(caller);
    // Background sessions share their originating topic, but cannot organize other goals.
    const own = topics.topicOf(caller);
    const organize = privateOutput && !member && (!topic || Boolean(own));
    if (!organize && (!topic || restricted.includes(op)))
      throw Error('只有所有者单聊里的话题、常驻 Agent 和该单聊的自动化任务运行能整理任务');
    return {
      actor: { session: caller.session, topicId: topic?.id },
      topicId: topic?.id,
      member,
      pendingOwner: sender === 'pending',
      decider: own && topics.residentSessions.holds(own) ? 'resident' : 'agent',
      privateOutput,
      organize,
      local: topic ? this.#store.ids(topic.id) : [],
    };
  }

  #target({ local, organize }: Access, op: Operation, { id: requested, todo }: Body) {
    if (requested === undefined) {
      // The ID of a todo names its goal as well, so a topic of several goals needs no other to complete one.
      const held = op === 'done' && typeof todo === 'string' ? this.#store.goalOfTodo(todo) : undefined;
      if (held && (organize || local.includes(held))) return held;
      if (local.length === 1 && !restricted.includes(op)) return local[0];
      if (!local.length) throw Error('这个话题没有任务，请先用 norn goal new，整理时用 --id 指定任务');
      const choices = local.map((id) => this.#store.read(id).name + '（' + id + '）');
      throw Error('用 --id 指定任务：' + choices.join('、'));
    }
    const id = this.#store.resolve(idOf(requested));
    if (!organize && !local.includes(id)) throw Error('找不到任务');
    return id;
  }

  // Apply the audience restriction before returning JSON, including after mutations.
  #visible(id: string, access: Pick<Access, 'topicId' | 'privateOutput'>, unfinishedOnly = false): VisibleGoal {
    const { leadTopicId, labels, ...goal } = this.#store.read(id);
    const { topics } = this.#deps;
    let privateTopicCount = 0;
    const places: VisibleGoal['places'] = [];
    for (const topicId of goal.topicIds) {
      const topic = topics.find(topicId);
      if (!topic) continue;
      if (!access.privateOutput && topics.chats.of(topic)?.chatType === 'p2p') {
        privateTopicCount++;
        continue;
      }
      const lead = topicId === leadTopicId && topic.state !== 'closed';
      const label = labels[topicId];
      places.push({ topicId, title: topic.title, ...(label && { label }), ...(lead && { lead: true }) });
    }
    const topicIds = places.map((p) => p.topicId);
    const all = unfinishedOnly ? goal.todos.filter((t) => !t.done) : goal.todos;
    const todos = access.privateOutput ? all : all.filter((t) => t.topicId === access.topicId);
    const otherTodoCount = all.length - todos.length;
    return {
      ...goal,
      places,
      ...(places.some((p) => p.lead) && { leadTopicId }),
      topicIds,
      todos,
      ...(otherTodoCount > 0 && { otherTodoCount }),
      ...(privateTopicCount > 0 && { privateTopicCount }),
    };
  }

  endNote(topicId: string) {
    const topic = this.#deps.topics.find(topicId);
    if (!topic) return '';
    const access = { topicId, privateOutput: this.#privateOutput(topic) };
    return this.#store
      .ids(topicId)
      .map((id) => {
        const g = this.#visible(id, access, true);
        const left = g.todos.map((t) => t.text);
        if (g.otherTodoCount) left.push('另有 ' + g.otherTodoCount + ' 条待办在别的会话');
        const pending = left.length ? '未完成：' + left.join('、') : '没有未完成的待办';
        const action =
          g.state === 'open'
            ? '目标也达成并交付了就运行 norn goal end --id ' + id + ' --achieved --reason <结果>。'
            : '任务已经结束。';
        return '这个话题属于任务「' + g.name + '」（' + id + '），' + pending + '。' + action;
      })
      .join('\n');
  }

  async run(caller: CallerOf<'session'>, op: Operation, b: Body): Promise<Result> {
    const access = await this.#access(caller, op);
    if (op === 'topics') return this.#changed(b);
    const show = (ids: string[]) => ids.map((id) => this.#visible(id, access));
    if (op === 'list') return { goals: show(this.#store.list(b.all === true)) };
    if (op === 'new') return { goals: show([this.#create(access, b)]) };
    if (op === 'show' && b.id === undefined) return { goals: show(access.local) };
    const id = this.#target(access, op, b);
    const note = this.#apply(access, id, op, b);
    return { goals: show([id]), ...(note && { note }) };
  }

  #create({ actor, topicId }: Access, b: Body) {
    const head = b.head === undefined ? undefined : line(b.head, '现状');
    return this.#store.create(actor, { name: nameOf(b.name), goal: goalOf(b.goal), head }, topicId);
  }

  #todoSource(access: Access, id: string, requested: unknown) {
    if (requested === undefined) return access.local.includes(id) ? access.topicId : undefined;
    if (!access.organize) throw Error('只有整理时可以指定提问的话题');
    const topicId = idOf(requested);
    if (!this.#deps.topics.find(topicId) || !this.#store.ids(topicId).includes(id))
      throw Error('提问的话题不属于这个任务，请先用 join 加入');
    return topicId;
  }

  #addTodo(access: Access, id: string, b: Body) {
    const source = this.#todoSource(access, id, b.topic);
    const who = line(b.who, '待办负责人', 40);
    const todo = todoOf(b, who === 'owner' || who === 'agent' ? { kind: who } : { kind: 'person', name: who }, source);
    this.#store.add(access.actor, id, todo, access);
  }

  // Like head, a topic may name itself, but not while it works for a group member.
  // Like join, naming another topic is organizing.
  #label({ actor, topicId, member, pendingOwner, organize }: Access, id: string, b: Body) {
    if (member) throw Error(pendingOwner ? retryOwner : '替群成员做事时不能修改会话名称');
    if (b.topic !== undefined && !organize) throw Error('只有整理时可以指定话题');
    const target = b.topic === undefined ? topicId : idOf(b.topic);
    if (!target) throw Error('请用 --topic 指定话题');
    this.#store.label(actor, id, target, labelOf(b.text));
  }

  #end({ member, actor }: Access, id: string, b: Body) {
    if (member) throw Error('替群成员做事时不能结束任务');
    if (b.outcome !== 'achieved' && b.outcome !== 'dropped') throw Error('请选择完成或放弃');
    const state = b.outcome === 'achieved' ? 'done' : 'dropped';
    if (this.#store.state(actor, id, state, line(b.reason, '原因', 500)) === 'owner_decided')
      return '所有者已经结束了任务，保留所有者设定的结果。';
  }

  #apply(access: Access, id: string, op: Operation, b: Body): string | void {
    const { actor, member, privateOutput, topicId } = access;
    const store = this.#store;
    switch (op) {
      case 'lead':
        return store.assign(actor, id, topicId!);
      case 'unlead':
        return store.assign(actor, id, null);
      case 'head':
        return store.edit(actor, id, { head: line(b.text, '现状') });
      case 'rename':
        return store.edit(actor, id, { name: nameOf(b.name) });
      case 'link':
        return store.link(actor, id, linkOf(b));
      case 'todo':
        return this.#addTodo(access, id, b);
      case 'done':
        return store.finish(actor, id, idOf(b.todo), answerOf(b.answer), {
          member,
          pendingOwner: access.pendingOwner,
          visibleTopic: privateOutput ? undefined : topicId,
          ...(b.convention !== undefined && {
            decided: { by: access.decider, convention: conventionOf(b.convention) },
          }),
        });
      case 'end':
        if (access.pendingOwner) throw Error(retryOwner);
        return this.#end(access, id, b);
      case 'join': {
        const target = idOf(b.topic);
        if (!this.#deps.topics.find(target)) throw Error('话题不存在');
        return store.join(actor, id, target, b.label === undefined ? undefined : labelOf(b.label));
      }
      case 'label':
        return this.#label(access, id, b);
      case 'leave':
        return store.move(actor, id, idOf(b.topic), null);
      case 'merge':
        return store.merge(actor, id, idOf(b.into));
    }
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
