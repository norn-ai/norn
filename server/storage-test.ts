import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { Store } from './storage.ts';
import { refuseOlderState, migrateState } from './migration.ts';
import { assert, managedStore, route } from '../testing/fixtures.ts';
import { saveProject, removeProject } from '../capabilities/projects.ts';
import { saveAgentConfig, removeAgentConfig } from '../capabilities/agent-configs.ts';
import { topicHolder } from '../tasks/task-refs.ts';
import type { Topic } from '../topics/contracts.ts';
import type { App } from '../feishu/contracts.ts';

test('owner views share replacements and saves without exposing other writable collections', (t) => {
  const { store, close, dir } = managedStore();
  t.after(close);
  const { machines, capabilities, topics } = store;
  assert.deepEqual(Object.keys(machines.data).sort(), ['machines', 'notices']);
  assert.equal('bindings' in capabilities.data, false);
  assert.equal('asks' in topics.data, false);
  assert.equal(Reflect.set(topics.data, 'machines', []), false);
  machines.data.machines = [{ id: 'new', name: 'new', enabled: false }];
  assert.equal(topics.data.machines[0].id, 'new');
  capabilities.data.defaultAgentConfigId = 'config';
  topics.save();
  const reopened = new Store(dir);
  assert.deepEqual(reopened.data.machines, machines.data.machines);
  assert.equal(reopened.data.defaultAgentConfigId, 'config');
});

test('current collections and unrelated topic fields survive startup and saving', (t) => {
  const { dir, close } = managedStore();
  t.after(close);
  const file = path.join(dir, 'state.json');
  const saved = {
    messageCards: [],
    scheduleProposals: [],
    scheduleNotices: [],
    residentSessions: [],
    outageNotices: [],
    topicTasks: [],
    machines: [],
    apps: [],
    projects: [],
    agentConfigs: [{ id: 'c', name: 'test', machineId: 'm', kind: 'claude' }],
    bindings: [route],
    topics: [
      {
        id: 't',
        state: 'closed',
      },
    ],
    schedules: [],
    asks: [],
    skills: [],
    logs: [],
    notices: [],
    // A migration can save state before the plugin host connects. The outstanding transfer must survive it.
    pluginEvents: [{ id: 'transfer', event: { type: 'topic.closed', topicId: 't', at: 1 } }],
    taskRefs: [{ holder: 'topic:t', url: 'https://code.example/mr/1', key: 'code.example/mr/1', at: 1 }],
    scheduleSecrets: [{ scheduleId: 's', hash: 'f'.repeat(64), issued: 1 }],
    defaultAgentConfigId: 'c',
  };
  fs.writeFileSync(file, JSON.stringify(saved));
  refuseOlderState(dir);
  const store = new Store(dir);
  migrateState(store);
  store.save();
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), JSON.parse(JSON.stringify(saved)));
});

test('the wait of a starting topic that a release up to 03c587c saved names the machines that it waits on, and the kind for an integration', (t) => {
  const { dir, close } = managedStore();
  t.after(close);
  const file = path.join(dir, 'state.json');
  const topic = (id: string, fields: object) => ({ id, state: 'starting', agentConfigId: 'c', ...fields });
  fs.writeFileSync(
    file,
    JSON.stringify({
      agentConfigs: [{ id: 'c', name: 'test', machineId: 'm', kind: 'codex' }],
      topics: [
        topic('routed', { machineId: 'm', startWait: { since: 1, runtime: false, notified: true } }),
        topic('integration', { machineId: 'm', startWait: { since: 2, runtime: true, integration: true } }),
        topic('unrouted', { startWait: { since: 3, runtime: true } }),
        topic('current', { machineId: 'm', startWait: { since: 4, machines: ['m'] } }),
      ],
    }),
  );
  const store = new Store(dir);
  migrateState(store);
  assert.deepEqual(
    JSON.parse(fs.readFileSync(file, 'utf8')).topics.map((x: Topic) => x.startWait),
    [
      { since: 1, machines: ['m'] },
      { since: 2, machines: ['m'], kind: 'codex' },
      { since: 3, machines: [] },
      { since: 4, machines: ['m'] },
    ],
  );
});

test('configuration refusals protect bindings, apps, residents, the default and active topics in order', (t) => {
  const { store, close } = managedStore();
  t.after(close);
  const fields = { machineId: 'm1', kind: 'claude', name: 'first' };
  const { id } = saveAgentConfig(store.capabilities, { ...fields, openToMembers: true });
  const other = saveAgentConfig(store.capabilities, { ...fields, name: 'second' });
  store.data.bindings = [
    { ...route, name: 'group', agentConfigId: id, access: 'members', resident: { projectId: 'p', agentConfigId: id } },
  ];
  store.data.apps = [{ name: 'app', unboundGroups: { projectId: 'p', agentConfigId: id, access: 'members' } } as App];
  store.data.topics = [{ state: 'open', agentConfigId: id } as Topic];
  const remove = () => removeAgentConfig(store.capabilities, id);
  const restrict = () => saveAgentConfig(store.capabilities, { ...fields, id, apiOnly: true });
  assert.throws(restrict, /group 固定.*取消对群成员开放/);
  assert.throws(remove, /group 固定/);
  delete store.data.bindings[0].agentConfigId;
  assert.throws(restrict, /app 的.*取消对群成员开放/);
  assert.throws(remove, /app 的/);
  store.data.apps = [];
  assert.throws(restrict, /常驻 Agent/);
  assert.throws(remove, /常驻 Agent/);
  store.data.bindings = [];
  assert.throws(restrict, /默认/);
  assert.throws(remove, /默认/);
  store.data.defaultAgentConfigId = other.id;
  assert.throws(remove, /进行中的话题/);
  store.data.topics = [];
  remove();
  assert.deepEqual(store.data.agentConfigs, [other]);
});

test('only the collection owner can replace each collection', (t) => {
  const { store, close } = managedStore();
  t.after(close);
  const owners = {
    machines: ['machines', 'notices'],
    capabilities: ['projects', 'agentConfigs', 'defaultAgentConfigId'],
    feishu: ['apps', 'bindings'],
    topics: ['topics', 'outageNotices'],
    schedules: ['schedules', 'scheduleProposals', 'scheduleNotices'],
    asks: ['asks'],
    skills: ['skills'],
    messages: ['messageCards'],
    knowledge: [],
    tasks: ['topicTasks'],
    scheduleSecrets: ['scheduleSecrets'],
  };
  for (const name of Object.keys(owners) as (keyof typeof owners)[]) {
    const data = store[name].data;
    const writable = Object.entries(Object.getOwnPropertyDescriptors(data))
      .filter(([, d]) => d.set || d.writable)
      .map(([key]) => key);
    assert.deepEqual(writable.sort(), owners[name].sort(), name);
  }
});

test('forgetting the record of a topic drops the links that its task holds, which are saved with the removal of the topic', (t) => {
  const { store, close, dir } = managedStore();
  t.after(close);
  const link = (n: number) => ({ url: 'https://code.example/mr/' + n, key: 'code.example/mr/' + n });
  store.taskRefs.attach(topicHolder('t1'), link(1), 1);
  store.taskRefs.attach(topicHolder('t2'), link(2), 1);
  store.topics.forgetTopic('t1');
  store.save();
  assert.deepEqual(
    new Store(dir).taskRefs.all().map((ref) => ref.holder),
    [topicHolder('t2')],
  );
});

test('project deletion checks bindings and residents before application defaults and then active topics', (t) => {
  const { store, close } = managedStore();
  t.after(close);
  const { id } = saveProject(store.capabilities, { name: 'example' });
  store.data.bindings = [{ ...route, defaultProjectId: id, resident: { projectId: id, agentConfigId: 'config' } }];
  store.data.apps = [{ unboundGroups: { projectId: id } } as App];
  store.data.topics = [{ state: 'starting', projectId: id } as Topic];
  const remove = () => removeProject(store.capabilities, id);
  assert.throws(remove, /会话绑定/);
  delete store.data.bindings[0].defaultProjectId;
  assert.throws(remove, /会话绑定/);
  store.data.bindings = [];
  assert.throws(remove, /新群的默认设置/);
  store.data.apps = [];
  assert.throws(remove, /进行中的话题/);
  store.data.topics = [];
  remove();
  assert.deepEqual(new Store(store.dir).data.projects, []);
});
