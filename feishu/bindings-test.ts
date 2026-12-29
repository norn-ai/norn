import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../server/storage.ts';
import { normalizeBinding, normalizeUnboundGroups, addBinding, changeBinding, bindingTarget } from './platform.ts';
import type { BindingFields } from './platform.ts';
import { saveAgentConfig, removeAgentConfig, setDefaultAgentConfig } from '../capabilities/agent-configs.ts';
import { normalizeProject, saveProject, removeProject } from '../capabilities/projects.ts';
import type { Binding, App } from './contracts.ts';
import type { AgentConfig } from '../capabilities/contracts.ts';
import { assert, managedStore, route, routeProject } from '../testing/fixtures.ts';
const bindingData = (bindings: Binding[] = [], agentConfigs: AgentConfig[] = []) => ({
  bindings,
  projects: [routeProject],
  agentConfigs,
  apps: [] as App[],
});
test('a binding gives a group a default project and no agent configuration, which routing picks per topic; app, chat and its type come from Feishu, never from the client', () => {
  const chat = { appId: 'a', chatId: 'oc_1', chatType: 'group' as const },
    input = {
      name: '产品群',
      appId: 'forged',
      chatId: 'oc_forged',
      chatType: 'p2p',
      defaultProjectId: 'p',
      defaultAgentConfigId: 'c2',
      requireMention: false,
    };
  const { id, ...b } = normalizeBinding({ ...input, rootId: 'om_1', paneId: 'w1:p1' }, chat, bindingData());
  assert.match(id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(b, {
    name: '产品群',
    appId: 'a',
    chatId: 'oc_1',
    chatType: 'group',
    requireMention: false,
    enabled: true,
    defaultProjectId: 'p',
  });
  assert.equal(normalizeBinding({ ...input, requireMention: undefined }, chat, bindingData()).requireMention, true);
  // A direct chat needs no mention and has no project.
  const dm = { ...chat, chatType: 'p2p' as const },
    { id: dmId, ...direct } = normalizeBinding({ name: '私聊', requireMention: true }, dm, bindingData());
  assert.deepEqual(direct, {
    name: '私聊',
    appId: 'a',
    chatId: 'oc_1',
    chatType: 'p2p',
    requireMention: false,
    enabled: true,
  });
  for (const empty of [undefined, null, ''])
    assert.equal(
      'defaultProjectId' in normalizeBinding({ name: '私聊', defaultProjectId: empty }, dm, bindingData()),
      false,
    );
  assert.throws(
    () => normalizeBinding({ name: '私聊', defaultProjectId: 'p' }, dm, bindingData()),
    /^Error: 私聊不固定项目$/,
  );
  for (const defaultProjectId of ['gone', '', undefined, null, ['p']])
    assert.throws(
      () => normalizeBinding({ ...input, defaultProjectId }, chat, bindingData()),
      /^Error: 项目不存在$/,
      String(defaultProjectId),
    );
  for (const name of ['', ' ', undefined, 'a'.repeat(61)])
    assert.throws(() => normalizeBinding({ ...input, name }, chat, bindingData()), /字段为空或过长/);
  assert.throws(
    () => normalizeBinding(input, chat, bindingData([{ appId: 'a', chatId: 'oc_1' } as Binding])),
    /该聊天已有绑定/,
  );
  assert.equal(
    normalizeBinding(
      input,
      chat,
      bindingData([
        { appId: 'other', chatId: 'oc_1' },
        { appId: 'a', chatId: 'oc_2' },
      ] as Binding[]),
    ).chatId,
    'oc_1',
  );
});
test('adding a binding stores it and logs where it sends its topics', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-binding-'));
  try {
    const store = new Store(dir);
    Object.assign(store.data, bindingData());
    const group = addBinding(
      store,
      { name: '产品群', defaultProjectId: 'p' },
      { appId: 'a', chatId: 'oc_1', chatType: 'group' },
    );
    assert.deepEqual(store.data.bindings, [group]);
    assert.deepEqual(new Store(dir).data.bindings, [group]);
    const direct = addBinding(store, { name: '私聊' }, { appId: 'a', chatId: 'oc_2', chatType: 'p2p' });
    assert.deepEqual(
      store.data.logs.map((l) => [l.kind, l.message]),
      [
        ['会话绑定', '产品群 → work'],
        ['会话绑定', '私聊 → 按任务自动选择'],
      ],
    );
    // A binding that is refused changes nothing.
    assert.throws(
      () =>
        addBinding(store, { name: '重复', defaultProjectId: 'p' }, { appId: 'a', chatId: 'oc_1', chatType: 'group' }),
      /该聊天已有绑定/,
    );
    assert.deepEqual([store.data.bindings.length, direct.chatType], [2, 'p2p']);
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});
test('changing a binding changes the fields that are given and nothing else: the project of a group, the mention and whether it is on; the name follows Feishu, and an agent configuration is no field of a binding', () => {
  const data = bindingData(),
    group: Binding = { ...route, requireMention: true },
    other = normalizeProject({ name: '另一个' }, { projects: [], skills: [] });
  data.projects.push(other);
  changeBinding(group, { name: '改名', chatId: 'oc_other', chatType: 'p2p', defaultAgentConfigId: 'c2' }, data);
  assert.deepEqual(group, { ...route, requireMention: true });
  changeBinding(group, { defaultProjectId: other.id, requireMention: false, enabled: false }, data);
  assert.deepEqual(group, {
    ...route,
    defaultProjectId: other.id,
    requireMention: false,
    enabled: false,
  });
  const before = { ...group };
  for (const [fields, error] of [
    [{ defaultProjectId: 'gone' }, /项目不存在/],
    [{ defaultProjectId: null }, /项目不存在/],
    [{ requireMention: 'yes' }, /字段无效：requireMention/],
    [{ enabled: 1 }, /字段无效：enabled/],
    [{ requireMention: true, enabled: null }, /字段无效：enabled/],
  ] as [BindingFields, RegExp][]) {
    assert.throws(() => changeBinding(group, fields, data), error, JSON.stringify(fields));
    assert.deepEqual(group, before);
  }
  // A direct chat has no project and never needs the mention.
  const { defaultProjectId: _, ...direct } = route,
    dm: Binding = { ...direct, chatType: 'p2p', requireMention: false };
  changeBinding(dm, { requireMention: true, defaultProjectId: '' }, data);
  assert.deepEqual(dm, { ...direct, chatType: 'p2p', requireMention: false });
  assert.throws(() => changeBinding(dm, { defaultProjectId: 'p' }, data), /^Error: 私聊不固定项目$/);
  assert.equal(bindingTarget(group, data), '另一个');
  assert.equal(bindingTarget(dm, data), '按任务自动选择');
  assert.equal(bindingTarget({ ...group, defaultProjectId: 'gone' }, data), '?');
});
test('a binding is opened to the members of a group through its access, which a direct chat cannot take; without it a binding is for the owner only', () => {
  const chat = { appId: 'a', chatId: 'oc_1', chatType: 'group' as const },
    dm = { ...chat, chatType: 'p2p' as const },
    input = { name: '产品群', defaultProjectId: 'p' };
  assert.equal(normalizeBinding(input, chat, bindingData()).access, undefined);
  assert.equal(normalizeBinding({ ...input, access: 'members' }, chat, bindingData()).access, 'members');
  assert.throws(() => normalizeBinding({ ...input, access: 'all' }, chat, bindingData()), /字段无效：access/);
  assert.throws(() => normalizeBinding({ name: '私聊', access: 'members' }, dm, bindingData()), /私聊不能对群成员开放/);
  const b = normalizeBinding(input, chat, bindingData());
  changeBinding(b, { access: 'members' }, bindingData());
  assert.equal(b.access, 'members');
  assert.throws(() => changeBinding(b, { access: 'x' }, bindingData()), /字段无效：access/);
  changeBinding(b, { enabled: false }, bindingData());
  assert.equal(b.access, 'members');
  changeBinding(b, { access: 'owner' }, bindingData());
  assert.equal('access' in b, false);
  const direct = normalizeBinding({ name: '私聊' }, dm, bindingData());
  assert.throws(() => changeBinding(direct, { access: 'members' }, bindingData()), /私聊不能对群成员开放/);
  assert.equal('access' in direct, false);
});
test('a group binding may also let only the owners open topics while its members talk in them (replies), which a direct chat cannot take either', () => {
  const chat = { appId: 'a', chatId: 'oc_1', chatType: 'group' as const },
    dm = { ...chat, chatType: 'p2p' as const },
    input = { name: '产品群', defaultProjectId: 'p' };
  assert.equal(normalizeBinding({ ...input, access: 'replies' }, chat, bindingData()).access, 'replies');
  assert.throws(() => normalizeBinding({ name: '私聊', access: 'replies' }, dm, bindingData()), /私聊不能对群成员开放/);
  const b = normalizeBinding(input, chat, bindingData());
  changeBinding(b, { access: 'replies' }, bindingData());
  assert.equal(b.access, 'replies');
  changeBinding(b, { access: 'members' }, bindingData());
  assert.equal(b.access, 'members');
  changeBinding(b, { access: 'replies' }, bindingData());
  changeBinding(b, { access: 'owner' }, bindingData());
  assert.equal('access' in b, false);
  const direct = normalizeBinding({ name: '私聊' }, dm, bindingData());
  assert.throws(() => changeBinding(direct, { access: 'replies' }, bindingData()), /私聊不能对群成员开放/);
  assert.equal('access' in direct, false);
});
test('a binding whose members talk only in the topics of the owners (replies) may fix a configuration that is not open to members, since no member opens a topic there', () => {
  const chat = { appId: 'a', chatId: 'oc_1', chatType: 'group' as const },
    configs: AgentConfig[] = [
      { id: 'c1', name: '私用', machineId: 'm', kind: 'claude' },
      { id: 'c2', name: '成员可用', machineId: 'm', kind: 'claude', openToMembers: true },
    ],
    input = { name: '产品群', defaultProjectId: 'p' };
  const data = () => bindingData([], configs);
  const b = normalizeBinding({ ...input, access: 'replies', agentConfigId: 'c1' }, chat, data());
  assert.deepEqual([b.access, b.agentConfigId], ['replies', 'c1']);
  changeBinding(b, { agentConfigId: 'c2' }, data());
  changeBinding(b, { access: 'owner', agentConfigId: 'c1' }, data());
  changeBinding(b, { access: 'replies' }, data());
  assert.deepEqual([b.access, b.agentConfigId], ['replies', 'c1']);
  assert.deepEqual(normalizeUnboundGroups({ projectId: 'p', access: 'replies', agentConfigId: 'c1' }, data()), {
    projectId: 'p',
    agentConfigId: 'c1',
    access: 'replies',
  });
});
test('a binding fixes an agent configuration of a group, which must exist, is left out for a chat that is routed, and is refused for a direct chat; a members binding only fixes one that is open to members, and null clears it', () => {
  const chat = { appId: 'a', chatId: 'oc_1', chatType: 'group' as const },
    dm = { ...chat, chatType: 'p2p' as const },
    configs: AgentConfig[] = [
      { id: 'c1', name: '私用', machineId: 'm', kind: 'claude' },
      { id: 'c2', name: '成员可用', machineId: 'm', kind: 'claude', openToMembers: true },
    ],
    input = { name: '产品群', defaultProjectId: 'p' };
  const data = () => bindingData([], configs);
  assert.equal('agentConfigId' in normalizeBinding(input, chat, data()), false);
  assert.equal(normalizeBinding({ ...input, agentConfigId: 'c1' }, chat, data()).agentConfigId, 'c1');
  assert.throws(() => normalizeBinding({ ...input, agentConfigId: 'gone' }, chat, data()), /^Error: Agent 配置不存在$/);
  assert.throws(
    () => normalizeBinding({ name: '私聊', agentConfigId: 'c1' }, dm, data()),
    /^Error: 私聊不固定 Agent 配置$/,
  );
  const members = '这个群允许群成员说话，只能固定对群成员开放的 Agent 配置';
  assert.throws(
    () => normalizeBinding({ ...input, access: 'members', agentConfigId: 'c1' }, chat, data()),
    new RegExp(`^Error: ${members}$`),
  );
  const b = normalizeBinding({ ...input, access: 'members', agentConfigId: 'c2' }, chat, data());
  assert.equal(b.agentConfigId, 'c2');
  // A change that leaves the field out keeps it; one that would break the members rule changes nothing.
  changeBinding(b, { enabled: false }, data());
  assert.equal(b.agentConfigId, 'c2');
  assert.throws(() => changeBinding(b, { agentConfigId: 'c1' }, data()), new RegExp(`^Error: ${members}$`));
  assert.equal(b.agentConfigId, 'c2');
  changeBinding(b, { access: 'owner', agentConfigId: 'c1' }, data());
  assert.deepEqual([b.access, b.agentConfigId], [undefined, 'c1']);
  assert.throws(() => changeBinding(b, { access: 'members' }, data()), new RegExp(`^Error: ${members}$`));
  assert.equal(b.access, undefined);
  assert.throws(() => changeBinding(b, { agentConfigId: 'gone' }, data()), /^Error: Agent 配置不存在$/);
  for (const clear of [null, '']) {
    changeBinding(b, { agentConfigId: clear }, data());
    assert.equal('agentConfigId' in b, false, String(clear));
    changeBinding(b, { agentConfigId: 'c1' }, data());
  }
});
test("an app's unboundGroups default needs a group's project like any binding, may fix an agent configuration under the same members rule, and may open itself to the members of the group it binds", () => {
  const configs: AgentConfig[] = [
    { id: 'c1', name: '私用', machineId: 'm', kind: 'claude' },
    { id: 'c2', name: '成员可用', machineId: 'm', kind: 'claude', openToMembers: true },
  ];
  const data = bindingData([], configs);
  assert.deepEqual(normalizeUnboundGroups({ projectId: 'p' }, data), { projectId: 'p' });
  assert.deepEqual(normalizeUnboundGroups({ projectId: 'p', agentConfigId: 'c1' }, data), {
    projectId: 'p',
    agentConfigId: 'c1',
  });
  assert.deepEqual(normalizeUnboundGroups({ projectId: 'p', access: 'members', agentConfigId: 'c2' }, data), {
    projectId: 'p',
    agentConfigId: 'c2',
    access: 'members',
  });
  for (const projectId of ['gone', ''])
    assert.throws(() => normalizeUnboundGroups({ projectId }, data), /^Error: 项目不存在$/, String(projectId));
  assert.throws(
    () => normalizeUnboundGroups({ projectId: 'p', agentConfigId: 'gone' }, data),
    /^Error: Agent 配置不存在$/,
  );
  assert.throws(
    () => normalizeUnboundGroups({ projectId: 'p', access: 'members', agentConfigId: 'c1' }, data),
    /^Error: 这个群允许群成员说话，只能固定对群成员开放的 Agent 配置$/,
  );
  assert.throws(() => normalizeUnboundGroups({ projectId: 'p', access: 'all' }, data), /字段无效：access/);
});
test("an app's unboundGroups may set only who may @ the bot in a new group; a fixed agent configuration needs a default project, and a setting with nothing in it is no setting", () => {
  const data = bindingData([], [{ id: 'c1', name: '私用', machineId: 'm', kind: 'claude' }]);
  for (const access of ['members', 'replies'] as const)
    for (const projectId of [undefined, null])
      assert.deepEqual(normalizeUnboundGroups({ projectId, access }, data), { access });
  for (const nothing of [{}, { access: 'owner' }, { projectId: null, agentConfigId: '', access: null }])
    assert.equal(normalizeUnboundGroups(nothing, data), undefined, JSON.stringify(nothing));
  assert.throws(
    () => normalizeUnboundGroups({ agentConfigId: 'c1', access: 'replies' }, data),
    /^Error: 固定 Agent 配置要同时选默认项目$/,
  );
});
test("a new group binding takes the access of its app's unboundGroups when the caller gives none; a given access wins, owner included, and direct chats and other apps are unaffected", () => {
  const chat = { appId: 'a', chatId: 'oc_1', chatType: 'group' as const },
    input = { name: '群', defaultProjectId: 'p' },
    app = { id: 'a', unboundGroups: { access: 'members' } } as App,
    data = { ...bindingData(), apps: [app] };
  for (const access of [undefined, null])
    assert.equal(normalizeBinding({ ...input, access }, chat, data).access, 'members', String(access));
  assert.equal('access' in normalizeBinding({ ...input, access: 'owner' }, chat, data), false);
  assert.equal(normalizeBinding({ ...input, access: 'replies' }, chat, data).access, 'replies');
  assert.equal('access' in normalizeBinding(input, { ...chat, appId: 'other' }, data), false);
  const dm = { appId: 'a', chatId: 'oc_2', chatType: 'p2p' as const };
  assert.equal('access' in normalizeBinding({ name: '私聊' }, dm, data), false);
});
test('an agent configuration that a binding fixes cannot be removed, and one that a members binding fixes cannot be closed to members, with the names of the bindings in the error; other changes to it go through', () => {
  const f = managedStore();
  try {
    const config = saveAgentConfig(f.store.capabilities, {
      name: '告警',
      machineId: 'm1',
      kind: 'claude',
      openToMembers: true,
    });
    const other = saveAgentConfig(f.store.capabilities, { name: '其他', machineId: 'm2', kind: 'codex' });
    const binding = (id: string, name: string, extra: Partial<Binding>): Binding => ({
      id,
      name,
      appId: 'a',
      chatId: 'oc_' + id,
      chatType: 'group',
      requireMention: true,
      enabled: true,
      defaultProjectId: 'p',
      ...extra,
    });
    f.store.data.bindings = [
      binding('1', '告警群', { agentConfigId: config.id, access: 'members' }),
      binding('2', '反馈群', { agentConfigId: config.id }),
      binding('3', '别的群', { agentConfigId: other.id }),
      binding('4', '需求群', { agentConfigId: config.id, access: 'replies' }),
    ];
    saveAgentConfig(f.store.capabilities, {
      id: config.id,
      name: '告警',
      machineId: 'm1',
      kind: 'claude',
      model: 'sonnet',
      openToMembers: true,
    });
    assert.throws(
      () => saveAgentConfig(f.store.capabilities, { id: config.id, name: '告警', machineId: 'm1', kind: 'claude' }),
      /^Error: 告警群 固定用这个配置，不能取消对群成员开放$/,
    );
    assert.equal(config.openToMembers, true);
    assert.throws(
      () => removeAgentConfig(f.store.capabilities, config.id),
      /^Error: 告警群、反馈群、需求群 固定用这个配置，不能删除$/,
    );
    delete f.store.data.bindings[0].access;
    saveAgentConfig(f.store.capabilities, { id: config.id, name: '告警', machineId: 'm1', kind: 'claude' });
    assert.equal('openToMembers' in config, false);
    f.store.data.bindings = f.store.data.bindings.filter((b) => b.agentConfigId !== config.id);
    setDefaultAgentConfig(f.store.capabilities, other.id);
    removeAgentConfig(f.store.capabilities, config.id);
    assert.deepEqual(
      f.store.data.agentConfigs.map((c) => c.id),
      [other.id],
    );
  } finally {
    f.close();
  }
});
test("an app's unboundGroups default that fixes a project or an agent configuration blocks their removal, and one open to members blocks closing the configuration to members, named by the app", () => {
  const f = managedStore();
  try {
    const project = saveProject(f.store.capabilities, { name: 'webapp' });
    const config = saveAgentConfig(f.store.capabilities, {
      name: '告警',
      machineId: 'm1',
      kind: 'claude',
      openToMembers: true,
    });
    const app: App = {
      id: 'app-1',
      name: '示例协作助手',
      appId: 'cli_geo',
      appSecret: 's',
      domain: 'feishu',
      allowedUsers: [],
      enabled: false,
      verifiedAt: null,
      unboundGroups: { projectId: project.id, agentConfigId: config.id, access: 'members' },
    };
    f.store.data.apps = [app];
    assert.throws(
      () => removeProject(f.store.capabilities, project.id),
      /^Error: 请先修改使用该项目的应用的「新群的默认设置」$/,
    );
    assert.throws(
      () => saveAgentConfig(f.store.capabilities, { id: config.id, name: '告警', machineId: 'm1', kind: 'claude' }),
      /^Error: 示例协作助手 的「新群的默认设置」固定用这个配置，不能取消对群成员开放$/,
    );
    assert.equal(config.openToMembers, true);
    // A default whose members talk only in the topics of the owners does not hold it open to members: no member opens a topic there.
    app.unboundGroups = { ...app.unboundGroups!, access: 'replies' };
    saveAgentConfig(f.store.capabilities, { id: config.id, name: '告警', machineId: 'm1', kind: 'claude' });
    assert.equal('openToMembers' in config, false);
    assert.throws(
      () => removeAgentConfig(f.store.capabilities, config.id),
      /^Error: 示例协作助手 的「新群的默认设置」固定用这个配置，不能删除$/,
    );
    // A setting that only says who may @ the bot holds neither.
    app.unboundGroups = { access: 'members' };
    removeProject(f.store.capabilities, project.id);
    const other = saveAgentConfig(f.store.capabilities, { name: '其他', machineId: 'm2', kind: 'codex' });
    setDefaultAgentConfig(f.store.capabilities, other.id);
    removeAgentConfig(f.store.capabilities, config.id);
    assert.deepEqual(
      f.store.data.agentConfigs.map((c) => c.id),
      [other.id],
    );
  } finally {
    f.close();
  }
});

test('a binding, the unboundGroups default of an app and the resident agent of a direct chat refuse an agent configuration that is for runs through the interface only', () => {
  const configs: AgentConfig[] = [{ id: 'c-api', name: '接口用', machineId: 'm', kind: 'claude', apiOnly: true }];
  const data = bindingData([], configs);
  const chat = { appId: 'a', chatId: 'oc_1', chatType: 'group' as const };
  assert.throws(
    () => normalizeBinding({ name: '群', defaultProjectId: 'p', agentConfigId: 'c-api' }, chat, data),
    /^Error: 「只给接口运行用」的 Agent 配置不能固定给群$/,
  );
  assert.throws(
    () => normalizeUnboundGroups({ projectId: 'p', agentConfigId: 'c-api' }, data),
    /^Error: 「只给接口运行用」的 Agent 配置不能固定给群$/,
  );
  assert.throws(
    () =>
      normalizeBinding(
        { name: '私聊', resident: { projectId: 'p', agentConfigId: 'c-api' } },
        { ...chat, chatType: 'p2p' },
        data,
      ),
    /^Error: 「只给接口运行用」的 Agent 配置不能做常驻 Agent$/,
  );
});
