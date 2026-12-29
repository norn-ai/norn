import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { saveAgentConfig } from '../capabilities/agent-configs.ts';
import { coded, readyTopic, topicFixture, type TopicFixture } from '../testing/fixtures.ts';

type Fixture = Awaited<ReturnType<typeof readyTopic>>;

async function savedStart(f: Fixture) {
  const { agent } = (await f.sessions.get(f.t.session!)).spec;
  assert.ok('start' in agent);
  return agent.start;
}

async function followUp(f: Fixture, messageId: string) {
  await f.send({ messageId, rootId: 'om_1', content: '继续' });
  await f.settle();
}

async function exited(f: TopicFixture, ref = 'a1') {
  f.fake.sessions.push('s-1');
  f.rt.stream(ref).emit({ type: 'resume', resume: 's-1' });
  f.endTurn(ref);
  f.rt.stream(ref).exit();
  await f.commit();
}

test('a topic changes only launch settings on exit and resumes the same conversation, including when settings are removed', async () => {
  const f = await readyTopic({ project: { prompt: '原说明' }, config: { model: 'old' } });
  try {
    const id = f.t.session!;
    const before = (await f.sessions.get(id)).spec;
    const config = f.config;
    assert.ok('start' in before.agent);
    const settings = { model: 'new', permissionMode: 'dontAsk', allowedCommands: ['helper'] };
    Object.assign(config, settings);
    f.store.data.projects[0].prompt = '新说明';
    await followUp(f, 'om_2');
    assert.deepEqual(f.prompts('a1'), ['继续']);
    assert.equal(f.launched.length, 1);
    assert.deepEqual((await f.sessions.get(id)).spec, before);

    await exited(f);
    await followUp(f, 'om_3');
    assert.deepEqual(f.launched[1], ['m', { ...f.launched[0][1], ...settings, resume: 's-1' }]);
    const after = await f.sessions.get(id);
    assert.deepEqual(after.spec.agent, { machine: 'm', start: { ...before.agent.start, ...settings } });
    assert.equal(after.conversation, 's-1');

    await exited(f, 'a2');
    delete config.model;
    delete config.permissionMode;
    delete config.allowedCommands;
    await followUp(f, 'om_4');
    const { model, ...defaults } = before.agent.start;
    assert.deepEqual(await savedStart(f), defaults);
    assert.deepEqual(f.launched[2], [
      'm',
      { kind: 'claude', dir: '~/work', prompt: '原说明', permissionMode: 'default', resume: 's-1' },
    ]);
  } finally {
    f.close();
  }
});

for (const change of ['removed', 'kind', 'machine'])
  test(`a topic keeps the saved settings and conversation after a configuration change: ${change}`, async () => {
    const f = await readyTopic({ config: { model: 'old', permissionMode: 'auto' } });
    try {
      await exited(f);
      const [config] = f.store.data.agentConfigs;
      config.model = 'new';
      if (change === 'removed') f.store.data.agentConfigs.length = 0;
      if (change === 'kind') config.kind = 'codex';
      if (change === 'machine') config.machineId = 'other';
      await followUp(f, 'om_2');
      assert.deepEqual(f.launched[1], ['m', { ...f.launched[0][1], resume: 's-1' }]);
      assert.equal((await f.sessions.get(f.t.session!)).conversation, 's-1');
    } finally {
      f.close();
    }
  });

for (const [opener, access, refresh] of [
  ['member', 'owner only', false],
  ['owner', 'owner only', true],
  ['missing', 'owner only', true],
  ['member', 'members', true],
  ['owner', 'api only', false],
] as const)
  test(`a topic restart checks the original opener (${opener}) against current configuration access (${access})`, async () => {
    const f = topicFixture({
      binding: { access: 'members' },
      config: { model: 'restricted', permissionMode: 'dontAsk', allowedCommands: ['helper'], openToMembers: true },
    });
    try {
      const senderId = opener === 'member' ? 'ou_member' : 'ou_user';
      await f.send({ senderId, messageId: 'om_1', content: '开始' });
      await f.settle();
      const [topic] = f.store.data.topics;
      assert.equal(topic.opener?.owner, opener !== 'member');
      if (opener === 'missing') delete topic.opener;
      await exited(f);
      const before = (await f.sessions.get(topic.session!)).spec.agent;
      assert.ok('start' in before);
      if (access === 'owner only') saveAgentConfig(f.store.capabilities, { ...f.config, openToMembers: false });
      const settings = { model: 'new', permissionMode: 'bypassPermissions' };
      saveAgentConfig(f.store.capabilities, {
        ...f.config,
        ...settings,
        allowedCommands: [],
        apiOnly: access === 'api only',
      });
      // A member follows up even in the owner's topic. Access depends on who opened it.
      await f.send({ senderId: 'ou_member', messageId: 'om_2', rootId: 'om_1', content: '继续' });
      await f.settle();
      const { allowedCommands, ...start } = before.start;
      const expected = refresh ? { ...start, ...settings } : before.start;
      assert.deepEqual(f.launched[1], [
        'm',
        { ...(refresh ? { kind: 'claude', dir: start.cwd, ...settings } : f.launched[0][1]), resume: 's-1' },
      ]);
      assert.deepEqual((await f.sessions.get(topic.session!)).spec.agent, { ...before, start: expected });
    } finally {
      f.close();
    }
  });

test('a failed restart keeps the saved settings and a new attempt reads the configuration again', async () => {
  const f = await readyTopic({ config: { kind: 'codex', model: 'old' } });
  try {
    await exited(f);
    const id = f.t.session!;
    const before = await f.sessions.get(id);
    const config = f.config;
    config.model = 'bad';
    f.fake.fail.launch = coded('start_failed', 'cannot launch');
    await followUp(f, 'om_2');
    assert.deepEqual(
      f.launched.slice(1).map(([, start]) => start.model),
      ['bad', 'bad'],
    );
    assert.deepEqual((await f.sessions.get(id)).spec, before.spec);
    delete f.fake.fail.launch;
    config.model = 'fixed';
    await followUp(f, 'om_3');
    assert.deepEqual(f.launched.at(-1), ['m', { ...f.launched[0][1], model: 'fixed', resume: 's-1' }]);
    assert.equal((await savedStart(f)).model, 'fixed');
  } finally {
    f.close();
  }
});

test('a reconnect confirms the settings of a restart whose answer was lost, even across a control plane restart', async () => {
  const f = await readyTopic({ config: { kind: 'agy', model: 'old' } });
  try {
    await exited(f);
    const runtime = f.rt.of('m');
    const start = runtime.start;
    runtime.start = async (...args) => {
      await start(...args);
      throw coded('machine_offline', 'lost answer');
    };
    f.store.data.agentConfigs[0].model = 'used';
    await followUp(f, 'om_2');
    assert.equal((await savedStart(f)).model, 'old');
    runtime.start = start;
    f.store.data.agentConfigs[0].model = 'later';
    f.store.save();
    await f.restart();
    await f.tick();
    assert.deepEqual(f.launched.slice(1), [['m', { ...f.launched[0][1], model: 'used', resume: 's-1' }]]);
    assert.equal((await savedStart(f)).model, 'used');
    assert.deepEqual(f.prompts('a2'), ['继续']);
  } finally {
    f.close();
  }
});

test('a machine reconnect delivers the exit before starting the topic on the latest model', async () => {
  const f = await readyTopic({ config: { kind: 'codex', model: 'old' } });
  try {
    f.fake.sessions.push('s-1');
    f.rt.stream('a1').emit({ type: 'resume', resume: 's-1' });
    f.endTurn('a1');
    await f.commit();
    f.sessions.unavailable('m', 'machine_offline', '离线');
    f.rt.stream('a1').exit();
    await f.commit();
    await followUp(f, 'om_2');
    assert.equal(f.launched.length, 1);
    f.config.model = 'new';
    await f.tick();
    assert.deepEqual(f.launched[1], ['m', { ...f.launched[0][1], model: 'new', resume: 's-1' }]);
    assert.deepEqual(f.prompts('a2'), ['继续']);
  } finally {
    f.close();
  }
});

test('a restart that never reached the machine reads the settings again on reconnect', async () => {
  const f = await readyTopic({ config: { kind: 'codex', model: 'old' } });
  try {
    await exited(f);
    const runtime = f.rt.of('m');
    const start = runtime.start;
    runtime.start = async () => {
      throw Object.assign(coded('machine_offline', 'offline'), { notSent: true });
    };
    f.config.model = 'unsent';
    await followUp(f, 'om_2');
    assert.equal((await savedStart(f)).model, 'old');
    runtime.start = start;
    f.config.model = 'new';
    await f.tick();
    assert.deepEqual(f.launched[1], ['m', { ...f.launched[0][1], model: 'new', resume: 's-1' }]);
    assert.equal((await savedStart(f)).model, 'new');
  } finally {
    f.close();
  }
});

test('a restart ignores settings left by a different operation in both the launch and the saved spec', async () => {
  const f = await readyTopic({ config: { model: 'saved', permissionMode: 'dontAsk', allowedCommands: ['helper'] } });
  try {
    await exited(f);
    const before = await savedStart(f);
    const runtime = f.rt.of('m');
    const start = runtime.start;
    runtime.start = async () => {
      throw coded('machine_offline', 'lost answer');
    };
    saveAgentConfig(f.store.capabilities, {
      ...f.config,
      model: 'stale',
      permissionMode: 'bypassPermissions',
      allowedCommands: [],
    });
    await followUp(f, 'om_2');
    runtime.start = start;
    await f.restart(() => {
      // A release that knows only operation finished the first start and recorded another, leaving the old settings behind.
      const db = new DatabaseSync(path.join(f.dir, 'tasks.db'));
      try {
        const changed = db
          .prepare(
            `update sessions set data=json_set(data,'$.operation','other')
          where id=? and json_extract(data,'$.operation') is not null and json_extract(data,'$.restartSettings') is not null`,
          )
          .run(f.t.session!);
        assert.equal(changed.changes, 1);
      } finally {
        db.close();
      }
    });
    await f.tick();
    assert.deepEqual(f.launched[1], ['m', { ...f.launched[0][1], resume: 's-1' }]);
    assert.deepEqual(await savedStart(f), before);
  } finally {
    f.close();
  }
});
