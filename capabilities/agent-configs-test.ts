import test from 'node:test';
import { Store } from '../server/storage.ts';
import {
  normalizeAgentConfig,
  configName,
  saveAgentConfig,
  removeAgentConfig,
  setDefaultAgentConfig,
} from './agent-configs.ts';
import type { Machine } from '../machines/contracts.ts';
import type { Topic } from '../topics/contracts.ts';
import type { AgentConfig } from './contracts.ts';
import { assert, managedStore, route } from '../testing/fixtures.ts';
const configData = (configs: AgentConfig[] = []) => ({
  machines: [
    { id: 'm', name: 'machine-a' },
    { id: 'n', name: 'machine-b' },
  ] as Machine[],
  agentConfigs: configs,
});
test('saving an agent configuration creates it or changes the one named by id; removing one needs no topic of it starting or running', () => {
  const f = managedStore();
  try {
    const made = saveAgentConfig(f.store.capabilities, {
      machineId: 'm1',
      kind: 'claude',
      model: 'sonnet',
      allowedCommands: ['helper'],
    });
    assert.deepEqual(
      [made.name, f.store.data.agentConfigs.length, new Store(f.dir).data.agentConfigs[0].id],
      ['machine-a · Claude · sonnet', 1, made.id],
    );
    const changed = saveAgentConfig(f.store.capabilities, {
      id: made.id,
      name: '助手',
      machineId: 'm2',
      kind: 'codex',
    });
    assert.deepEqual(f.store.data.agentConfigs, [{ id: made.id, name: '助手', machineId: 'm2', kind: 'codex' }]);
    for (const id of ['gone', '', 5, null])
      assert.throws(
        () => saveAgentConfig(f.store.capabilities, { id, machineId: 'm1', kind: 'claude' }),
        /^Error: Agent 配置不存在$/,
        String(id),
      );
    assert.throws(
      () => saveAgentConfig(f.store.capabilities, { name: '助手', machineId: 'm1', kind: 'claude' }),
      /^Error: 已有同名的 Agent 配置$/,
    );
    // A binding no longer has a configuration, so only the topics of one keep it.
    f.store.data.bindings = [route];
    f.store.data.topics = [{ id: 't1', agentConfigId: changed.id, state: 'open' }] as Topic[];
    assert.throws(() => removeAgentConfig(f.store.capabilities, changed.id), /^Error: 该 Agent 配置还有进行中的话题$/);
    f.store.data.topics[0].state = 'closed';
    removeAgentConfig(f.store.capabilities, changed.id);
    assert.deepEqual([f.store.data.agentConfigs, new Store(f.dir).data.agentConfigs], [[], []]);
    assert.throws(() => removeAgentConfig(f.store.capabilities, changed.id), /^Error: Agent 配置不存在$/);
  } finally {
    f.close();
  }
});
test('an agent configuration is a kind of agent with a model on a machine, and for Claude a permission mode and the commands it may run; its name is machine, kind and model unless given', () => {
  const { id, ...c } = normalizeAgentConfig(
    { machineId: 'm', kind: 'claude', model: ' Seed ', permissionMode: 'auto', allowedCommands: ['helper', 'git-lfs'] },
    configData(),
  );
  assert.match(id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(c, {
    name: 'machine-a · Claude · Seed',
    machineId: 'm',
    kind: 'claude',
    model: 'Seed',
    permissionMode: 'auto',
    allowedCommands: ['helper', 'git-lfs'],
  });
  // A Claude configuration has a mode, default without one; no model and no commands are no fields.
  assert.equal(
    normalizeAgentConfig({ machineId: 'm', kind: 'claude', permissionMode: 'bypassPermissions' }, configData())
      .permissionMode,
    'bypassPermissions',
  );
  const { id: plainId, ...plain } = normalizeAgentConfig(
    { machineId: 'n', kind: 'claude', model: '', allowedCommands: [] },
    configData(),
  );
  assert.deepEqual(plain, { name: 'machine-b · Claude', machineId: 'n', kind: 'claude', permissionMode: 'default' });
  for (const permissionMode of ['acceptEdits', 'plan', 'AUTO', 1])
    assert.throws(
      () => normalizeAgentConfig({ machineId: 'm', kind: 'claude', permissionMode }, configData()),
      /^Error: 权限模式无效$/,
      String(permissionMode),
    );
  // Codex and Antigravity have neither: a mode that comes with them is dropped, commands are refused.
  for (const [kind, label] of [
    ['codex', 'Codex'],
    ['agy', 'Antigravity'],
  ] as const) {
    const { id: otherId, ...other } = normalizeAgentConfig(
      { machineId: 'm', kind, model: 'gpt-5', permissionMode: 'auto' },
      configData(),
    );
    assert.deepEqual(other, { name: `machine-a · ${label} · gpt-5`, machineId: 'm', kind, model: 'gpt-5' });
    assert.throws(
      () => normalizeAgentConfig({ machineId: 'm', kind, allowedCommands: ['helper'] }, configData()),
      /^Error: 只有 Claude 可以限制可执行的命令$/,
    );
  }
  for (const kind of ['bash', 'antigravity', 'Agy', '', undefined])
    assert.throws(
      () => normalizeAgentConfig({ machineId: 'm', kind }, configData()),
      /^Error: Agent 类型无效$/,
      String(kind),
    );
  for (const machineId of ['gone', '', undefined])
    assert.throws(() => normalizeAgentConfig({ machineId, kind: 'claude' }, configData()), /^Error: 机器连接不存在$/);
  for (const model of ['a b', 'x;y', '$(id)', '-m', 'a'.repeat(101), 5])
    assert.throws(
      () => normalizeAgentConfig({ machineId: 'm', kind: 'claude', model }, configData()),
      /^Error: 模型名称无效$/,
      String(model),
    );
  for (const allowedCommands of [
    'helper',
    ['helper;'],
    [''],
    ['../x'],
    ['a;b'],
    [1],
    ['a  b'],
    ['a $x'],
    ['a *'],
    ['a'.repeat(201)],
    Array(61).fill('a'),
  ])
    assert.throws(
      () => normalizeAgentConfig({ machineId: 'm', kind: 'claude', allowedCommands }, configData()),
      /^Error: 可执行的命令无效$/,
      String(allowedCommands),
    );
  assert.equal(
    normalizeAgentConfig({ machineId: 'm', kind: 'claude', allowedCommands: ['helper', 'helper'] }, configData())
      .allowedCommands?.length,
    1,
  );
  assert.equal(configName({ name: 'machine-a' }, 'claude', 'Seed'), 'machine-a · Claude · Seed');
  assert.equal(configName({ name: 'machine-a' }, 'agy'), 'machine-a · Antigravity');
});
test('the name of an agent configuration is unique; a configuration keeps its id and may keep its own name when it changes', () => {
  const first = normalizeAgentConfig({ name: '日常', machineId: 'm', kind: 'claude' }, configData());
  assert.throws(
    () => normalizeAgentConfig({ name: '日常', machineId: 'n', kind: 'codex' }, configData([first])),
    /^Error: 已有同名的 Agent 配置$/,
  );
  assert.throws(
    () =>
      normalizeAgentConfig({ machineId: 'm', kind: 'claude' }, configData([{ ...first, name: 'machine-a · Claude' }])),
    /^Error: 已有同名的 Agent 配置$/,
  );
  const changed = normalizeAgentConfig({ name: '日常', machineId: 'n', kind: 'codex' }, configData([first]), first);
  assert.deepEqual([changed.id, changed.name, changed.machineId], [first.id, '日常', 'n']);
  assert.equal('permissionMode' in changed, false);
});
test('an agent configuration may say what tasks it is for, trimmed and at most as long as the description of a project, and may be open to the topics that members open; an empty description and a switch that is off are no fields', () => {
  const { id, ...described } = normalizeAgentConfig(
    { machineId: 'm', kind: 'codex', description: '  写代码和改需求 ', openToMembers: true },
    configData(),
  );
  assert.deepEqual(described, {
    name: 'machine-a · Codex',
    machineId: 'm',
    kind: 'codex',
    description: '写代码和改需求',
    openToMembers: true,
  });
  for (const fields of [{ description: '' }, { description: '   ' }, { description: null }, { openToMembers: false }]) {
    const config = normalizeAgentConfig({ machineId: 'm', kind: 'codex', ...fields }, configData());
    assert.deepEqual(['description' in config, 'openToMembers' in config], [false, false], JSON.stringify(fields));
  }
  assert.equal(
    normalizeAgentConfig({ machineId: 'm', kind: 'codex', description: 'x'.repeat(500) }, configData()).description
      ?.length,
    500,
  );
  for (const description of ['x'.repeat(501), 5, ['x']])
    assert.throws(
      () => normalizeAgentConfig({ machineId: 'm', kind: 'codex', description }, configData()),
      /^Error: 描述过长$/,
      String(description),
    );
  for (const openToMembers of ['true', 1, {}])
    assert.throws(
      () => normalizeAgentConfig({ machineId: 'm', kind: 'codex', openToMembers }, configData()),
      /^Error: 字段无效：openToMembers$/,
      String(openToMembers),
    );
});
test('the first agent configuration saved becomes the default, which any other can become; the default is not removed while there are others, and a change that leaves out the description or the switch drops them', () => {
  const f = managedStore();
  try {
    const first = saveAgentConfig(f.store.capabilities, {
      machineId: 'm1',
      kind: 'claude',
      description: '日常',
      openToMembers: true,
    });
    const second = saveAgentConfig(f.store.capabilities, { machineId: 'm2', kind: 'codex' });
    assert.equal(f.store.data.defaultAgentConfigId, first.id);
    assert.equal(new Store(f.dir).data.defaultAgentConfigId, first.id);
    saveAgentConfig(f.store.capabilities, { id: first.id, machineId: 'm1', kind: 'claude' });
    assert.deepEqual(
      ['description' in first, 'openToMembers' in first, f.store.data.defaultAgentConfigId],
      [false, false, first.id],
    );
    assert.throws(
      () => removeAgentConfig(f.store.capabilities, first.id),
      /^Error: 这是默认的 Agent 配置，先把另一套设为默认再删除。$/,
    );
    setDefaultAgentConfig(f.store.capabilities, second.id);
    assert.equal(new Store(f.dir).data.defaultAgentConfigId, second.id);
    for (const id of ['gone', '', undefined])
      assert.throws(() => setDefaultAgentConfig(f.store.capabilities, id), /^Error: Agent 配置不存在$/, String(id));
    removeAgentConfig(f.store.capabilities, first.id);
    // The last configuration has no other to hand the default to: it goes, and the next one saved is the default.
    removeAgentConfig(f.store.capabilities, second.id);
    assert.equal('defaultAgentConfigId' in new Store(f.dir).data, false);
    const third = saveAgentConfig(f.store.capabilities, { machineId: 'm1', kind: 'agy' });
    assert.equal(f.store.data.defaultAgentConfigId, third.id);
  } finally {
    f.close();
  }
});

test('dontAsk is a permission mode of Claude only, and a command may carry fixed words after the program name', () => {
  const claude = normalizeAgentConfig(
    {
      machineId: 'm',
      kind: 'claude',
      permissionMode: 'dontAsk',
      allowedCommands: ['butler route messages', 'mkdir -p images', 'helper'],
    },
    configData(),
  );
  assert.equal(claude.permissionMode, 'dontAsk');
  assert.deepEqual(claude.allowedCommands, ['butler route messages', 'mkdir -p images', 'helper']);
  for (const kind of ['codex', 'agy'])
    assert.throws(
      () => normalizeAgentConfig({ machineId: 'm', kind, permissionMode: 'dontAsk' }, configData()),
      /^Error: 只有 Claude 可以用 dontAsk 权限模式$/,
      kind,
    );
});
test('an agent configuration may be for runs through the interface only, which is left out when off', () => {
  const on = normalizeAgentConfig({ machineId: 'm', kind: 'claude', apiOnly: true }, configData());
  assert.equal(on.apiOnly, true);
  const off = normalizeAgentConfig({ machineId: 'm', kind: 'claude', apiOnly: false }, configData());
  assert.ok(!('apiOnly' in off));
  assert.throws(
    () => normalizeAgentConfig({ machineId: 'm', kind: 'claude', apiOnly: 'yes' }, configData()),
    /^Error: 字段无效：apiOnly$/,
  );
});
test('a configuration for runs through the interface only cannot be fixed by a binding, an app, the resident agent or the default, and one that they fix cannot become it', () => {
  const f = managedStore();
  try {
    const plain = saveAgentConfig(f.store.capabilities, { name: '日常', machineId: 'm1', kind: 'claude' });
    const only = saveAgentConfig(f.store.capabilities, {
      name: '接口用',
      machineId: 'm1',
      kind: 'claude',
      apiOnly: true,
    });
    // The first configuration became the default; the one for the interface can never be.
    assert.throws(
      () => setDefaultAgentConfig(f.store.capabilities, only.id),
      /^Error: 「只给接口运行用」的 Agent 配置不能设为默认$/,
    );
    setDefaultAgentConfig(f.store.capabilities, plain.id);
    f.store.data.bindings = [{ ...route, agentConfigId: plain.id }];
    assert.throws(
      () =>
        saveAgentConfig(f.store.capabilities, {
          id: plain.id,
          name: '日常',
          machineId: 'm1',
          kind: 'claude',
          apiOnly: true,
        }),
      /^Error: .*固定用这个配置，不能改成「只给接口运行用」$/,
    );
    f.store.data.bindings = [];
    assert.throws(
      () =>
        saveAgentConfig(f.store.capabilities, {
          id: plain.id,
          name: '日常',
          machineId: 'm1',
          kind: 'claude',
          apiOnly: true,
        }),
      /^Error: 这是默认的 Agent 配置，不能改成「只给接口运行用」$/,
    );
    const second = saveAgentConfig(f.store.capabilities, { name: '另一个', machineId: 'm1', kind: 'claude' });
    setDefaultAgentConfig(f.store.capabilities, second.id);
    f.store.data.bindings = [{ ...route, resident: { projectId: 'p', agentConfigId: second.id } }];
    assert.throws(
      () =>
        saveAgentConfig(f.store.capabilities, {
          id: second.id,
          name: '另一个',
          machineId: 'm1',
          kind: 'claude',
          apiOnly: true,
        }),
      /常驻 Agent 用这个配置，不能改成「只给接口运行用」$/,
    );
  } finally {
    f.close();
  }
});

test('an agent configuration may have 60 commands, and not more', () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => `tool${i} sub`);
  assert.equal(
    normalizeAgentConfig({ machineId: 'm', kind: 'claude', allowedCommands: many(60) }, configData()).allowedCommands
      ?.length,
    60,
  );
  assert.throws(
    () => normalizeAgentConfig({ machineId: 'm', kind: 'claude', allowedCommands: many(61) }, configData()),
    /^Error: 可执行的命令无效$/,
  );
});
