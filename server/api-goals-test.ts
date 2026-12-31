import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { bridgeServer, freePort, removeDir, route, askFixture, topicViewsOf, wholeReads } from '../testing/fixtures.ts';
import { GoalStore } from '../goals/store.ts';
import { FeishuLinks } from '../topics/feishu-links.ts';
import { ApiGoals } from './api-goals.ts';
import type { PendingItem } from './api-pending.ts';

const input = {
  key: 'first',
  name: '发布',
  goal: '交付',
  head: '待评审',
  topicIds: ['t'],
  todos: [
    { who: { kind: 'agent' }, text: '验收后合并' },
    { who: { kind: 'person', name: '评审人' }, text: '验收' },
    { who: { kind: 'owner' }, text: '继续吗', options: ['继续', '暂停'], topicId: 't', askedAt: 100 },
  ],
  links: [{ title: '文档', url: 'https://example.org' }],
};
test('goals HTTP requires bearer for every operation, keyed imports, retries, undo, moves and merge aliases', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'goals-'));
  t.after(() => removeDir(dir));
  const port = await freePort();
  const origin = 'http://127.0.0.1:' + port;
  writeFileSync(
    join(dir, 'state.json'),
    JSON.stringify({
      bindings: [route],
      apps: [{ id: 'a', appId: 'cli_bot', enabled: false, allowedUsers: ['ou_owner'] }],
      topics: [
        {
          id: 't',
          bindingId: 'b',
          appId: 'a',
          chatId: 'oc_1',
          title: '发布',
          rootId: 'om_1',
          state: 'closed',
          error: '',
          messageIds: [],
          reactions: [],
          cards: [],
          createdAt: 1,
          endedAt: Date.now(),
          swept: true,
        },
      ],
    }),
  );
  const server = await bridgeServer(dir, port, { BRIDGE_URL: '' });
  t.after(() => server.stop());
  const key = readFileSync(join(dir, 'access-key'), 'utf8').trim();
  const login = await fetch(origin + '/api/login', {
    method: 'POST',
    headers: { origin },
    body: JSON.stringify({ key }),
  });
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  const call = async (
    path = '',
    body?: object,
    headers: Record<string, string> = { authorization: 'Bearer ' + key },
  ) => {
    const r = await fetch(origin + '/api/goals' + path, {
      headers,
      method: body ? 'POST' : 'GET',
      body: body && JSON.stringify(body),
    });
    return { status: r.status, data: (await r.json()) as any };
  };
  for (const path of ['', '/save', '/todos/done', '/state', '/move', '/merge']) {
    for (const h of [{ cookie, origin }, { authorization: 'Bearer bad' }, {}] as Record<string, string>[])
      assert.equal((await call(path, path ? {} : undefined, h)).status, 401);
  }
  const store = new GoalStore(join(dir, 'tasks.db'));
  const repeat = async (path: string, body: object) => {
    const n = store.history().length;
    const result = await call(path, body);
    assert.equal(result.status, 200, JSON.stringify(result.data));
    assert.deepEqual(await call(path, body), result);
    assert.equal(store.history().length, n + 1);
    assert.deepEqual(store.history().at(-1)?.actor, { owner: true });
    return result.data;
  };
  assert.deepEqual((await call()).data, { goals: [] });
  const first = await repeat('/save', input);
  assert.equal(first.group, 'waiting_owner');
  assert.equal(first.since, 100);
  assert.equal(first.places[0].chatId, 'oc_1');
  assert.equal(first.places[0].lastMessage, undefined);
  assert.deepEqual(first.links, input.links);
  assert.deepEqual(first.todos[0].options, ['继续', '暂停']);
  const goalId = first.id;
  assert.equal(first.places[0].label, undefined);
  store.label({ owner: true }, goalId, 't', '主要开发');
  const named = (await call()).data.goals[0];
  assert.equal(named.places[0].label, '主要开发');
  assert.equal(named.labels, undefined);
  assert.equal(named.updatedAt, first.updatedAt);
  const done = await repeat('/todos/done', { goalId, todoId: first.todos[0].id, answer: '继续' });
  assert.equal(done.group, 'waiting_other');
  assert.equal(done.todos.at(-1).done.answer, '继续');
  const decided = { by: 'resident' as const, convention: '可以直接继续' };
  store.add({ session: 's' }, goalId, { who: { kind: 'owner' }, text: '验收吗' });
  const accept = store.read(goalId).todos.find((todo) => todo.text === '验收吗')!.id;
  store.finish({ session: 's' }, goalId, accept, '验收', { member: false, decided });
  const doneOf = (goal: any) => goal.todos.find((todo: any) => todo.id === accept).done;
  assert.deepEqual(doneOf((await call()).data.goals[0]).decided, decided);
  const overturned = doneOf(await repeat('/todos/done', { goalId, todoId: accept, answer: '再等等' }));
  assert.deepEqual([overturned.answer, overturned.decided], ['再等等', undefined]);
  const changed = await repeat('/save', { ...input, head: '已确认' });
  assert.equal(changed.id, goalId);
  assert.equal(changed.todos.length, 4);
  assert.ok(changed.todos.at(-1).done);
  assert.equal(changed.head, '已确认');
  assert.equal((await repeat('/state', { goalId, state: 'done' })).group, 'done');
  assert.equal((await repeat('/state', { goalId, state: 'open' })).group, 'waiting_other');
  const other = await repeat('/save', { key: 'second', name: '验收', goal: '交付' });
  await repeat('/move', { goalId, topicId: 't', into: other.id });
  assert.deepEqual(store.ids('t'), [other.id]);
  await repeat('/move', { goalId: other.id, topicId: 't', into: null });
  assert.deepEqual(store.ids('t'), []);
  await repeat('/save', input);
  assert.deepEqual(store.ids('t'), [goalId]);
  const edited = await repeat('/save', {
    goalId,
    head: '待验收',
    todos: [{ id: first.todos[1].id, who: { kind: 'agent' }, text: '验收后发布' }],
  });
  assert.equal(edited.todos[0].text, '验收后发布');
  assert.equal(edited.todos.length, 4);
  assert.equal(edited.head, '待验收');
  const before = store.history().length;
  assert.equal(
    (
      await call('/save', {
        goalId,
        head: '不能生效',
        todos: [{ id: 'missing', who: { kind: 'owner' }, text: '核对' }],
      })
    ).status,
    400,
  );
  assert.equal(store.history().length, before);
  assert.equal(store.read(goalId).head, '待验收');
  const merged = await repeat('/merge', { goalId, into: other.id });
  assert.equal(merged.id, other.id);
  assert.equal((await repeat('/state', { goalId, state: 'dropped' })).id, other.id);
  assert.equal((await call()).data.goals.length, 1);
  for (const body of [
    { ...input, key: '' },
    { ...input, todos: [{ who: { kind: 'person', name: '未定' }, text: '检查' }] },
    { ...input, links: [{ url: 'file:///test', title: '资料' }] },
  ])
    assert.equal((await call('/save', body)).status, 400);
  assert.equal((await call('/state', { goalId, state: 'achieved' })).status, 400);
  assert.equal((await call('/move', { goalId, topicId: 't' })).status, 400);
  assert.equal((await call('/todos/done', { goalId, todoId: 'missing' })).status, 400);

  for (const field of ['text', 'topicId']) {
    await t.test('todos/done rejects a changed ' + field + ' and preserves retries through a merge', async () => {
      const initial = await repeat('/save', { ...input, key: field, topicIds: ['t', 'other'] });
      const { id: todoId, text, topicId, who } = initial.todos[0];
      const goalId = initial.id;
      const expect = { text, topicId };
      const updated = { ...expect, [field]: field === 'text' ? '现在发布吗' : 'other' };
      await repeat('/save', { goalId, todos: [{ id: todoId, who, ...updated }] });
      await repeat('/merge', { goalId, into: other.id });
      const body = { goalId, todoId, answer: '继续' };
      const before = store.history().length;
      for (const stale of [expect, { ...updated, text: updated.text + ' ' }]) {
        const conflict = await call('/todos/done', { ...body, expect: stale });
        assert.equal(conflict.status, 409);
        assert.ok(conflict.data.error);
      }
      for (const invalid of [null, { text }, { topicId }, { text, topicId: 1 }])
        assert.equal((await call('/todos/done', { ...body, expect: invalid })).status, 400);
      assert.equal(store.history().length, before);
      assert.equal(store.read(goalId).todos.find((x) => x.id === todoId)?.done, undefined);
      const result = await repeat('/todos/done', { ...body, expect: updated });
      assert.equal(result.id, other.id);
      const retried = await call('/todos/done', { ...body, expect, answer: '暂停' });
      assert.equal(retried.status, 200);
      assert.deepEqual(retried.data, result);
      assert.equal(store.history().length, before + 1);
    });
  }
});

test('polling uses cached locations, batch message previews and ephemeral pending todos including background requests', async (t) => {
  const f = await askFixture();
  f.store.data.apps.push(f.deps.app(f.t.appId));
  t.after(() => f.close());
  const db = new GoalStore(':memory:');
  let calls = 0;
  const links = new FeishuLinks(f.store.topics, {
    getMessage: async () => {
      calls++;
      return { message_position: '23', thread_id: 'omt_1', create_time: '45' };
    },
  });
  const id = db.create({ session: 's' }, input, f.t.id);
  const ask = await f.ask({ chat: undefined });
  await f.settle();
  const common = { title: '发布', machine: 'test', agent: 'test', root: 'topic:' + f.t.id };
  let items = [
    {
      ...common,
      node: 'topic:' + f.t.id,
      id: 'p',
      since: 2,
      kind: 'permission',
      toolName: 'read',
      preview: '',
      decisions: ['allow'],
    },
    {
      ...common,
      node: 'ask:' + ask.topicId,
      id: 'q',
      since: 1,
      kind: 'question',
      questions: [{ question: '确认吗', options: [], multiple: false }],
    },
  ] as PendingItem[];
  const api = new ApiGoals(db, {
    views: topicViewsOf(f),
    links,
    asks: f.asks,
    pending: { list: async () => ({ items, missing: ['permission', 'question'] }) },
  });
  const reads = wholeReads(f.tasks);
  f.tasks.lastInput = () => {
    throw Error('per-topic lookup');
  };
  f.tasks.journalBack = () => {
    throw Error('per-topic scan');
  };
  const read = async () => (await api.list()).goals[0];
  db.assign({ session: 'leader', topicId: f.t.id }, id, f.t.id);
  const first = await read();
  assert.equal(first.places[0].lead, true);
  assert.ok(!('leadTopicId' in first));
  assert.deepEqual((await api.list()).missing, ['permission', 'question']);
  assert.equal(first.id, id);
  assert.equal(first.group, 'waiting_owner');
  assert.equal(first.since, 1);
  assert.deepEqual(
    first.todos.map((x) => x.pendingId),
    ['q', 'p'],
  );
  assert.equal(db.read(id).todos.length, 0);
  assert.equal(first.places[0].rootPosition, undefined);
  assert.equal(first.places[0].lastMessage?.text, 'one');
  assert.equal(first.places[0].requiresMention, false);
  assert.equal(calls, 0);
  await links.place(f.store.data.apps[0], f.t);
  f.tasks.addOutput(f.store.links.idFor(f.t.id)!, { text: '已提交' });
  items = [];
  const next = await read();
  assert.equal(next.group, 'in_progress');
  const place = next.places[0];
  assert.deepEqual([place.threadId, place.rootPosition, place.rootAt], ['omt_1', 23, 45]);
  assert.equal(place.lastMessage?.text, '已提交');
  assert.equal(calls, 1);
  assert.deepEqual(reads, []);
  f.t.going = true;
  assert.deepEqual((await read()).places, []);
});

test('only goals ended in the last seven days and all open goals appear', () => {
  let now = 0;
  const db = new GoalStore(':memory:', () => now);
  const owner = { owner: true } as const;
  const a = db.create(owner, input, 'a'),
    b = db.create(owner, input, 'b');
  db.state(owner, a, 'done');
  now = 7 * 86400000;
  assert.equal(db.list(true).length, 2);
  now++;
  db.edit(owner, a, { head: '补充' });
  assert.deepEqual(db.list(true), [b]);
});
