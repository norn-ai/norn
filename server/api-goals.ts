import { isRecord, oneOf } from '../store/core.ts';
import type { GoalStore, Todo, Who, SavedTodo } from '../goals/store.ts';
import { answerOf, goalOf, idOf, line, linkOf, nameOf, todoOf } from '../goals/values.ts';
import type { Asks } from '../asks/asks.ts';
import type { TopicViews } from '../topics/topic-views.ts';
import type { FeishuLinks } from '../topics/feishu-links.ts';
import type { ApiPending, PendingItem } from './api-pending.ts';

type Deps = {
  pending: Pick<ApiPending, 'list'>;
  views: Pick<TopicViews, 'places'>;
  links: Pick<FeishuLinks, 'cached'>;
  asks: Pick<Asks, 'find' | 'originTopic'>;
};
const owner = { owner: true } as const;
function pendingText(item: PendingItem) {
  switch (item.kind) {
    case 'draft':
      return '确认发送给「' + item.to.name + '」的消息：' + item.text;
    case 'question':
      return item.questions.map((q) => q.question).join('、');
    case 'permission':
      return '确认权限：' + item.toolName + (item.description ? ' ' + item.description : '');
    case 'blocked':
      return item.waitsOn ?? '到终端处理';
    case 'proposal':
      return '确认自动化任务：' + item.name;
  }
}
function listOf<T>(value: unknown, parse: (v: unknown) => T) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw Error('待办、话题和链接各自要用数组');
  return value.map(parse);
}
function expectedQuestion(v: unknown) {
  if (v === undefined) return;
  if (!isRecord(v) || typeof v.text !== 'string' || typeof v.topicId !== 'string')
    throw Error('expect 需要问题原文 text 和提问话题 ID topicId');
  return { text: v.text, topicId: v.topicId };
}
function importedTodo(v: unknown) {
  if (!isRecord(v) || !isRecord(v.who)) throw Error('请指定待办负责人');
  const kind = v.who.kind;
  if (!oneOf(['owner', 'agent', 'person'], kind)) throw Error('待办负责人无效');
  const who: Who = kind === 'person' ? { kind, name: line(v.who.name, '姓名', 40) } : { kind };
  const todo: SavedTodo = todoOf(v, who, v.topicId === undefined ? undefined : idOf(v.topicId));
  if (v.id !== undefined) todo.id = idOf(v.id);
  if (v.askedAt === undefined) return todo;
  if (typeof v.askedAt !== 'number' || !Number.isSafeInteger(v.askedAt) || v.askedAt < 0)
    throw Error('提问时间要用毫秒时间戳');
  return { ...todo, askedAt: v.askedAt };
}
export class ApiGoals {
  #db: GoalStore;
  #deps: Deps;
  constructor(db: GoalStore, deps: Deps) {
    this.#db = db;
    this.#deps = deps;
  }

  // Pending items have their own decision path. Join them to the topic on every read,
  // without persisting a copy or following a chat ask past its own topic.
  #pending(items: PendingItem[]) {
    const todos: Todo[] = [];
    for (const item of items) {
      let topicId: string | undefined;
      if (item.node.startsWith('topic:')) topicId = item.node.slice(6);
      if (item.node.startsWith('ask:')) {
        const ask = this.#deps.asks.find(item.node.slice(4));
        topicId = ask && this.#deps.asks.originTopic(ask)?.id;
      }
      if (topicId)
        todos.push({
          id: 'pending:' + item.id,
          pendingId: item.id,
          topicId,
          who: { kind: 'owner' },
          text: pendingText(item),
          askedAt: item.since ?? 0,
        });
    }
    return todos;
  }

  async list(ids?: string[]) {
    const { pending, views, links } = this.#deps;
    const { items, missing } = await pending.list();
    const todos = this.#pending(items);
    const goals = (ids ?? this.#db.list(true)).map((id) => this.#db.read(id, todos));
    const places = views.places(new Set(goals.flatMap((g) => g.topicIds)), links);
    return {
      ...(missing && { missing }),
      goals: goals.map(({ topicIds, leadTopicId, labels, ...goal }) => ({
        ...goal,
        places: topicIds.flatMap((topicId) => {
          const place = places.get(topicId);
          if (!place) return [];
          const label = labels[topicId];
          return [{ ...place, ...(label && { label }), ...(topicId === leadTopicId && { lead: true as const }) }];
        }),
      })),
    };
  }

  async change(op: string, b: Record<string, unknown>) {
    const db = this.#db;
    let id: string;
    if (op === 'save') {
      const head = b.head === undefined ? undefined : b.head === '' ? '' : line(b.head, '现状');
      const items = {
        topicIds: listOf(b.topicIds, idOf),
        links: listOf(b.links, linkOf),
        todos: listOf(b.todos, importedTodo),
      };
      if (b.goalId !== undefined) {
        if (b.key !== undefined) throw Error('修改已有任务用 goalId，导入用 key，只给一个');
        id = db.save({
          goalId: idOf(b.goalId),
          fields: {
            name: b.name === undefined ? undefined : nameOf(b.name),
            goal: b.goal === undefined ? undefined : goalOf(b.goal),
            head,
          },
          ...items,
        });
      } else {
        id = db.save({
          key: line(b.key, '导入键'),
          fields: { name: nameOf(b.name), goal: goalOf(b.goal), head },
          ...items,
        });
      }
    } else {
      id = idOf(b.goalId);
      switch (op) {
        case 'todos/done':
          db.finish(owner, id, idOf(b.todoId), answerOf(b.answer), {
            member: false,
            expect: expectedQuestion(b.expect),
          });
          break;
        case 'state':
          if (!oneOf(['open', 'done', 'dropped'], b.state)) throw Error('任务状态无效');
          db.state(owner, id, b.state);
          break;
        case 'move':
          db.move(owner, id, idOf(b.topicId), b.into === null ? null : idOf(b.into));
          break;
        case 'merge':
          db.merge(owner, id, idOf(b.into));
          break;
        default:
          throw Error('操作无效');
      }
    }
    return (await this.list([id])).goals[0];
  }
}
