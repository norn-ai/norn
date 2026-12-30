import test from 'node:test';
import assert from 'node:assert/strict';
import { askFixture, commandsOf, daily, refOf, residentOpener, scheduleFixture } from '../testing/fixtures.ts';
import { Settings } from './settings.ts';
import { AgentSettings } from './agent-settings.ts';

const own = [
  {
    key: 'digest',
    name: '每日小结',
    about: '打开时每天写一份小结，关闭后不写。',
    values: [
      { value: 'on', label: '打开' },
      { value: 'off', label: '关闭' },
    ],
    default: 'on',
  },
] as const;

const newSettings = () => new Settings(':memory:', { own, log: () => {} });

// The agent a1 of a topic that the owner opened in the direct chat, with the commands of the settings.
async function setup(t: test.TestContext) {
  const f = await askFixture();
  t.after(() => f.close());
  f.store.data.bindings[0].chatType = 'p2p';
  const settings = newSettings();
  const module = new AgentSettings(settings, { topics: f.topics, asks: f.asks, runs: { inDirectChat: () => false } });
  const commands = commandsOf(f, [module]);
  const run = async (op: string, body: object = {}, agent = 'a1') =>
    (await commands.run(f.m, 'settings', op, { agent, ...body })) as any;
  // The owner writes into the topic, and the agent has the message.
  const owner = async (content = '把每日小结关掉') => {
    await f.send({ messageId: 'om_owner', rootId: 'om_1', content });
    await f.settle();
  };
  const refused = async (reason: RegExp, agent = 'a1') => {
    await assert.rejects(run('set', { key: 'digest', value: 'off' }, agent), reason);
    assert.equal(settings.isOn('digest'), true);
  };
  return { f, settings, run, owner, refused };
}

test('the agent of a topic in the direct chat lists the settings, and changes one when the owner asks for it', async (t) => {
  const { f, settings, run, owner } = await setup(t);
  await owner();
  assert.deepEqual(await run('list'), { settings: settings.list() });
  const { setting, previous } = await run('set', { key: 'digest', value: 'off' });
  assert.deepEqual([previous, setting.value], ['on', 'off']);
  assert.ok(setting.changed.by.includes(f.t.title));
  assert.equal(settings.isOn('digest'), false);
  await assert.rejects(run('set', { key: 'digest', value: 'half' }), /on（打开）、off（关闭）/);
  await assert.rejects(run('set', { key: 'other', value: 'on' }), /digest/);
});

test('the resident agent of the direct chat changes a setting when the owner asks for it', async (t) => {
  const f = residentOpener();
  t.after(() => f.close());
  const settings = newSettings();
  const asks = { askOf: () => undefined, find: () => undefined };
  const commands = commandsOf(f, [
    new AgentSettings(settings, { topics: f.topics, asks, runs: { inDirectChat: () => false } }),
  ]);
  await f.send({ messageId: 'om_1', content: '早' });
  await f.settle();
  f.endTurn('a1');
  await f.commit();
  await f.send({ messageId: 'om_2', content: '把每日小结关掉' });
  await f.settle();
  await commands.run(f.m, 'settings', 'set', { agent: 'a1', key: 'digest', value: 'off' });
  assert.equal(settings.isOn('digest'), false);
});

test('a topic of a group neither changes nor lists the settings, also when the owner asks in it', async (t) => {
  const { f, run, owner, refused } = await setup(t);
  f.store.data.bindings[0].chatType = 'group';
  await owner();
  await refused(/单聊/);
  await assert.rejects(run('list'), /单聊/);
});

test('a topic of the direct chat whose replies a topic of a group follows is refused like the group', async (t) => {
  const { f, run, refused } = await setup(t);
  f.store.data.bindings[0].chatType = 'group';
  await f.ask({ chat: '私聊' });
  const agent = refOf(f, await f.asked());
  await refused(/单聊/, agent);
  await assert.rejects(run('list', {}, agent), /单聊/);
});

test('a turn that nobody asked for, or that a member takes part in, changes nothing', async (t) => {
  const { f, run, owner, refused } = await setup(t);
  await f.topics.relay(f.t, { id: 'wake', text: '检查进展' });
  await f.settle();
  await refused(/所有者/);
  assert.equal((await run('list')).settings.length, 1);
  f.endTurn('a1');
  await f.commit();
  await owner();
  f.t.memberMessages = [{ messageId: 'om_owner', sender: { id: 'm', owner: false } }];
  await refused(/所有者/);
});

test('a message of the owner that waits for its turn changes nothing yet', async (t) => {
  const { f, run, refused } = await setup(t);
  f.topics.record(f.t, { messageId: 'later', content: '关掉', sender: { id: 'owner', owner: true } });
  const state = await f.sessions.get(f.t.session!);
  state.current = ['bridge'];
  state.queued = ['msg:later'];
  state.turn = { confirmed: ['bridge'] };
  f.sessions.get = async () => state;
  await refused(/再试/);
  state.current = ['bridge', 'msg:later'];
  state.turn.confirmed = state.current;
  state.queued = [];
  assert.equal((await run('set', { key: 'digest', value: 'off' })).setting.value, 'off');
});

test('a background session of a topic in the direct chat lists the settings and changes nothing', async (t) => {
  const { f, run, owner, refused } = await setup(t);
  await owner();
  // The ask goes to the one direct chat of the bot, which is another binding of the fixture until this topic's chat is one too.
  f.store.data.bindings[0].chatType = 'group';
  await f.ask({ chat: undefined });
  await f.settle();
  f.store.data.bindings[0].chatType = 'p2p';
  await refused(/后台会话/, 'a2');
  assert.equal((await run('list', {}, 'a2')).settings.length, 1);
  f.store.data.bindings[0].chatType = 'group';
  await assert.rejects(run('list', {}, 'a2'), /单聊/);
});

test('a run of an automation task changes nothing, and lists the settings only in the direct chat', async (t) => {
  const f = scheduleFixture();
  t.after(() => f.close());
  const settings = newSettings();
  const asks = { askOf: () => undefined, find: () => undefined };
  const commands = commandsOf(f, [new AgentSettings(settings, { topics: f.topics, asks, runs: f.schedules })]);
  const run = (op: string, body: object = {}) => commands.run(f.m, 'settings', op, { agent: 'a1', ...body });
  f.schedules.add(daily);
  f.at('2026-11-06T09:00:00+08:00');
  await f.tick();
  await f.settle();
  await assert.rejects(run('list'), /单聊/);
  f.store.data.bindings[0].chatType = 'p2p';
  assert.deepEqual(await run('list'), { settings: settings.list() });
  await assert.rejects(run('set', { key: 'digest', value: 'off' }), /自动化任务/);
  assert.equal(settings.isOn('digest'), true);
});
