import { expect, test } from 'vitest';
import type { ClientStatus } from '../../machines/clients.ts';
import type { ConsoleState } from '../../server/console-state.ts';
import type { ProcessInfo } from '../../machines/agent-runtime.ts';
import type { GraphNode } from '../../tasks/graph-types.ts';
import {
  agentStatus,
  apiRunFailureLabel,
  apiRunStatus,
  avatarUrl,
  bindingStatus,
  chatTypeLabel,
  clientStatus,
  configName,
  formatDuration,
  metrics,
  nodeStates,
  nodeStatus,
  onlineMachines,
  parseAllowedCommands,
  permissionModes,
  registrationView,
  repoName,
  runOutcomeStatus,
  scheduleModeLabel,
  scheduleStatus,
  sessionStatus,
  statusLabel,
  skillText,
  statusTone,
  taskStatus,
} from './model.ts';
import type { ConsoleApp } from './model.ts';
import { base64, sampleState } from './test/fixtures.ts';

test('status tones group connection states', () => {
  expect(['error', 'failed'].map(statusTone)).toEqual(['error', 'error']);
  expect(statusTone('connected')).toBe('ok');
  expect(['connecting', 'reconnecting'].map(statusTone)).toEqual(['warn', 'warn']);
  expect(['disabled', 'idle', 'unknown-state'].map(statusTone)).toEqual(['neutral', 'neutral', 'neutral']);
  expect(statusLabel('reconnecting')).toBe('重连中');
  expect(statusLabel('idle')).toBe('未连接');
  expect(statusLabel('unknown-state')).toBe('unknown-state');
});

test('a machine whose client is not connected has the runtime status offline', () => {
  expect(statusLabel('offline')).toBe('离线');
  expect(statusTone('offline')).toBe('neutral');
});

// The tone and the label of a state, which is all that a badge shows of it.
const badge = ({ tone, label }: { tone: string; label: string }) => [tone, label];

test('a topic and a background ask say what their agent is doing: green only at work, the warning colour only when it waits for the owner', () => {
  const statuses = [
    ['starting', ['ok', '启动中']],
    ['working', ['ok', '工作中']],
    ['waiting', ['warn', '等待确认']],
    ['stuck', ['warn', '等待处理']],
    ['idle', ['neutral', '空闲']],
    ['suspended', ['neutral', '已挂起']],
    ['closed', ['neutral', '已结束']],
    // The session layer does not know the session.
    [undefined, ['neutral', '未知']],
  ] as const;
  for (const state of ['ready', 'open']) {
    expect(statuses.map(([status]) => [status, badge(sessionStatus({ state, status }))])).toEqual(statuses);
  }
  const states = [
    ['choosing', ['warn', '待选择']],
    ['starting', ['ok', '启动中']],
    ['failed', ['error', '启动失败']],
    ['closed', ['neutral', '已结束']],
    ['other', ['neutral', 'other']],
  ] as const;
  expect(states.map(([state]) => [state, badge(sessionStatus({ state }))])).toEqual(states);
});

test('an agent on the page of its machine is called as its session is', () => {
  expect(['idle', 'working', 'blocked', 'done', 'unknown', 'new-status'].map(agentStatus).map(badge)).toEqual([
    ['neutral', '空闲'],
    ['ok', '工作中'],
    ['warn', '等待确认'],
    ['neutral', '已完成'],
    ['neutral', '未知'],
    ['neutral', 'new-status'],
  ]);
});

test('an automation task that is enabled is green, one that is paused is not, and one whose last run failed says so', () => {
  const idle = { paused: false, active: false };
  expect(badge(scheduleStatus({ ...idle, active: true }))).toEqual(['ok', '运行中']);
  expect(badge(scheduleStatus({ paused: true, active: true }))).toEqual(['ok', '运行中']);
  expect(badge(scheduleStatus({ ...idle, paused: true, lastOutcome: 'failed' }))).toEqual(['neutral', '已暂停']);
  expect(badge(scheduleStatus({ ...idle, lastOutcome: 'failed' }))).toEqual(['error', '上次运行失败']);
  expect(badge(scheduleStatus({ ...idle, lastOutcome: 'done' }))).toEqual(['ok', '启用']);
  expect(badge(scheduleStatus(idle))).toEqual(['ok', '启用']);
});

test('a node of the relation graph has the state of its session or of its automation task', () => {
  const node: GraphNode = {
    key: 'ask:a',
    kind: 'ask',
    id: 'a',
    title: '评审',
    bindingId: 'b-1',
    state: 'open',
    status: 'suspended',
    createdAt: 1,
    activeAt: 1,
    live: true,
  };
  expect(nodeStatus(node)).toEqual(sessionStatus({ state: 'open', status: 'suspended' }));
  const schedule: GraphNode = { ...node, key: 'schedule:s', kind: 'schedule', state: 'active', status: undefined };
  expect(nodeStatus(schedule)).toEqual(scheduleStatus({ paused: false, active: true }));
  expect(nodeStatus({ ...schedule, state: 'paused', live: undefined })).toEqual(
    scheduleStatus({ paused: true, active: false }),
  );
  expect(nodeStatus({ ...schedule, live: undefined, outcome: 'failed' })).toEqual(
    scheduleStatus({ paused: false, active: false, lastOutcome: 'failed' }),
  );
  // Green says on the graph that something is at work now, which a task that waits for its time is not.
  const enabled = nodeStatus({ ...schedule, live: undefined });
  expect(badge(enabled)).toEqual(['neutral', '启用']);
  expect(nodeStates).toContain(enabled);
});

test('taskStatus maps task states independently from sessionStatus', () => {
  expect(['open', 'achieved', 'dropped', 'other'].map(taskStatus)).toEqual([
    { tone: 'warn', label: '进行中' },
    { tone: 'ok', label: '已完成' },
    { tone: 'neutral', label: '不做了' },
    { tone: 'neutral', label: 'other' },
  ]);
});

test('the client connection of a machine is online, refused or offline, which is also what a machine without one shows', () => {
  // as: undefined is a machine without a client, which the server never sends.
  expect(
    (
      [
        { state: 'online', host: 'h', since: 1 },
        { state: 'refused', error: 'x' },
        { state: 'offline' },
        undefined,
      ] as ClientStatus[]
    ).map(clientStatus),
  ).toEqual([
    { tone: 'ok', label: '客户端在线' },
    { tone: 'error', label: '客户端被拒绝' },
    { tone: 'neutral', label: '客户端离线' },
    { tone: 'neutral', label: '客户端离线' },
  ]);
});

test('online machines are the enabled ones whose client is connected, whatever their last runtime poll returned', () => {
  const state = sampleState();
  expect(onlineMachines(state).map((m) => m.id)).toEqual(['m-1', 'm-2', 'm-5']);
  state.machines[2].client = { state: 'online', host: 'laptop-host', since: 1, release: null, failedReleases: [] };
  state.machines[0].client = { state: 'offline' };
  expect(onlineMachines(state).map((m) => m.id)).toEqual(['m-2', 'm-5']);
});

test('metrics count online machines, connected platforms, bindings and the agents the runtime reports on online machines', () => {
  const state = sampleState();
  expect(metrics(state)).toEqual({
    machinesOnline: 3,
    machines: 5,
    platformsConnected: 1,
    platforms: 2,
    bindings: 1,
    agents: 3,
  });
  // as: these agents hold only what metrics reads.
  state.machines[2].agents = [{ ref: 'w1:p1', attached: false, displayRef: 'w1:p1', status: 'idle' }] as ProcessInfo[];
  state.machines[3].agents = [{ ref: 'w1:p1', attached: false, displayRef: 'w1:p1', status: 'idle' }] as ProcessInfo[];
  expect(metrics(state).agents).toBe(3);
  state.machines[1].agents = [{ ref: 'w1:p1', attached: false, displayRef: 'w1:p1', status: 'idle' }] as ProcessInfo[];
  expect(metrics(state).agents).toBe(4);
});

test('metrics count an online machine whose first poll is still connecting, which has no agents yet', () => {
  const state = sampleState();
  // as: what a machine looked like before the server sent empty lists for it.
  delete (state.machines[1] as Partial<(typeof state.machines)[1]>).agents;
  expect(metrics(state)).toMatchObject({ machinesOnline: 3, agents: 3 });
});

test('a binding is usable while its platform app is connected and the machine of some agent configuration is online, since each topic gets one of them', () => {
  const state = sampleState();
  const binding = state.bindings[0];
  const machineDown = { tone: 'neutral', label: '机器未连接' };
  const onMachines = (...machineIds: string[]) => {
    state.agentConfigs = machineIds.map((machineId, i) => ({ ...state.agentConfigs[0], id: 'c-' + i, machineId }));
    return bindingStatus(binding, state);
  };
  expect(bindingStatus(binding, state)).toEqual({ tone: 'ok', label: '可用' });
  expect(onMachines('m-5')).toEqual({ tone: 'ok', label: '可用' });
  expect(onMachines('m-3', 'm-4', 'm-1')).toEqual({ tone: 'ok', label: '可用' });
  expect(onMachines('m-3')).toEqual(machineDown);
  expect(onMachines('m-3', 'm-4', 'removed')).toEqual(machineDown);
  expect(onMachines()).toEqual(machineDown);
  onMachines('m-1');
  state.apps[0].connection = 'reconnecting';
  expect(bindingStatus(binding, state)).toEqual({ tone: 'neutral', label: '等待平台连接' });
});

test('a binding that fixes an agent configuration is usable only while that configuration’s machine is online', () => {
  const state = sampleState();
  const binding = { ...state.bindings[0], agentConfigId: 'c-2' };
  state.agentConfigs[1] = { ...state.agentConfigs[1], machineId: 'm-3' };
  expect(bindingStatus(binding, state)).toEqual({ tone: 'neutral', label: '机器未连接' });
  state.agentConfigs[1] = { ...state.agentConfigs[1], machineId: 'm-2' };
  expect(bindingStatus(binding, state)).toEqual({ tone: 'ok', label: '可用' });
});

test('an agent configuration is named after its machine, kind and model, whichever of them it has', () => {
  expect(configName({ name: 'machine-a' }, 'claude', 'Seed')).toBe('machine-a · Claude · Seed');
  expect(configName({ name: 'machine-b' }, 'agy', '')).toBe('machine-b · Antigravity');
  expect(configName(undefined, 'codex', '')).toBe('Codex');
});

test('a repository is named by the last part of its address, whether ssh or https', () => {
  expect(
    ['git@github.com:example/webapp.git', 'https://github.example/a/portal/', 'ssh://git@host:2222/team/app.git'].map(
      repoName,
    ),
  ).toEqual(['webapp', 'portal', 'app']);
});

test('a chat type is labelled direct or group', () => {
  expect(['p2p', 'group'].map(chatTypeLabel)).toEqual(['私聊', '群聊']);
});

test('schedule mode and run outcome labels match display rules', () => {
  expect(scheduleModeLabel('run')).toBe('独立运行');
  expect(scheduleModeLabel('into', '告警跟进')).toBe('发进话题「告警跟进」');
  expect(scheduleModeLabel('into', null)).toBe('发进话题');
  expect(runOutcomeStatus('running')).toEqual({ tone: 'ok', label: '运行中' });
  expect(runOutcomeStatus('done')).toEqual({ tone: 'ok', label: '已完成' });
  expect(runOutcomeStatus('started')).toEqual({ tone: 'ok', label: '已运行' });
  expect(runOutcomeStatus('failed')).toEqual({ tone: 'error', label: '失败' });
  expect(runOutcomeStatus('skipped')).toEqual({ tone: 'neutral', label: '跳过' });
  expect(runOutcomeStatus('missed')).toEqual({ tone: 'neutral', label: '错过' });
});

test('an app avatar is served by the console API and versioned by its update time', () => {
  expect(avatarUrl({ id: 'app-1', avatar: { type: 'image/png', updatedAt: 5 } })).toBe('/api/apps/avatar?id=app-1&v=5');
  expect(avatarUrl({ id: 'a b&c', avatar: { type: 'image/png', updatedAt: 5 } })).toBe(
    '/api/apps/avatar?id=a%20b%26c&v=5',
  );
  expect(avatarUrl({ id: 'app-2' })).toBeNull();
  expect(avatarUrl(undefined)).toBeNull();
});

// as: these apps hold only what registrationView reads, and so do the registrations that view() takes.
const apps = [
  { id: 'app-1', name: '工作助手', enabled: true, connection: 'connected' },
  { id: 'app-2', name: '新应用', enabled: false, connection: 'disabled' },
] as ConsoleApp[];
type Registration = Partial<NonNullable<ConsoleState['registration']>>;
const view = (registration: Registration | null, local: Partial<Parameters<typeof registrationView>[2]> = {}) =>
  registrationView(registration as ConsoleState['registration'], apps, {
    opening: false,
    previousId: null,
    scanning: false,
    ...local,
  });

test('registration view: starting shows the spinner and the manual entry', () => {
  expect(view(null)).toEqual({
    opening: false,
    title: '在飞书中添加应用',
    subtitle: '',
    spinner: true,
    result: null,
    qr: null,
    message: '正在打开飞书…',
    link: null,
    scan: false,
    scanLabel: '手机扫码',
    retry: false,
    done: false,
    configure: false,
    manual: true,
  });
  expect(view({ id: 'r1', status: 'connecting', appId: 'app-2' })).toMatchObject({
    spinner: true,
    message: '正在连接…',
    done: false,
  });
});

test('registration view: pending links to Feishu and toggles the QR code', () => {
  const pending: Registration = {
    id: 'r1',
    status: 'pending',
    url: 'https://open.feishu.cn/page/x',
    qr: 'data:image/png;base64,qr',
  };
  expect(view(pending)).toMatchObject({
    spinner: true,
    qr: null,
    message: '等待飞书确认',
    link: pending.url,
    scan: true,
    scanLabel: '手机扫码',
  });
  expect(view(pending, { scanning: true })).toMatchObject({
    spinner: false,
    qr: pending.qr,
    scan: true,
    scanLabel: '收起二维码',
  });
  expect(view({ ...pending, qr: undefined })).toMatchObject({ scan: false, link: pending.url });
});

test('registration view: completed, or an already connected app, shows the app name and the done action', () => {
  const done = {
    spinner: false,
    result: 'success',
    title: '飞书已连接',
    subtitle: '工作助手',
    message: '已准备就绪',
    done: true,
    retry: false,
    configure: false,
    manual: false,
    link: null,
  };
  expect(view({ id: 'r1', status: 'completed', appId: 'app-1' })).toMatchObject(done);
  expect(view({ id: 'r1', status: 'connection_error', appId: 'app-1' })).toMatchObject(done);
  expect(view({ id: 'r1', status: 'completed', appId: 'app-2' })).toMatchObject({ done: true, subtitle: '新应用' });
});

test('registration view: failures offer retry; connection_error and needs_owner offer the app settings', () => {
  for (const [status, message] of [
    ['error', '暂时无法连接飞书'],
    ['expired', '二维码已过期'],
    ['denied', '未完成授权'],
    ['cancelled', '请重新添加'],
  ] as const) {
    expect(view({ id: 'r1', status })).toMatchObject({
      spinner: false,
      result: 'problem',
      message,
      retry: true,
      configure: false,
      done: false,
      manual: true,
    });
  }
  expect(view({ id: 'r1', status: 'connection_error', appId: 'app-2' })).toMatchObject({
    spinner: false,
    result: 'problem',
    message: '应用已添加，连接未成功',
    configure: true,
    retry: false,
  });
  expect(view({ id: 'r1', status: 'needs_owner', appId: 'app-2' })).toMatchObject({
    result: 'problem',
    message: '请设置可操作用户',
    configure: true,
  });
});

test('registration view: while opening, the previous finished registration is ignored until a new flow appears', () => {
  const previous: Registration = { id: 'r0', status: 'completed', appId: 'app-1' };
  expect(view(previous, { opening: true, previousId: 'r0' })).toMatchObject({
    opening: true,
    spinner: true,
    done: false,
    message: '正在打开飞书…',
  });
  expect(
    view({ ...previous, status: 'pending', url: 'https://open.feishu.cn/x' }, { opening: true, previousId: 'r0' }),
  ).toMatchObject({ opening: false, link: 'https://open.feishu.cn/x' });
  expect(view({ id: 'r1', status: 'error' }, { opening: true, previousId: 'r0' })).toMatchObject({
    opening: false,
    retry: true,
  });
  expect(view(null, { opening: true, previousId: undefined })).toMatchObject({ opening: true, spinner: true });
});

test('the SKILL.md of a skill read with its files is its UTF-8 text', () => {
  const text = '---\nname: deploy-notes\ndescription: 部署前后要检查的事项。\n---\n先看 CI 🚦\n';
  expect(skillText({ files: { 'SKILL.md': base64(text), 'scripts/run.sh': base64('echo\n') } })).toBe(text);
});

test('permission modes include dontAsk with its owner-facing explanation', () => {
  expect(permissionModes.find((m) => m.id === 'dontAsk')).toEqual({
    id: 'dontAsk',
    note: '不询问：没放行的操作一律拒绝',
  });
});

test('parseAllowedCommands accepts one multi-word command per line and rejects invalid syntax or excess items', () => {
  expect(parseAllowedCommands('butler route messages\n\n  mkdir -p images  \nnorn skill read\n')).toEqual({
    commands: ['butler route messages', 'mkdir -p images', 'norn skill read'],
  });
  expect(parseAllowedCommands('')).toEqual({ commands: [] });
  expect(parseAllowedCommands('mkdir -p images; rm -rf /').error).toContain('第 1 行');
  expect(parseAllowedCommands('echo $(whoami)').error).toContain('第 1 行');
  expect(parseAllowedCommands('a b c d e f g h i').error).toContain('8 个词');
  expect(parseAllowedCommands('git  status').error).toContain('一个空格');
  const sixtyOne = Array.from({ length: 61 }, (_, i) => `cmd-${i}`).join('\n');
  expect(parseAllowedCommands(sixtyOne).error).toContain('60');
});

test('apiRunStatus, apiRunFailureLabel and formatDuration map API run display values', () => {
  expect(['starting', 'running', 'done', 'failed'].map(apiRunStatus)).toEqual([
    { tone: 'warn', label: '运行中' },
    { tone: 'warn', label: '运行中' },
    { tone: 'ok', label: '完成' },
    { tone: 'error', label: '失败' },
  ]);
  expect(['start_failed', 'timeout', 'blocked', 'exited', 'interrupted'].map(apiRunFailureLabel)).toEqual([
    '没能启动',
    '超时',
    '停在等操作',
    'Agent 意外退出',
    'Bridge 重启时中断',
  ]);
  expect(formatDuration(500)).toBe('< 1 秒');
  expect(formatDuration(12_000)).toBe('12 秒');
  expect(formatDuration(83_000)).toBe('1 分 23 秒');
  expect(formatDuration(3_661_000)).toBe('1 小时 1 分 1 秒');
});

test('bindingStatus ignores apiOnly agent configurations when routing per task', () => {
  const state = sampleState();
  state.agentConfigs = [{ ...state.agentConfigs[0], id: 'c-api', machineId: 'm-1', apiOnly: true }];
  expect(bindingStatus(state.bindings[0], state)).toEqual({ tone: 'neutral', label: '机器未连接' });
});
