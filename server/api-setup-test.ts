import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from './storage.ts';
import { ApiSetup } from './api-setup.ts';
import { ScheduleEvents } from '../schedules/events.ts';
import type { Binding } from '../feishu/contracts.ts';
import {
  allowed,
  type Answer,
  assert,
  at,
  bridgeServer,
  freePort,
  type Json,
  route,
  routeConfig,
  routeProject,
  scheduleFixture,
  removeDir,
} from '../testing/fixtures.ts';
// The setup that the owner's scripts do through POST /api/bindings/add and POST /api/schedules/add (see ApiSetup) over a schedule fixture
// (see scheduleFixture): its app a, project p and configuration c, and its binding b of chat oc_1. Besides them there is project p2 and
// configuration c-open, which is open to members. f.names[chat id] is the name of a chat in Feishu, and reading a chat without a name fails,
// like reading a chat that the bot is not in; f.read records the chats whose name is read. f.events takes the events of the event schedules,
// which no task holds a link of.
function setupFixture() {
  const f = scheduleFixture(),
    names: Record<string, string> = { oc_new: '告警群' },
    read: string[] = [];
  f.store.data.apps = [{ ...allowed, appId: 'cli_a' }];
  f.store.data.projects.push({
    id: 'p2',
    name: 'portal',
    description: '',
    repos: [],
    skills: [],
    workMode: 'shared',
  });
  f.store.data.agentConfigs.push({ ...routeConfig, id: 'c-open', name: 'open', openToMembers: true });
  f.store.save();
  const events = new ScheduleEvents(f.store.scheduleSecrets, {
    schedules: f.schedules,
    holders: { holdersOf: () => [], deliver: async () => false },
    topics: f.topics,
    now: () => f.clock.now,
  });
  const setup = new ApiSetup(f.store.feishu, {
    schedules: f.schedules,
    events,
    chatName: async (_a, chatId) => {
      read.push(chatId);
      await null;
      if (!Object.hasOwn(names, chatId)) throw Error('飞书接口错误 232011：Operator can NOT be out of the chat.');
      return names[chatId];
    },
  });
  return Object.assign(f, { setup, names, read, events });
}
const setupLogs = (f: { store: Store }) =>
  f.store.data.logs.filter((l) => l.kind === '会话绑定').map((l) => [l.level, l.message]);
test('a binding is added for a group without posting anything: the group is named as in Feishu, a request without options gets the defaults of a binding made from the card, and the request may fix the project, a configuration, the access and the mention', async () => {
  const f = setupFixture();
  try {
    assert.deepEqual(await f.setup.answerBinding({ chatId: 'oc_new', projectId: 'p2' }), {
      status: 200,
      body: { bindingId: f.store.data.bindings[1].id, name: '告警群' },
    });
    assert.deepEqual(f.store.data.bindings[1], {
      id: f.store.data.bindings[1].id,
      name: '告警群',
      appId: 'a',
      chatId: 'oc_new',
      chatType: 'group',
      requireMention: true,
      enabled: true,
      defaultProjectId: 'p2',
    });
    f.names.oc_two = '用户反馈群';
    const two = await f.setup.answerBinding({
      appId: 'cli_a',
      chatId: 'oc_two',
      projectId: 'p',
      agentConfigId: 'c-open',
      access: 'members',
      requireMention: false,
    });
    assert.equal(two.status, 200);
    assert.deepEqual(f.store.data.bindings[2], {
      id: two.body.bindingId,
      name: '用户反馈群',
      appId: 'a',
      chatId: 'oc_two',
      chatType: 'group',
      requireMention: false,
      enabled: true,
      access: 'members',
      defaultProjectId: 'p',
      agentConfigId: 'c-open',
    });
    assert.deepEqual(f.read, ['oc_new', 'oc_two']);
    assert.deepEqual(new Store(f.dir).data.bindings, f.store.data.bindings);
  } finally {
    f.close();
  }
});
test("a binding added without access takes who may @ the bot from the app's setting for new groups, an access that the request gives wins, and the checks of a fixed configuration go by the result", async () => {
  const f = setupFixture();
  try {
    f.store.data.apps[0].unboundGroups = { access: 'members' };
    const refused = await f.setup.answerBinding({ chatId: 'oc_new', projectId: 'p', agentConfigId: 'c' });
    assert.deepEqual([refused.status, refused.body.code, f.read], [400, 'invalid_request', []]);
    assert.equal((await f.setup.answerBinding({ chatId: 'oc_new', projectId: 'p' })).status, 200);
    assert.equal(f.store.data.bindings[1].access, 'members');
    f.names.oc_two = '用户反馈群';
    const two = await f.setup.answerBinding({ chatId: 'oc_two', projectId: 'p', access: 'owner', agentConfigId: 'c' });
    assert.equal(two.status, 200);
    assert.equal('access' in f.store.data.bindings[2], false);
  } finally {
    f.close();
  }
});
test("a binding that the app's setting for new groups no longer allows once the name is read is refused as invalid_request, and nothing is added", async () => {
  const f = setupFixture();
  try {
    f.setup.chatName = async () => {
      f.store.data.apps[0].unboundGroups = { access: 'members' };
      return '告警群';
    };
    const r = await f.setup.answerBinding({ chatId: 'oc_new', projectId: 'p', agentConfigId: 'c' });
    assert.deepEqual([r.status, r.body.code], [400, 'invalid_request']);
    assert.match(r.body.error, /只能固定对群成员开放的 Agent 配置/);
    assert.equal(f.store.data.bindings.length, 1);
  } finally {
    f.close();
  }
});
test("a binding for a group whose name cannot be read is still added, called 群聊 as the card's binding is, with a log line that says so", async () => {
  const f = setupFixture();
  try {
    const r = await f.setup.answerBinding({ chatId: 'oc_unread', projectId: 'p' });
    assert.deepEqual([r.status, r.body.name, f.store.data.bindings[1].name], [200, '群聊', '群聊']);
    assert.deepEqual(setupLogs(f), [
      ['error', 'bot：未能读取群名称，飞书接口错误 232011：Operator can NOT be out of the chat.'],
      ['info', '群聊 → work'],
    ]);
  } finally {
    f.close();
  }
});
test('a binding that is refused leaves nothing behind and does not read the name: 400 invalid_request for a chat or option that is wrong, 404 unknown_project, 409 binding_exists with the id of the binding that the chat has', async () => {
  const f = setupFixture();
  try {
    const refuse = async (request: Record<string, unknown>, status: number, code: string, error: string) => {
      const r = await f.setup.answerBinding(request);
      assert.deepEqual([r.status, r.body.code], [status, code], JSON.stringify(request));
      assert.match(r.body.error, new RegExp(error));
    };
    await refuse({ projectId: 'p' }, 400, 'invalid_request', 'chatId 应为聊天的 open chat id');
    await refuse({ chatId: 'oc_new', projectId: 'p', appId: 'gone' }, 400, 'invalid_request', '应用不存在：gone');
    await refuse({ chatId: 'oc_new' }, 404, 'unknown_project', '项目不存在');
    await refuse({ chatId: 'oc_new', projectId: 'gone' }, 404, 'unknown_project', '项目不存在');
    await refuse({ chatId: 'oc_new', projectId: 'p', access: 'all' }, 400, 'invalid_request', '字段无效：access');
    await refuse({ chatId: 'oc_new', projectId: 'p', requireMention: 'no' }, 400, 'invalid_request', 'requireMention');
    await refuse(
      { chatId: 'oc_new', projectId: 'p', agentConfigId: 'gone' },
      400,
      'invalid_request',
      'Agent 配置不存在',
    );
    await refuse(
      { chatId: 'oc_new', projectId: 'p', access: 'members', agentConfigId: 'c' },
      400,
      'invalid_request',
      '只能固定对群成员开放的 Agent 配置',
    );
    assert.deepEqual([f.store.data.bindings.length, f.read], [1, []]);
    assert.deepEqual(await f.setup.answerBinding({ chatId: 'oc_1', projectId: 'p2' }), {
      status: 409,
      body: { error: '该聊天已有会话绑定，请改用 /api/bindings/save', code: 'binding_exists', bindingId: 'b' },
    });
    assert.deepEqual(
      f.store.data.bindings.map((b) => b.defaultProjectId),
      ['p'],
    );
  } finally {
    f.close();
  }
});
test('two requests for the same new chat at once add one binding and refuse the other as binding_exists', async () => {
  const f = setupFixture();
  try {
    const answers = await Promise.all([
      f.setup.answerBinding({ chatId: 'oc_new', projectId: 'p' }),
      f.setup.answerBinding({ chatId: 'oc_new', projectId: 'p' }),
    ]);
    assert.deepEqual(
      answers.map((a) => a.status),
      [200, 409],
    );
    assert.equal(f.store.data.bindings.length, 2);
  } finally {
    f.close();
  }
});
test('a schedule is added on a binding and is active at once, as the confirm card path stores it except that it is made by the API, and nothing is posted or opened', async () => {
  const f = setupFixture();
  try {
    f.at('2026-11-06T10:00:00+08:00');
    const r = await f.setup.answerSchedule({
      bindingId: 'b',
      mode: 'run',
      cron: ' 0  * * * * ',
      timeZone: 'asia/shanghai',
      task: ' 巡检告警\n',
      name: ' 告警巡检 ',
    });
    const [s] = f.store.data.schedules;
    assert.deepEqual(r, { status: 200, body: { scheduleId: s.id } });
    assert.deepEqual(s, {
      id: s.id,
      bindingId: 'b',
      mode: 'run',
      name: '告警巡检',
      cron: '0 * * * *',
      timeZone: 'Asia/Shanghai',
      task: '巡检告警',
      paused: false,
      createdBy: { api: true },
      createdAt: at('2026-11-06T10:00:00+08:00'),
      handledUntil: at('2026-11-06T10:00:00+08:00'),
      count: 0,
      runs: [],
    });
    const [listed] = f.schedules.list('b');
    assert.deepEqual([listed.id, listed.next], [s.id, at('2026-11-06T11:00:00+08:00')]);
    assert.deepEqual([f.posted, f.store.data.topics], [[], []]);
    assert.deepEqual(new Store(f.dir).data.schedules, [s]);
  } finally {
    f.close();
  }
});
// What POST /api/schedules/add and POST /api/schedules/secret answer for an event schedule.
type Issued = { scheduleId?: string; url: string; secret: string };
// Posts an event to the address of event schedule id with secret, as the entry layer passes the request on: its head first, and its body
// only once the head passed.
function postEvent(f: ReturnType<typeof setupFixture>, id: string, secret: string) {
  const head = f.events.authorize(id, 'Bearer ' + secret);
  return 'answer' in head ? head.answer : f.events.receive(head.schedule, Buffer.from('{"id":"evt-1"}'));
}

test('an event schedule is added through the API on a group binding too, active at once, and the answer holds its address and its secret, which posts events at once and which the record does not keep', async () => {
  const f = setupFixture();
  try {
    const r = await f.setup.answerSchedule({
      bindingId: 'b',
      trigger: 'event',
      name: 'CI 通知',
      mode: 'none',
      idField: 'message.id',
      cooldown: 5,
    });
    const [s] = f.store.data.schedules;
    const issued = r.body as Issued;
    assert.deepEqual(r, { status: 200, body: { scheduleId: s.id, url: '/hooks/' + s.id, secret: issued.secret } });
    assert.match(issued.secret, /^[0-9a-f]{64}$/);
    assert.deepEqual(
      [s.trigger, s.mode, s.name, s.idField, s.cooldown, s.createdBy],
      ['event', 'none', 'CI 通知', 'message.id', 5, { api: true }],
    );
    assert.equal((await postEvent(f, s.id, issued.secret)).status, 202);
    assert.ok(!JSON.stringify(new Store(f.dir).data.schedules).includes(issued.secret));
  } finally {
    f.close();
  }
});

test('an event schedule is given a new secret through the API, which stops the old one at once; an id that is missing, unknown or of a schedule of another trigger is refused', async () => {
  const f = setupFixture();
  try {
    const first = (await f.setup.answerSchedule({ bindingId: 'b', trigger: 'event', name: 'CI 通知', mode: 'none' }))
      .body as Issued;
    const id = first.scheduleId!;
    const renewed = await f.setup.answerSecret({ id });
    const issued = renewed.body as Issued;
    assert.deepEqual(renewed, { status: 200, body: { url: '/hooks/' + id, secret: issued.secret } });
    assert.notEqual(issued.secret, first.secret);
    assert.equal((await postEvent(f, id, first.secret)).status, 401);
    assert.equal((await postEvent(f, id, issued.secret)).status, 202);

    const cron = f.schedules.add({ bindingId: 'b', mode: 'run', cron: '0 * * * *', timeZone: 'UTC', task: '巡检' });
    assert.deepEqual(await f.setup.answerSecret({}), {
      status: 400,
      body: { error: 'id 应为自动化任务的 ID', code: 'invalid_request' },
    });
    assert.deepEqual(await f.setup.answerSecret({ id: 'nothing' }), {
      status: 404,
      body: { error: '自动化任务不存在', code: 'unknown_schedule' },
    });
    assert.deepEqual(await f.setup.answerSecret({ id: cron.id }), {
      status: 400,
      body: { error: '这个自动化任务不是收到外部事件时触发的，没有接收地址和密钥', code: 'invalid_request' },
    });
  } finally {
    f.close();
  }
});

test('a schedule of mode into needs a topic of the binding that takes messages, running or able to start again, as the confirm card path requires', async () => {
  const f = setupFixture();
  try {
    await f.send({ messageId: 'om_1', content: 'one' });
    const [t] = f.store.data.topics,
      fields = { bindingId: 'b', mode: 'into', cron: '0 18 * * *', timeZone: 'UTC', task: '看一下' };
    const refused = async (extra: object, error: string) =>
      assert.deepEqual(await f.setup.answerSchedule({ ...fields, ...extra }), {
        status: 400,
        body: { error, code: 'invalid_request' },
      });
    await refused({}, '话题不存在');
    await refused({ topicId: 'gone' }, '话题不存在');
    // A topic that ended and that Bridge cannot start again, as one of before the projects.
    t.state = 'closed';
    delete t.routed;
    await refused({ topicId: t.id }, '该话题当前没有运行中的 Agent 会话，不能添加发进这个话题的定时任务');
    t.state = 'open';
    const ok = await f.setup.answerSchedule({ ...fields, topicId: t.id });
    assert.equal(ok.status, 200);
    assert.deepEqual(
      f.store.data.schedules.map((s) => [s.mode, s.topicId, s.createdBy]),
      [['into', t.id, { api: true }]],
    );
  } finally {
    f.close();
  }
});
test('a schedule that is refused is not stored: the mode, cron expression, time zone, task and name are checked as norn schedule add checks them, and a binding that is unknown or off is 404 unknown_binding or 409 binding_disabled', async () => {
  const f = setupFixture();
  try {
    const good = { bindingId: 'b', mode: 'run', cron: '0 9 * * *', timeZone: 'UTC', task: '巡检' };
    const refuse = async (fields: object, status: number, code: string, error: string) => {
      const r = await f.setup.answerSchedule({ ...good, ...fields });
      assert.deepEqual([r.status, r.body.code], [status, code], JSON.stringify(fields));
      assert.match(r.body.error, new RegExp(error));
    };
    await refuse({ bindingId: 'gone' }, 404, 'unknown_binding', '会话绑定不存在');
    await refuse({ bindingId: undefined }, 404, 'unknown_binding', '会话绑定不存在');
    await refuse({ mode: 'loop' }, 400, 'invalid_request', '模式无效');
    await refuse({ mode: undefined }, 400, 'invalid_request', '模式无效');
    await refuse({ cron: '61 * * * *' }, 400, 'invalid_request', '.');
    await refuse({ cron: 7 }, 400, 'invalid_request', '.');
    await refuse({ timeZone: 'Mars/Base' }, 400, 'invalid_request', '时区无效：Mars/Base');
    await refuse({ timeZone: undefined }, 400, 'invalid_request', '时区无效');
    await refuse({ task: '  ' }, 400, 'invalid_request', '任务文字为空或超过 16000 字');
    await refuse({ task: 'x'.repeat(16001) }, 400, 'invalid_request', '任务文字为空或超过 16000 字');
    await refuse({ cron: '0 0 30 2 *' }, 400, 'invalid_request', '这个时间表达式不会再运行');
    await refuse({ name: ' ' }, 400, 'invalid_request', '名称不能为空');
    await refuse({ name: '长'.repeat(21) }, 400, 'invalid_request', '名称最多 20 个字');
    f.store.data.bindings[0].enabled = false;
    await refuse({}, 409, 'binding_disabled', '会话绑定已停用');
    assert.deepEqual(f.store.data.schedules, []);
  } finally {
    f.close();
  }
});
test('a schedule made through the API is the same record as one that the confirm card makes, except for who made it', async () => {
  const f = setupFixture();
  try {
    const fields = { mode: 'run', cron: '30 9 * * 1-5', timeZone: 'Asia/Shanghai', task: '总结昨天的提交' };
    const viaCard = f.schedules.add({ bindingId: 'b', ...fields, createdBy: { topicId: 't', openId: 'ou_user' } });
    const r = await f.setup.answerSchedule({ bindingId: 'b', ...fields });
    const viaApi = f.store.data.schedules.find((s) => s.id === r.body.scheduleId)!;
    const { id, createdBy, ...card } = viaCard,
      { id: apiId, createdBy: apiBy, ...api } = viaApi;
    assert.deepEqual(api, card);
    assert.deepEqual([createdBy, apiBy], [{ topicId: 't', openId: 'ou_user' }, { api: true }]);
  } finally {
    f.close();
  }
});
test('POST /api/bindings/add and POST /api/schedules/add answer the access key only, not a console session, and over HTTP add a binding and a schedule that the state then shows', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-server-'))),
    state = path.join(dir, 'state'),
    port = await freePort(),
    origin = `http://127.0.0.1:${port}`;
  fs.mkdirSync(state);
  fs.writeFileSync(
    path.join(state, 'state.json'),
    JSON.stringify({
      machines: [{ id: 'm', name: 'machine-b', enabled: true }],
      apps: [{ id: 'a', name: 'bot', appId: 'cli_bot', allowedUsers: ['ou_owner'], enabled: false }],
      projects: [routeProject],
      agentConfigs: [routeConfig],
      bindings: [route],
    }),
  );
  const server = await bridgeServer(state, port, { BRIDGE_URL: '' });
  try {
    const key = fs.readFileSync(path.join(state, 'access-key'), 'utf8').trim(),
      bearer = { authorization: 'Bearer ' + key };
    const login = await fetch(`${origin}/api/login`, {
        method: 'POST',
        headers: { origin },
        body: JSON.stringify({ key }),
      }),
      session = { cookie: login.headers.get('set-cookie')!.split(';')[0], origin };
    const ask = async (p: string, headers: Record<string, string>, body: object): Promise<Answer> => {
      const r = await fetch(`${origin}/api/${p}`, { method: 'POST', headers, body: JSON.stringify(body) });
      return { status: r.status, body: await r.json() };
    };
    const binding = { chatId: 'oc_new', projectId: 'p' },
      schedule = { bindingId: 'b', mode: 'run', cron: '0 * * * *', timeZone: 'UTC', task: '巡检' };
    const refused = { status: 401, body: { error: '这个接口只接受访问密钥' } };
    assert.deepEqual(await ask('bindings/add', session, binding), refused);
    assert.deepEqual(await ask('schedules/add', session, schedule), refused);
    assert.deepEqual(await ask('bindings/add', { origin }, binding), { status: 401, body: { error: '请先登录' } });
    const added = await ask('bindings/add', bearer, binding);
    assert.deepEqual(added.body, { bindingId: added.body.bindingId, name: '群聊' });
    assert.equal(added.status, 200);
    assert.deepEqual(await ask('bindings/add', bearer, binding), {
      status: 409,
      body: {
        error: '该聊天已有会话绑定，请改用 /api/bindings/save',
        code: 'binding_exists',
        bindingId: added.body.bindingId,
      },
    });
    const scheduled = await ask('schedules/add', bearer, { ...schedule, bindingId: added.body.bindingId });
    assert.equal(scheduled.status, 200);
    const shown: Json = await (await fetch(`${origin}/api/state`, { headers: bearer })).json();
    assert.deepEqual(
      [shown.bindings.map((b: Binding) => b.chatId), shown.schedules.map((s: Json) => s.id)],
      [['oc_1', 'oc_new'], [scheduled.body.scheduleId]],
    );
  } finally {
    await server.stop();
    removeDir(dir);
  }
});
