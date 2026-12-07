import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, test, vi } from 'vitest';
import type { ConsoleState, RuntimeStatus } from '../../console-state.ts';
import type { Machine, Skill } from '../../state.ts';
import { App } from './App.tsx';
import { assign } from './location.ts';
import { base64, bodyOf, callsTo, deferred, reply, sampleState, stubFetch } from './test/fixtures.ts';

// Navigation is replaced; reading and clearing the query string run against jsdom's real history.
vi.mock('./location.ts', async (importOriginal) => ({
  ...(await importOriginal()),
  assign: vi.fn(),
  replace: vi.fn(),
  reload: vi.fn(),
}));

afterEach(() => window.history.replaceState(null, '', '/'));

// Advances fake timers and lets pending fetch promises and React updates settle.
const flush = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));
const pageTitle = () => screen.getByRole('heading', { level: 1 }).textContent;
// In these tests, ! after a DOM query marks an element that the test has just rendered; the open dialog is one too, except where a test
// expects none and checks that with toBeNull.
const card = (name: string) => screen.getByText(name).closest('article')!;
const nav = (name: string) => screen.getByRole('button', { name: new RegExp(`^${name}`) });
const dialog = () => document.querySelector('dialog')!;
const avatar = '/api/apps/avatar?id=app-1&v=1700000000000';

test('polls every 4s, skips ticks while a refresh is pending and recovers after a failure', async () => {
  vi.useFakeTimers();
  let next: () => unknown = () => reply(sampleState());
  const fetch = stubFetch({ '/api/state': () => next() });
  render(<App />);
  await flush();
  expect(callsTo(fetch, '/api/state')).toBe(1);
  expect(screen.getByText('Bridge 在线')).toBeTruthy();

  const slow = deferred();
  next = () => slow.promise;
  await flush(4000);
  expect(callsTo(fetch, '/api/state')).toBe(2);
  await flush(8000);
  expect(callsTo(fetch, '/api/state')).toBe(2);

  slow.resolve(reply({ error: '请求失败' }, 500));
  await flush();
  expect(screen.getByText('连接中断')).toBeTruthy();
  expect(document.querySelector('.sidebar-footer .dot')!.classList.contains('bad')).toBe(true);

  next = () => reply(sampleState());
  await flush(4000);
  expect(callsTo(fetch, '/api/state')).toBe(3);
  expect(screen.getByText('Bridge 在线')).toBeTruthy();
  expect(document.querySelector('.sidebar-footer .dot')!.classList.contains('bad')).toBe(false);
});

test('an unauthenticated session shows the login page; a wrong key shows the error, a valid key opens the console', async () => {
  let authed = false;
  const fetch = stubFetch({
    '/api/state': () => (authed ? sampleState() : reply({ error: '请先登录' }, 401)),
    '/api/login': ({ key }: { key: string }) => {
      if (key !== 'right') return reply({ error: '访问密钥不正确' }, 401);
      authed = true;
      return { ok: true };
    },
  });
  const user = userEvent.setup();
  render(<App />);
  expect(await screen.findByRole('heading', { name: '登录管理台' })).toBeTruthy();
  // The panel holds the title and the form; the illustration holds only the route.
  expect([...document.querySelector('.login-body')!.children].map((el) => el.tagName)).toEqual(['H1', 'FORM']);
  expect([...document.querySelector('.login-visual')!.children].map((el) => el.className)).toEqual(['route']);

  await user.type(screen.getByLabelText('访问密钥'), 'wrong');
  await user.click(screen.getByRole('button', { name: '进入管理台' }));
  expect(await screen.findByText('访问密钥不正确')).toBeTruthy();
  expect(bodyOf(fetch, '/api/login')).toEqual({ key: 'wrong' });

  await user.clear(screen.getByLabelText('访问密钥'));
  await user.type(screen.getByLabelText('访问密钥'), 'right');
  await user.click(screen.getByRole('button', { name: '进入管理台' }));
  expect(await screen.findByRole('heading', { level: 1, name: '平台连接' })).toBeTruthy();
  expect(screen.getByText('bridge-host')).toBeTruthy();
});

test('a 401 from any request closes open dialogs and shows the login page', async () => {
  let authed = true;
  stubFetch({
    '/api/state': () => (authed ? sampleState() : reply({ error: '请先登录' }, 401)),
    '/api/machines/save': () => {
      authed = false;
      return reply({ error: '请先登录' }, 401);
    },
    '/api/login': () => {
      authed = true;
      return { ok: true };
    },
  });
  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole('button', { name: /^机器连接/ }));
  await user.click(screen.getByRole('button', { name: '+ 添加机器' }));
  await user.type(screen.getByLabelText('机器名称'), 'cpu9');
  await user.click(screen.getByRole('button', { name: '下一步' }));

  expect(await screen.findByRole('heading', { name: '登录管理台' })).toBeTruthy();
  expect(document.querySelector('dialog')).toBeNull();

  await user.type(screen.getByLabelText('访问密钥'), 'key');
  await user.click(screen.getByRole('button', { name: '进入管理台' }));
  expect(await screen.findByRole('heading', { level: 1, name: '机器连接' })).toBeTruthy();
  expect(document.querySelector('dialog')).toBeNull();
});

test('navigation switches the title, breadcrumb and page action, and closes the mobile sidebar', async () => {
  stubFetch({ '/api/state': sampleState() });
  const user = userEvent.setup();
  render(<App />);
  expect(await screen.findByRole('button', { name: '+ 添加飞书' })).toBeTruthy();
  expect(pageTitle()).toBe('平台连接');

  await user.click(screen.getByRole('button', { name: '打开导航' }));
  expect(document.querySelector('.sidebar')!.classList.contains('open')).toBe(true);
  await user.click(nav('机器连接'));
  expect(document.querySelector('.sidebar')!.classList.contains('open')).toBe(false);
  expect(pageTitle()).toBe('机器连接');
  expect(document.querySelector('.crumbs strong')!.textContent).toBe('机器连接');
  expect(screen.getByRole('button', { name: '+ 添加机器' })).toBeTruthy();

  await user.click(nav('会话绑定'));
  expect(pageTitle()).toBe('会话绑定');
  expect(document.querySelector('.heading button')).toBeNull();

  await user.click(nav('项目'));
  expect(pageTitle()).toBe('项目');
  expect(nav('项目').querySelector('b')!.textContent).toBe('2');
  expect(screen.getByRole('button', { name: '+ 新建项目' })).toBeTruthy();

  await user.click(nav('Agent 配置'));
  expect(pageTitle()).toBe('Agent 配置');
  expect(nav('Agent 配置').querySelector('b')!.textContent).toBe('2');
  expect(screen.getByRole('button', { name: '+ 新建 Agent 配置' })).toBeTruthy();

  await user.click(nav('Skills'));
  expect(pageTitle()).toBe('Skills');
  expect(nav('Skills').querySelector('b')!.textContent).toBe('2');
  expect(screen.getByRole('button', { name: '+ 新建 skill' })).toBeTruthy();

  await user.click(nav('连接日志'));
  expect(pageTitle()).toBe('连接日志');
  expect(document.querySelector('.heading button')).toBeNull();
  expect(screen.getByText('machine-b 已连接')).toBeTruthy();
});

test('the sidebar groups the pages into connections, work configuration and what is running', async () => {
  stubFetch({ '/api/state': sampleState() });
  render(<App />);
  await screen.findByRole('button', { name: '+ 添加飞书' });
  const groups = [...document.querySelectorAll('.sidebar .nav-label')].map((label) => [
    label.textContent,
    [...label.nextElementSibling!.querySelectorAll('button')].map((b) => b.textContent),
  ]);
  expect(groups).toEqual([
    ['连接管理', ['平台连接2', '机器连接5', '会话绑定1']],
    ['工作配置', ['项目2', 'Agent 配置2', 'Skills2']],
    ['运行情况', ['会话2', '自动化任务0', '连接日志']],
  ]);
});

test('the breadcrumb names the sidebar group of the page', async () => {
  stubFetch({ '/api/state': sampleState() });
  const user = userEvent.setup();
  render(<App />);
  await screen.findByRole('button', { name: '+ 添加飞书' });
  const crumbs = () => document.querySelector('.topbar .crumbs')!.textContent;
  for (const [button, crumb] of [
    ['项目2', '工作配置/项目'],
    ['Skills2', '工作配置/Skills'],
    ['连接日志', '运行情况/连接日志'],
    ['会话绑定1', '连接管理/会话绑定'],
  ]) {
    await user.click(within(document.querySelector<HTMLElement>('.sidebar')!).getByRole('button', { name: button }));
    expect(crumbs()).toBe(crumb);
  }
});

test('the topbar ends with the theme button', async () => {
  stubFetch({ '/api/state': sampleState() });
  const user = userEvent.setup();
  render(<App />);
  await screen.findByRole('button', { name: '+ 添加飞书' });
  const topbar = document.querySelector<HTMLElement>('.topbar')!;
  expect(topbar.lastElementChild).toBe(within(topbar).getByRole('button', { name: '主题：跟随系统' }));
  expect(topbar.textContent).toBe('连接管理/平台连接');
  await user.click(topbar.lastElementChild!);
  expect(document.documentElement.getAttribute('data-theme')).toBe('light');
});

test('page headings hold only their titles and the page action without redundant section headings', async () => {
  stubFetch({ '/api/state': sampleState() });
  const user = userEvent.setup();
  render(<App />);
  await screen.findByRole('button', { name: '+ 添加飞书' });
  const headings = () => [...document.querySelectorAll('.heading, .section-heading')].map((el) => el.textContent);
  expect(headings()).toEqual(['平台连接+ 添加飞书']);
  await user.click(nav('机器连接'));
  expect(headings()).toEqual(['机器连接+ 添加机器']);
  await user.click(nav('会话绑定'));
  expect(headings()).toEqual(['会话绑定']);
  await user.click(nav('项目'));
  expect(headings()).toEqual(['项目+ 新建项目']);
  await user.click(nav('Agent 配置'));
  expect(headings()).toEqual(['Agent 配置+ 新建 Agent 配置']);
  await user.click(nav('Skills'));
  expect(headings()).toEqual(['Skills+ 新建 skill']);
  await user.click(nav('自动化任务'));
  expect(headings()).toEqual(['自动化任务+ 新建自动化任务']);
  await user.click(nav('连接日志'));
  expect(headings()).toEqual(['连接日志']);
});

test('empty pages show only a short status', async () => {
  const state = {
    ...sampleState(),
    apps: [],
    machines: [],
    projects: [],
    agentConfigs: [],
    bindings: [],
    topics: [],
    skills: [],
    logs: [],
  };
  stubFetch({ '/api/state': state });
  const user = userEvent.setup();
  render(<App />);
  await screen.findByRole('button', { name: '+ 添加飞书' });
  expect(document.querySelector('.empty-state')!.textContent).toBe('暂无飞书应用');
  await user.click(nav('机器连接'));
  expect(document.querySelector('.empty-state')!.textContent).toBe('暂无机器');
  await user.click(nav('会话绑定'));
  expect(document.querySelector('.table-empty')!.textContent).toBe('暂无会话绑定');
  await user.click(nav('项目'));
  expect(document.querySelector('.empty-state')!.textContent).toBe('暂无项目');
  await user.click(nav('Agent 配置'));
  expect(document.querySelector('.empty-state')!.textContent).toBe('暂无 Agent 配置');
  await user.click(nav('Skills'));
  expect(document.querySelector('.empty-state')!.textContent).toBe('暂无 skill');
  await user.click(nav('连接日志'));
  expect(document.querySelector('.stream-empty')!.textContent).toBe('暂无事件');
});

test('machine cards list runtime agents with their status, mark agents without a session identity and offer no session actions', async () => {
  stubFetch({ '/api/state': sampleState() });
  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole('button', { name: /^机器连接/ }));

  const machineB = card('machine-b');
  const [reviewer, codex, blocked] = machineB.querySelectorAll<HTMLElement>('.agent-row');
  expect(within(reviewer).getByText('reviewer')).toBeTruthy();
  expect(within(reviewer).getByText('w1:p2 · /work')).toBeTruthy();
  expect(within(reviewer).getByText('运行中').classList.contains('warn')).toBe(true);
  expect(within(reviewer).queryByText('未识别 Agent 会话')).toBeNull();
  expect(within(codex).getByText('codex')).toBeTruthy();
  expect(within(codex).getByText('空闲').classList.contains('neutral')).toBe(true);
  expect(within(codex).getByText('未识别 Agent 会话')).toBeTruthy();
  expect(within(blocked).getByText('等待确认')).toBeTruthy();
  expect(machineB.querySelector('.facts')!.textContent).toBe('3个 Agentmachine-b-host上的客户端');
  expect(within(machineB).queryByRole('button', { name: '查看连接' })).toBeNull();
  expect(within(machineB).queryByRole('button', { name: /适配器/ })).toBeNull();
  expect(screen.getByText('Agent', { selector: '.metric span' }).nextElementSibling!.textContent).toBe('3');
});

test('machine cards show the runtime of the client and the status Bridge gets through it, with no connection type, address or session', async () => {
  stubFetch({ '/api/state': sampleState() });
  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole('button', { name: /^机器连接/ }));

  const names = ['machine-b', 'machine-c', 'laptop', 'cpu3', 'machine-d'];
  expect(names.map((name) => card(name).querySelector('.card-title p')?.textContent)).toEqual([
    '运行时 herdr',
    '运行时 herdr',
    undefined,
    undefined,
    undefined,
  ]);
  expect(names.map((name) => card(name).querySelector('.card-icon use')!.getAttribute('href'))).toEqual(
    names.map(() => '#i-server'),
  );
  expect(within(card('machine-b')).getByText('已连接').className).toBe('badge');
  expect(within(card('laptop')).getByText('已停用').classList.contains('neutral')).toBe(true);
  // A refused client leaves the runtime offline: the refusal is the only error on the card.
  const cpu3 = card('cpu3');
  expect(within(cpu3).getByText('离线').classList.contains('neutral')).toBe(true);
  expect([...cpu3.querySelectorAll('.card-error')].map((e) => e.textContent)).toEqual([
    '版本不一致：控制面协议 1，客户端协议 2',
  ]);
  // An online client whose runtime poll failed shows the failure.
  const machineD = card('machine-d');
  expect(within(machineD).getByText('连接失败').classList.contains('error')).toBe(true);
  expect(within(machineD).getByText('客户端在线')).toBeTruthy();
  expect(within(machineD).getByText('herdr: session default not found').className).toBe('card-error');
  expect(screen.getByText('机器在线', { selector: '.metric span' }).nextElementSibling!.textContent).toBe('3 / 5');
});

test('connecting or refreshing a machine reports whether the runtime connected, the client is still awaited, or the poll failed', async () => {
  const results: { [id: string]: RuntimeStatus } = {
    'm-1': { state: 'connected', agents: [] },
    'm-3': { state: 'offline', agents: [] },
    'm-5': { state: 'error', error: 'herdr: session default not found', agents: [] },
  };
  const fetch = stubFetch({
    '/api/state': sampleState(),
    '/api/machines/connect': ({ id }: Pick<Machine, 'id'>) => results[id],
  });
  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole('button', { name: /^机器连接/ }));
  const toast = () => screen.getByRole('status').textContent;

  await user.click(within(card('laptop')).getByRole('button', { name: '连接' }));
  expect(bodyOf(fetch, '/api/machines/connect')).toEqual({ id: 'm-3' });
  await waitFor(() => expect(toast()).toBe('机器已启用，等待客户端连接'));
  await user.click(within(card('machine-b')).getByRole('button', { name: '刷新' }));
  await waitFor(() => expect(toast()).toBe('机器已连接'));
  await user.click(within(card('machine-d')).getByRole('button', { name: '刷新' }));
  await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('连接未成功，查看错误信息'));
});

test('adding a machine saves its name, then goes straight on to generating the token of its client', async () => {
  const state = sampleState();
  const config = '{\n  "url": "ws://bridge-host:8080/api/client",\n  "token": "secret"\n}\n';
  const fetch = stubFetch({
    '/api/state': () => state,
    '/api/machines/save': ({ name, enabled }: Pick<Machine, 'name' | 'enabled'>) => {
      state.machines.push({
        id: 'm-6',
        name,
        enabled,
        hasToken: false,
        client: { state: 'offline' },
        state: 'offline',
        agents: [],
      });
      return { id: 'm-6' };
    },
    '/api/machines/token': () => {
      state.machines[5] = { ...state.machines[5], hasToken: true };
      return { config };
    },
  });
  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole('button', { name: /^机器连接/ }));
  await user.click(screen.getByRole('button', { name: '+ 添加机器' }));
  await user.type(screen.getByLabelText('机器名称'), 'cpu9');
  const before = callsTo(fetch, '/api/state');
  await user.click(screen.getByRole('button', { name: '下一步' }));

  expect(await screen.findByRole('heading', { name: '生成客户端 token' })).toBeTruthy();
  expect(document.querySelectorAll('dialog')).toHaveLength(1);
  expect(bodyOf(fetch, '/api/machines/save')).toEqual({ name: 'cpu9', enabled: true });
  await waitFor(() => expect(callsTo(fetch, '/api/state')).toBe(before + 1));
  expect(within(card('cpu9')).getByText('离线')).toBeTruthy();
  expect(within(card('cpu9')).getByText('客户端离线')).toBeTruthy();

  await user.click(within(dialog()).getByRole('button', { name: '生成' }));
  expect((await screen.findByLabelText<HTMLTextAreaElement>('客户端配置')).value).toBe(config);
  expect(bodyOf(fetch, '/api/machines/token')).toEqual({ id: 'm-6' });
  expect(document.querySelector('.dialog-head')!.textContent).toBe('cpu9 的客户端配置');
  await waitFor(() => expect(within(card('cpu9')).getByRole('button', { name: '重新生成 token' })).toBeTruthy());
});

test('editing a disabled machine saves it by its id, closes the dialog and fetches the machines again', async () => {
  const state = sampleState();
  const fetch = stubFetch({
    '/api/state': () => state,
    '/api/machines/save': ({ id, name, enabled }: Pick<Machine, 'id' | 'name' | 'enabled'>) => {
      state.machines[2] = { ...state.machines[2], name, enabled, state: 'offline' };
      return { id };
    },
  });
  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole('button', { name: /^机器连接/ }));
  await user.click(within(card('laptop')).getByRole('button', { name: '编辑' }));
  expect(screen.getByRole('heading', { name: '编辑机器' })).toBeTruthy();
  await user.clear(screen.getByLabelText('机器名称'));
  await user.type(screen.getByLabelText('机器名称'), 'laptop2');
  await user.click(screen.getByRole('button', { name: '保存并连接' }));

  await waitFor(() => expect(dialog()).toBeNull());
  expect(bodyOf(fetch, '/api/machines/save')).toEqual({ id: 'm-3', name: 'laptop2', enabled: true });
  await waitFor(() => expect(within(card('laptop2')).getByText('离线')).toBeTruthy());
});

test('machine cards show the connection of their client, online with its host, refused with the reason or offline, and generate its token; a new token comes after a warning, and the machines are fetched again', async () => {
  const state = sampleState();
  const config = '{\n  "url": "ws://bridge-host:8080/api/client",\n  "token": "secret"\n}\n';
  const fetch = stubFetch({
    '/api/state': () => state,
    '/api/machines/token': () => {
      state.machines[0] = {
        ...state.machines[0],
        client: { state: 'offline' },
        state: 'offline',
        agents: [],
      };
      return { config };
    },
  });
  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole('button', { name: /^机器连接/ }));
  const machineB = card('machine-b');
  expect(within(machineB).getByText('客户端在线').className).toBe('badge');
  expect(within(machineB.querySelector<HTMLElement>('.facts')!).getByText('machine-b-host').tagName).toBe('B');
  expect(within(card('machine-c')).getByText('客户端在线')).toBeTruthy();
  expect(card('machine-c').querySelector('.facts')!.textContent).toBe('0个 Agentmachine-c-host上的客户端');
  expect(within(card('laptop')).getByText('客户端离线').classList.contains('neutral')).toBe(true);
  expect(card('laptop').querySelector('.facts')!.textContent).toBe('0个 Agent');
  const cpu3 = card('cpu3');
  expect(within(cpu3).getByText('客户端被拒绝').classList.contains('error')).toBe(true);
  expect(within(cpu3).getByText('版本不一致：控制面协议 1，客户端协议 2').className).toBe('card-error');
  expect(within(card('laptop')).getByRole('button', { name: '生成 token' })).toBeTruthy();
  expect(within(card('machine-c')).getByRole('button', { name: '重新生成 token' })).toBeTruthy();
  expect(within(cpu3).getByRole('button', { name: '重新生成 token' })).toBeTruthy();

  await user.click(within(machineB).getByRole('button', { name: '重新生成 token' }));
  expect(screen.getByRole('heading', { name: '重新生成客户端 token' })).toBeTruthy();
  const before = callsTo(fetch, '/api/state');
  await user.click(screen.getByRole('button', { name: '重新生成' }));
  expect((await screen.findByLabelText<HTMLTextAreaElement>('客户端配置')).value).toBe(config);
  expect(bodyOf(fetch, '/api/machines/token')).toEqual({ id: 'm-1' });
  await waitFor(() => expect(within(card('machine-b')).getByText('客户端离线')).toBeTruthy());
  expect(within(card('machine-b')).getByText('离线')).toBeTruthy();
  expect(callsTo(fetch, '/api/state')).toBe(before + 1);
  await user.click(within(dialog()).getByRole('button', { name: '关闭' }));
  expect(dialog()).toBeNull();
});

test('a binding row says when every member of its group may write to the bot', async () => {
  const state = sampleState();
  state.bindings[0].access = 'members';
  stubFetch({ '/api/state': () => state });
  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole('button', { name: /^会话绑定/ }));
  const row = screen.getByText(state.bindings[0].name).closest('tr')!;
  expect(within(row).getByText('@机器人')).toBeTruthy();
  expect(within(row).getByText('群里所有人可用')).toBeTruthy();
});

test('binding rows show the chat, its default project and the status; a direct chat has its project chosen per task; the page holds only the bindings table', async () => {
  const state = sampleState();
  const [group] = state.bindings;
  state.bindings.push({
    id: 'b-2',
    name: '私聊',
    appId: 'app-1',
    chatId: 'oc_2',
    chatType: 'p2p',
    requireMention: false,
    enabled: true,
  });
  stubFetch({ '/api/state': () => state });
  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole('button', { name: /^会话绑定/ }));

  const row = screen.getByText(group.name).closest('tr')!;
  expect(within(row).getByText('群聊 · oc_1')).toBeTruthy();
  expect(within(row).getByText('工作助手')).toBeTruthy();
  expect(row.querySelector('img')!.getAttribute('src')).toBe(avatar);
  expect(within(row).getByText('webapp')).toBeTruthy();
  expect(within(row).getByText('@机器人')).toBeTruthy();
  expect(within(row).getByText('可用')).toBeTruthy();
  const direct = screen.getByText('私聊').closest('tr')!;
  expect(within(direct).getByText('私聊 · oc_2')).toBeTruthy();
  expect(within(direct).getByText('按任务自动选择')).toBeTruthy();
  expect(within(direct).getByText('全部消息')).toBeTruthy();
  expect([...document.querySelectorAll('th')].map((th) => th.textContent)).toEqual([
    '来源',
    '默认项目',
    '触发方式',
    '状态',
    '会话',
    '操作',
  ]);
  expect(screen.queryByText('最近投递')).toBeNull();
});

test('a binding row shows its fixed agent configuration under the project when one is set, and nothing extra without one', async () => {
  const state = sampleState();
  state.bindings.push({
    id: 'b-2',
    name: '告警巡检群',
    appId: 'app-1',
    chatId: 'oc_2',
    chatType: 'group',
    requireMention: false,
    enabled: true,
    defaultProjectId: 'p-2',
    agentConfigId: 'c-2',
  });
  stubFetch({ '/api/state': () => state });
  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole('button', { name: /^会话绑定/ }));

  const routed = screen.getByText('个人助手').closest('tr')!;
  expect(within(routed).queryByText(/Agent 配置/)).toBeNull();
  const fixed = screen.getByText('告警巡检群').closest('tr')!;
  expect(within(fixed).getByText('test')).toBeTruthy();
  expect(within(fixed).getByText('Agent 配置：machine-b · Codex')).toBeTruthy();
});

test('editing a binding changes its defaults by its id, closes the form and fetches the bindings again', async () => {
  const state = sampleState();
  const fetch = stubFetch({
    '/api/state': () => state,
    '/api/bindings/save': ({
      id,
      defaultProjectId,
      agentConfigId,
    }: {
      id: string;
      defaultProjectId: string;
      agentConfigId: string | null;
    }) => {
      state.bindings = state.bindings.map((b) =>
        b.id === id ? { ...b, defaultProjectId, agentConfigId: agentConfigId ?? undefined } : b,
      );
      return { ok: true };
    },
  });
  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole('button', { name: /^会话绑定/ }));
  await user.click(within(screen.getByText('个人助手').closest('tr')!).getByRole('button', { name: '编辑' }));
  expect(within(dialog()).getByRole('heading', { name: '编辑会话绑定' })).toBeTruthy();
  await user.selectOptions(screen.getByLabelText('默认项目'), 'test');
  await user.selectOptions(screen.getByLabelText('Agent 配置'), 'machine-b · Codex');
  const before = callsTo(fetch, '/api/state');
  await user.click(within(dialog()).getByRole('button', { name: '保存' }));
  await waitFor(() => expect(dialog()).toBeNull());
  expect(bodyOf(fetch, '/api/bindings/save')).toEqual({
    id: 'b-1',
    defaultProjectId: 'p-2',
    agentConfigId: 'c-2',
    requireMention: true,
    access: 'owner',
  });
  await waitFor(() => expect(callsTo(fetch, '/api/state')).toBe(before + 1));
  const row = screen.getByText('个人助手').closest('tr')!;
  expect(within(row).getByText('test')).toBeTruthy();
  expect(within(row).getByText('Agent 配置：machine-b · Codex')).toBeTruthy();
});

test('project cards show the name, how the topics share the directory, the description and what the project holds; they are created, edited and deleted from the page', async () => {
  const state = sampleState();
  state.projects[0].skills = ['deploy-notes'];
  const fetch = stubFetch({
    '/api/state': () => state,
    '/api/projects/save': (body: ConsoleState['projects'][number]) => {
      if (body.id) state.projects = state.projects.map((p) => (p.id === body.id ? { ...p, ...body } : p));
      else state.projects.push({ ...body, id: 'p-9', adopted: false });
      return { id: body.id || 'p-9' };
    },
    '/api/projects/remove': ({ id }: { id: string }) => {
      if (id === 'p-1') return reply({ error: '请先修改使用该项目的会话绑定' }, 400);
      state.projects = state.projects.filter((p) => p.id !== id);
      return { ok: true };
    },
  });
  const projectCard = (name: string) => screen.getByText(name, { selector: 'strong' }).closest('article')!;
  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole('button', { name: /^项目/ }));

  const webapp = projectCard('webapp');
  expect(webapp.querySelector('.card-icon use')!.getAttribute('href')).toBe('#i-folder');
  expect(within(webapp).getByText('每个话题独立')).toBeTruthy();
  expect(within(webapp).getByText('示例服务')).toBeTruthy();
  expect(within(webapp).getByText('个仓库').querySelector('b')!.textContent).toBe('1');
  expect(within(webapp).getByText('个 skill').querySelector('b')!.textContent).toBe('1');
  expect(within(projectCard('test')).getByText('所有话题共用')).toBeTruthy();
  expect(within(projectCard('test')).getByText('个仓库').querySelector('b')!.textContent).toBe('0');

  await user.click(screen.getByRole('button', { name: '+ 新建项目' }));
  await user.type(screen.getByLabelText('项目名称'), 'portal');
  const before = callsTo(fetch, '/api/state');
  await user.click(within(dialog()).getByRole('button', { name: '保存' }));
  await waitFor(() => expect(dialog()).toBeNull());
  expect(bodyOf(fetch, '/api/projects/save')).toMatchObject({ name: 'portal', workMode: 'isolated' });
  await waitFor(() => expect(callsTo(fetch, '/api/state')).toBe(before + 1));
  expect(within(projectCard('portal')).getByText('每个话题独立')).toBeTruthy();

  await user.click(within(projectCard('test')).getByRole('button', { name: '编辑' }));
  expect(within(dialog()).getByRole('heading', { name: '编辑项目' })).toBeTruthy();
  await user.type(screen.getByLabelText('描述'), '测试用');
  await user.click(within(dialog()).getByRole('button', { name: '保存' }));
  await waitFor(() => expect(dialog()).toBeNull());
  expect(bodyOf(fetch, '/api/projects/save')).toMatchObject({ id: 'p-2', description: '测试用' });
  expect(await screen.findByText('测试用')).toBeTruthy();

  await user.click(within(projectCard('webapp')).getByRole('button', { name: '删除' }));
  await user.click(within(dialog()).getByRole('button', { name: '删除' }));
  await waitFor(() => expect(dialog()).toBeNull());
  expect(bodyOf(fetch, '/api/projects/remove')).toEqual({ id: 'p-1' });
  expect((await screen.findByRole('alert')).textContent).toBe('请先修改使用该项目的会话绑定');
  expect(projectCard('webapp')).toBeTruthy();
  await user.click(within(projectCard('portal')).getByRole('button', { name: '删除' }));
  await user.click(within(dialog()).getByRole('button', { name: '删除' }));
  await waitFor(() => expect(dialog()).toBeNull());
  expect(bodyOf(fetch, '/api/projects/remove')).toEqual({ id: 'p-9' });
  await waitFor(() => expect(screen.queryByText('portal')).toBeNull());
});

test('agent configuration cards show the machine, type, model, permission mode, description, members marker, default tag and allowed commands; they are created, edited, made default and deleted from the page', async () => {
  const state = sampleState();
  state.agentConfigs[0].model = 'Seed';
  state.agentConfigs[0].allowedCommands = ['helper'];
  state.agentConfigs[0].description = '写代码和改需求';
  state.agentConfigs[0].openToMembers = true;
  const fetch = stubFetch({
    '/api/state': () => state,
    '/api/agent-configs/save': (body: ConsoleState['agentConfigs'][number]) => {
      if (body.id) state.agentConfigs = state.agentConfigs.map((c) => (c.id === body.id ? { ...c, ...body } : c));
      else state.agentConfigs.push({ ...body, id: 'c-9' });
      return { id: body.id || 'c-9' };
    },
    '/api/agent-configs/default': ({ id }: { id: string }) => {
      state.defaultAgentConfigId = id;
      return { ok: true };
    },
    '/api/agent-configs/remove': ({ id }: { id: string }) => {
      if (id === state.defaultAgentConfigId)
        return reply({ error: '这是默认的 Agent 配置，先把另一套设为默认再删除。' }, 400);
      state.agentConfigs = state.agentConfigs.filter((c) => c.id !== id);
      return { ok: true };
    },
  });
  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole('button', { name: /^Agent 配置/ }));

  expect(screen.getByText('开话题时按任务自动选择 Agent 配置，选不出来时用默认的那套。')).toBeTruthy();

  const claude = card('machine-b · Claude');
  expect(claude.querySelector('.card-icon use')!.getAttribute('href')).toBe('#i-terminal');
  expect([...claude.querySelectorAll('.card-title p span')].map((s) => s.textContent)).toEqual([
    'machine-b',
    'Claude',
    'Seed',
  ]);
  expect(within(claude).getByText('默认').className).toBe('badge');
  expect(within(claude).queryByRole('button', { name: '设为默认' })).toBeNull();
  expect(within(claude).getByText('default')).toBeTruthy();
  expect(within(claude).getByText('成员可用')).toBeTruthy();
  expect(within(claude).getByText('写代码和改需求')).toBeTruthy();
  expect(within(claude).getByText('只允许执行的命令')).toBeTruthy();
  expect(within(claude).getByText('helper')).toBeTruthy();
  const codex = card('machine-b · Codex');
  expect(codex.querySelector('.card-title p')).toBeNull(); // Its name already says machine and kind.
  expect(codex.querySelector('.badge')).toBeNull();
  expect(within(codex).queryByText('成员可用')).toBeNull();
  expect(within(codex).getByRole('button', { name: '设为默认' })).toBeTruthy();
  expect(within(codex).queryByText('只允许执行的命令')).toBeNull();

  await user.click(within(claude).getByRole('button', { name: '删除' }));
  await user.click(within(dialog()).getByRole('button', { name: '删除' }));
  await waitFor(() => expect(dialog()).toBeNull());
  expect(bodyOf(fetch, '/api/agent-configs/remove')).toEqual({ id: 'c-1' });
  expect((await screen.findByRole('alert')).textContent).toBe('这是默认的 Agent 配置，先把另一套设为默认再删除。');

  const beforeDefault = callsTo(fetch, '/api/state');
  await user.click(within(codex).getByRole('button', { name: '设为默认' }));
  expect(bodyOf(fetch, '/api/agent-configs/default')).toEqual({ id: 'c-2' });
  await waitFor(() => expect(callsTo(fetch, '/api/state')).toBe(beforeDefault + 1));
  expect(within(card('machine-b · Codex')).getByText('默认').className).toBe('badge');
  expect(within(card('machine-b · Codex')).queryByRole('button', { name: '设为默认' })).toBeNull();
  expect(within(card('machine-b · Claude')).getByRole('button', { name: '设为默认' })).toBeTruthy();

  await user.click(screen.getByRole('button', { name: '+ 新建 Agent 配置' }));
  await user.selectOptions(screen.getByLabelText('机器'), 'machine-c');
  const before = callsTo(fetch, '/api/state');
  await user.click(within(dialog()).getByRole('button', { name: '保存' }));
  await waitFor(() => expect(dialog()).toBeNull());
  expect(bodyOf(fetch, '/api/agent-configs/save')).toEqual({
    name: 'machine-c · Claude',
    machineId: 'm-2',
    kind: 'claude',
    permissionMode: 'default',
    allowedCommands: [],
    description: '',
    openToMembers: false,
  });
  await waitFor(() => expect(callsTo(fetch, '/api/state')).toBe(before + 1));
  expect(card('machine-c · Claude')).toBeTruthy();

  await user.click(within(card('machine-b · Codex')).getByRole('button', { name: '编辑' }));
  expect(within(dialog()).getByRole('heading', { name: '编辑 Agent 配置' })).toBeTruthy();
  await user.type(screen.getByLabelText('模型'), 'gpt-5');
  await user.click(within(dialog()).getByRole('button', { name: '保存' }));
  await waitFor(() => expect(dialog()).toBeNull());
  expect(bodyOf(fetch, '/api/agent-configs/save')).toEqual({
    id: 'c-2',
    name: 'machine-b · Codex · gpt-5',
    machineId: 'm-1',
    kind: 'codex',
    model: 'gpt-5',
    description: '',
    openToMembers: false,
  });

  await user.click(within(card('machine-c · Claude')).getByRole('button', { name: '删除' }));
  await user.click(within(dialog()).getByRole('button', { name: '删除' }));
  await waitFor(() => expect(dialog()).toBeNull());
  expect(bodyOf(fetch, '/api/agent-configs/remove')).toEqual({ id: 'c-9' });
  await waitFor(() => expect(screen.queryByText('machine-c · Claude')).toBeNull());
});

test('sessions page defaults to non-closed topics, switches to all, filters by source, and shows empty states', async () => {
  const state = sampleState();
  state.bindings.push({
    id: 'b-2',
    name: '值班群',
    appId: 'app-1',
    chatId: 'oc_2',
    chatType: 'group',
    requireMention: false,
    enabled: true,
    defaultProjectId: 'p-2',
  });
  state.topics.push(
    {
      id: 't-3',
      bindingId: 'b-1',
      appId: 'app-1',
      chatId: 'oc_1',
      rootId: 'om_3',
      machineId: 'm-1',
      agent: 'w1:p7',
      agentName: 'feishu-t3',
      title: '历史重构任务',
      state: 'closed',
      error: '',
      replySeq: 0,
      createdAt: Date.UTC(2026, 8, 27, 1, 0),
    },
    {
      id: 't-4',
      bindingId: 'b-2',
      appId: 'app-1',
      chatId: 'oc_2',
      rootId: 'om_4',
      machineId: 'm-2',
      agent: 'w2:p1',
      agentName: 'feishu-t4',
      title: '巡检告警排查',
      state: 'closed',
      error: '',
      replySeq: 0,
      createdAt: Date.UTC(2026, 8, 26, 1, 0),
    },
  );
  stubFetch({ '/api/state': state });
  const user = userEvent.setup();
  render(<App />);

  // Sidebar count reflects only non-closed topics (t-1 ready, t-2 failed).
  await user.click(await screen.findByRole('button', { name: '会话2' }));
  const rows = () => [...document.querySelectorAll<HTMLElement>('.sessions-table tbody tr')];

  // Default scope is 未结束: newest first, excluding closed topics.
  expect(rows().map((r) => r.querySelector('.session-title-button')?.textContent)).toEqual(['升级依赖', '修复登录页']);
  expect(within(rows()[0]).getByText('失败').classList.contains('error')).toBe(true);
  expect(within(rows()[0]).getByText('agent target pane w1:p6 is not an available shell')).toBeTruthy();
  expect(within(rows()[1]).getByText('运行中').className).toBe('badge');
  expect(rows()[1].querySelector('time')!.getAttribute('datetime')).toBe('2026-09-28T01:02:00.000Z');

  // Filter by a source with only closed topics -> empty state for 未结束.
  await user.selectOptions(screen.getByLabelText('来源'), 'b-2');
  expect(screen.getByText('没有未结束的会话')).toBeTruthy();

  // Switch to 全部 -> closed topic in b-2 appears with neutral badge.
  await user.click(screen.getByRole('button', { name: '全部' }));
  expect(rows().map((r) => r.querySelector('.session-title-button')?.textContent)).toEqual(['巡检告警排查']);
  expect(within(rows()[0]).getByText('已结束').classList.contains('neutral')).toBe(true);

  // Switch source back to 全部来源 -> all 4 topics appear newest first.
  await user.selectOptions(screen.getByLabelText('来源'), '');
  expect(rows().map((r) => r.querySelector('.session-title-button')?.textContent)).toEqual([
    '升级依赖',
    '修复登录页',
    '历史重构任务',
    '巡检告警排查',
  ]);
});

test('bindings page shows session counts and jumps to sessions page pre-filtered by that binding', async () => {
  const state = sampleState();
  state.bindings.push({
    id: 'b-empty',
    name: '空群',
    appId: 'app-1',
    chatId: 'oc_empty',
    chatType: 'group',
    requireMention: true,
    enabled: true,
    defaultProjectId: 'p-1',
  });
  stubFetch({ '/api/state': state });
  const user = userEvent.setup();
  render(<App />);

  await user.click(await screen.findByRole('button', { name: /^会话绑定/ }));
  expect(document.querySelector('.topics-row')).toBeNull();

  // b-1 has 1 ready and 2 total; b-empty has no topics so shows no count.
  const emptyRow = screen.getByText('空群').closest('tr')!;
  expect(within(emptyRow).queryByText(/运行中/)).toBeNull();

  await user.click(screen.getByRole('button', { name: '运行中 1 · 共 2' }));
  expect(screen.getByRole('heading', { name: '会话' })).toBeTruthy();
  expect(screen.getByLabelText<HTMLSelectElement>('来源').value).toBe('b-1');
});

test('clicking a session opens its detail dialog with task, location, Feishu link, transcript, and error states', async () => {
  const state = sampleState();
  state.topics.push(
    {
      id: 't-offline',
      bindingId: 'b-1',
      appId: 'app-1',
      chatId: 'oc_1',
      rootId: 'om_3',
      machineId: 'm-1',
      agent: 'w1:p7',
      agentName: 'feishu-t3',
      title: '离线机器会话',
      state: 'ready',
      error: '',
      replySeq: 0,
      createdAt: Date.UTC(2026, 8, 27, 1, 0),
    },
    {
      id: 't-missing',
      bindingId: 'b-1',
      appId: 'app-1',
      chatId: 'oc_1',
      rootId: 'om_4',
      machineId: 'm-1',
      agent: 'w1:p8',
      agentName: 'feishu-t4',
      title: '缺文件会话',
      state: 'ready',
      error: '',
      replySeq: 0,
      createdAt: Date.UTC(2026, 8, 26, 1, 0),
    },
    {
      id: 't-err',
      bindingId: 'b-1',
      appId: 'app-1',
      chatId: 'oc_1',
      rootId: 'om_5',
      machineId: 'm-1',
      agent: 'w1:p9',
      agentName: 'feishu-t5',
      title: '读取报错会话',
      state: 'ready',
      error: '',
      replySeq: 0,
      createdAt: Date.UTC(2026, 8, 25, 1, 0),
    },
  );
  stubFetch({
    '/api/state': state,
    '/api/topics/detail?id=t-1': {
      id: 't-1',
      title: '修复登录页',
      state: 'ready',
      error: '',
      createdAt: Date.UTC(2026, 8, 28, 1, 2),
      chatName: '个人助手',
      chatType: 'group',
      projectName: 'webapp',
      agentConfigName: 'machine-b · Claude',
      machineName: 'machine-b',
      agentName: 'feishu-t1',
      agent: 'w1:p5',
      kind: 'claude',
      branch: 'fix/login',
      adopted: false,
      task: { goal: '修复登录页提交按钮无响应', state: 'open' },
      feishuUrl: 'https://applink.feishu.cn/client/thread/open?open_chat_id=oc_1&open_thread_id=omt_1',
      feishuUrlKind: 'thread',
      transcript: {
        status: 'ok',
        incomplete: false,
        entries: [
          { from: 'owner', at: '2026-09-28T01:02:00Z', text: '帮忙看下登录页按钮', truncated: 'start' },
          { from: 'agent', at: '2026-09-28T01:03:00Z', text: '已经修复并补了单测', truncated: 'end' },
        ],
      },
    },
    '/api/topics/detail?id=t-2': {
      id: 't-2',
      title: '升级依赖',
      state: 'failed',
      error: 'agent target pane w1:p6 is not an available shell',
      createdAt: Date.UTC(2026, 8, 29, 3, 4),
      chatName: '个人助手',
      machineName: 'machine-b',
      agentName: 'feishu-t2',
      agent: '',
      adopted: false,
      transcript: { status: 'no_session' },
    },
    '/api/topics/detail?id=t-offline': {
      id: 't-offline',
      title: '离线机器会话',
      state: 'ready',
      error: '',
      createdAt: Date.UTC(2026, 8, 27, 1, 0),
      chatName: '个人助手',
      machineName: 'machine-b',
      agentName: 'feishu-t3',
      agent: 'w1:p7',
      adopted: false,
      transcript: { status: 'offline', machineName: 'machine-b' },
    },
    '/api/topics/detail?id=t-missing': {
      id: 't-missing',
      title: '缺文件会话',
      state: 'ready',
      error: '',
      createdAt: Date.UTC(2026, 8, 26, 1, 0),
      chatName: '个人助手',
      machineName: 'machine-b',
      agentName: 'feishu-t4',
      agent: 'w1:p8',
      adopted: false,
      transcript: { status: 'not_found' },
    },
    '/api/topics/detail?id=t-err': {
      id: 't-err',
      title: '读取报错会话',
      state: 'ready',
      error: '',
      createdAt: Date.UTC(2026, 8, 25, 1, 0),
      chatName: '个人助手',
      machineName: 'machine-b',
      agentName: 'feishu-t5',
      agent: 'w1:p9',
      adopted: false,
      transcript: { status: 'error', message: '权限不足' },
    },
  });
  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole('button', { name: /^会话\d/ }));

  // Open t-1: full detail with transcript and Feishu link.
  await user.click(screen.getByRole('button', { name: '修复登录页' }));
  const d = await waitFor(() => dialog()!);
  expect(await within(d).findByText('修复登录页提交按钮无响应')).toBeTruthy();
  expect(within(d).getByText('进行中')).toBeTruthy();
  expect(within(d).getByText('fix/login')).toBeTruthy();
  expect(within(d).getByText('最近 100 条，只含收到的消息和最终回复')).toBeTruthy();
  expect(within(d).getByText('收到')).toBeTruthy();
  const transcriptTexts = [...d.querySelectorAll('.transcript-text')].map((el) => el.textContent);
  expect(transcriptTexts).toEqual(['（前面已截断）帮忙看下登录页按钮', '已经修复并补了单测（已截断）']);
  const link = within(d).getByRole('link', { name: /在飞书中打开/ });
  expect(link.getAttribute('href')).toBe(
    'https://applink.feishu.cn/client/thread/open?open_chat_id=oc_1&open_thread_id=omt_1',
  );
  await user.click(within(d).getByRole('button', { name: '关闭' }));

  // Check each unavailable transcript reason.
  for (const [title, expectedMessage] of [
    ['升级依赖', '这个会话没有对话记录'],
    ['离线机器会话', '机器 machine-b 不在线，读不到对话记录'],
    ['缺文件会话', '这台机器上找不到这个会话的记录文件'],
    ['读取报错会话', '读取对话记录失败：权限不足'],
  ]) {
    await user.click(screen.getByRole('button', { name: title }));
    const open = await waitFor(() => dialog()!);
    expect(await within(open).findByText(expectedMessage)).toBeTruthy();
    await user.click(within(open).getByRole('button', { name: '关闭' }));
  }
});

test('skill cards show the name, the description and whether the skill is loaded by default or read on demand; the card switches between the two, only a skill read on demand can be removed, and editing reads the skill before its form opens', async () => {
  const state = sampleState();
  const text = '---\nname: deploy-notes\ndescription: 部署前后要检查的事项。\n---\n先看 CI。\n';
  const fetch = stubFetch({
    '/api/state': () => state,
    '/api/skills/preload': ({ name, preload }: Pick<Skill, 'name' | 'preload'>) => {
      state.skills = state.skills.map((s) => (s.name === name ? { ...s, preload } : s));
      return { ok: true };
    },
    '/api/skills/remove': ({ name }: Pick<Skill, 'name'>) => {
      state.skills = state.skills.filter((s) => s.name !== name);
      return { ok: true };
    },
    '/api/skills/read?name=deploy-notes': {
      ...state.skills[1],
      files: { 'SKILL.md': base64(text), 'scripts/check.sh': base64('echo\n') },
    },
  });
  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole('button', { name: /^Skills/ }));
  const toast = () => screen.getByRole('status').textContent;

  const schedule = card('bridge-schedule');
  expect(schedule.querySelector('.card-icon use')!.getAttribute('href')).toBe('#i-skill');
  expect(within(schedule).getByText('在飞书话题里用定时任务做事时使用。')).toBeTruthy();
  expect(within(schedule).getByText('默认加载').className).toBe('badge');
  expect(within(schedule).getByRole('button', { name: '设为按需读取' })).toBeTruthy();
  expect(within(schedule).queryByRole('button', { name: '删除' })).toBeNull();
  const notes = card('deploy-notes');
  expect(within(notes).getByText('按需读取').classList.contains('neutral')).toBe(true);
  expect(within(notes).getByRole('button', { name: '删除' })).toBeTruthy();

  await user.click(within(notes).getByRole('button', { name: '设为默认加载' }));
  expect(bodyOf(fetch, '/api/skills/preload')).toEqual({ name: 'deploy-notes', preload: true });
  await waitFor(() => expect(within(card('deploy-notes')).getByText('默认加载')).toBeTruthy());
  expect(toast()).toBe('deploy-notes 已设为默认加载');
  await user.click(within(card('bridge-schedule')).getByRole('button', { name: '设为按需读取' }));
  expect(bodyOf(fetch, '/api/skills/preload')).toEqual({ name: 'bridge-schedule', preload: false });
  await waitFor(() => expect(toast()).toBe('bridge-schedule 已设为按需读取'));
  await user.click(await within(card('bridge-schedule')).findByRole('button', { name: '删除' }));
  await user.click(within(dialog()).getByRole('button', { name: '删除' }));
  await waitFor(() => expect(dialog()).toBeNull());
  expect(bodyOf(fetch, '/api/skills/remove')).toEqual({ name: 'bridge-schedule' });
  await waitFor(() => expect(screen.queryByText('bridge-schedule')).toBeNull());

  await user.click(within(card('deploy-notes')).getByRole('button', { name: '编辑' }));
  expect(await screen.findByRole('heading', { name: '编辑 deploy-notes' })).toBeTruthy();
  expect(screen.getByLabelText<HTMLTextAreaElement>('SKILL.md').value).toBe(text);
  expect(within(dialog()).getByText('scripts/check.sh')).toBeTruthy();
});

test('adding a skill saves it as a new one, closes the form and fetches the skills again', async () => {
  const state = sampleState();
  const fetch = stubFetch({
    '/api/state': () => state,
    '/api/skills/save': ({ name }: Pick<Skill, 'name'>) => {
      state.skills = [...state.skills, { name, description: '新的', preload: false, digest: 'c'.repeat(64) }];
      return { ok: true };
    },
  });
  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole('button', { name: /^Skills/ }));
  await user.click(screen.getByRole('button', { name: '+ 新建 skill' }));
  expect(within(dialog()).getByRole('heading', { name: '新建 skill' })).toBeTruthy();
  await user.type(screen.getByLabelText('skill 名称'), 'release-check');
  const before = callsTo(fetch, '/api/state');
  await user.click(within(dialog()).getByRole('button', { name: '保存' }));
  await waitFor(() => expect(dialog()).toBeNull());
  expect(bodyOf(fetch, '/api/skills/save')).toEqual({
    name: 'release-check',
    text: '---\nname: \ndescription: \n---\n',
    create: true,
  });
  await waitFor(() => expect(callsTo(fetch, '/api/state')).toBe(before + 1));
  expect(within(card('release-check')).getByText('新的')).toBeTruthy();
});

test('only disabled apps and machines offer configure/edit and remove', async () => {
  stubFetch({ '/api/state': sampleState() });
  const user = userEvent.setup();
  render(<App />);
  await screen.findByText('工作助手');

  const enabledApp = card('工作助手');
  expect(within(enabledApp).getByRole('button', { name: '停用' })).toBeTruthy();
  expect(within(enabledApp).queryByRole('button', { name: '配置' })).toBeNull();
  expect(within(enabledApp).queryByRole('button', { name: '移除' })).toBeNull();
  const disabledApp = card('备用应用');
  expect(within(disabledApp).getByRole('button', { name: '启用连接' })).toBeTruthy();
  expect(within(disabledApp).getByRole('button', { name: '移除' })).toBeTruthy();

  await user.click(within(disabledApp).getByRole('button', { name: '配置' }));
  expect(screen.getByRole('heading', { name: '应用配置' })).toBeTruthy();
  expect(screen.getByLabelText<HTMLInputElement>('App ID').value).toBe('cli_spare');
  await user.click(screen.getByRole('button', { name: '取消' }));
  expect(document.querySelector('dialog')).toBeNull();

  await user.click(nav('机器连接'));
  expect(within(card('machine-b')).queryByRole('button', { name: '编辑' })).toBeNull();
  expect(within(card('machine-b')).getByRole('button', { name: '断开' })).toBeTruthy();
  expect(within(card('laptop')).getByRole('button', { name: '编辑' })).toBeTruthy();
  expect(within(card('laptop')).getByRole('button', { name: '移除' })).toBeTruthy();
  expect(within(card('laptop')).getByRole('button', { name: '连接' })).toBeTruthy();
});

test('card actions disable their button while pending; a new toast replaces the old one and hides after 6.5s', async () => {
  vi.useFakeTimers();
  const verify = deferred();
  const fetch = stubFetch({
    '/api/state': sampleState(),
    '/api/apps/test': () => verify.promise,
    '/api/apps/toggle': reply({ error: '连接失败：凭证无效' }, 400),
  });
  render(<App />);
  await flush();

  const verifyButton = within(card('工作助手')).getByRole<HTMLButtonElement>('button', { name: '验证凭证' });
  fireEvent.click(verifyButton);
  await flush();
  expect(verifyButton.disabled).toBe(true);
  verify.resolve(reply({ ok: true }));
  await flush();
  expect(verifyButton.disabled).toBe(false);
  expect(bodyOf(fetch, '/api/apps/test')).toEqual({ id: 'app-1' });
  const toast = screen.getByRole('status');
  expect(toast.textContent).toBe('应用凭证验证通过');
  expect(toast.classList.contains('hidden')).toBe(false);

  await flush(3000);
  fireEvent.click(within(card('工作助手')).getByRole('button', { name: '停用' }));
  await flush();
  expect(bodyOf(fetch, '/api/apps/toggle')).toEqual({ id: 'app-1', enabled: false });
  expect(toast.textContent).toBe('连接失败：凭证无效');

  await flush(6000);
  expect(toast.classList.contains('hidden')).toBe(false);
  await flush(500);
  expect(toast.classList.contains('hidden')).toBe(true);
});

test('schedules page shows empty state and renders schedules with run outcomes and conclusions', async () => {
  const empty = sampleState();
  stubFetch({ '/api/state': empty });
  const user = userEvent.setup();
  const { unmount } = render(<App />);
  await screen.findByText('工作助手');
  await user.click(nav('自动化任务'));
  expect(screen.getByText('还没有自动化任务')).toBeTruthy();
  unmount();
  window.history.replaceState(null, '', '/');

  const populated = sampleState();
  populated.schedules = [
    {
      id: '11111111-0000-4000-8000-000000000001',
      bindingId: 'b-1',
      mode: 'run',
      trigger: 'cron',
      cron: '0 * * * *',
      timeZone: 'Asia/Shanghai',
      task: '每小时巡检告警',
      paused: false,
      createdBy: {},
      createdAt: Date.UTC(2026, 10, 6, 0, 0),
      handledUntil: Date.UTC(2026, 10, 6, 1, 0),
      count: 2,
      phrase: '每小时整点',
      next: Date.UTC(2026, 10, 6, 2, 0),
      active: false,
      runs: [
        {
          due: Date.UTC(2026, 10, 6, 0, 0),
          at: Date.UTC(2026, 10, 6, 0, 0),
          outcome: 'failed',
          n: 1,
          reason: '运行超过 30 分钟超时，已中止',
        },
        {
          due: Date.UTC(2026, 10, 6, 1, 0),
          at: Date.UTC(2026, 10, 6, 1, 0),
          outcome: 'done',
          n: 2,
          sentCount: 1,
          conclusion: '发现 1 条 5xx 告警并已发群通知',
        },
      ],
    },
  ];
  stubFetch({ '/api/state': populated });
  render(<App />);
  await screen.findByText('工作助手');
  await user.click(nav('自动化任务'));
  expect(screen.getByText('每小时巡检告警')).toBeTruthy();
  expect(screen.getByText('独立运行')).toBeTruthy();
  expect(screen.getByText('已完成')).toBeTruthy();
  expect(screen.getByText('发现 1 条 5xx 告警并已发群通知')).toBeTruthy();
  await user.click(screen.getByRole('button', { name: '查看全部记录（2）' }));
  expect(within(dialog()).getByText('失败')).toBeTruthy();
  expect(screen.getByText('运行超过 30 分钟超时，已中止')).toBeTruthy();
});

test('adding Feishu opens /connect synchronously in the click and falls back to same-tab navigation when the popup is blocked', async () => {
  vi.useFakeTimers();
  stubFetch({ '/api/state': sampleState() });
  const open = vi.spyOn(window, 'open').mockReturnValue(null);
  render(<App />);
  await flush();

  fireEvent.click(screen.getByRole('button', { name: '+ 添加飞书' }));
  expect(open).toHaveBeenCalledWith('/connect', '_blank');
  expect(assign).toHaveBeenCalledWith('/connect');
});

test('the registration dialog polls every 1.2s while open and finishes on the platforms page', async () => {
  vi.useFakeTimers();
  const state = sampleState();
  // as: the registrations here hold only what the dialog reads.
  state.registration = { id: 'r0', status: 'completed', appId: 'app-1' } as ConsoleState['registration'];
  const fetch = stubFetch({ '/api/state': () => state });
  const open = vi.spyOn(window, 'open').mockReturnValue({} as Window); // as: the window that opened, which App only tests for.
  render(<App />);
  await flush();

  fireEvent.click(screen.getByRole('button', { name: '+ 添加飞书' }));
  expect(open).toHaveBeenCalledWith('/connect', '_blank');
  expect(assign).not.toHaveBeenCalled();
  await flush();
  // The finished flow from before the click is not shown as the new result.
  expect(screen.getByText('正在打开飞书…')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '完成' })).toBeNull();

  const before = callsTo(fetch, '/api/state');
  state.registration = { id: 'r1', status: 'completed', appId: 'app-1' } as ConsoleState['registration'];
  await flush(1200);
  expect(callsTo(fetch, '/api/state')).toBe(before + 1);
  expect(screen.getByRole('heading', { name: '飞书已连接' })).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: '完成' }));
  await flush();
  expect(document.querySelector('dialog')).toBeNull();
  expect(pageTitle()).toBe('平台连接');
  const closed = callsTo(fetch, '/api/state');
  await flush(1200);
  expect(callsTo(fetch, '/api/state')).toBe(closed);
});

test('app cards show the bot avatar synced from Feishu, fall back to the Feishu icon and no longer repeat a bot name', async () => {
  stubFetch({ '/api/state': sampleState() });
  render(<App />);
  await screen.findByText('工作助手');
  expect(card('工作助手').querySelector('.card-icon img')!.getAttribute('src')).toBe(avatar);
  expect(card('备用应用').querySelector('.card-icon img')).toBeNull();
  expect(card('备用应用').querySelector('.card-icon use')!.getAttribute('href')).toBe('#i-feishu');
  expect(card('工作助手').querySelector('.card-detail > span')!.textContent).toBe('凭证已验证');
});

test('destructive actions ask for confirmation before sending a request, and cancelling sends nothing', async () => {
  const state = sampleState();
  const fetch = stubFetch({
    '/api/state': () => state,
    '/api/apps/remove': { ok: true },
    '/api/machines/remove': { ok: true },
    '/api/bindings/remove': { ok: true },
  });
  const user = userEvent.setup();
  render(<App />);
  await screen.findByText('备用应用');

  // Cancelling app removal sends no request.
  await user.click(within(card('备用应用')).getByRole('button', { name: '移除' }));
  expect(within(dialog()).getByRole('heading', { name: '移除飞书应用？' })).toBeTruthy();
  await user.click(within(dialog()).getByRole('button', { name: '取消' }));
  expect(document.querySelector('dialog')).toBeNull();
  expect(callsTo(fetch, '/api/apps/remove')).toBe(0);

  // Confirming app removal sends the request.
  await user.click(within(card('备用应用')).getByRole('button', { name: '移除' }));
  await user.click(within(dialog()).getByRole('button', { name: '移除' }));
  await waitFor(() => expect(document.querySelector('dialog')).toBeNull());
  expect(bodyOf(fetch, '/api/apps/remove')).toEqual({ id: 'app-2' });

  // Cancelling machine removal sends no request; confirming sends it.
  await user.click(nav('机器连接'));
  await user.click(within(card('laptop')).getByRole('button', { name: '移除' }));
  expect(within(dialog()).getByRole('heading', { name: '移除机器？' })).toBeTruthy();
  await user.click(within(dialog()).getByRole('button', { name: '取消' }));
  expect(callsTo(fetch, '/api/machines/remove')).toBe(0);
  await user.click(within(card('laptop')).getByRole('button', { name: '移除' }));
  await user.click(within(dialog()).getByRole('button', { name: '移除' }));
  await waitFor(() => expect(document.querySelector('dialog')).toBeNull());
  expect(bodyOf(fetch, '/api/machines/remove')).toEqual({ id: 'm-3' });

  // Cancelling binding removal sends no request; confirming sends it.
  await user.click(nav('会话绑定'));
  await user.click(within(screen.getByText('个人助手').closest('tr')!).getByRole('button', { name: '解除' }));
  expect(within(dialog()).getByRole('heading', { name: '解除绑定？' })).toBeTruthy();
  await user.click(within(dialog()).getByRole('button', { name: '取消' }));
  expect(callsTo(fetch, '/api/bindings/remove')).toBe(0);
  await user.click(within(screen.getByText('个人助手').closest('tr')!).getByRole('button', { name: '解除' }));
  await user.click(within(dialog()).getByRole('button', { name: '解除' }));
  await waitFor(() => expect(document.querySelector('dialog')).toBeNull());
  expect(bodyOf(fetch, '/api/bindings/remove')).toEqual({ id: 'b-1' });
});

test('error toasts have error styling and can be dismissed manually while info toasts use neutral styling', async () => {
  stubFetch({
    '/api/state': sampleState(),
    '/api/apps/test': ({ id }: { id: string }) =>
      id === 'app-1' ? { ok: true } : reply({ error: '应用凭证无效' }, 400),
  });
  const user = userEvent.setup();
  render(<App />);
  await screen.findByText('工作助手');

  await user.click(within(card('工作助手')).getByRole('button', { name: '验证凭证' }));
  const infoToast = await screen.findByRole('status');
  expect(infoToast.textContent).toContain('应用凭证验证通过');
  expect(infoToast.classList.contains('toast--error')).toBe(false);

  await user.click(within(card('备用应用')).getByRole('button', { name: '验证凭证' }));
  const errorToast = await screen.findByRole('alert');
  expect(errorToast.textContent).toContain('应用凭证无效');
  expect(errorToast.classList.contains('toast--error')).toBe(true);

  await user.click(within(errorToast).getByRole('button', { name: '关闭提示' }));
  expect(document.querySelector('.toast')!.classList.contains('hidden')).toBe(true);
});

test('current page syncs with the URL hash so reloads keep the page and unknown hashes fall back to platforms', async () => {
  window.history.replaceState(null, '', '/#machines');
  stubFetch({ '/api/state': sampleState() });
  const user = userEvent.setup();
  const { unmount } = render(<App />);
  expect(await screen.findByRole('heading', { level: 1, name: '机器连接' })).toBeTruthy();

  await user.click(nav('项目'));
  expect(window.location.hash).toBe('#projects');
  unmount();

  render(<App />);
  expect(await screen.findByRole('heading', { level: 1, name: '项目' })).toBeTruthy();
});

test('shows a loading message before the first state arrives and a retry state when Bridge is unreachable', async () => {
  const initial = deferred();
  let fail = true;
  const fetch = stubFetch({
    '/api/state': () => (fail ? initial.promise : sampleState()),
  });
  const user = userEvent.setup();
  render(<App />);
  expect(screen.getByText('正在连接 Bridge…')).toBeTruthy();

  initial.resolve(reply({ error: '连接失败' }, 500));
  expect(await screen.findByRole('heading', { name: '无法连接 Bridge' })).toBeTruthy();

  fail = false;
  await user.click(screen.getByRole('button', { name: '重试' }));
  expect(await screen.findByRole('heading', { level: 1, name: '平台连接' })).toBeTruthy();
  expect(callsTo(fetch, '/api/state')).toBe(2);
});

test('disabled machines hide refresh, direct-chat bindings hide edit, empty session counts show a dash, and project cards show skills and prompt markers', async () => {
  const state = sampleState();
  state.bindings.push({
    id: 'b-p2p',
    name: '私聊用户',
    appId: 'app-1',
    chatId: 'oc_p2p',
    chatType: 'p2p',
    requireMention: false,
    enabled: true,
  });
  state.projects[0].skills = ['deploy-notes'];
  state.projects[0].prompt = '只读，不改代码';
  stubFetch({ '/api/state': state });
  const user = userEvent.setup();
  render(<App />);
  await screen.findByText('工作助手');

  await user.click(nav('机器连接'));
  expect(within(card('machine-b')).getByRole('button', { name: '刷新' })).toBeTruthy();
  expect(within(card('laptop')).queryByRole('button', { name: '刷新' })).toBeNull();

  await user.click(nav('会话绑定'));
  const p2pRow = screen.getByText('私聊用户').closest('tr')!;
  expect(within(p2pRow).queryByRole('button', { name: '编辑' })).toBeNull();
  expect(p2pRow.querySelector('td[data-label="会话"]')!.textContent).toBe('—');

  await user.click(nav('项目'));
  const webapp = screen.getByText('webapp', { selector: 'strong' }).closest('article')!;
  expect(within(webapp).getByText('deploy-notes')).toBeTruthy();
  expect(within(webapp).getByText('含 Agent 说明')).toBeTruthy();

  await user.click(nav('连接日志'));
  const logTime = document.querySelector('.log time')!.textContent!;
  expect(logTime).toMatch(/^\d{2}\/\d{2}\s+\d{2}:\d{2}:\d{2}$/);
});

test('automation tasks page filters, displays message-triggered and pending states, opens detail dialog, and runs management actions', async () => {
  const state = sampleState();
  state.bindings.push({
    id: 'b-2',
    name: '超时告警群',
    appId: 'app-1',
    chatId: 'oc_2',
    chatType: 'group',
    requireMention: true,
    enabled: true,
  });
  state.schedules = [
    {
      id: '11111111-0000-4000-8000-000000000001',
      bindingId: 'b-1',
      mode: 'run',
      trigger: 'cron',
      cron: '0 * * * *',
      timeZone: 'Asia/Shanghai',
      task: '每小时巡检告警',
      paused: false,
      createdBy: {},
      createdAt: Date.UTC(2026, 10, 6, 0, 0),
      handledUntil: Date.UTC(2026, 10, 6, 1, 0),
      count: 2,
      phrase: '每小时整点',
      next: Date.UTC(2026, 10, 6, 2, 0),
      active: false,
      runs: [
        {
          due: Date.UTC(2026, 10, 6, 0, 0),
          at: Date.UTC(2026, 10, 6, 0, 0),
          outcome: 'failed',
          n: 1,
          reason: '运行超过 30 分钟超时，已中止',
        },
        {
          due: Date.UTC(2026, 10, 6, 1, 0),
          at: Date.UTC(2026, 10, 6, 1, 0),
          outcome: 'done',
          n: 2,
          manual: true,
          sentCount: 1,
          conclusion: '发现 1 条 5xx 告警并已发群通知',
        },
      ],
    },
    {
      id: '22222222-0000-4000-8000-000000000002',
      bindingId: 'b-2',
      mode: 'run',
      trigger: 'message',
      senderIds: ['bot-1'],
      task: '收到超时卡片后核对任务明细',
      paused: false,
      createdBy: { api: true },
      createdAt: Date.UTC(2026, 10, 6, 0, 0),
      handledUntil: Date.UTC(2026, 10, 6, 1, 0),
      count: 1,
      phrase: '只认 巡检助手',
      next: null,
      active: true,
      pendingCount: 2,
      runs: [
        {
          due: Date.UTC(2026, 10, 6, 1, 5),
          at: Date.UTC(2026, 10, 6, 1, 5),
          outcome: 'done',
          n: 1,
          messageCount: 2,
          conclusion: '已核对 2 张卡片，无需打扰',
        },
      ],
    },
    {
      id: '33333333-0000-4000-8000-000000000003',
      bindingId: 'b-1',
      mode: 'run',
      trigger: 'cron',
      cron: '0 9 * * 1-5',
      timeZone: 'Asia/Shanghai',
      task: '工作日早上汇总提交',
      paused: true,
      createdBy: {},
      createdAt: Date.UTC(2026, 10, 5, 0, 0),
      handledUntil: Date.UTC(2026, 10, 5, 1, 0),
      count: 0,
      phrase: '每周一至周五 09:00',
      next: null,
      active: false,
      runs: [],
    },
  ];
  const fetch = stubFetch({
    '/api/state': () => state,
    '/api/schedules/run': { ok: true },
    '/api/schedules/pause': ({ id }: { id: string }) => {
      const s = state.schedules.find((x) => x.id === id);
      if (s) s.paused = true;
      return { ok: true };
    },
    '/api/schedules/resume': ({ id }: { id: string }) => {
      const s = state.schedules.find((x) => x.id === id);
      if (s) s.paused = false;
      return { ok: true };
    },
    '/api/schedules/remove': ({ id }: { id: string }) => {
      state.schedules = state.schedules.filter((x) => x.id !== id);
      return { ok: true };
    },
  });
  const user = userEvent.setup();
  window.history.replaceState(null, '', '/#schedules');
  render(<App />);
  expect(await screen.findByRole('heading', { level: 1, name: '自动化任务' })).toBeTruthy();

  // Message-triggered card shows trigger summary, pendingCount, and disabled 立即运行 while active.
  const msgCard = screen.getByText('收到超时卡片后核对任务明细').closest('article')!;
  expect(within(msgCard).getByText('收到消息时 · 只认 巡检助手')).toBeTruthy();
  expect(within(msgCard).getByText('还有 2 条消息等这次运行结束')).toBeTruthy();
  const activeRunBtn = within(msgCard).getByRole('button', { name: '立即运行' }) as HTMLButtonElement;
  expect(activeRunBtn.disabled).toBe(true);
  expect(activeRunBtn.title).toBe('正在运行');

  // Cron card shows only the latest run, and detail dialog shows all runs including failed reason styling.
  const cronCard = () => screen.getByText('每小时巡检告警').closest('article')!;
  expect(within(cronCard()).getByText('定时 · 每小时整点（Asia/Shanghai）')).toBeTruthy();
  expect(within(cronCard()).getByText('发现 1 条 5xx 告警并已发群通知')).toBeTruthy();
  expect(within(cronCard()).queryByText('运行超过 30 分钟超时，已中止')).toBeNull();
  await user.click(within(cronCard()).getByRole('button', { name: '查看全部记录（2）' }));
  expect(within(dialog()).getByText('运行超过 30 分钟超时，已中止').className).toBe('schedule-run-error');
  expect(within(dialog()).getByText(/手动运行/)).toBeTruthy();
  await user.click(within(dialog()).getByRole('button', { name: '关闭' }));

  // Filter by status and source.
  await user.click(screen.getByRole('button', { name: '已暂停' }));
  expect(screen.getByText('工作日早上汇总提交')).toBeTruthy();
  expect(screen.queryByText('每小时巡检告警')).toBeNull();
  await user.click(screen.getByRole('button', { name: '全部' }));
  await user.selectOptions(screen.getByLabelText('来源'), 'b-2');
  expect(screen.getByText('收到超时卡片后核对任务明细')).toBeTruthy();
  expect(screen.queryByText('每小时巡检告警')).toBeNull();
  await user.selectOptions(screen.getByLabelText('来源'), '');

  // Run now, pause, resume, and delete (cancel then confirm).
  await user.click(within(cronCard()).getByRole('button', { name: '立即运行' }));
  expect(bodyOf(fetch, '/api/schedules/run')).toEqual({ id: '11111111-0000-4000-8000-000000000001' });

  await user.click(within(cronCard()).getByRole('button', { name: '暂停' }));
  expect(bodyOf(fetch, '/api/schedules/pause')).toEqual({ id: '11111111-0000-4000-8000-000000000001' });
  await waitFor(() => expect(within(cronCard()).getByRole('button', { name: '恢复' })).toBeTruthy());

  await user.click(within(cronCard()).getByRole('button', { name: '恢复' }));
  expect(bodyOf(fetch, '/api/schedules/resume')).toEqual({ id: '11111111-0000-4000-8000-000000000001' });

  await user.click(within(cronCard()).getByRole('button', { name: '删除' }));
  expect(within(dialog()).getByRole('heading', { name: '删除自动化任务？' })).toBeTruthy();
  await user.click(within(dialog()).getByRole('button', { name: '取消' }));
  expect(callsTo(fetch, '/api/schedules/remove')).toBe(0);

  await user.click(within(cronCard()).getByRole('button', { name: '删除' }));
  await user.click(within(dialog()).getByRole('button', { name: '删除' }));
  await waitFor(() => expect(dialog()).toBeNull());
  expect(bodyOf(fetch, '/api/schedules/remove')).toEqual({ id: '11111111-0000-4000-8000-000000000001' });
});

test('creating and editing automation tasks updates cron preview live and supports message-trigger sender selection', async () => {
  const state = sampleState();
  state.bindings.push(
    {
      id: 'b-p2p',
      name: '私聊对象',
      appId: 'app-1',
      chatId: 'oc_p2p',
      chatType: 'p2p',
      requireMention: false,
      enabled: true,
    },
    {
      id: 'b-disabled',
      name: '停用群',
      appId: 'app-1',
      chatId: 'oc_off',
      chatType: 'group',
      requireMention: true,
      enabled: false,
    },
    {
      id: 'b-bots',
      name: '值班群',
      appId: 'app-1',
      chatId: 'oc_bots',
      chatType: 'group',
      requireMention: true,
      enabled: true,
      seenBots: [
        { id: 'bot-a', name: '告警助手', lastSeenAt: Date.UTC(2026, 10, 6, 1, 0) },
        { id: 'bot-b', lastSeenAt: Date.UTC(2026, 10, 6, 1, 5) },
      ],
    },
  );
  state.schedules = [
    {
      id: '44444444-0000-4000-8000-000000000004',
      bindingId: 'b-bots',
      mode: 'run',
      trigger: 'message',
      senderIds: ['bot-a'],
      task: '检查超时卡片',
      paused: false,
      createdBy: { api: true },
      createdAt: Date.UTC(2026, 10, 6, 0, 0),
      handledUntil: Date.UTC(2026, 10, 6, 0, 0),
      count: 0,
      phrase: '只认 告警助手',
      next: null,
      active: false,
      runs: [],
    },
  ];
  const fetch = stubFetch({
    '/api/state': () => state,
    '/api/schedules/save': { id: 'new-1' },
  });
  const user = userEvent.setup();
  window.history.replaceState(null, '', '/#automations');
  render(<App />);
  await screen.findByRole('heading', { level: 1, name: '自动化任务' });

  // Open create dialog: only enabled group bindings are selectable.
  await user.click(screen.getByRole('button', { name: '+ 新建自动化任务' }));
  expect(within(dialog()).getByRole('heading', { name: '新建自动化任务' })).toBeTruthy();
  const sourceOptions = [...within(dialog()).getByLabelText('来源').querySelectorAll('option')].map(
    (o) => o.textContent,
  );
  expect(sourceOptions).toEqual(['个人助手', '值班群']);

  // Live cron preview updates as cron changes.
  const cronInput = within(dialog()).getByLabelText('时间（cron 表达式）');
  await user.clear(cronInput);
  await user.type(cronInput, '0 9 * * 1-5');
  expect(within(dialog()).getByText('每周一至周五 09:00')).toBeTruthy();
  expect(dialog().querySelectorAll('.schedule-preview-list li')).toHaveLength(5);

  await user.clear(cronInput);
  await user.type(cronInput, '30 18 * * *');
  expect(within(dialog()).getByText('每天 18:30')).toBeTruthy();

  await user.type(within(dialog()).getByLabelText('任务文字'), '每天傍晚汇总状态');
  await user.click(within(dialog()).getByRole('button', { name: '保存' }));
  await waitFor(() => expect(dialog()).toBeNull());
  expect(bodyOf(fetch, '/api/schedules/save')).toEqual({
    bindingId: 'b-1',
    trigger: 'cron',
    mode: 'run',
    cron: '30 18 * * *',
    timeZone: 'Asia/Shanghai',
    task: '每天傍晚汇总状态',
  });

  // Create message-triggered task: empty seenBots shows hint; switching to b-bots shows bot checkboxes.
  await user.click(screen.getByRole('button', { name: '+ 新建自动化任务' }));
  await user.selectOptions(within(dialog()).getByLabelText('触发方式'), 'message');
  expect(within(dialog()).getByText('这个群里还没有见过其他机器人，先不限定')).toBeTruthy();

  await user.selectOptions(within(dialog()).getByLabelText('来源'), 'b-bots');
  expect(within(dialog()).getByLabelText('告警助手')).toBeTruthy();
  expect(within(dialog()).getByLabelText('bot-b')).toBeTruthy();
  await user.click(within(dialog()).getByLabelText('告警助手'));
  await user.type(within(dialog()).getByLabelText('任务文字'), '核对告警卡片');
  await user.click(within(dialog()).getByRole('button', { name: '保存' }));
  await waitFor(() => expect(dialog()).toBeNull());
  expect(bodyOf(fetch, '/api/schedules/save')).toEqual({
    bindingId: 'b-bots',
    trigger: 'message',
    mode: 'run',
    senderIds: ['bot-a'],
    task: '核对告警卡片',
  });

  // Edit existing message-triggered task: source and trigger are read-only, clearing senderIds sends null.
  await user.click(within(screen.getByText('检查超时卡片').closest('article')!).getByRole('button', { name: '编辑' }));
  expect(within(dialog()).getByRole('heading', { name: '编辑自动化任务' })).toBeTruthy();
  expect((within(dialog()).getByLabelText('来源') as HTMLInputElement).readOnly).toBe(true);
  expect((within(dialog()).getByLabelText('触发方式') as HTMLInputElement).readOnly).toBe(true);
  await user.click(within(dialog()).getByLabelText('告警助手'));
  await user.click(within(dialog()).getByRole('button', { name: '保存' }));
  await waitFor(() => expect(dialog()).toBeNull());
  expect(bodyOf(fetch, '/api/schedules/save')).toEqual({
    id: '44444444-0000-4000-8000-000000000004',
    senderIds: null,
    task: '检查超时卡片',
  });
});
