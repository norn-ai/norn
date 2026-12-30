import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, test, vi } from 'vitest';
import type { ConsoleState, RuntimeStatus } from '../../server/console-state.ts';
import type { Machine } from '../../machines/contracts.ts';
import type { Skill } from '../../skill-platform/contracts.ts';
import type { ConsoleTopic } from '../../topics/console-topics.ts';
import type { ConsoleTopicDetail } from '../../topics/topic-detail.ts';
import { topicExamples } from '../../testing/topic-examples.ts';
import { App } from './App.tsx';
import { assign } from './location.ts';
import { base64, bodyOf, callsTo, deferred, reply, rootsFromState, sampleState, stubFetch } from './test/fixtures.ts';
import { useBridge } from './useBridge.ts';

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
const nav = (name: string) =>
  within(document.querySelector<HTMLElement>('.sidebar')!).getByRole('button', { name: new RegExp(`^${name}`) });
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
    '/api/machines/token': () => {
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
  await user.click(screen.getByRole('button', { name: '重新生成 token' }));
  expect(document.querySelector('dialog')).toBeTruthy();
  await user.click(within(dialog()).getByRole('button', { name: '重新生成' }));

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
  expect(await screen.findByRole('button', { name: '添加飞书' })).toBeTruthy();
  expect(pageTitle()).toBe('平台连接');

  await user.click(screen.getByRole('button', { name: '打开导航' }));
  expect(document.querySelector('.sidebar')!.classList.contains('open')).toBe(true);
  await user.click(nav('机器连接'));
  expect(document.querySelector('.sidebar')!.classList.contains('open')).toBe(false);
  expect(pageTitle()).toBe('机器连接');
  expect(document.querySelector('.crumbs strong')!.textContent).toBe('机器连接');
  expect(screen.getByRole('button', { name: '添加机器' })).toBeTruthy();

  await user.click(nav('会话绑定'));
  expect(pageTitle()).toBe('会话绑定');
  expect(document.querySelector('.heading button')).toBeNull();

  await user.click(nav('项目'));
  expect(pageTitle()).toBe('项目');
  expect(nav('项目').querySelector('b')!.textContent).toBe('2');
  expect(screen.getByRole('button', { name: '新建项目' })).toBeTruthy();

  await user.click(nav('Agent 配置'));
  expect(pageTitle()).toBe('Agent 配置');
  expect(nav('Agent 配置').querySelector('b')!.textContent).toBe('2');
  expect(screen.getByRole('button', { name: '新建 Agent 配置' })).toBeTruthy();

  await user.click(nav('Skills'));
  expect(pageTitle()).toBe('Skills');
  expect(nav('Skills').querySelector('b')!.textContent).toBe('2');
  expect(screen.getByRole('button', { name: '新建 skill' })).toBeTruthy();

  await user.click(nav('连接日志'));
  expect(pageTitle()).toBe('连接日志');
  expect(document.querySelector('.heading button')).toBeNull();
  expect(screen.getByText('machine-b 已连接')).toBeTruthy();
});

test('the sidebar groups the pages into connections, work configuration and what is running', async () => {
  stubFetch({ '/api/state': sampleState() });
  render(<App />);
  await screen.findByRole('button', { name: '添加飞书' });
  const groups = [...document.querySelectorAll('.sidebar .nav-label')].map((label) => [
    label.textContent,
    [...label.nextElementSibling!.querySelectorAll('button')].map((b) => b.textContent),
  ]);
  expect(groups).toEqual([
    ['连接管理', ['平台连接2', '机器连接5', '会话绑定1']],
    ['工作配置', ['项目2', 'Agent 配置2', 'Skills2', '知识库', '设置']],
    ['运行情况', ['会话2', '自动化任务0', '接口运行', '连接日志']],
  ]);
});

test('the breadcrumb names the sidebar group of the page', async () => {
  stubFetch({ '/api/state': sampleState() });
  const user = userEvent.setup();
  render(<App />);
  await screen.findByRole('button', { name: '添加飞书' });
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
  await screen.findByRole('button', { name: '添加飞书' });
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
  await screen.findByRole('button', { name: '添加飞书' });
  const headings = () => [...document.querySelectorAll('.heading, .section-heading')].map((el) => el.textContent);
  expect(screen.getByRole('heading', { level: 1, name: '平台连接' })).toBeTruthy();
  expect(screen.getByRole('button', { name: '添加飞书' })).toBeTruthy();
  await user.click(nav('机器连接'));
  expect(screen.getByRole('heading', { level: 1, name: '机器连接' })).toBeTruthy();
  expect(screen.getByRole('button', { name: '添加机器' })).toBeTruthy();
  await user.click(nav('会话绑定'));
  expect(screen.getByRole('heading', { level: 1, name: '会话绑定' })).toBeTruthy();
  await user.click(nav('项目'));
  expect(screen.getByRole('heading', { level: 1, name: '项目' })).toBeTruthy();
  expect(screen.getByRole('button', { name: '新建项目' })).toBeTruthy();
  await user.click(nav('Agent 配置'));
  expect(screen.getByRole('heading', { level: 1, name: 'Agent 配置' })).toBeTruthy();
  expect(screen.getByRole('button', { name: '新建 Agent 配置' })).toBeTruthy();
  await user.click(nav('Skills'));
  expect(screen.getByRole('heading', { level: 1, name: 'Skills' })).toBeTruthy();
  expect(screen.getByRole('button', { name: '新建 skill' })).toBeTruthy();
  await user.click(nav('自动化任务'));
  expect(screen.getByRole('heading', { level: 1, name: '自动化任务' })).toBeTruthy();
  expect(screen.getByRole('button', { name: '新建自动化任务' })).toBeTruthy();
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
  stubFetch({ '/api/state': state, '/api/graph/roots': { roots: [] } });
  const user = userEvent.setup();
  render(<App />);
  await screen.findByRole('button', { name: '添加飞书' });
  expect(document.querySelector('.md-list .md-items-empty')!.textContent).toBe('暂无飞书应用');
  expect(document.querySelector('.md-detail-empty .empty-state')!.textContent).toBe(
    '用列表标题右边的 + 连接飞书应用。',
  );
  await user.click(nav('机器连接'));
  expect(document.querySelector('.md-list .md-items-empty')!.textContent).toBe('暂无机器');
  expect(document.querySelector('.md-detail-empty .empty-state')!.textContent).toBe(
    '用列表标题右边的 + 添加机器连接。',
  );
  await user.click(nav('会话绑定'));
  expect(document.querySelector('.md-list .md-items-empty')!.textContent).toBe('暂无会话绑定');
  expect(document.querySelector('.md-detail-empty .empty-state')!.textContent).toBe(
    '在飞书群里 @ 机器人或发私聊消息后，绑定会出现在这里。',
  );
  await user.click(nav('项目'));
  expect(document.querySelector('.md-list .md-items-empty')!.textContent).toBe('暂无项目');
  expect(document.querySelector('.md-detail-empty .empty-state')!.textContent).toBe('暂无项目');
  await user.click(nav('Agent 配置'));
  expect(document.querySelector('.md-list .md-items-empty')!.textContent).toBe('暂无配置');
  expect(document.querySelector('.md-detail-empty .empty-state')!.textContent).toBe('暂无 Agent 配置');
  await user.click(nav('Skills'));
  expect(document.querySelector('.md-list .md-items-empty')!.textContent).toBe('暂无 skill');
  expect(document.querySelector('.md-detail-empty .empty-state')!.textContent).toBe('用列表标题右边的 + 新建 skill。');
  await user.click(
    within(document.querySelector<HTMLElement>('.sidebar')!).getByRole('button', { name: /^会话\s*\d*$/ }),
  );
  expect(await screen.findByText('没有未结束的会话')).toBeTruthy();
  expect(document.querySelector('.md-detail-empty .empty-state')!.textContent).toBe('当前没有未结束的会话。');
  await user.click(nav('连接日志'));
  expect(document.querySelector('.stream-empty')!.textContent).toBe('暂无事件');
});

test('machines master-detail lists runtime agents, shows client status/errors, connects/refreshes, renames disabled machine inline, and creates machine leading to token dialog', async () => {
  const state = sampleState();
  const config = '{\n  "url": "ws://bridge-host:8080/api/client",\n  "token": "secret"\n}\n';
  const results: { [id: string]: RuntimeStatus } = {
    'm-1': { state: 'connected', agents: [] },
    'm-3': { state: 'offline', agents: [] },
    'm-5': { state: 'error', error: 'herdr: session default not found', agents: [] },
  };
  const fetch = stubFetch({
    '/api/state': () => state,
    '/api/machines/connect': ({ id }: Pick<Machine, 'id'>) => results[id],
    '/api/machines/save': ({ id, name, enabled }: Partial<Pick<Machine, 'id'>> & Pick<Machine, 'name' | 'enabled'>) => {
      if (id) {
        state.machines = state.machines.map((m) => (m.id === id ? { ...m, name, enabled } : m));
        return { id };
      }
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
    '/api/machines/token': ({ id }: Pick<Machine, 'id'>) => {
      state.machines = state.machines.map((m) =>
        m.id === id ? { ...m, hasToken: true, client: { state: 'offline' }, state: 'offline', agents: [] } : m,
      );
      return { config };
    },
  });
  const user = userEvent.setup();
  render(<App />);
  await screen.findByRole('heading', { level: 1, name: '平台连接' });
  await user.click(nav('机器连接'));

  // machine-b is selected by default; shows runtime agents and client host.
  const detail = () => document.querySelector<HTMLElement>('.md-detail')!;
  expect(within(detail()).getByRole('heading', { level: 2, name: 'machine-b' })).toBeTruthy();
  expect(within(detail()).getByText('运行时 herdr')).toBeTruthy();
  expect(within(detail()).getByText('已连接')).toBeTruthy();
  expect(within(detail()).getByText('客户端在线')).toBeTruthy();
  expect(within(detail()).getByText('machine-b-host')).toBeTruthy();
  const [reviewer, codex, blocked] = detail().querySelectorAll<HTMLElement>('.agent-row');
  expect(within(reviewer).getByText('reviewer')).toBeTruthy();
  expect(within(reviewer).getByText('w1:p2 · /work')).toBeTruthy();
  expect(within(reviewer).getByText('工作中').className).toBe('badge');
  expect(within(reviewer).queryByText('未识别 Agent 会话')).toBeNull();
  expect(within(codex).getByText('codex')).toBeTruthy();
  expect(within(codex).getByText('空闲').classList.contains('neutral')).toBe(true);
  expect(within(codex).getByText('未识别 Agent 会话')).toBeTruthy();
  expect(within(blocked).getByText('等待确认')).toBeTruthy();
  expect(screen.getByText('Agent', { selector: '.metric span' }).nextElementSibling!.textContent).toBe('3');
  expect(screen.getByText('机器在线', { selector: '.metric span' }).nextElementSibling!.textContent).toBe('3 / 5');

  // Refresh enabled machine.
  await user.click(within(detail()).getByRole('button', { name: '刷新' }));
  await waitFor(() => expect(screen.getByRole('status').textContent).toBe('机器已连接'));

  // Select cpu3 (refused client) and machine-d (runtime poll error).
  await user.click(screen.getByRole('button', { name: /cpu3/ }));
  expect(window.location.hash).toBe('#machines/m-4');
  expect(within(detail()).getByText('客户端被拒绝').classList.contains('error')).toBe(true);
  expect(within(detail()).getByText('版本不一致：控制面协议 1，客户端协议 2')).toBeTruthy();

  await user.click(screen.getByRole('button', { name: /machine-d/ }));
  expect(within(detail()).getByText('连接失败').classList.contains('error')).toBe(true);
  expect(within(detail()).getByText('herdr: session default not found')).toBeTruthy();
  await user.click(within(detail()).getByRole('button', { name: '刷新' }));
  await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('连接未成功，查看错误信息'));

  // Select disabled laptop: rename inline (keeps enabled: false), connect, and generate token.
  await user.click(screen.getByRole('button', { name: /laptop/ }));
  expect(within(detail()).getByRole('button', { name: '生成 token' })).toBeTruthy();
  await user.click(within(detail()).getByRole('button', { name: '机器名称' }));
  const nameInput = within(detail()).getByLabelText<HTMLInputElement>('机器名称');
  await user.clear(nameInput);
  await user.type(nameInput, 'laptop2{Enter}');
  await waitFor(() =>
    expect(bodyOf(fetch, '/api/machines/save')).toEqual({ id: 'm-3', name: 'laptop2', enabled: false }),
  );
  await user.click(within(detail()).getByRole('button', { name: '连接' }));
  expect(bodyOf(fetch, '/api/machines/connect')).toEqual({ id: 'm-3' });
  await waitFor(() => expect(screen.getByRole('status').textContent).toBe('机器已启用，等待客户端连接'));

  // Regenerate token on machine-b via ClientTokenDialog (one-time content).
  await user.click(screen.getByRole('button', { name: /machine-b/ }));
  await user.click(within(detail()).getByRole('button', { name: '重新生成 token' }));
  expect(screen.getByRole('heading', { name: '重新生成客户端 token' })).toBeTruthy();
  await user.click(within(dialog()).getByRole('button', { name: '重新生成' }));
  expect((await screen.findByLabelText<HTMLTextAreaElement>('客户端配置')).value).toBe(config);
  expect(bodyOf(fetch, '/api/machines/token')).toEqual({ id: 'm-1' });
  await user.click(within(dialog()).getByRole('button', { name: '关闭' }));
  expect(dialog()).toBeNull();

  // Inline create a new machine -> saves with enabled: true, selects it, and opens ClientTokenDialog.
  await user.click(screen.getByRole('button', { name: '添加机器' }));
  await user.type(within(detail()).getByLabelText('机器名称'), 'cpu9');
  await user.click(within(detail()).getByRole('button', { name: '下一步' }));
  expect(await screen.findByRole('heading', { name: '生成客户端 token' })).toBeTruthy();
  expect(bodyOf(fetch, '/api/machines/save')).toEqual({ name: 'cpu9', enabled: true });
  expect(window.location.hash).toBe('#machines/m-6');
  await user.click(within(dialog()).getByRole('button', { name: '生成' }));
  expect((await screen.findByLabelText<HTMLTextAreaElement>('客户端配置')).value).toBe(config);
  expect(bodyOf(fetch, '/api/machines/token')).toEqual({ id: 'm-6' });
  await user.click(within(dialog()).getByRole('button', { name: '关闭' }));
  expect(within(detail()).getByRole('button', { name: '重新生成 token' })).toBeTruthy();
});

test('bindings master-detail shows group and direct chats, instant-saves routing fields preserving others, shows member warnings, and supports unbinding', async () => {
  const state = sampleState();
  state.bindings.push({
    id: 'b-2',
    name: '私聊',
    appId: 'app-1',
    chatId: 'oc_2',
    chatType: 'p2p',
    requireMention: false,
    enabled: true,
  });
  const fetch = stubFetch({
    '/api/state': () => state,
    '/api/bindings/save': (body: {
      id: string;
      defaultProjectId?: string;
      agentConfigId?: string | null;
      requireMention?: boolean;
      access?: 'owner' | 'members';
    }) => {
      if (body.access === 'members' && body.agentConfigId === 'c-1') {
        return reply({ error: '这个群允许群成员说话，只能固定对群成员开放的 Agent 配置' }, 400);
      }
      state.bindings = state.bindings.map((b) =>
        b.id === body.id
          ? {
              ...b,
              ...(body.defaultProjectId !== undefined && { defaultProjectId: body.defaultProjectId }),
              ...(body.agentConfigId !== undefined && { agentConfigId: body.agentConfigId ?? undefined }),
              ...(body.requireMention !== undefined && { requireMention: body.requireMention }),
              ...(body.access !== undefined && {
                access: body.access === 'members' ? ('members' as const) : undefined,
              }),
            }
          : b,
      );
      return { ok: true };
    },
    '/api/bindings/remove': ({ id }: { id: string }) => {
      state.bindings = state.bindings.filter((b) => b.id !== id);
      return { ok: true };
    },
  });
  const user = userEvent.setup();
  render(<App />);
  await screen.findByRole('heading', { level: 1, name: '平台连接' });
  await user.click(nav('会话绑定'));

  // First binding (group) is selected automatically.
  expect(screen.getByRole('heading', { level: 2, name: '个人助手' })).toBeTruthy();
  expect(screen.getByText('群聊 · oc_1')).toBeTruthy();
  expect(document.querySelector('.md-detail img')!.getAttribute('src')).toBe(avatar);
  expect(screen.getByText('选定后，这个群的话题和定时任务都用这个配置，不再按任务挑选。')).toBeTruthy();

  // Instant-save default project preserves requireMention, access, agentConfigId.
  await user.selectOptions(screen.getByLabelText('默认项目'), 'test');
  expect(bodyOf(fetch, '/api/bindings/save')).toEqual({
    id: 'b-1',
    defaultProjectId: 'p-2',
    agentConfigId: null,
    requireMention: true,
    access: 'owner',
  });

  // Instant-save fixed agent config.
  await user.selectOptions(screen.getByLabelText('Agent 配置'), 'machine-b · Codex');
  expect(bodyOf(fetch, '/api/bindings/save')).toEqual({
    id: 'b-1',
    defaultProjectId: 'p-2',
    agentConfigId: 'c-2',
    requireMention: true,
    access: 'owner',
  });

  // Switch fixed agent config back to automatic sends null.
  await user.selectOptions(screen.getByLabelText('Agent 配置'), '按任务自动选');
  expect(bodyOf(fetch, '/api/bindings/save')).toMatchObject({ agentConfigId: null });

  // Toggle requireMention switch.
  await user.click(screen.getByRole('switch', { name: '需要 @ 机器人' }));
  expect(bodyOf(fetch, '/api/bindings/save')).toMatchObject({
    id: 'b-1',
    defaultProjectId: 'p-2',
    agentConfigId: null,
    requireMention: false,
    access: 'owner',
  });

  // Switch access to members shows member warnings and limits agent config options.
  await user.selectOptions(screen.getByLabelText('谁可以 @ 机器人'), '群里所有人');
  expect(bodyOf(fetch, '/api/bindings/save')).toMatchObject({ id: 'b-1', access: 'members' });
  expect(await screen.findByText('群成员的消息会交给 Agent 处理，Agent 可能会修改代码。')).toBeTruthy();
  expect(
    screen.getByText(
      '还没有对成员开放的 Agent 配置，成员开的话题不会启动。在「Agent 配置」里打开「成员开的话题可以用」。',
    ),
  ).toBeTruthy();
  expect([...screen.getByLabelText<HTMLSelectElement>('Agent 配置').options].map((o) => o.textContent)).toEqual([
    '按任务自动选',
  ]);

  // Select direct chat: shows read-only routing without group-only controls.
  await user.click(screen.getByRole('button', { name: /私聊/ }));
  expect(window.location.hash).toBe('#bindings/b-2');
  expect(screen.getByRole('heading', { level: 2, name: '私聊' })).toBeTruthy();
  expect(screen.getByText('私聊 · oc_2')).toBeTruthy();
  expect(screen.getAllByText('按任务自动选择').length).toBeGreaterThan(0);
  expect(screen.getByText('全部消息')).toBeTruthy();
  expect(screen.queryByLabelText('默认项目')).toBeNull();
  expect(screen.queryByRole('switch', { name: '需要 @ 机器人' })).toBeNull();
  expect(screen.queryByLabelText('谁可以 @ 机器人')).toBeNull();

  // Unbind direct chat via confirm dialog.
  await user.click(screen.getByRole('button', { name: '解除' }));
  expect(within(dialog()).getByText('解除绑定？')).toBeTruthy();
  await user.click(within(dialog()).getByRole('button', { name: '解除' }));
  await waitFor(() => expect(bodyOf(fetch, '/api/bindings/remove')).toEqual({ id: 'b-2' }));
});

test('direct chat binding configures resident agent inline without defaultProjectId, while group binding hides it', async () => {
  const state = sampleState();
  state.bindings.push({
    id: 'b-2',
    name: '私聊',
    appId: 'app-1',
    chatId: 'oc_2',
    chatType: 'p2p',
    requireMention: false,
    enabled: true,
  });
  const fetch = stubFetch({
    '/api/state': () => structuredClone(state),
    '/api/bindings/save': (body: {
      id: string;
      defaultProjectId?: string;
      resident?: { projectId: string; agentConfigId: string } | null;
    }) => {
      if (Object.hasOwn(body, 'defaultProjectId')) return reply({ error: '私聊不固定项目' }, 400);
      state.bindings = state.bindings.map((b) =>
        b.id === body.id ? { ...b, resident: body.resident ?? undefined } : b,
      );
      return { ok: true };
    },
  });
  const user = userEvent.setup();
  render(<App />);
  await screen.findByRole('heading', { level: 1, name: '平台连接' });
  await user.click(nav('会话绑定'));

  // Group binding does not show the resident Agent section.
  expect(screen.getByRole('heading', { level: 2, name: '个人助手' })).toBeTruthy();
  expect(screen.queryByRole('heading', { level: 3, name: '常驻 Agent' })).toBeNull();

  // Direct chat shows the resident Agent section, initially disabled.
  await user.click(screen.getByRole('button', { name: /私聊/ }));
  expect(screen.getByRole('heading', { level: 3, name: '常驻 Agent' })).toBeTruthy();
  expect(
    screen.getByText('开启后，你在私聊里直接发的消息都交给这个 Agent。它每天 04:00 换一个新会话，换之前写一段交接。'),
  ).toBeTruthy();
  const configSelect = screen.getByLabelText<HTMLSelectElement>('Agent 配置');
  expect([...configSelect.options].map((o) => o.textContent)).toEqual([
    '不开启（每条消息开一个话题）',
    'machine-b · Claude',
    'machine-b · Codex',
  ]);
  expect(configSelect.value).toBe('');
  expect(screen.queryByLabelText('项目')).toBeNull();
  expect(screen.getByText('按任务自动选择')).toBeTruthy();

  // Enabling resident picks the first project by default and saves without defaultProjectId.
  await user.selectOptions(configSelect, 'c-1');
  expect(bodyOf(fetch, '/api/bindings/save')).toEqual({
    id: 'b-2',
    resident: { projectId: 'p-1', agentConfigId: 'c-1' },
  });
  const projectSelect = await screen.findByLabelText<HTMLSelectElement>('项目');
  expect([...projectSelect.options].map((o) => o.textContent)).toEqual(['webapp', 'test']);
  expect(projectSelect.value).toBe('p-1');
  expect(screen.getByText('由常驻 Agent 决定')).toBeTruthy();
  expect(screen.queryByText('按任务自动选择')).toBeNull();

  // Changing resident config preserves the selected project.
  await user.selectOptions(screen.getByLabelText('Agent 配置'), 'c-2');
  expect(bodyOf(fetch, '/api/bindings/save')).toEqual({
    id: 'b-2',
    resident: { projectId: 'p-1', agentConfigId: 'c-2' },
  });

  // Changing resident project preserves the selected config.
  await user.selectOptions(screen.getByLabelText('项目'), 'p-2');
  expect(bodyOf(fetch, '/api/bindings/save')).toEqual({
    id: 'b-2',
    resident: { projectId: 'p-2', agentConfigId: 'c-2' },
  });

  // Turning resident off sends resident: null and hides the project select.
  state.projects = [];
  await user.selectOptions(screen.getByLabelText('Agent 配置'), '');
  expect(bodyOf(fetch, '/api/bindings/save')).toEqual({
    id: 'b-2',
    resident: null,
  });
  await waitFor(() => expect(screen.queryByLabelText('项目')).toBeNull());
  expect(screen.getByText('按任务自动选择')).toBeTruthy();

  // Enabling resident when no projects exist shows an error toast without calling save.
  const saveCallsBefore = callsTo(fetch, '/api/bindings/save');
  await user.selectOptions(screen.getByLabelText('Agent 配置'), 'c-1');
  expect((await screen.findByRole('alert')).textContent).toBe('还没有项目，请先新建项目');
  expect(callsTo(fetch, '/api/bindings/save')).toBe(saveCallsBefore);
});

test('projects master-detail supports selection, hash sync, per-field inline editing keeping other fields, inline creation, and delete confirmation', async () => {
  const state = sampleState();
  state.projects[0].skills = ['deploy-notes'];
  state.projects[0].prompt = '只读，不改代码';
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
  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole('button', { name: /^项目/ }));

  expect(screen.getByRole('heading', { level: 2, name: 'webapp' })).toBeTruthy();
  expect(screen.getByText('示例服务')).toBeTruthy();
  expect(screen.getByText('只读，不改代码')).toBeTruthy();

  // Instant-save workMode preserves description, prompt, repos, and skills.
  await user.selectOptions(screen.getByLabelText('工作目录'), 'shared');
  expect(bodyOf(fetch, '/api/projects/save')).toEqual({
    id: 'p-1',
    name: 'webapp',
    description: '示例服务',
    prompt: '只读，不改代码',
    repos: ['git@github.com:example/webapp.git'],
    workMode: 'shared',
    skills: ['deploy-notes'],
  });

  // Deleting p-1 asks confirmation and shows refusal as error toast.
  await user.click(screen.getByRole('button', { name: '删除' }));
  await user.click(within(dialog()).getByRole('button', { name: '删除' }));
  await waitFor(() => expect(dialog()).toBeNull());
  expect(bodyOf(fetch, '/api/projects/remove')).toEqual({ id: 'p-1' });
  expect((await screen.findByRole('alert')).textContent).toBe('请先修改使用该项目的会话绑定');

  // Switch to test project and inline-edit description.
  await user.click(screen.getByRole('button', { name: /test/ }));
  expect(window.location.hash).toBe('#projects/p-2');
  await user.click(screen.getByRole('button', { name: '描述' }));
  await user.type(screen.getByRole('textbox', { name: '描述' }), '测试用');
  await user.click(screen.getByRole('button', { name: '保存' }));
  expect(bodyOf(fetch, '/api/projects/save')).toMatchObject({ id: 'p-2', description: '测试用' });

  // Inline create a new project (no modal) and then delete it.
  await user.click(screen.getByRole('button', { name: '新建项目' }));
  expect(document.querySelector('dialog')).toBeNull();
  await user.type(screen.getByLabelText('项目名称'), 'portal');
  await user.click(screen.getByRole('button', { name: '创建' }));
  expect(bodyOf(fetch, '/api/projects/save')).toMatchObject({ name: 'portal', workMode: 'isolated' });
  await waitFor(() => expect(window.location.hash).toBe('#projects/p-9'));

  await user.click(screen.getByRole('button', { name: '删除' }));
  await user.click(within(dialog()).getByRole('button', { name: '删除' }));
  await waitFor(() => expect(dialog()).toBeNull());
  expect(bodyOf(fetch, '/api/projects/remove')).toEqual({ id: 'p-9' });
});

test('agent configurations master-detail supports selection, hash sync, per-field inline editing keeping other fields, default toggle, inline creation, and delete confirmation', async () => {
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
  expect(screen.getByRole('heading', { level: 2, name: 'machine-b · Claude' })).toBeTruthy();
  expect(screen.getByText('写代码和改需求')).toBeTruthy();
  expect(screen.getByText('helper')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '设为默认' })).toBeNull();

  // Toggling openToMembers saves immediately and preserves all other fields (model, permissionMode, allowedCommands, description).
  await user.click(screen.getByRole('switch', { name: '成员开的话题可以用' }));
  expect(bodyOf(fetch, '/api/agent-configs/save')).toEqual({
    id: 'c-1',
    name: 'machine-b · Claude',
    machineId: 'm-1',
    kind: 'claude',
    model: 'Seed',
    permissionMode: 'default',
    allowedCommands: ['helper'],
    description: '写代码和改需求',
    openToMembers: false,
    apiOnly: false,
  });

  // Deleting default config asks confirmation and shows server refusal as error toast.
  await user.click(screen.getByRole('button', { name: '删除' }));
  await user.click(within(dialog()).getByRole('button', { name: '删除' }));
  await waitFor(() => expect(dialog()).toBeNull());
  expect(bodyOf(fetch, '/api/agent-configs/remove')).toEqual({ id: 'c-1' });
  expect((await screen.findByRole('alert')).textContent).toBe('这是默认的 Agent 配置，先把另一套设为默认再删除。');

  // Switch to Codex config: URL hash updates and can make default.
  await user.click(screen.getByRole('button', { name: /machine-b · Codex/ }));
  expect(window.location.hash).toBe('#agentConfigs/c-2');
  expect(screen.getByRole('heading', { level: 2, name: 'machine-b · Codex' })).toBeTruthy();
  await user.click(screen.getByRole('button', { name: '设为默认' }));
  expect(bodyOf(fetch, '/api/agent-configs/default')).toEqual({ id: 'c-2' });

  // Inline edit model on Codex (omits Claude-only fields).
  await user.click(screen.getByRole('button', { name: '模型' }));
  const modelInput = screen.getByRole('textbox', { name: '模型' });
  await user.type(modelInput, 'gpt-5');
  await user.click(screen.getByRole('button', { name: '保存' }));
  expect(bodyOf(fetch, '/api/agent-configs/save')).toEqual({
    id: 'c-2',
    name: 'machine-b · Codex · gpt-5',
    machineId: 'm-1',
    kind: 'codex',
    model: 'gpt-5',
    description: '',
    openToMembers: false,
    apiOnly: false,
  });

  // Inline create a new config (no modal): selects the created item.
  await user.click(screen.getByRole('button', { name: '新建 Agent 配置' }));
  expect(document.querySelector('dialog')).toBeNull();
  await user.selectOptions(screen.getByLabelText('机器'), 'm-2');
  await user.click(screen.getByRole('button', { name: '创建' }));
  expect(bodyOf(fetch, '/api/agent-configs/save')).toEqual({
    name: 'machine-c · Claude',
    machineId: 'm-2',
    kind: 'claude',
    permissionMode: 'default',
    allowedCommands: [],
    description: '',
    openToMembers: false,
    apiOnly: false,
  });
  await waitFor(() => expect(window.location.hash).toBe('#agentConfigs/c-9'));

  // Delete the newly created config.
  await user.click(screen.getByRole('button', { name: '删除' }));
  await user.click(within(dialog()).getByRole('button', { name: '删除' }));
  await waitFor(() => expect(dialog()).toBeNull());
  expect(bodyOf(fetch, '/api/agent-configs/remove')).toEqual({ id: 'c-9' });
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
      agentName: 'feishu-t3',
      title: '历史重构任务',
      state: 'closed',
      error: '',
      createdAt: Date.UTC(2026, 8, 27, 1, 0),
    },
    {
      id: 't-4',
      bindingId: 'b-2',
      appId: 'app-1',
      chatId: 'oc_2',
      rootId: 'om_4',
      machineId: 'm-2',
      agentName: 'feishu-t4',
      title: '巡检告警排查',
      state: 'closed',
      error: '',
      createdAt: Date.UTC(2026, 8, 26, 1, 0),
    },
  );
  stubFetch({ '/api/state': state, '/api/graph/roots': () => rootsFromState(state) });
  const user = userEvent.setup();
  render(<App />);

  // Sidebar count reflects only non-closed topics (t-1 ready, t-2 failed).
  await user.click(await screen.findByRole('button', { name: '会话2' }));
  await screen.findByRole('button', { name: /升级依赖/ });
  const items = () => [...document.querySelectorAll<HTMLElement>('.md-items .md-item')];

  // Default scope is 未结束: newest first, excluding closed topics.
  expect(items().map((r) => r.querySelector('.md-item-title')?.textContent)).toEqual(['升级依赖', '修复登录页']);
  expect(within(items()[0]).getByText('启动失败').classList.contains('error')).toBe(true);
  expect(within(items()[1]).getByText('工作中').className).toBe('badge');
  expect(items()[1].querySelector('time')!.getAttribute('datetime')).toBe('2026-09-28T01:02:00.000Z');

  // Filter by a source with only closed topics -> empty state for 未结束.
  await user.selectOptions(screen.getByLabelText('来源'), 'b-2');
  expect(screen.getByText('没有未结束的会话')).toBeTruthy();

  // Switch to 全部 -> closed topic in b-2 appears with neutral badge.
  await user.click(screen.getByRole('button', { name: '全部' }));
  expect(items().map((r) => r.querySelector('.md-item-title')?.textContent)).toEqual(['巡检告警排查']);
  expect(within(items()[0]).getByText('已结束').classList.contains('neutral')).toBe(true);

  // Switch source back to 全部来源 -> all 4 topics appear newest first.
  await user.selectOptions(screen.getByLabelText('来源'), '');
  expect(items().map((r) => r.querySelector('.md-item-title')?.textContent)).toEqual([
    '升级依赖',
    '修复登录页',
    '历史重构任务',
    '巡检告警排查',
  ]);
});

test('sessions page lists background asks with source and status badges, filters closed ones, and shows ask detail', async () => {
  const state = sampleState();
  state.asks.push(
    {
      id: 'ask-open',
      title: '评审登录改动',
      askerTitle: '修复登录页',
      bindingId: 'b-1',
      state: 'open',
      status: 'working',
      report: { achieved: true, summary: '改动已确认，没有遗漏边界情况' },
      createdAt: Date.UTC(2026, 8, 30, 1, 0),
      lastActiveAt: Date.UTC(2026, 8, 30, 1, 15),
    },
    {
      id: 'ask-waiting',
      title: '等待确认的后台调用',
      bindingId: 'b-1',
      state: 'open',
      status: 'waiting',
      createdAt: Date.UTC(2026, 8, 30, 0, 30),
      lastActiveAt: Date.UTC(2026, 8, 30, 0, 40),
    },
    {
      id: 'ask-starting',
      title: '启动中的后台调用',
      bindingId: 'b-1',
      state: 'starting',
      createdAt: Date.UTC(2026, 8, 29, 12, 0),
      lastActiveAt: Date.UTC(2026, 8, 29, 12, 0),
    },
    {
      id: 'ask-closed',
      title: '已结束的后台调用',
      askerTitle: '修复登录页',
      bindingId: 'b-1',
      state: 'closed',
      report: { achieved: false, summary: '权限不足，未能完成检查' },
      createdAt: Date.UTC(2026, 8, 27, 8, 0),
      lastActiveAt: Date.UTC(2026, 8, 27, 8, 20),
      closedAt: Date.UTC(2026, 8, 27, 8, 20),
    },
    {
      id: 'ask-failed',
      title: '启动失败的后台调用',
      bindingId: 'b-1',
      state: 'failed',
      error: '目标机器不在线',
      createdAt: Date.UTC(2026, 8, 26, 8, 0),
      lastActiveAt: Date.UTC(2026, 8, 26, 8, 0),
      closedAt: Date.UTC(2026, 8, 26, 8, 0),
    },
  );
  stubFetch({
    '/api/state': state,
    '/api/graph/roots': () => rootsFromState(state),
    '/api/asks/detail?id=ask-open': {
      ...state.asks[0],
      transcript: {
        status: 'ok',
        incomplete: false,
        entries: [
          { role: 'user', text: '请帮我评审登录改动' },
          { role: 'assistant', text: '已评审完成，没有发现阻塞问题。' },
        ],
      },
    },
    '/api/asks/detail?id=ask-failed': {
      ...state.asks[4],
      transcript: { status: 'no_session' },
    },
  });
  const user = userEvent.setup();
  render(<App />);

  // Sidebar count includes non-closed topics (2) + starting/open asks (3) = 5.
  await user.click(await screen.findByRole('button', { name: '会话5' }));

  // Default 未结束 scope shows starting and open asks, and hides closed and failed asks.
  const openItem = await screen.findByRole('button', { name: /评审登录改动/ });
  expect(screen.queryByRole('button', { name: /已结束的后台调用/ })).toBeNull();
  expect(screen.queryByRole('button', { name: /启动失败的后台调用/ })).toBeNull();

  expect(within(openItem).getByText(/后台会话/)).toBeTruthy();
  expect(within(openItem).getByText('工作中').className).toBe('badge');

  const waitingItem = screen.getByRole('button', { name: /等待确认的后台调用/ });
  expect(within(waitingItem).getByText(/后台会话/)).toBeTruthy();
  expect(within(waitingItem).getByText('等待确认').classList.contains('warn')).toBe(true);

  const startingItem = screen.getByRole('button', { name: /启动中的后台调用/ });
  expect(within(startingItem).getByText('启动中').className).toBe('badge');

  // Open detail of ask-open: shows source, report conclusion, transcript, and no Feishu link.
  await user.click(openItem);
  const detail = document.querySelector<HTMLElement>('.md-detail')!;
  expect(await within(detail).findByText('后台调用 · 由「修复登录页」发起')).toBeTruthy();
  expect(within(detail).getByText('已完成').className).toBe('badge');
  expect(within(detail).getByText('改动已确认，没有遗漏边界情况')).toBeTruthy();
  expect(within(detail).getByText('请帮我评审登录改动')).toBeTruthy();
  expect(within(detail).getByText('已评审完成，没有发现阻塞问题。')).toBeTruthy();
  expect(within(detail).queryByRole('link', { name: /在飞书中打开/ })).toBeNull();

  // Switch to 全部: closed and failed asks appear with their badges, and failed ask shows error in detail.
  await user.click(screen.getByRole('button', { name: '全部' }));
  const closedItem = screen.getByRole('button', { name: /已结束的后台调用/ });
  expect(within(closedItem).getByText('已结束').classList.contains('neutral')).toBe(true);
  const failedItem = screen.getByRole('button', { name: /启动失败的后台调用/ });
  expect(within(failedItem).getByText('启动失败').classList.contains('error')).toBe(true);

  await user.click(failedItem);
  expect(await within(detail).findByText('目标机器不在线')).toBeTruthy();
  expect(within(detail).getByText('这个会话没有对话记录')).toBeTruthy();
});

test('sessions page shows the server error when a background ask detail returns 404', async () => {
  const state = sampleState();
  state.asks.push({
    id: 'ask-missing',
    title: '已消失的后台调用',
    bindingId: 'b-1',
    state: 'open',
    status: 'idle',
    createdAt: Date.UTC(2026, 8, 30, 2, 0),
    lastActiveAt: Date.UTC(2026, 8, 30, 2, 0),
  });
  stubFetch({
    '/api/state': state,
    '/api/graph/roots': () => rootsFromState(state),
    '/api/asks/detail?id=ask-missing': reply({ error: '没有这个后台会话' }, 404),
  });
  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole('button', { name: /^会话\d/ }));
  const item = await screen.findByRole('button', { name: /已消失的后台调用/ });
  await user.click(item);
  const detail = document.querySelector<HTMLElement>('.md-detail')!;
  expect(await within(detail).findByText('没有这个后台会话')).toBeTruthy();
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
  state.topics.push({ ...state.topics[0], id: 't-over', state: 'closed', status: undefined });
  stubFetch({ '/api/state': state });
  const user = userEvent.setup();
  render(<App />);
  await screen.findByRole('heading', { level: 1, name: '平台连接' });

  await user.click(nav('会话绑定'));
  expect(document.querySelector('.topics-row')).toBeNull();

  // Select empty group: no session count link shown.
  await user.click(screen.getByRole('button', { name: /空群/ }));
  expect(screen.queryByRole('button', { name: /未结束/ })).toBeNull();

  // Select b-1: shows how many of its topics are not over and jumps to sessions page pre-filtered.
  await user.click(screen.getByRole('button', { name: /个人助手/ }));
  await user.click(screen.getByRole('button', { name: '未结束 2 · 共 3' }));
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
      agentName: 'feishu-t3',
      title: '离线机器会话',
      state: 'ready',
      error: '',
      createdAt: Date.UTC(2026, 8, 27, 1, 0),
    },
    {
      id: 't-missing',
      bindingId: 'b-1',
      appId: 'app-1',
      chatId: 'oc_1',
      rootId: 'om_4',
      machineId: 'm-1',
      agentName: 'feishu-t4',
      title: '缺文件会话',
      state: 'ready',
      error: '',
      createdAt: Date.UTC(2026, 8, 26, 1, 0),
    },
    {
      id: 't-err',
      bindingId: 'b-1',
      appId: 'app-1',
      chatId: 'oc_1',
      rootId: 'om_5',
      machineId: 'm-1',
      agentName: 'feishu-t5',
      title: '读取报错会话',
      state: 'ready',
      error: '',
      createdAt: Date.UTC(2026, 8, 25, 1, 0),
    },
  );
  stubFetch({
    '/api/state': state,
    '/api/graph/roots': () => rootsFromState(state),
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
      adopted: false,
      transcript: { status: 'error', message: '权限不足' },
    },
  });
  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole('button', { name: /^会话\d/ }));

  // Select t-1: full inline detail with transcript and Feishu link (no dialog).
  const detail = () => document.querySelector<HTMLElement>('.md-detail')!;
  await user.click(await screen.findByRole('button', { name: /修复登录页/ }));
  expect(window.location.hash).toBe('#sessions/t-1');
  expect(document.querySelector('dialog')).toBeNull();
  expect(await within(detail()).findByText('修复登录页提交按钮无响应')).toBeTruthy();
  expect(within(detail()).getByText('进行中')).toBeTruthy();
  expect(within(detail()).getByText('fix/login')).toBeTruthy();
  expect(
    within(detail()).getByText(
      '会话的记录在结束 7 天后删除，这里是机器上的对话文件里最近 100 条，只含收到的消息和最终回复',
    ),
  ).toBeTruthy();
  expect(within(detail()).getByText('收到')).toBeTruthy();
  const transcriptTexts = [...detail().querySelectorAll('.transcript-text')].map((el) => el.textContent);
  expect(transcriptTexts).toEqual(['帮忙看下登录页按钮', '已经修复并补了单测']);
  const truncatedMarks = [...detail().querySelectorAll('.transcript-truncated')].map((el) => el.textContent);
  expect(truncatedMarks).toEqual(['（前面已截断）', '（已截断）']);
  for (const mark of detail().querySelectorAll('.transcript-truncated')) {
    expect(mark.closest('.transcript-text')).toBeNull();
  }
  const link = within(detail()).getByRole('link', { name: /在飞书中打开/ });
  expect(link.getAttribute('href')).toBe(
    'https://applink.feishu.cn/client/thread/open?open_chat_id=oc_1&open_thread_id=omt_1',
  );

  // Check each unavailable transcript reason inline.
  for (const [title, expectedMessage] of [
    ['升级依赖', '这个会话没有对话记录'],
    ['离线机器会话', '机器 machine-b 不在线，读不到对话记录'],
    ['缺文件会话', '这台机器上找不到这个会话的记录文件'],
    ['读取报错会话', '读取对话记录失败：权限不足'],
  ]) {
    await user.click(screen.getByRole('button', { name: new RegExp(title) }));
    expect(await within(detail()).findByText(expectedMessage)).toBeTruthy();
  }
});

test('sessions page shows topic session status in list and detail and displays agentName in detail', async () => {
  const state = sampleState();
  state.topics = [
    {
      id: 't-wait',
      bindingId: 'b-1',
      appId: 'app-1',
      chatId: 'oc_1',
      rootId: 'om_wait',
      machineId: 'm-1',
      agentName: 'feishu-wait',
      title: '等待审批的话题',
      state: 'ready',
      status: 'waiting',
      error: '',
      createdAt: Date.UTC(2026, 8, 30, 3, 0),
    },
    {
      id: 't-work',
      bindingId: 'b-1',
      appId: 'app-1',
      chatId: 'oc_1',
      rootId: 'om_work',
      machineId: 'm-1',
      agentName: 'feishu-work',
      title: '正在执行的话题',
      state: 'ready',
      status: 'working',
      error: '',
      createdAt: Date.UTC(2026, 8, 30, 2, 0),
    },
    {
      id: 't-idle',
      bindingId: 'b-1',
      appId: 'app-1',
      chatId: 'oc_1',
      rootId: 'om_idle',
      machineId: 'm-1',
      agentName: '',
      title: '空闲等待的话题',
      state: 'ready',
      status: 'idle',
      error: '',
      createdAt: Date.UTC(2026, 8, 30, 1, 0),
    },
  ];
  stubFetch({
    '/api/state': state,
    '/api/graph/roots': () => rootsFromState(state),
    '/api/topics/detail?id=t-wait': {
      id: 't-wait',
      title: '等待审批的话题',
      state: 'ready',
      error: '',
      createdAt: Date.UTC(2026, 8, 30, 3, 0),
      chatName: '个人助手',
      machineName: 'machine-b',
      agentName: 'feishu-wait',
      adopted: false,
      transcript: { status: 'no_session' },
    },
    '/api/topics/detail?id=t-work': {
      id: 't-work',
      title: '正在执行的话题',
      state: 'ready',
      error: '',
      createdAt: Date.UTC(2026, 8, 30, 2, 0),
      chatName: '个人助手',
      machineName: 'machine-b',
      agentName: 'feishu-work',
      adopted: false,
      transcript: { status: 'no_session' },
    },
    '/api/topics/detail?id=t-idle': {
      id: 't-idle',
      title: '空闲等待的话题',
      state: 'ready',
      error: '',
      createdAt: Date.UTC(2026, 8, 30, 1, 0),
      chatName: '个人助手',
      machineName: 'machine-b',
      agentName: '',
      adopted: false,
      transcript: { status: 'no_session' },
    },
  });
  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole('button', { name: '会话3' }));

  const waitItem = await screen.findByRole('button', { name: /等待审批的话题/ });
  expect(within(waitItem).getByText('等待确认').classList.contains('warn')).toBe(true);
  const workItem = screen.getByRole('button', { name: /正在执行的话题/ });
  expect(within(workItem).getByText('工作中').className).toBe('badge');
  const idleItem = screen.getByRole('button', { name: /空闲等待的话题/ });
  expect(within(idleItem).getByText('空闲').classList.contains('neutral')).toBe(true);

  const detail = () => document.querySelector<HTMLElement>('.md-detail')!;
  const agentRowValue = () => {
    const dt = within(detail()).getByText('Agent');
    return dt.parentElement?.querySelector('dd')?.textContent;
  };

  // Waiting topic: detail header shows 等待确认 and Agent row shows agentName.
  await user.click(waitItem);
  expect(await within(detail()).findByText('这个会话没有对话记录')).toBeTruthy();
  expect(within(detail()).getByText('等待确认').classList.contains('warn')).toBe(true);
  expect(agentRowValue()).toBe('feishu-wait');

  // Working topic: detail header shows 工作中 and Agent row shows agentName.
  await user.click(workItem);
  expect(await within(detail()).findByText('feishu-work')).toBeTruthy();
  expect(within(detail()).getByText('工作中').className).toBe('badge');
  expect(agentRowValue()).toBe('feishu-work');

  // Idle topic without agentName: detail header shows 空闲 and Agent row falls back to —.
  await user.click(idleItem);
  expect(await within(detail()).findByText('空闲等待的话题')).toBeTruthy();
  expect(await within(detail()).findByText('这个会话没有对话记录')).toBeTruthy();
  expect(within(detail()).getByText('空闲').classList.contains('neutral')).toBe(true);
  expect(agentRowValue()).toBe('—');
});

test('sessions page keeps task status independent from session status', async () => {
  const state = sampleState();
  const endedExample = topicExamples.find((e) => e.topic.id === 'ended')!;
  const sharedExample = topicExamples.find((e) => e.topic.id === 'first')!;
  // An open session with an achieved task, and a closed session whose task is still open.
  const closedWithOpenTask = {
    topic: {
      ...sharedExample.topic,
      id: 'closed-open-task',
      title: '会话已结束但任务进行中',
      state: 'closed' as const,
      status: undefined,
      createdAt: endedExample.topic.createdAt - 1000,
    },
    detail: {
      ...sharedExample.detail,
      id: 'closed-open-task',
      title: '会话已结束但任务进行中',
      state: 'closed' as const,
    },
  };
  state.topics = [endedExample.topic, closedWithOpenTask.topic];
  stubFetch({
    '/api/state': state,
    '/api/graph/roots': () => rootsFromState(state),
    '/api/topics/detail?id=ended': endedExample.detail,
    '/api/topics/detail?id=closed-open-task': closedWithOpenTask.detail,
  });
  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole('button', { name: '会话1' }));

  const detail = () => document.querySelector<HTMLElement>('.md-detail')!;
  const headerBadge = () => detail().querySelector<HTMLElement>('.md-detail-head .badge')!;
  const taskBadge = () => detail().querySelector<HTMLElement>('.detail-task .badge')!;

  // Open session with achieved task: session badge is 空闲, task badge is 已完成.
  await user.click(await screen.findByRole('button', { name: /评审/ }));
  expect(await within(detail()).findByText('评审改动')).toBeTruthy();
  expect(headerBadge().textContent).toBe('空闲');
  expect(headerBadge().classList.contains('neutral')).toBe(true);
  expect(taskBadge().textContent).toBe('已完成');
  expect(taskBadge().classList.contains('badge')).toBe(true);
  expect(['warn', 'error', 'neutral'].some((c) => taskBadge().classList.contains(c))).toBe(false);

  // Switch to 全部 and open the closed session with an open task: session badge is 已结束, task badge is 进行中.
  await user.click(screen.getByRole('button', { name: '全部' }));
  await user.click(screen.getByRole('button', { name: /会话已结束但任务进行中/ }));
  expect(await within(detail()).findByText('排查超时')).toBeTruthy();
  expect(headerBadge().textContent).toBe('已结束');
  expect(headerBadge().classList.contains('neutral')).toBe(true);
  expect(taskBadge().textContent).toBe('进行中');
  expect(taskBadge().classList.contains('warn')).toBe(true);
});

test('sessions page shows no task badge and creates no task when opening a topic without a task', async () => {
  const state = sampleState();
  const absent = topicExamples.find((e) => e.topic.id === 'absent')!;
  const resident = topicExamples.find((e) => e.topic.id === 'resident')!;
  state.topics = [absent.topic, resident.topic];
  const fetch = stubFetch({
    '/api/state': state,
    '/api/graph/roots': () => rootsFromState(state),
    '/api/topics/detail?id=absent': absent.detail,
    '/api/topics/detail?id=resident': resident.detail,
  });
  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole('button', { name: '会话2' }));
  fetch.mockClear();

  const detail = () => document.querySelector<HTMLElement>('.md-detail')!;
  const taskSection = () => within(detail()).getByRole('heading', { level: 3, name: '任务' }).closest('section')!;

  // Both topics without a task show 暂无任务记录 and render no task badge.
  for (const title of ['未关联任务', '常驻 Agent']) {
    await user.click(await screen.findByRole('button', { name: new RegExp(title) }));
    expect(await within(taskSection()).findByText('暂无任务记录')).toBeTruthy();
    expect(taskSection().querySelector('.detail-task')).toBeNull();
    expect(taskSection().querySelector('.badge')).toBeNull();
  }

  // Opening topic details only performs read-only GET requests and never sends a write request to create a task.
  const nonGetCalls = fetch.mock.calls.filter(([, init]) => (init?.method ?? 'GET').toUpperCase() !== 'GET');
  expect(nonGetCalls).toEqual([]);
});

test('useBridge preserves topic.resident across reloads independently of binding configuration', async () => {
  const state = sampleState();
  // Explicitly omit resident from bindings so this test verifies ConsoleTopic.resident directly.
  state.bindings = [
    {
      id: 'b1',
      name: '示例私聊',
      appId: 'app-1',
      chatId: 'oc_chat1',
      chatType: 'p2p',
      requireMention: false,
      enabled: true,
    },
  ];
  state.topics = topicExamples.map((e) => e.topic);
  const fetch = stubFetch({ '/api/state': () => state });

  const assertResidentFlags = (topics: ConsoleTopic[]) => {
    const resident = topics.find((t) => t.id === 'resident');
    expect(resident?.resident).toBe(true);
    for (const topic of topics.filter((t) => t.id !== 'resident')) {
      expect(topic.resident).toBeUndefined();
    }
  };

  const first = renderHook(() => useBridge());
  await waitFor(() => expect(first.result.current.state.topics).toHaveLength(topicExamples.length));
  assertResidentFlags(first.result.current.state.topics);

  // Explicit refresh reloads /api/state and keeps the resident flag only on the resident topic.
  await act(() => first.result.current.refresh());
  expect(callsTo(fetch, '/api/state')).toBeGreaterThanOrEqual(2);
  assertResidentFlags(first.result.current.state.topics);

  // A fresh mount after reload preserves the same topic.resident flags.
  first.unmount();
  const second = renderHook(() => useBridge());
  await waitFor(() => expect(second.result.current.state.topics).toHaveLength(topicExamples.length));
  expect(callsTo(fetch, '/api/state')).toBeGreaterThanOrEqual(3);
  assertResidentFlags(second.result.current.state.topics);
  second.unmount();
});

test('task goals and resident displays survive reloading state and detail', async () => {
  const state = sampleState();
  state.bindings = [
    {
      id: 'b1',
      name: '示例私聊',
      appId: 'app-1',
      chatId: 'oc_chat1',
      chatType: 'p2p',
      requireMention: false,
      enabled: true,
      resident: { projectId: 'p-1', agentConfigId: 'c-1' },
    },
  ];
  state.topics = topicExamples.map((e, i) => ({ ...e.topic, createdAt: e.topic.createdAt + i * 1000 }));
  const detailRoutes = Object.fromEntries(topicExamples.map((e) => [`/api/topics/detail?id=${e.topic.id}`, e.detail]));
  const fetch = stubFetch({ '/api/state': state, '/api/graph/roots': () => rootsFromState(state), ...detailRoutes });
  const user = userEvent.setup();

  async function verifyDisplayed() {
    await user.click(await screen.findByRole('button', { name: '会话5' }));
    await screen.findByRole('button', { name: /常驻 Agent/ });
    const detail = () => document.querySelector<HTMLElement>('.md-detail')!;
    const itemByTitle = (title: string) =>
      [...document.querySelectorAll<HTMLElement>('.md-items .md-item')].find(
        (el) => el.querySelector('.md-item-title')?.textContent === title,
      )!;
    // Both topics sharing one task show the same goal, and the ended topic keeps its goal.
    await user.click(itemByTitle('排查'));
    expect(await within(detail()).findByText('排查超时')).toBeTruthy();
    await user.click(itemByTitle('继续排查'));
    expect(await within(detail()).findByText('排查超时')).toBeTruthy();
    await user.click(itemByTitle('评审'));
    expect(await within(detail()).findByText('评审改动')).toBeTruthy();
    // Resident topic remains listed and opens cleanly.
    await user.click(itemByTitle('常驻 Agent'));
    expect(await within(detail()).findByText('暂无任务记录')).toBeTruthy();
    // Direct chat binding keeps its resident indicator on the bindings page.
    await user.click(nav('会话绑定'));
    const bindingItem = screen.getByRole('button', { name: /示例私聊/ });
    expect(within(bindingItem).getByText('常驻 Agent')).toBeTruthy();
    expect(screen.getByText('由常驻 Agent 决定')).toBeTruthy();
  }

  const firstRender = render(<App />);
  await verifyDisplayed();
  const stateCallsBeforeReload = callsTo(fetch, '/api/state');
  const detailCallsBeforeReload = callsTo(fetch, '/api/topics/detail?id=first');

  // Simulate a full page reload by unmounting and remounting from scratch.
  firstRender.unmount();
  window.history.replaceState(null, '', '/');
  render(<App />);
  await verifyDisplayed();
  expect(callsTo(fetch, '/api/state')).toBeGreaterThan(stateCallsBeforeReload);
  expect(callsTo(fetch, '/api/topics/detail?id=first')).toBeGreaterThan(detailCallsBeforeReload);
});

// Compile-time guard: moved plugin-private fields must never reappear on ConsoleTopic or ConsoleTopicDetail, even as optional properties.
type AssertNever<T extends never> = T;
type PrivateKeys =
  'taskId' | 'endReport' | 'proposal' | 'ownerNotices' | 'deliveryCards' | 'cardCopies' | 'cardsInOwnerChat';
type _ConsoleTopicNoPrivateKeys = AssertNever<Extract<keyof ConsoleTopic, PrivateKeys>>;
type _ConsoleTopicDetailNoPrivateKeys = AssertNever<Extract<keyof ConsoleTopicDetail, PrivateKeys>>;

test('sessions page renders all topic examples without plugin-private fields', async () => {
  const privateFields = [
    'taskId',
    'endReport',
    'proposal',
    'ownerNotices',
    'deliveryCards',
    'cardCopies',
    'cardsInOwnerChat',
  ];
  for (const { topic, detail } of topicExamples) {
    for (const key of privateFields) {
      expect(key in topic).toBe(false);
      expect(key in detail).toBe(false);
    }
    expect(topic.resident === undefined || topic.resident === true).toBe(true);
    expect(detail.resident).toBe(topic.resident);
  }

  const state = sampleState();
  state.topics = topicExamples.map((e, i) => ({ ...e.topic, createdAt: e.topic.createdAt + i * 1000 }));
  const detailRoutes = Object.fromEntries(topicExamples.map((e) => [`/api/topics/detail?id=${e.topic.id}`, e.detail]));
  stubFetch({ '/api/state': state, '/api/graph/roots': () => rootsFromState(state), ...detailRoutes });
  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole('button', { name: '会话5' }));
  await screen.findByRole('button', { name: /常驻 Agent/ });

  const detail = () => document.querySelector<HTMLElement>('.md-detail')!;
  const itemByTitle = (title: string) =>
    [...document.querySelectorAll<HTMLElement>('.md-items .md-item')].find(
      (el) => el.querySelector('.md-item-title')?.textContent === title,
    )!;
  for (const example of topicExamples) {
    await user.click(itemByTitle(example.topic.title));
    expect(await within(detail()).findByRole('heading', { level: 2, name: example.detail.title })).toBeTruthy();
    expect(within(detail()).getByText('这个会话没有对话记录')).toBeTruthy();
    expect(detail().querySelector('.card-error')).toBeNull();
  }
});

test('skills master-detail toggles preload, deletes on-demand skills, reads and inline-edits SKILL.md, lists other files, and creates skills inline', async () => {
  const state = sampleState();
  const scheduleText = '---\nname: bridge-schedule\ndescription: 在飞书话题里用定时任务做事时使用。\n---\n说明。\n';
  let notesText = '---\nname: deploy-notes\ndescription: 部署前后要检查的事项。\n---\n先看 CI。\n';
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
    '/api/skills/read?name=bridge-schedule': () => ({
      ...state.skills.find((s) => s.name === 'bridge-schedule')!,
      files: { 'SKILL.md': base64(scheduleText) },
    }),
    '/api/skills/read?name=deploy-notes': () => ({
      ...state.skills.find((s) => s.name === 'deploy-notes')!,
      files: { 'SKILL.md': base64(notesText), 'scripts/check.sh': base64('echo\n') },
    }),
    '/api/skills/read?name=release-check': () => ({
      ...state.skills.find((s) => s.name === 'release-check')!,
      files: { 'SKILL.md': base64('---\nname: \ndescription: \n---\n') },
    }),
    '/api/skills/save': ({ name, text, create }: { name: string; text: string; create: boolean }) => {
      if (create) {
        state.skills = [...state.skills, { name, description: '新的', preload: false, digest: 'c'.repeat(64) }];
      } else {
        notesText = text;
      }
      return { ok: true };
    },
  });
  const user = userEvent.setup();
  render(<App />);
  await screen.findByRole('heading', { level: 1, name: '平台连接' });
  await user.click(nav('Skills'));
  const detail = () => document.querySelector<HTMLElement>('.md-detail')!;

  // First skill (bridge-schedule) is selected: preloaded, cannot delete.
  expect(within(detail()).getByRole('heading', { level: 2, name: 'bridge-schedule' })).toBeTruthy();
  expect(within(detail()).getByText('默认加载').className).toBe('badge');
  expect(within(detail()).getByRole('button', { name: '设为按需读取' })).toBeTruthy();
  expect(within(detail()).queryByRole('button', { name: '删除' })).toBeNull();
  expect(await within(detail()).findByText(/说明。/)).toBeTruthy();

  // Select deploy-notes: reads SKILL.md + lists scripts/check.sh + inline edit SKILL.md.
  await user.click(screen.getByRole('button', { name: /deploy-notes/ }));
  expect(window.location.hash).toBe('#skills/deploy-notes');
  expect(await within(detail()).findByText('scripts/check.sh')).toBeTruthy();
  expect(within(detail()).getByText('按需读取').classList.contains('neutral')).toBe(true);
  expect(within(detail()).getByRole('button', { name: '删除' })).toBeTruthy();

  // Edit SKILL.md inline.
  await user.click(within(detail()).getByRole('button', { name: '编辑' }));
  const editor = within(detail()).getByLabelText<HTMLTextAreaElement>('SKILL.md');
  expect(editor.value).toBe(notesText);
  const updated = notesText.replace('先看 CI。', '先看 CI，再看告警。');
  await user.clear(editor);
  await user.click(editor);
  await user.paste(updated);
  await user.click(within(detail()).getByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(bodyOf(fetch, '/api/skills/save')).toEqual({ name: 'deploy-notes', text: updated, create: false }),
  );

  // Toggle preload on deploy-notes, then switch bridge-schedule to on-demand and delete it.
  await user.click(within(detail()).getByRole('button', { name: '设为默认加载' }));
  expect(bodyOf(fetch, '/api/skills/preload')).toEqual({ name: 'deploy-notes', preload: true });
  await waitFor(() => expect(screen.getByRole('status').textContent).toBe('deploy-notes 已设为默认加载'));

  await user.click(screen.getByRole('button', { name: /bridge-schedule/ }));
  await user.click(within(detail()).getByRole('button', { name: '设为按需读取' }));
  expect(bodyOf(fetch, '/api/skills/preload')).toEqual({ name: 'bridge-schedule', preload: false });
  await user.click(await within(detail()).findByRole('button', { name: '删除' }));
  await user.click(within(dialog()).getByRole('button', { name: '删除' }));
  await waitFor(() => expect(dialog()).toBeNull());
  expect(bodyOf(fetch, '/api/skills/remove')).toEqual({ name: 'bridge-schedule' });

  // Inline create a new skill.
  await user.click(screen.getByRole('button', { name: '新建 skill' }));
  expect(within(detail()).getByRole('heading', { level: 2, name: '新建 skill' })).toBeTruthy();
  await user.type(within(detail()).getByLabelText('skill 名称'), 'release-check');
  expect(within(detail()).getByLabelText<HTMLTextAreaElement>('SKILL.md').value).toBe(
    '---\nname: \ndescription: \n---\n',
  );
  await user.click(within(detail()).getByRole('button', { name: '创建' }));
  await waitFor(() =>
    expect(bodyOf(fetch, '/api/skills/save')).toEqual({
      name: 'release-check',
      text: '---\nname: \ndescription: \n---\n',
      create: true,
    }),
  );
  expect(window.location.hash).toBe('#skills/release-check');
});

test('only disabled apps and machines offer configure/edit and remove', async () => {
  stubFetch({ '/api/state': sampleState() });
  const user = userEvent.setup();
  render(<App />);
  await screen.findByRole('heading', { level: 1, name: '平台连接' });

  const detail = () => document.querySelector<HTMLElement>('.md-detail')!;
  expect(within(detail()).getByRole('button', { name: '停用' })).toBeTruthy();
  expect(within(detail()).queryByRole('button', { name: '应用名称' })).toBeNull();
  expect(within(detail()).queryByRole('button', { name: '移除' })).toBeNull();

  await user.click(screen.getByRole('button', { name: /备用应用/ }));
  expect(within(detail()).getByRole('button', { name: '启用连接' })).toBeTruthy();
  expect(within(detail()).getByRole('button', { name: '移除' })).toBeTruthy();
  expect(within(detail()).getByRole('button', { name: '凭证' })).toBeTruthy();

  await user.click(nav('机器连接'));
  expect(screen.queryByRole('button', { name: '机器名称' })).toBeNull();
  expect(screen.getByRole('button', { name: '断开' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '移除' })).toBeNull();
  await user.click(screen.getByRole('button', { name: /laptop/ }));
  expect(screen.getByRole('button', { name: '机器名称' })).toBeTruthy();
  expect(screen.getByRole('button', { name: '移除' })).toBeTruthy();
  expect(screen.getByRole('button', { name: '连接' })).toBeTruthy();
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

  const verifyButton = screen.getByRole<HTMLButtonElement>('button', { name: '验证凭证' });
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
  fireEvent.click(screen.getByRole('button', { name: '停用' }));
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
  await screen.findByRole('heading', { level: 1, name: '平台连接' });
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
  await screen.findByRole('heading', { level: 1, name: '平台连接' });
  await user.click(nav('自动化任务'));
  expect(screen.getByRole('heading', { level: 2, name: '每小时巡检告警' })).toBeTruthy();
  expect(screen.getByText('独立运行')).toBeTruthy();
  expect(screen.getByText('发现 1 条 5xx 告警并已发群通知')).toBeTruthy();
  await user.click(screen.getByText('运行超过 30 分钟超时，已中止').closest('button')!);
  expect(document.querySelector('.schedule-run-error')!.textContent).toBe('运行超过 30 分钟超时，已中止');
});

test('a failed run of a schedule shows why it failed, and once opened, the final reply of its agent', async () => {
  const state = sampleState();
  state.schedules = [
    {
      id: '11111111-0000-4000-8000-000000000002',
      bindingId: 'b-1',
      mode: 'run',
      trigger: 'cron',
      cron: '0 9 * * *',
      timeZone: 'Asia/Shanghai',
      task: '每天整理周报',
      paused: false,
      createdBy: {},
      createdAt: Date.UTC(2026, 10, 6, 0, 0),
      handledUntil: Date.UTC(2026, 10, 6, 1, 0),
      count: 1,
      phrase: '每天 09:00',
      next: Date.UTC(2026, 10, 7, 1, 0),
      active: false,
      runs: [
        {
          due: Date.UTC(2026, 10, 6, 1, 0),
          at: Date.UTC(2026, 10, 6, 1, 0),
          outcome: 'failed',
          n: 1,
          reason: 'Agent 没有说明结果就结束了',
          conclusion: '所有命令都被拒绝了，什么也没有写',
        },
      ],
    },
  ];
  stubFetch({ '/api/state': state });
  const user = userEvent.setup();
  render(<App />);
  await screen.findByRole('heading', { level: 1, name: '平台连接' });
  await user.click(nav('自动化任务'));
  await user.click(screen.getByText('Agent 没有说明结果就结束了').closest('button')!);
  expect(document.querySelector('.schedule-run-error')!.textContent).toBe('Agent 没有说明结果就结束了');
  expect(document.querySelector('.schedule-run-conclusion')!.textContent).toBe('所有命令都被拒绝了，什么也没有写');
});

test('adding Feishu opens /connect synchronously in the click and falls back to same-tab navigation when the popup is blocked', async () => {
  vi.useFakeTimers();
  stubFetch({ '/api/state': sampleState() });
  const open = vi.spyOn(window, 'open').mockReturnValue(null);
  render(<App />);
  await flush();

  fireEvent.click(screen.getByRole('button', { name: '添加飞书' }));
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

  fireEvent.click(screen.getByRole('button', { name: '添加飞书' }));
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

test('platforms master-detail shows bot avatar fallback, inline edits disabled app fields preserving others, and supports manual inline creation', async () => {
  const state = sampleState();
  const fetch = stubFetch({
    '/api/state': () => state,
    '/api/apps/save': (body: {
      id?: string;
      name: string;
      appId: string;
      appSecret: string;
      domain: ConsoleState['apps'][number]['domain'];
      allowedUsers: string[];
    }) => {
      if (body.id) {
        state.apps = state.apps.map((a) =>
          a.id === body.id
            ? { ...a, name: body.name, appId: body.appId, domain: body.domain, allowedUsers: body.allowedUsers }
            : a,
        );
        return { id: body.id };
      }
      state.apps.push({
        id: 'app-9',
        name: body.name,
        appId: body.appId,
        appSecret: undefined,
        hasSecret: true,
        domain: body.domain,
        allowedUsers: body.allowedUsers,
        enabled: false,
        verifiedAt: null,
        connection: 'disabled',
        error: '',
      });
      return { id: 'app-9' };
    },
  });
  const user = userEvent.setup();
  render(<App />);
  await screen.findByRole('heading', { level: 1, name: '平台连接' });
  const detail = () => document.querySelector<HTMLElement>('.md-detail')!;

  // First app (工作助手) has avatar and verified status.
  expect(detail().querySelector('.md-detail-icon img')!.getAttribute('src')).toBe(avatar);
  expect(within(detail()).getByText('凭证已验证')).toBeTruthy();

  // Select disabled 备用应用: fallback Feishu icon + inline editable fields.
  await user.click(screen.getByRole('button', { name: /备用应用/ }));
  expect(window.location.hash).toBe('#platforms/app-2');
  expect(detail().querySelector('.md-detail-icon img')).toBeNull();
  expect(detail().querySelector('.md-detail-icon use')!.getAttribute('href')).toBe('#i-feishu');

  // Inline edit allowedUsers preserves name, appId, domain.
  await user.click(within(detail()).getByRole('button', { name: '允许操作的用户 open_id' }));
  const usersInput = within(detail()).getByLabelText('允许操作的用户 open_id');
  await user.clear(usersInput);
  await user.type(usersInput, 'ou_a, ou_b{Enter}ou_c');
  await user.click(within(detail()).getByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(bodyOf(fetch, '/api/apps/save')).toEqual({
      id: 'app-2',
      name: '备用应用',
      appId: 'cli_spare',
      appSecret: '',
      domain: 'lark',
      allowedUsers: ['ou_a', 'ou_b', 'ou_c'],
    }),
  );

  // Switch API environment to custom domain: selector keeps saved value until saved, and saves address on submit.
  const envSelect = within(detail()).getByLabelText<HTMLSelectElement>('API 环境');
  expect(envSelect.value).toBe('lark');
  await user.selectOptions(envSelect, 'custom');
  expect(envSelect.value).toBe('lark');
  await user.type(within(detail()).getByLabelText('自定义域名地址'), 'https://open.example.com');
  await user.click(within(detail()).getByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(bodyOf(fetch, '/api/apps/save')).toMatchObject({
      id: 'app-2',
      domain: 'https://open.example.com',
      allowedUsers: ['ou_a', 'ou_b', 'ou_c'],
    }),
  );
  expect(envSelect.value).toBe('custom');
  expect(within(detail()).getByText('https://open.example.com')).toBeTruthy();

  // Manual inline creation via RegistrationDialog's 手动接入 button.
  vi.spyOn(window, 'open').mockReturnValue({} as Window);
  await user.click(screen.getByRole('button', { name: '添加飞书' }));
  await user.click(within(dialog()).getByRole('button', { name: '手动接入' }));
  expect(dialog()).toBeNull();
  expect(within(detail()).getByRole('heading', { level: 2, name: '手动接入飞书应用' })).toBeTruthy();
  await user.type(within(detail()).getByLabelText('应用名称'), '示例应用');
  await user.type(within(detail()).getByLabelText('App ID'), 'cli_example');
  await user.type(within(detail()).getByLabelText('App Secret'), 'secret');
  await user.click(within(detail()).getByRole('button', { name: '创建' }));
  await waitFor(() =>
    expect(bodyOf(fetch, '/api/apps/save')).toEqual({
      name: '示例应用',
      appId: 'cli_example',
      appSecret: 'secret',
      domain: 'feishu',
      allowedUsers: [],
    }),
  );
  expect(window.location.hash).toBe('#platforms/app-9');
});

test('platforms credentials edit requires secret when App ID changes, clears secret after save/failure, and reverts API environment on switch failure', async () => {
  const state = sampleState();
  state.apps[1].domain = 'https://open.example.com';
  let failSave = '';
  const fetch = stubFetch({
    '/api/state': () => structuredClone(state),
    '/api/apps/save': (body: {
      id?: string;
      name: string;
      appId: string;
      appSecret: string;
      domain: ConsoleState['apps'][number]['domain'];
      allowedUsers: string[];
    }) => {
      if (failSave) return reply({ error: failSave }, 400);
      if (body.id) {
        const old = state.apps.find((a) => a.id === body.id)!;
        if (body.appId !== old.appId && !body.appSecret) return reply({ error: '请填写 App Secret' }, 400);
        state.apps = state.apps.map((a) =>
          a.id === body.id
            ? { ...a, name: body.name, appId: body.appId, domain: body.domain, allowedUsers: body.allowedUsers }
            : a,
        );
        return { id: body.id };
      }
      return reply({ error: '该应用已添加' }, 400);
    },
  });
  const user = userEvent.setup();
  render(<App />);
  await screen.findByRole('heading', { level: 1, name: '平台连接' });
  const detail = () => document.querySelector<HTMLElement>('.md-detail')!;

  await user.click(screen.getByRole('button', { name: /备用应用/ }));
  // Custom-domain app shows its address and custom option.
  const envSelect = within(detail()).getByLabelText<HTMLSelectElement>('API 环境');
  expect(envSelect.value).toBe('custom');
  expect(within(detail()).getByText('https://open.example.com')).toBeTruthy();

  // Switching back to Feishu when backend rejects keeps selector at custom and shows error toast.
  failSave = '保存域名失败';
  await user.selectOptions(envSelect, 'feishu');
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(screen.getByRole('alert').textContent).toContain('保存域名失败');
  expect(envSelect.value).toBe('custom');
  failSave = '';

  // Open combined credentials editor: changing App ID without secret keeps 保存 disabled.
  await user.click(within(detail()).getByRole('button', { name: '凭证' }));
  const appIdInput = within(detail()).getByLabelText<HTMLInputElement>('App ID');
  const secretInput = within(detail()).getByLabelText<HTMLInputElement>('App Secret');
  const saveBtn = within(detail()).getByRole<HTMLButtonElement>('button', { name: '保存' });
  await user.clear(appIdInput);
  await user.type(appIdInput, 'cli_new_id');
  expect(saveBtn.disabled).toBe(true);

  // Providing secret enables saving both App ID and App Secret in one request.
  await user.type(secretInput, 'new-secret');
  expect(saveBtn.disabled).toBe(false);
  await user.click(saveBtn);
  await waitFor(() =>
    expect(bodyOf(fetch, '/api/apps/save')).toEqual({
      id: 'app-2',
      name: '备用应用',
      appId: 'cli_new_id',
      appSecret: 'new-secret',
      domain: 'https://open.example.com',
      allowedUsers: [],
    }),
  );

  // Re-opening credentials editor starts with an empty secret; failed save clears secret and shows error.
  await user.click(within(detail()).getByRole('button', { name: '凭证' }));
  expect(within(detail()).getByLabelText<HTMLInputElement>('App Secret').value).toBe('');
  failSave = '密钥无效';
  await user.type(within(detail()).getByLabelText('App Secret'), 'bad-secret');
  await user.click(within(detail()).getByRole('button', { name: '保存' }));
  expect(await within(detail()).findByText('密钥无效')).toBeTruthy();
  expect(within(detail()).getByLabelText<HTMLInputElement>('App Secret').value).toBe('');
  await user.click(within(detail()).getByRole('button', { name: '取消' }));
  failSave = '';

  // Manual create failure clears secret and shows error in CreateFooter.
  vi.spyOn(window, 'open').mockReturnValue({} as Window);
  await user.click(screen.getByRole('button', { name: '添加飞书' }));
  await user.click(within(dialog()).getByRole('button', { name: '手动接入' }));
  await user.type(within(detail()).getByLabelText('应用名称'), '重复应用');
  await user.type(within(detail()).getByLabelText('App ID'), 'cli_dup');
  await user.type(within(detail()).getByLabelText('App Secret'), 'create-secret');
  await user.click(within(detail()).getByRole('button', { name: '创建' }));
  expect(await within(detail()).findByText('该应用已添加')).toBeTruthy();
  expect(within(detail()).getByLabelText<HTMLInputElement>('App Secret').value).toBe('');
});

test('platforms app detail edits the settings for new groups inline and saves each change to /api/apps/unbound-groups', async () => {
  const state = sampleState();
  const fetch = stubFetch({
    '/api/state': () => structuredClone(state),
    '/api/apps/unbound-groups': (body: {
      id: string;
      unboundGroups: { projectId?: string; agentConfigId?: string; access?: 'members' | 'replies' } | null;
    }) => {
      state.apps = state.apps.map((a) =>
        a.id === body.id ? { ...a, unboundGroups: body.unboundGroups ?? undefined } : a,
      );
      return { ok: true };
    },
  });
  const user = userEvent.setup();
  render(<App />);
  await screen.findByRole('heading', { level: 1, name: '平台连接' });
  const detail = () => document.querySelector<HTMLElement>('.md-detail')!;

  // Enabled app (工作助手) starts with card mode: who may @ the bot is shown, the automatic binding's fields are hidden.
  expect(within(detail()).getByRole('heading', { level: 3, name: '新群的默认设置' })).toBeTruthy();
  expect(
    within(detail()).getByText(
      '第一次绑定的群用这里的设置，已经绑定的群不变（在「会话绑定」里单独改），私聊不受影响。自动绑定时，谁的 @ 会触发由「谁可以 @ 机器人」决定。',
    ),
  ).toBeTruthy();
  expect(within(detail()).getByLabelText<HTMLSelectElement>('被 @ 时').value).toBe('card');
  expect(within(detail()).queryByLabelText('默认项目')).toBeNull();
  expect(within(detail()).queryByLabelText('Agent 配置')).toBeNull();
  expect(within(detail()).getByLabelText<HTMLSelectElement>('谁可以 @ 机器人').value).toBe('owner');

  // Who may @ the bot is set without automatic binding, and the owner alone leaves no setting.
  await user.selectOptions(within(detail()).getByLabelText('谁可以 @ 机器人'), '群里所有人');
  await waitFor(() =>
    expect(bodyOf(fetch, '/api/apps/unbound-groups')).toEqual({
      id: 'app-1',
      unboundGroups: { access: 'members' },
    }),
  );
  expect(within(detail()).getByLabelText<HTMLSelectElement>('被 @ 时').value).toBe('card');
  await user.selectOptions(within(detail()).getByLabelText('谁可以 @ 机器人'), '只有我');
  await waitFor(() => expect(bodyOf(fetch, '/api/apps/unbound-groups')).toEqual({ id: 'app-1', unboundGroups: null }));

  // Switch to auto-binding: saves first project and reveals default-binding fields.
  await user.selectOptions(within(detail()).getByLabelText('被 @ 时'), '按默认配置自动绑定');
  await waitFor(() =>
    expect(bodyOf(fetch, '/api/apps/unbound-groups')).toEqual({
      id: 'app-1',
      unboundGroups: { projectId: 'p-1' },
    }),
  );
  expect(within(detail()).getByLabelText<HTMLSelectElement>('默认项目').value).toBe('p-1');
  expect(within(detail()).getByLabelText<HTMLSelectElement>('Agent 配置').value).toBe('');
  expect(within(detail()).getByLabelText<HTMLSelectElement>('谁可以 @ 机器人').value).toBe('owner');

  // Change default project.
  await user.selectOptions(within(detail()).getByLabelText('默认项目'), 'test');
  await waitFor(() =>
    expect(bodyOf(fetch, '/api/apps/unbound-groups')).toEqual({
      id: 'app-1',
      unboundGroups: { projectId: 'p-2' },
    }),
  );

  // Pick a fixed agent config, then switch back to automatic (omits agentConfigId).
  await user.selectOptions(within(detail()).getByLabelText('Agent 配置'), 'machine-b · Codex');
  await waitFor(() =>
    expect(bodyOf(fetch, '/api/apps/unbound-groups')).toEqual({
      id: 'app-1',
      unboundGroups: { projectId: 'p-2', agentConfigId: 'c-2' },
    }),
  );
  await user.selectOptions(within(detail()).getByLabelText('Agent 配置'), '按任务自动选');
  await waitFor(() =>
    expect(bodyOf(fetch, '/api/apps/unbound-groups')).toEqual({
      id: 'app-1',
      unboundGroups: { projectId: 'p-2' },
    }),
  );

  // Switch access to members, to only me opening topics, then back to owner (omits access).
  expect(
    [...within(detail()).getByLabelText<HTMLSelectElement>('谁可以 @ 机器人').options].map((o) => o.textContent),
  ).toEqual(['只有我', '只有我能开新话题，话题里所有人都能 @', '群里所有人']);
  await user.selectOptions(within(detail()).getByLabelText('谁可以 @ 机器人'), '群里所有人');
  await waitFor(() =>
    expect(bodyOf(fetch, '/api/apps/unbound-groups')).toEqual({
      id: 'app-1',
      unboundGroups: { projectId: 'p-2', access: 'members' },
    }),
  );
  await user.selectOptions(within(detail()).getByLabelText('谁可以 @ 机器人'), '只有我能开新话题，话题里所有人都能 @');
  await waitFor(() =>
    expect(bodyOf(fetch, '/api/apps/unbound-groups')).toEqual({
      id: 'app-1',
      unboundGroups: { projectId: 'p-2', access: 'replies' },
    }),
  );
  expect(
    within(detail()).getByText('你开的话题里，群成员的消息也会交给 Agent 处理，Agent 可能会修改代码。'),
  ).toBeTruthy();
  expect(within(detail()).getByLabelText<HTMLSelectElement>('谁可以 @ 机器人').value).toBe('replies');
  await user.selectOptions(within(detail()).getByLabelText('谁可以 @ 机器人'), '只有我');
  await waitFor(() =>
    expect(bodyOf(fetch, '/api/apps/unbound-groups')).toEqual({
      id: 'app-1',
      unboundGroups: { projectId: 'p-2' },
    }),
  );

  // Switching how a mention is answered keeps who may @ the bot, both ways.
  await user.selectOptions(within(detail()).getByLabelText('谁可以 @ 机器人'), '群里所有人');
  await waitFor(() =>
    expect(within(detail()).getByLabelText<HTMLSelectElement>('谁可以 @ 机器人').value).toBe('members'),
  );
  await user.selectOptions(within(detail()).getByLabelText('被 @ 时'), '发绑定卡片给我');
  await waitFor(() =>
    expect(bodyOf(fetch, '/api/apps/unbound-groups')).toEqual({
      id: 'app-1',
      unboundGroups: { access: 'members' },
    }),
  );
  expect(within(detail()).queryByLabelText('默认项目')).toBeNull();
  expect(within(detail()).getByLabelText<HTMLSelectElement>('谁可以 @ 机器人').value).toBe('members');
  await user.selectOptions(within(detail()).getByLabelText('被 @ 时'), '按默认配置自动绑定');
  await waitFor(() =>
    expect(bodyOf(fetch, '/api/apps/unbound-groups')).toEqual({
      id: 'app-1',
      unboundGroups: { projectId: 'p-1', access: 'members' },
    }),
  );
});

test('platforms unbound group settings filter agent configs to member-open ones when access is members and surface save errors', async () => {
  const state = sampleState();
  state.agentConfigs[0].openToMembers = true;
  state.apps[0].unboundGroups = { projectId: 'p-1', access: 'members' };
  let failMessage = '';
  const fetch = stubFetch({
    '/api/state': () => structuredClone(state),
    '/api/apps/unbound-groups': (body: {
      id: string;
      unboundGroups: { projectId: string; agentConfigId?: string; access?: 'members' } | null;
    }) => {
      if (failMessage) return reply({ error: failMessage }, 400);
      state.apps = state.apps.map((a) =>
        a.id === body.id ? { ...a, unboundGroups: body.unboundGroups ?? undefined } : a,
      );
      return { ok: true };
    },
  });
  const user = userEvent.setup();
  render(<App />);
  await screen.findByRole('heading', { level: 1, name: '平台连接' });
  const detail = () => document.querySelector<HTMLElement>('.md-detail')!;

  // Only configs open to members are listed when access is members.
  const configSelect = within(detail()).getByLabelText<HTMLSelectElement>('Agent 配置');
  expect([...configSelect.options].map((o) => o.textContent)).toEqual(['按任务自动选', 'machine-b · Claude']);

  // Picking a member-open config preserves projectId and access.
  await user.selectOptions(configSelect, 'machine-b · Claude');
  await waitFor(() =>
    expect(bodyOf(fetch, '/api/apps/unbound-groups')).toEqual({
      id: 'app-1',
      unboundGroups: { projectId: 'p-1', agentConfigId: 'c-1', access: 'members' },
    }),
  );

  // Request failure shows error toast and leaves the saved value unchanged.
  failMessage = '项目不存在';
  await user.selectOptions(within(detail()).getByLabelText('默认项目'), 'test');
  expect(await screen.findByText('项目不存在')).toBeTruthy();
  expect(within(detail()).getByLabelText<HTMLSelectElement>('默认项目').value).toBe('p-1');
});

test('the settings for new groups take one change at a time: every selector waits until the save and the refresh are done, so the next change builds on the saved values', async () => {
  const state = sampleState();
  state.apps[0].unboundGroups = { access: 'members' };
  let save = deferred();
  const fetch = stubFetch({
    '/api/state': () => structuredClone(state),
    '/api/apps/unbound-groups': () => save.promise,
  });
  const user = userEvent.setup();
  render(<App />);
  await screen.findByRole('heading', { level: 1, name: '平台连接' });
  const detail = () => document.querySelector<HTMLElement>('.md-detail')!;
  const select = (name: string) => within(detail()).getByLabelText<HTMLSelectElement>(name);

  await user.selectOptions(select('谁可以 @ 机器人'), '只有我');
  expect(select('被 @ 时').disabled).toBe(true);
  state.apps[0].unboundGroups = undefined;
  save.resolve(reply({ ok: true }));
  await waitFor(() => expect(select('被 @ 时').disabled).toBe(false));
  expect(select('谁可以 @ 机器人').value).toBe('owner');

  save = deferred();
  await user.selectOptions(select('被 @ 时'), '按默认配置自动绑定');
  expect(bodyOf(fetch, '/api/apps/unbound-groups')).toEqual({ id: 'app-1', unboundGroups: { projectId: 'p-1' } });
  expect(select('谁可以 @ 机器人').disabled).toBe(true);
  state.apps[0].unboundGroups = { projectId: 'p-1' };
  save.resolve(reply({ ok: true }));
  await waitFor(() => expect(select('默认项目').disabled).toBe(false));

  // While one of the automatic binding's selectors saves, all the others wait too, and a failure lets them go.
  save = deferred();
  await user.selectOptions(select('默认项目'), 'test');
  for (const name of ['谁可以 @ 机器人', '被 @ 时', 'Agent 配置']) expect(select(name).disabled, name).toBe(true);
  save.resolve(reply({ error: '项目不存在' }, 400));
  expect(await screen.findByText('项目不存在')).toBeTruthy();
  for (const name of ['谁可以 @ 机器人', '被 @ 时', '默认项目', 'Agent 配置'])
    expect(select(name).disabled, name).toBe(false);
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
  await user.click(screen.getByRole('button', { name: /备用应用/ }));
  await user.click(screen.getByRole('button', { name: '移除' }));
  expect(within(dialog()).getByRole('heading', { name: '移除飞书应用？' })).toBeTruthy();
  await user.click(within(dialog()).getByRole('button', { name: '取消' }));
  expect(document.querySelector('dialog')).toBeNull();
  expect(callsTo(fetch, '/api/apps/remove')).toBe(0);

  // Confirming app removal sends the request.
  await user.click(screen.getByRole('button', { name: '移除' }));
  await user.click(within(dialog()).getByRole('button', { name: '移除' }));
  await waitFor(() => expect(document.querySelector('dialog')).toBeNull());
  expect(bodyOf(fetch, '/api/apps/remove')).toEqual({ id: 'app-2' });

  // Cancelling machine removal sends no request; confirming sends it.
  await user.click(nav('机器连接'));
  await user.click(screen.getByRole('button', { name: /laptop/ }));
  await user.click(screen.getByRole('button', { name: '移除' }));
  expect(within(dialog()).getByRole('heading', { name: '移除机器？' })).toBeTruthy();
  await user.click(within(dialog()).getByRole('button', { name: '取消' }));
  expect(callsTo(fetch, '/api/machines/remove')).toBe(0);
  await user.click(screen.getByRole('button', { name: '移除' }));
  await user.click(within(dialog()).getByRole('button', { name: '移除' }));
  await waitFor(() => expect(document.querySelector('dialog')).toBeNull());
  expect(bodyOf(fetch, '/api/machines/remove')).toEqual({ id: 'm-3' });

  // Cancelling binding removal sends no request; confirming sends it.
  await user.click(nav('会话绑定'));
  await user.click(screen.getByRole('button', { name: '解除' }));
  expect(within(dialog()).getByRole('heading', { name: '解除绑定？' })).toBeTruthy();
  await user.click(within(dialog()).getByRole('button', { name: '取消' }));
  expect(callsTo(fetch, '/api/bindings/remove')).toBe(0);
  await user.click(screen.getByRole('button', { name: '解除' }));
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
  await screen.findByRole('heading', { level: 1, name: '平台连接' });

  await user.click(screen.getByRole('button', { name: '验证凭证' }));
  const infoToast = await screen.findByRole('status');
  expect(infoToast.textContent).toContain('应用凭证验证通过');
  expect(infoToast.classList.contains('toast--error')).toBe(false);

  await user.click(screen.getByRole('button', { name: /备用应用/ }));
  await user.click(screen.getByRole('button', { name: '验证凭证' }));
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
  await screen.findByRole('heading', { level: 1, name: '平台连接' });

  await user.click(nav('机器连接'));
  expect(screen.getByRole('button', { name: '刷新' })).toBeTruthy();
  await user.click(screen.getByRole('button', { name: /laptop/ }));
  expect(screen.queryByRole('button', { name: '刷新' })).toBeNull();

  await user.click(nav('会话绑定'));
  await user.click(screen.getByRole('button', { name: /私聊用户/ }));
  expect(screen.queryByLabelText('默认项目')).toBeNull();
  expect(screen.queryByRole('switch', { name: '需要 @ 机器人' })).toBeNull();
  expect(screen.queryByRole('button', { name: /未结束/ })).toBeNull();

  await user.click(nav('项目'));
  expect(screen.getByLabelText('deploy-notes')).toBeTruthy();
  expect(screen.getByText('只读，不改代码')).toBeTruthy();

  await user.click(nav('连接日志'));
  const logTime = document.querySelector('.log time')!.textContent!;
  expect(logTime).toMatch(/^\d{2}\/\d{2}\s+\d{2}:\d{2}:\d{2}$/);
});

test('automation tasks master-detail supports selection, hash sync, per-field inline editing, unsaved guard, expandable runs, and inline creation', async () => {
  const state = sampleState();
  state.bindings.push({
    id: 'b-2',
    name: '超时告警群',
    appId: 'app-1',
    chatId: 'oc_2',
    chatType: 'group',
    requireMention: true,
    enabled: true,
    seenBots: [
      { id: 'bot-1', name: '巡检助手', lastSeenAt: Date.UTC(2026, 10, 6, 1, 0) },
      { id: 'bot-2', lastSeenAt: Date.UTC(2026, 10, 6, 1, 5) },
    ],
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
  ];
  const fetch = stubFetch({
    '/api/state': () => state,
    '/api/schedules/save': (body: Record<string, unknown>) => {
      if (body.id) {
        const s = state.schedules.find((x) => x.id === body.id);
        if (s) Object.assign(s, body);
        return { id: body.id };
      }
      const created = {
        id: '99999999-0000-4000-8000-000000000009',
        bindingId: String(body.bindingId),
        mode: 'run' as const,
        ...(body.name ? { name: String(body.name) } : {}),
        trigger: (body.trigger === 'message' ? 'message' : 'cron') as 'cron' | 'message',
        cron: body.cron ? String(body.cron) : undefined,
        timeZone: body.timeZone ? String(body.timeZone) : undefined,
        senderIds: Array.isArray(body.senderIds) ? (body.senderIds as string[]) : undefined,
        task: String(body.task),
        paused: false,
        createdBy: { api: true as const },
        createdAt: Date.UTC(2026, 10, 6, 2, 0),
        handledUntil: Date.UTC(2026, 10, 6, 2, 0),
        count: 0,
        phrase: body.trigger === 'message' ? '群里其他机器人' : '每天 18:30',
        next: body.trigger === 'message' ? null : Date.UTC(2026, 10, 6, 10, 30),
        active: false,
        runs: [],
      };
      state.schedules.push(created);
      return { id: created.id };
    },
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
  window.history.replaceState(null, '', '/#automations/22222222-0000-4000-8000-000000000002');
  render(<App />);
  expect(await screen.findByRole('heading', { level: 2, name: '收到超时卡片后核对任务明细' })).toBeTruthy();

  // Active message-triggered task shows pending count, disabled 立即运行, and instant-save sender checkboxes.
  expect(screen.getByText('还有 2 条消息等这次运行结束')).toBeTruthy();
  const activeRunBtn = screen.getByRole('button', { name: '立即运行' }) as HTMLButtonElement;
  expect(activeRunBtn.disabled).toBe(true);
  expect(activeRunBtn.title).toBe('正在运行');

  // Unchecking 巡检助手 saves immediately with full record (keeping task).
  await user.click(screen.getByLabelText('巡检助手'));
  expect(bodyOf(fetch, '/api/schedules/save')).toEqual({
    id: '22222222-0000-4000-8000-000000000002',
    senderIds: null,
    task: '收到超时卡片后核对任务明细',
  });

  // Select the first task: URL hash updates.
  await user.click(screen.getByRole('button', { name: /每小时巡检告警/ }));
  expect(window.location.hash).toBe('#automations/11111111-0000-4000-8000-000000000001');
  expect(screen.getByRole('heading', { level: 2, name: '每小时巡检告警' })).toBeTruthy();

  // Inline edit cron with live 5-run preview; saving sends full record including timeZone and task.
  await user.click(screen.getByRole('button', { name: '时间（cron 表达式）' }));
  const cronInput = screen.getByRole('textbox', { name: '时间（cron 表达式）' });
  await user.clear(cronInput);
  await user.type(cronInput, '0 9 * * 1-5');
  expect(screen.getByText('每周一至周五 09:00')).toBeTruthy();
  expect(document.querySelectorAll('.schedule-preview-list li')).toHaveLength(5);

  // Trying to switch items while a field has unsaved edits asks for confirmation.
  await user.click(screen.getByRole('button', { name: /收到超时卡片后核对任务明细/ }));
  expect(within(dialog()).getByRole('heading', { name: '放弃尚未保存的修改？' })).toBeTruthy();
  await user.click(within(dialog()).getByRole('button', { name: '取消' }));
  expect(screen.getByRole('heading', { level: 2, name: '每小时巡检告警' })).toBeTruthy();

  // Save the cron edit.
  await user.click(screen.getByRole('button', { name: '保存' }));
  expect(bodyOf(fetch, '/api/schedules/save')).toEqual({
    id: '11111111-0000-4000-8000-000000000001',
    cron: '0 9 * * 1-5',
    timeZone: 'Asia/Shanghai',
    task: '每小时巡检告警',
  });

  // Header actions: run, pause, resume, delete with confirm.
  await user.click(screen.getByRole('button', { name: '立即运行' }));
  expect(bodyOf(fetch, '/api/schedules/run')).toEqual({ id: '11111111-0000-4000-8000-000000000001' });
  await user.click(screen.getByRole('button', { name: '暂停' }));
  expect(bodyOf(fetch, '/api/schedules/pause')).toEqual({ id: '11111111-0000-4000-8000-000000000001' });
  await waitFor(() => expect(screen.getByRole('button', { name: '恢复' })).toBeTruthy());
  await user.click(screen.getByRole('button', { name: '恢复' }));
  expect(bodyOf(fetch, '/api/schedules/resume')).toEqual({ id: '11111111-0000-4000-8000-000000000001' });

  // Inline create opens in detail pane (no modal), creates and selects the new task.
  await user.click(screen.getByRole('button', { name: '新建自动化任务' }));
  expect(document.querySelector('dialog')).toBeNull();
  expect(screen.getByRole('heading', { level: 2, name: '新建自动化任务' })).toBeTruthy();
  expect((screen.getByRole('button', { name: '创建' }) as HTMLButtonElement).disabled).toBe(true);
  await user.type(screen.getByLabelText('名称'), '傍晚状态汇总');
  await user.type(screen.getByLabelText('时间（cron 表达式）'), '30 18 * * *');
  await user.type(screen.getByLabelText('任务文字'), '每天傍晚汇总状态');
  await user.click(screen.getByRole('button', { name: '创建' }));
  expect(bodyOf(fetch, '/api/schedules/save')).toEqual({
    name: '傍晚状态汇总',
    bindingId: 'b-1',
    trigger: 'cron',
    mode: 'run',
    cron: '30 18 * * *',
    timeZone: 'Asia/Shanghai',
    task: '每天傍晚汇总状态',
  });
  await waitFor(() => expect(window.location.hash).toBe('#automations/99999999-0000-4000-8000-000000000009'));

  // Delete with confirm.
  await user.click(screen.getByRole('button', { name: '删除' }));
  expect(within(dialog()).getByRole('heading', { name: '删除自动化任务？' })).toBeTruthy();
  await user.click(within(dialog()).getByRole('button', { name: '删除' }));
  await waitFor(() => expect(dialog()).toBeNull());
  expect(bodyOf(fetch, '/api/schedules/remove')).toEqual({ id: '99999999-0000-4000-8000-000000000009' });
});

test('refresh after save forces a fresh /state fetch and discards stale in-flight responses so sequential saves keep prior edits and server-filled fields', async () => {
  vi.useFakeTimers();
  const state = sampleState();
  state.projects[0].description = '';
  const stalePoll = deferred();
  let stateCall = 0;
  const fetch = stubFetch({
    '/api/state': () => {
      stateCall += 1;
      if (stateCall === 2) return stalePoll.promise;
      return structuredClone(state);
    },
    '/api/projects/save': (body: ConsoleState['projects'][number]) => {
      state.projects = state.projects.map((p) =>
        p.id === body.id ? { ...p, ...body, description: body.description || '后台生成的描述' } : p,
      );
      return { id: body.id };
    },
  });
  render(<App />);
  await flush();
  fireEvent.click(nav('项目'));
  await flush();

  // Trigger a 4s background poll that stays in flight with stale data.
  await flush(4000);
  expect(callsTo(fetch, '/api/state')).toBe(2);

  // While the background poll is in flight, change workMode to shared; refresh must still fetch fresh state.
  fireEvent.change(screen.getByLabelText('工作目录'), { target: { value: 'shared' } });
  await flush();
  expect(callsTo(fetch, '/api/state')).toBe(3);

  // Now the earlier stale poll resolves with the old state; it must be discarded.
  const staleState = sampleState();
  staleState.projects[0].description = '';
  staleState.projects[0].workMode = 'isolated';
  stalePoll.resolve(reply(staleState));
  await flush();

  // A subsequent edit on another field (skills) must still carry workMode:'shared' and server-filled description.
  fireEvent.click(screen.getByLabelText('deploy-notes'));
  await flush();
  expect(bodyOf(fetch, '/api/projects/save')).toEqual({
    id: 'p-1',
    name: 'webapp',
    description: '后台生成的描述',
    prompt: '',
    repos: ['git@github.com:example/webapp.git'],
    workMode: 'shared',
    skills: ['deploy-notes'],
  });
});

test('creating an item waits for refreshed state before switching selection so the detail pane never flashes another item', async () => {
  const state = sampleState();
  const afterCreateState = deferred();
  let created = false;
  stubFetch({
    '/api/state': () => (created ? afterCreateState.promise : structuredClone(state)),
    '/api/projects/save': (body: ConsoleState['projects'][number]) => {
      created = true;
      state.projects.push({ ...body, id: 'p-9', adopted: false });
      return { id: 'p-9' };
    },
  });
  const user = userEvent.setup();
  render(<App />);
  await screen.findByRole('heading', { level: 1, name: '平台连接' });
  await user.click(nav('项目'));
  await user.click(screen.getByRole('button', { name: '新建项目' }));
  await user.type(screen.getByLabelText('项目名称'), 'brand-new');
  await user.click(screen.getByRole('button', { name: '创建' }));

  // While the post-create /api/state refresh is pending, the detail pane must NOT flash webapp.
  expect(screen.queryByRole('heading', { level: 2, name: 'webapp' })).toBeNull();
  expect(screen.getByRole('heading', { level: 2, name: '新建项目' })).toBeTruthy();

  afterCreateState.resolve(reply(structuredClone(state)));
  expect(await screen.findByRole('heading', { level: 2, name: 'brand-new' })).toBeTruthy();
  expect(window.location.hash).toBe('#projects/p-9');
});

test('switching agent kind away from Claude confirms before clearing Claude-only settings, and switches directly when none are set', async () => {
  const state = sampleState();
  state.agentConfigs[0].allowedCommands = ['helper'];
  state.agentConfigs[0].permissionMode = 'auto';
  const fetch = stubFetch({
    '/api/state': () => structuredClone(state),
    '/api/agent-configs/save': (body: ConsoleState['agentConfigs'][number]) => {
      state.agentConfigs = state.agentConfigs.map((c) => (c.id === body.id ? { ...body, id: c.id } : c));
      return { id: body.id };
    },
  });
  const user = userEvent.setup();
  render(<App />);
  await screen.findByRole('heading', { level: 1, name: '平台连接' });
  await user.click(nav('Agent 配置'));

  const kindSelect = screen.getByLabelText<HTMLSelectElement>('Agent 类型');
  expect(kindSelect.value).toBe('claude');

  // With allowedCommands and non-default permissionMode -> confirmation dialog appears.
  await user.selectOptions(kindSelect, 'codex');
  expect(within(dialog()).getByRole('heading', { name: '切换 Agent 类型？' })).toBeTruthy();
  expect(within(dialog()).getByText(/只允许执行的命令/)).toBeTruthy();
  expect(within(dialog()).getByText(/auto/)).toBeTruthy();
  expect(callsTo(fetch, '/api/agent-configs/save')).toBe(0);

  // Cancelling keeps Claude and sends no request.
  await user.click(within(dialog()).getByRole('button', { name: '取消' }));
  expect(dialog()).toBeNull();
  expect(kindSelect.value).toBe('claude');
  expect(callsTo(fetch, '/api/agent-configs/save')).toBe(0);

  // Confirming switches to Codex without Claude-only fields.
  await user.selectOptions(kindSelect, 'codex');
  await user.click(within(dialog()).getByRole('button', { name: '切换' }));
  await waitFor(() => expect(dialog()).toBeNull());
  expect(bodyOf(fetch, '/api/agent-configs/save')).toEqual({
    id: 'c-1',
    name: 'machine-b · Codex',
    machineId: 'm-1',
    kind: 'codex',
    description: '',
    openToMembers: false,
    apiOnly: false,
  });

  // Switch back to Claude (now has no Claude-only settings), then to Antigravity -> no confirmation dialog.
  await user.selectOptions(kindSelect, 'claude');
  await waitFor(() => expect(kindSelect.value).toBe('claude'));
  await user.selectOptions(kindSelect, 'agy');
  expect(document.querySelector('dialog')).toBeNull();
  await waitFor(() => expect(kindSelect.value).toBe('agy'));
});

test('deleting the selected item updates URL hash and selection to the next item or clears hash when empty', async () => {
  const state = sampleState();
  stubFetch({
    '/api/state': () => structuredClone(state),
    '/api/projects/remove': ({ id }: { id: string }) => {
      state.projects = state.projects.filter((p) => p.id !== id);
      return { ok: true };
    },
  });
  const user = userEvent.setup();
  window.history.replaceState(null, '', '/#projects/p-1');
  render(<App />);
  expect(await screen.findByRole('heading', { level: 2, name: 'webapp' })).toBeTruthy();

  // Delete p-1 -> hash and detail move to next item p-2 (test).
  await user.click(screen.getByRole('button', { name: '删除' }));
  await user.click(within(dialog()).getByRole('button', { name: '删除' }));
  await waitFor(() => expect(window.location.hash).toBe('#projects/p-2'));
  expect(screen.getByRole('heading', { level: 2, name: 'test' })).toBeTruthy();

  // Delete the last remaining item p-2 -> hash clears to #projects.
  await user.click(screen.getByRole('button', { name: '删除' }));
  await user.click(within(dialog()).getByRole('button', { name: '删除' }));
  await waitFor(() => expect(window.location.hash).toBe('#projects'));
});

test('unsaved draft in create pane guards switching items, pages, and browser hash navigation', async () => {
  stubFetch({ '/api/state': () => sampleState() });
  const user = userEvent.setup();
  render(<App />);
  await screen.findByRole('heading', { level: 1, name: '平台连接' });
  await user.click(nav('项目'));
  await user.click(screen.getByRole('button', { name: '新建项目' }));
  await user.type(screen.getByLabelText('项目名称'), 'draft-proj');

  // Switching to another item asks confirmation; cancelling preserves draft.
  await user.click(screen.getByRole('button', { name: /webapp/ }));
  expect(within(dialog()).getByRole('heading', { name: '放弃尚未保存的修改？' })).toBeTruthy();
  await user.click(within(dialog()).getByRole('button', { name: '取消' }));
  expect(screen.getByLabelText<HTMLInputElement>('项目名称').value).toBe('draft-proj');

  // Browser back/hashchange also asks confirmation; cancelling stays on create pane.
  window.history.pushState(null, '', '#machines');
  window.dispatchEvent(new PopStateEvent('popstate'));
  expect(await screen.findByRole('heading', { name: '放弃尚未保存的修改？' })).toBeTruthy();
  await user.click(within(dialog()).getByRole('button', { name: '取消' }));
  expect(screen.getByLabelText<HTMLInputElement>('项目名称').value).toBe('draft-proj');

  // Confirming discards draft and switches page.
  await user.click(nav('机器连接'));
  await user.click(within(dialog()).getByRole('button', { name: '放弃修改' }));
  expect(await screen.findByRole('heading', { level: 1, name: '机器连接' })).toBeTruthy();
});

test('pausing an automation task under the active filter keeps that task shown in the detail pane', async () => {
  const state = sampleState();
  state.schedules = [
    {
      id: 's-1',
      bindingId: 'b-1',
      mode: 'run',
      trigger: 'cron',
      cron: '0 * * * *',
      timeZone: 'Asia/Shanghai',
      task: '每小时巡检',
      paused: false,
      createdBy: {},
      createdAt: Date.UTC(2026, 10, 6, 0, 0),
      handledUntil: Date.UTC(2026, 10, 6, 1, 0),
      count: 1,
      phrase: '每小时整点',
      next: Date.UTC(2026, 10, 6, 2, 0),
      active: false,
      runs: [],
    },
    {
      id: 's-2',
      bindingId: 'b-1',
      mode: 'run',
      trigger: 'cron',
      cron: '0 9 * * *',
      timeZone: 'Asia/Shanghai',
      task: '每日晨报',
      paused: false,
      createdBy: {},
      createdAt: Date.UTC(2026, 10, 5, 0, 0),
      handledUntil: Date.UTC(2026, 10, 6, 1, 0),
      count: 1,
      phrase: '每天 09:00',
      next: Date.UTC(2026, 10, 7, 1, 0),
      active: false,
      runs: [],
    },
  ];
  stubFetch({
    '/api/state': () => structuredClone(state),
    '/api/schedules/pause': ({ id }: { id: string }) => {
      const s = state.schedules.find((x) => x.id === id);
      if (s) s.paused = true;
      return { ok: true };
    },
  });
  const user = userEvent.setup();
  render(<App />);
  await screen.findByRole('heading', { level: 1, name: '平台连接' });
  await user.click(nav('自动化任务'));

  // Filter to 启用, then pause the currently selected task s-1.
  await user.click(screen.getByRole('button', { name: '启用' }));
  expect(screen.getByRole('heading', { level: 2, name: '每小时巡检' })).toBeTruthy();
  await user.click(screen.getByRole('button', { name: '暂停' }));

  // Detail pane must STILL show 每小时巡检 (now paused) instead of jumping to 每日晨报.
  await waitFor(() => expect(screen.getByRole('button', { name: '恢复' })).toBeTruthy());
  expect(screen.getByRole('heading', { level: 2, name: '每小时巡检' })).toBeTruthy();
});

test('skill editor preserves unsaved draft with warning on external digest change, avoids loading flash after own save, and shows read/save errors', async () => {
  vi.useFakeTimers();
  const state = sampleState();
  let skillContent = '---\nname: bridge-schedule\ndescription: 原文\n---\n原内容。\n';
  let readCalls = 0;
  let failSave = false;
  stubFetch({
    '/api/state': () => structuredClone(state),
    '/api/skills/read?name=bridge-schedule': () => {
      readCalls += 1;
      return {
        ...state.skills[0],
        files: { 'SKILL.md': base64(skillContent) },
      };
    },
    '/api/skills/read?name=deploy-notes': () => reply({ error: '读取 skill 失败' }, 500),
    '/api/skills/save': ({ text }: { text: string }) => {
      if (failSave) return reply({ error: 'frontmatter 格式错误' }, 400);
      skillContent = text;
      state.skills[0].digest = 'd'.repeat(64);
      return { ok: true };
    },
  });
  render(<App />);
  await flush();
  fireEvent.click(nav('Skills'));
  await flush();
  const detail = () => document.querySelector<HTMLElement>('.md-detail')!;
  expect(within(detail()).getByText(/原内容。/)).toBeTruthy();
  const initialReads = readCalls;

  // Open SKILL.md editor and type an unsaved draft.
  fireEvent.click(within(detail()).getByRole('button', { name: '编辑' }));
  const editor = within(detail()).getByLabelText<HTMLTextAreaElement>('SKILL.md');
  fireEvent.change(editor, { target: { value: skillContent + '未保存草稿\n' } });

  // External update changes digest on the next 4s poll: editor must stay open with draft intact and show warning.
  state.skills[0].digest = 'e'.repeat(64);
  await flush(4000);
  expect(within(detail()).getByLabelText<HTMLTextAreaElement>('SKILL.md').value).toContain('未保存草稿');
  expect(within(detail()).getByText('这个 skill 在别处更新过，保存会覆盖那次更新')).toBeTruthy();

  // Save failure stays in editor and shows inline error.
  failSave = true;
  fireEvent.click(within(detail()).getByRole('button', { name: '保存' }));
  await flush();
  expect(within(detail()).getByText('frontmatter 格式错误')).toBeTruthy();
  expect(within(detail()).getByLabelText<HTMLTextAreaElement>('SKILL.md').value).toContain('未保存草稿');

  // Own save succeeds and changes digest without triggering another read or loading flash.
  failSave = false;
  fireEvent.click(within(detail()).getByRole('button', { name: '保存' }));
  await flush();
  expect(readCalls).toBe(initialReads);
  expect(within(detail()).queryByText('正在读取 SKILL.md…')).toBeNull();
  expect(within(detail()).queryByText('这个 skill 在别处更新过，保存会覆盖那次更新')).toBeNull();
  expect(within(detail()).getByText(/未保存草稿/)).toBeTruthy();

  // Selecting a skill whose read fails displays the error banner.
  fireEvent.click(screen.getByRole('button', { name: /deploy-notes/ }));
  await flush();
  expect(within(detail()).getByText('读取 skill 失败')).toBeTruthy();
});

test('bindings members access filters to open configs, keeps a fixed non-member config visible, shows list marker, and reverts on rejection', async () => {
  const state = sampleState();
  state.agentConfigs[1] = { ...state.agentConfigs[1], openToMembers: true };
  state.bindings[0] = { ...state.bindings[0], access: 'members', agentConfigId: 'c-1' };
  stubFetch({
    '/api/state': () => structuredClone(state),
    '/api/bindings/save': (body: { access?: string; agentConfigId?: string | null }) =>
      body.access === 'members' && body.agentConfigId === 'c-1'
        ? reply({ error: '这个群允许群成员说话，只能固定对群成员开放的 Agent 配置' }, 400)
        : { ok: true },
  });
  const user = userEvent.setup();
  render(<App />);
  await screen.findByRole('heading', { level: 1, name: '平台连接' });
  await user.click(nav('会话绑定'));

  // List item shows 群里所有人可用 marker.
  expect(document.querySelector('.md-items')!.textContent).toContain('群里所有人可用');

  // Detail shows member-open configs note and keeps currently fixed non-member config c-1 in options.
  expect(screen.getByText('成员开的话题只会用这些 Agent 配置：machine-b · Codex。')).toBeTruthy();
  const configSelect = screen.getByLabelText<HTMLSelectElement>('Agent 配置');
  expect([...configSelect.options].map((o) => o.textContent)).toEqual([
    '按任务自动选',
    'machine-b · Claude',
    'machine-b · Codex',
  ]);
  expect(configSelect.value).toBe('c-1');

  // Triggering a save that backend rejects shows error toast and reverts the changed field.
  const projectSelect = screen.getByLabelText<HTMLSelectElement>('默认项目');
  await user.selectOptions(projectSelect, 'p-2');
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(screen.getByRole('alert').textContent).toContain('只能固定对群成员开放的 Agent 配置');
  expect(projectSelect.value).toBe('p-1');
});

test('a group binding can let only me open new topics while everyone @s in them: the selector offers it between the other two, saves replies, says what it means, still fixes any config and marks the list', async () => {
  const state = sampleState();
  state.agentConfigs[1] = { ...state.agentConfigs[1], openToMembers: true };
  const fetch = stubFetch({
    '/api/state': () => structuredClone(state),
    '/api/bindings/save': (body: { id: string; access?: string }) => {
      state.bindings = state.bindings.map((b) =>
        b.id === body.id
          ? { ...b, access: body.access === 'owner' ? undefined : (body.access as 'members' | 'replies') }
          : b,
      );
      return { ok: true };
    },
  });
  const user = userEvent.setup();
  render(<App />);
  await screen.findByRole('heading', { level: 1, name: '平台连接' });
  await user.click(nav('会话绑定'));

  const accessSelect = screen.getByLabelText<HTMLSelectElement>('谁可以 @ 机器人');
  expect([...accessSelect.options].map((o) => o.textContent)).toEqual([
    '只有我',
    '只有我能开新话题，话题里所有人都能 @',
    '群里所有人',
  ]);
  await user.selectOptions(accessSelect, '只有我能开新话题，话题里所有人都能 @');
  expect(bodyOf(fetch, '/api/bindings/save')).toMatchObject({ id: 'b-1', access: 'replies' });
  expect(await screen.findByText('你开的话题里，群成员的消息也会交给 Agent 处理，Agent 可能会修改代码。')).toBeTruthy();
  // Members open no topic here, so nothing is said of the configurations that their topics use, and any one may be fixed.
  expect(screen.queryByText(/成员开的话题/)).toBeNull();
  expect(screen.queryByText(/固定的 Agent 配置/)).toBeNull();
  expect(screen.getByLabelText<HTMLSelectElement>('谁可以 @ 机器人').value).toBe('replies');
  expect([...screen.getByLabelText<HTMLSelectElement>('Agent 配置').options].map((o) => o.textContent)).toEqual([
    '按任务自动选',
    'machine-b · Claude',
    'machine-b · Codex',
  ]);
  expect(document.querySelector('.md-items')!.textContent).toContain('我开的话题里所有人可用');
  expect(document.querySelector('.md-items')!.textContent).not.toContain('群里所有人可用');
});

test('automation tasks create enforces enabled group sources, live cron/tz preview, message trigger rules, read-only edit fields, filters, cancel delete, and manual/failed run markers', async () => {
  const state = sampleState();
  state.bindings.push(
    {
      id: 'b-p2p',
      name: '私聊',
      appId: 'app-1',
      chatId: 'oc_p2p',
      chatType: 'p2p',
      requireMention: false,
      enabled: true,
    },
    {
      id: 'b-disabled',
      name: '已停用群',
      appId: 'app-1',
      chatId: 'oc_dis',
      chatType: 'group',
      requireMention: true,
      enabled: false,
      defaultProjectId: 'p-1',
    },
    {
      id: 'b-bots',
      name: '机器人告警群',
      appId: 'app-1',
      chatId: 'oc_bots',
      chatType: 'group',
      requireMention: true,
      enabled: true,
      defaultProjectId: 'p-1',
      seenBots: [
        { id: 'bot-named', name: '监控机器人', lastSeenAt: Date.UTC(2026, 10, 6, 1, 0) },
        { id: 'bot-anon', lastSeenAt: Date.UTC(2026, 10, 6, 1, 5) },
      ],
    },
  );
  state.schedules = [
    {
      id: 's-active',
      bindingId: 'b-1',
      mode: 'run',
      trigger: 'cron',
      cron: '0 * * * *',
      timeZone: 'Asia/Shanghai',
      task: '启用任务',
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
          reason: '超时失败',
        },
        {
          due: Date.UTC(2026, 10, 6, 1, 0),
          at: Date.UTC(2026, 10, 6, 1, 0),
          outcome: 'done',
          n: 2,
          manual: true,
          conclusion: '手动完成',
        },
      ],
    },
    {
      id: 's-paused',
      bindingId: 'b-bots',
      mode: 'run',
      trigger: 'message',
      senderIds: ['bot-named'],
      task: '暂停任务',
      paused: true,
      createdBy: {},
      createdAt: Date.UTC(2026, 10, 5, 0, 0),
      handledUntil: Date.UTC(2026, 10, 5, 0, 0),
      count: 0,
      phrase: '监控机器人',
      next: null,
      active: false,
      runs: [],
    },
  ];
  const fetch = stubFetch({
    '/api/state': () => structuredClone(state),
    '/api/schedules/save': (body: Record<string, unknown>) => {
      state.schedules.push({
        id: 's-new',
        bindingId: String(body.bindingId),
        mode: 'run',
        trigger: (body.trigger as 'cron' | 'message') || 'cron',
        senderIds: body.senderIds as string[] | undefined,
        task: String(body.task),
        paused: false,
        createdBy: {},
        createdAt: Date.UTC(2026, 10, 6, 3, 0),
        handledUntil: Date.UTC(2026, 10, 6, 3, 0),
        count: 0,
        phrase: '收到消息时',
        next: null,
        active: false,
        runs: [],
      });
      return { id: 's-new' };
    },
    '/api/schedules/remove': { ok: true },
  });
  const user = userEvent.setup();
  render(<App />);
  await screen.findByRole('heading', { level: 1, name: '平台连接' });
  await user.click(nav('自动化任务'));

  // Status filter & source filter work.
  const listItems = () => [...document.querySelectorAll('.md-items .md-item-title')].map((el) => el.textContent);
  expect(listItems()).toEqual(['启用任务', '暂停任务']);
  await user.click(screen.getByRole('button', { name: '已暂停' }));
  expect(listItems()).toEqual(['暂停任务']);
  await user.click(screen.getByRole('button', { name: '全部' }));
  await user.selectOptions(screen.getByLabelText('筛选来源'), 'b-1');
  expect(listItems()).toEqual(['启用任务']);
  await user.selectOptions(screen.getByLabelText('筛选来源'), '');

  // Manual run label and failed run error styling.
  expect(screen.getByText(/手动运行/)).toBeTruthy();
  await user.click(screen.getByText('超时失败').closest('button')!);
  expect(document.querySelector('.schedule-run-error')!.textContent).toBe('超时失败');

  // Existing schedule source & trigger are read-only (no selects for 来源/触发方式 in detail).
  const detail = () => document.querySelector<HTMLElement>('.md-detail')!;
  expect(within(detail()).queryByLabelText('来源')).toBeNull();
  expect(within(detail()).queryByLabelText('触发方式')).toBeNull();

  // Cancelling delete sends no request.
  await user.click(within(detail()).getByRole('button', { name: '删除' }));
  await user.click(within(dialog()).getByRole('button', { name: '取消' }));
  expect(callsTo(fetch, '/api/schedules/remove')).toBe(0);

  // Create pane: source only lists enabled group bindings (个人助手, 机器人告警群; excludes 私聊, 已停用群).
  await user.click(screen.getByRole('button', { name: '新建自动化任务' }));
  const sourceSelect = within(detail()).getByLabelText<HTMLSelectElement>('来源');
  expect([...sourceSelect.options].map((o) => o.textContent)).toEqual(['个人助手', '机器人告警群']);

  // Cron preview in create pane updates when cron or timeZone changes.
  await user.type(within(detail()).getByLabelText('时间（cron 表达式）'), '0 * * * *');
  const tzInput = within(detail()).getByLabelText('时区');
  await user.clear(tzInput);
  await user.type(tzInput, 'Asia/Shanghai');
  const firstPreview = detail().querySelector('.schedule-preview-list')!.textContent;
  expect(firstPreview).toBeTruthy();
  await user.clear(tzInput);
  await user.type(tzInput, 'UTC');
  expect(detail().querySelector('.schedule-preview-list')!.textContent).not.toBe(firstPreview);

  // Message trigger: empty seenBots shows hint; switching to b-bots shows named & unnamed bot; switching back clears selection.
  await user.selectOptions(within(detail()).getByLabelText('触发方式'), 'message');
  expect(within(detail()).getByText('这个群里还没有见过其他机器人，先不限定')).toBeTruthy();
  await user.selectOptions(sourceSelect, 'b-bots');
  expect(within(detail()).getByLabelText('监控机器人')).toBeTruthy();
  expect(within(detail()).getByLabelText('bot-anon')).toBeTruthy();
  await user.click(within(detail()).getByLabelText('bot-anon'));
  await user.selectOptions(sourceSelect, 'b-1');
  await user.selectOptions(sourceSelect, 'b-bots');
  expect(within(detail()).getByLabelText<HTMLInputElement>('bot-anon').checked).toBe(false);

  // Submit message-triggered task (always mode: 'run').
  await user.type(within(detail()).getByLabelText('名称'), '告警核对');
  await user.click(within(detail()).getByLabelText('监控机器人'));
  await user.type(within(detail()).getByLabelText('任务文字'), '核对告警');
  await user.click(within(detail()).getByRole('button', { name: '创建' }));
  await waitFor(() =>
    expect(bodyOf(fetch, '/api/schedules/save')).toEqual({
      name: '告警核对',
      bindingId: 'b-bots',
      trigger: 'message',
      mode: 'run',
      senderIds: ['bot-named'],
      task: '核对告警',
    }),
  );
});

test('projects create splits repos and sends prompt/skills/isolated; single-field saves keep full record; preloaded skills are hidden unless carried', async () => {
  const state = sampleState();
  const fetch = stubFetch({
    '/api/state': () => structuredClone(state),
    '/api/projects/save': (body: ConsoleState['projects'][number]) => {
      if (body.id) {
        state.projects = state.projects.map((p) => (p.id === body.id ? { ...p, ...body } : p));
        return { id: body.id };
      }
      state.projects.push({ ...body, id: 'p-new', adopted: false });
      return { id: 'p-new' };
    },
  });
  const user = userEvent.setup();
  render(<App />);
  await screen.findByRole('heading', { level: 1, name: '平台连接' });
  await user.click(nav('项目'));
  const detail = () => document.querySelector<HTMLElement>('.md-detail')!;

  // Preloaded bridge-schedule is not offered; deploy-notes is offered.
  expect(within(detail()).queryByLabelText('bridge-schedule')).toBeNull();
  expect(within(detail()).getByLabelText('deploy-notes')).toBeTruthy();

  // Single-field save for repos, prompt, skills each send full record.
  await user.click(within(detail()).getByRole('button', { name: '仓库' }));
  const repoBox = within(detail()).getByLabelText('仓库');
  await user.clear(repoBox);
  await user.type(repoBox, 'git@example.com:a.git{Enter}{Enter} git@example.com:b.git ');
  await user.click(within(detail()).getByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(bodyOf(fetch, '/api/projects/save')).toEqual({
      id: 'p-1',
      name: 'webapp',
      description: '示例服务',
      prompt: '',
      repos: ['git@example.com:a.git', 'git@example.com:b.git'],
      workMode: 'isolated',
      skills: [],
    }),
  );

  const promptSection = within(detail())
    .getByRole('heading', { level: 3, name: '给 Agent 的说明' })
    .closest('section')!;
  expect(promptSection.querySelector('.markdown-view')).toBeTruthy();
  await user.click(within(promptSection).getByRole('button', { name: '编辑' }));
  await user.type(within(detail()).getByLabelText('给 Agent 的说明'), '- **不要改** 迁移脚本');
  await user.click(within(detail()).getByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(bodyOf(fetch, '/api/projects/save')).toMatchObject({
      id: 'p-1',
      prompt: '- **不要改** 迁移脚本',
      repos: ['git@example.com:a.git', 'git@example.com:b.git'],
    }),
  );
  expect(promptSection.querySelector('ul li')).toBeTruthy();
  expect(promptSection.querySelector('strong')?.textContent).toBe('不要改');

  await user.click(within(detail()).getByLabelText('deploy-notes'));
  await waitFor(() =>
    expect(bodyOf(fetch, '/api/projects/save')).toMatchObject({
      id: 'p-1',
      prompt: '- **不要改** 迁移脚本',
      skills: ['deploy-notes'],
    }),
  );

  // Inline create splits repos, sends prompt, skills, and default workMode:'isolated'.
  await user.click(screen.getByRole('button', { name: '新建项目' }));
  await user.type(within(detail()).getByLabelText('项目名称'), 'demo-api');
  await user.type(
    within(detail()).getByLabelText('仓库'),
    'https://example.com/a.git{Enter}{Enter} https://example.com/b.git ',
  );
  await user.type(within(detail()).getByLabelText('给 Agent 的说明'), '只改测试');
  await user.click(within(detail()).getByLabelText('deploy-notes'));
  await user.click(within(detail()).getByRole('button', { name: '创建' }));
  await waitFor(() =>
    expect(bodyOf(fetch, '/api/projects/save')).toEqual({
      name: 'demo-api',
      description: '',
      prompt: '只改测试',
      repos: ['https://example.com/a.git', 'https://example.com/b.git'],
      workMode: 'isolated',
      skills: ['deploy-notes'],
    }),
  );

  // When no selectable skills exist (all skills preloaded and project has none), Skills section is hidden.
  state.skills = state.skills.map((s) => ({ ...s, preload: true }));
  await user.click(screen.getByRole('button', { name: /test/ }));
  await user.selectOptions(within(detail()).getByLabelText('工作目录'), 'isolated');
  await waitFor(() => expect(within(detail()).queryByText('Skills')).toBeNull());
});

test('agent configs single-field saves preserve full record, Codex create omits Claude fields, and auto-name stops after manual edit', async () => {
  const state = sampleState();
  state.agentConfigs[0].description = '---\n- 擅长 **排障** 和 `代码审查`';
  const fetch = stubFetch({
    '/api/state': () => structuredClone(state),
    '/api/agent-configs/save': (body: ConsoleState['agentConfigs'][number]) => {
      if (body.id) {
        state.agentConfigs = state.agentConfigs.map((c) => (c.id === body.id ? { ...body, id: c.id } : c));
        return { id: body.id };
      }
      state.agentConfigs.push({ ...body, id: 'c-new' });
      return { id: 'c-new' };
    },
  });
  const user = userEvent.setup();
  render(<App />);
  await screen.findByRole('heading', { level: 1, name: '平台连接' });
  await user.click(nav('Agent 配置'));
  const detail = () => document.querySelector<HTMLElement>('.md-detail')!;

  // Description renders Markdown without frontmatter; clicking 编辑 edits inline and sends full record.
  const descSection = within(detail()).getByRole('heading', { level: 3, name: '说明' }).closest('section')!;
  expect(descSection.querySelector('details.markdown-meta')).toBeNull();
  expect(descSection.querySelector('strong')?.textContent).toBe('排障');
  expect(descSection.querySelector('code')?.textContent).toBe('代码审查');
  await user.click(within(descSection).getByRole('button', { name: '编辑' }));
  await user.clear(within(detail()).getByLabelText('说明'));
  await user.click(within(detail()).getByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(bodyOf(fetch, '/api/agent-configs/save')).toEqual({
      id: 'c-1',
      name: 'machine-b · Claude',
      machineId: 'm-1',
      kind: 'claude',
      permissionMode: 'default',
      allowedCommands: [],
      description: '',
      openToMembers: false,
      apiOnly: false,
    }),
  );

  await user.click(within(detail()).getByRole('button', { name: '只允许执行的命令' }));
  await user.type(within(detail()).getByLabelText('只允许执行的命令'), 'git{Enter}npm');
  await user.click(within(detail()).getByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(bodyOf(fetch, '/api/agent-configs/save')).toMatchObject({
      id: 'c-1',
      allowedCommands: ['git', 'npm'],
      permissionMode: 'default',
    }),
  );

  await user.selectOptions(within(detail()).getByLabelText('权限模式'), 'auto');
  await waitFor(() =>
    expect(bodyOf(fetch, '/api/agent-configs/save')).toMatchObject({
      id: 'c-1',
      allowedCommands: ['git', 'npm'],
      permissionMode: 'auto',
    }),
  );

  // Create Codex config: auto-name tracks machine/kind/model until manually edited, and payload omits Claude fields.
  await user.click(screen.getByRole('button', { name: '新建 Agent 配置' }));
  const nameInput = within(detail()).getByLabelText<HTMLInputElement>('配置名称');
  expect(nameInput.value).toBe('machine-b · Claude');
  await user.selectOptions(within(detail()).getByLabelText('Agent 类型'), 'codex');
  expect(nameInput.value).toBe('machine-b · Codex');
  await user.type(within(detail()).getByLabelText('模型'), 'gpt-5');
  expect(nameInput.value).toBe('machine-b · Codex · gpt-5');

  // Manually edit name -> changing machine no longer overwrites it.
  await user.clear(nameInput);
  await user.type(nameInput, '我的 Codex');
  await user.selectOptions(within(detail()).getByLabelText('机器'), 'm-2');
  expect(nameInput.value).toBe('我的 Codex');

  await user.click(within(detail()).getByRole('button', { name: '创建' }));
  await waitFor(() =>
    expect(bodyOf(fetch, '/api/agent-configs/save')).toEqual({
      name: '我的 Codex',
      machineId: 'm-2',
      kind: 'codex',
      model: 'gpt-5',
      description: '',
      openToMembers: false,
      apiOnly: false,
    }),
  );
});

test('skill create disables submit when empty or pending and shows backend duplicate error', async () => {
  const save = deferred();
  stubFetch({
    '/api/state': () => sampleState(),
    '/api/skills/save': () => save.promise,
  });
  const user = userEvent.setup();
  render(<App />);
  await screen.findByRole('heading', { level: 1, name: '平台连接' });
  await user.click(nav('Skills'));
  await user.click(screen.getByRole('button', { name: '新建 skill' }));

  const createBtn = screen.getByRole<HTMLButtonElement>('button', { name: '创建' });
  expect(createBtn.disabled).toBe(true);
  await user.type(screen.getByLabelText('skill 名称'), 'deploy-notes');
  expect(createBtn.disabled).toBe(false);

  await user.click(createBtn);
  expect(createBtn.disabled).toBe(true);
  save.resolve(reply({ error: 'skill 已存在：deploy-notes' }, 400));
  expect(await screen.findByText('skill 已存在：deploy-notes')).toBeTruthy();
  expect(createBtn.disabled).toBe(false);
});

test('projects page lists non-shared knowledge bases, sends full project record with knowledgeBases on toggle and create', async () => {
  const state = sampleState();
  const bases = [
    {
      name: 'aurora-eng',
      description: '工程知识',
      shared: false,
      activeCount: 3,
      totalCount: 4,
      createdAt: 1,
      updatedAt: 1,
    },
    {
      name: 'team-handbook',
      description: '团队通用',
      shared: true,
      activeCount: 2,
      totalCount: 2,
      createdAt: 1,
      updatedAt: 1,
    },
  ];
  const fetch = stubFetch({
    '/api/state': () => structuredClone(state),
    '/api/knowledge/bases': () => ({ bases }),
    '/api/projects/save': (body: ConsoleState['projects'][number]) => {
      if (body.id) {
        state.projects = state.projects.map((p) => (p.id === body.id ? { ...p, ...body } : p));
        return { id: body.id };
      }
      state.projects.push({ ...body, id: 'p-kb', adopted: false });
      return { id: 'p-kb' };
    },
  });
  const user = userEvent.setup();
  render(<App />);
  await screen.findByRole('heading', { level: 1, name: '平台连接' });
  await user.click(nav('项目'));
  const detail = () => document.querySelector<HTMLElement>('.md-detail')!;

  // Only non-shared base aurora-eng is offered; shared team-handbook is omitted.
  expect(await within(detail()).findByLabelText('aurora-eng')).toBeTruthy();
  expect(within(detail()).queryByLabelText('team-handbook')).toBeNull();

  // Toggling aurora-eng sends the full project record including knowledgeBases.
  await user.click(within(detail()).getByLabelText('aurora-eng'));
  await waitFor(() =>
    expect(bodyOf(fetch, '/api/projects/save')).toEqual({
      id: 'p-1',
      name: 'webapp',
      description: '示例服务',
      prompt: '',
      repos: ['git@github.com:example/webapp.git'],
      workMode: 'isolated',
      skills: [],
      knowledgeBases: ['aurora-eng'],
    }),
  );

  // Creating a new project with aurora-eng checked sends knowledgeBases in payload.
  await user.click(screen.getByRole('button', { name: '新建项目' }));
  await user.type(within(detail()).getByLabelText('项目名称'), 'kb-proj');
  await user.click(within(detail()).getByLabelText('aurora-eng'));
  await user.click(within(detail()).getByRole('button', { name: '创建' }));
  await waitFor(() =>
    expect(bodyOf(fetch, '/api/projects/save')).toEqual({
      name: 'kb-proj',
      description: '',
      prompt: '',
      repos: [],
      workMode: 'isolated',
      skills: [],
      knowledgeBases: ['aurora-eng'],
    }),
  );
});

test('knowledge page supports hash selection, filters/search, per-field inline save keeping full record, sources/revisions, supersede, create, delete, and base management', async () => {
  const now = Date.UTC(2026, 9, 12, 10, 0);
  const bases = [
    {
      name: 'aurora-eng',
      description: '核心研发知识',
      shared: false,
      activeCount: 2,
      totalCount: 3,
      createdAt: now - 86_400_000,
      updatedAt: now - 3600_000,
    },
    {
      name: 'team-handbook',
      description: '团队通用约定',
      shared: true,
      activeCount: 1,
      totalCount: 1,
      createdAt: now - 86_400_000,
      updatedAt: now - 7200_000,
    },
  ];
  type Entry = {
    id: string;
    base: string;
    title: string;
    summary: string;
    body: string;
    kind: 'fact' | 'convention' | 'constraint' | 'qa' | 'owner';
    confidence: 'confirmed' | 'single_source';
    status: 'active' | 'superseded';
    supersededBy: string | null;
    supersededReason: string | null;
    sources: { chatName?: string; speaker?: string; at?: number; messageId?: string; url?: string }[];
    externalKey: string | null;
    createdAt: number;
    createdBy:
      { kind: 'owner' } | { kind: 'topic'; topicId: string; title?: string } | { kind: 'import'; source?: string };
    updatedAt: number;
    updatedBy: { kind: 'owner' } | { kind: 'topic'; topicId: string; title?: string };
  };
  let entries: Entry[] = [
    {
      id: 'k-1',
      base: 'aurora-eng',
      title: '发布前必须运行完整测试',
      summary: '合入主干前要求 npm test 全部通过。',
      body: '任何涉及状态文件的改动都必须跑完完整测试并备份。',
      kind: 'convention',
      confidence: 'confirmed',
      status: 'active',
      supersededBy: null,
      supersededReason: null,
      sources: [
        {
          chatName: '核心研发协作群',
          speaker: '林雾',
          at: now - 7200_000,
          messageId: 'om_kb_001',
          url: 'https://applink.feishu.cn/client/message/open?message_id=om_kb_001',
        },
      ],
      externalKey: null,
      createdAt: now - 7200_000,
      createdBy: { kind: 'topic', topicId: 't-1', title: '发布流程讨论' },
      updatedAt: now - 1800_000,
      updatedBy: { kind: 'owner' },
    },
    {
      id: 'k-2',
      base: 'team-handbook',
      title: '值班交接联系人',
      summary: '每周五 18:00 轮换值班负责人。',
      body: '交接清单记录在值班群置顶公告中。',
      kind: 'owner',
      confidence: 'single_source',
      status: 'active',
      supersededBy: null,
      supersededReason: null,
      sources: [],
      externalKey: null,
      createdAt: now - 10_800_000,
      createdBy: { kind: 'import', source: 'feishu-backfill' },
      updatedAt: now - 3600_000,
      updatedBy: { kind: 'owner' },
    },
    {
      id: 'k-old',
      base: 'aurora-eng',
      title: '旧版构建脚本说明',
      summary: '已废弃的构建流程。',
      body: '旧流程已由 npm test 替代。',
      kind: 'fact',
      confidence: 'confirmed',
      status: 'superseded',
      supersededBy: 'k-1',
      supersededReason: '已迁移到新的统一脚本',
      sources: [],
      externalKey: null,
      createdAt: now - 86_400_000,
      createdBy: { kind: 'owner' },
      updatedAt: now - 40_000_000,
      updatedBy: { kind: 'owner' },
    },
  ];
  const revisionsByEntry: Record<string, unknown[]> = {
    'k-1': [
      {
        id: 2,
        entryId: 'k-1',
        base: 'aurora-eng',
        action: 'update',
        at: now - 1800_000,
        actor: { kind: 'owner' },
        note: '补充备份要求',
        before: { ...entries[0], body: '旧正文' },
        after: { ...entries[0] },
      },
      {
        id: 1,
        entryId: 'k-1',
        base: 'aurora-eng',
        action: 'create',
        at: now - 7200_000,
        actor: { kind: 'topic', topicId: 't-1', title: '发布流程讨论' },
        note: null,
        before: null,
        after: { ...entries[0] },
      },
    ],
  };

  const entryQueries: string[] = [];
  const state = sampleState();
  const fetch = stubFetch({
    '/api/state': () => structuredClone(state),
    '/api/knowledge/bases': () => ({ bases: structuredClone(bases) }),
    '/api/knowledge/entries': (_body: unknown, url: string) => {
      entryQueries.push(url);
      const sp = new URL(url, 'http://localhost').searchParams;
      const base = sp.get('base');
      const kind = sp.get('kind');
      const status = sp.get('status');
      const q = (sp.get('query') || '').trim().toLowerCase();
      const filtered = entries.filter((e) => {
        if (base && e.base !== base) return false;
        if (kind && e.kind !== kind) return false;
        if (status && e.status !== status) return false;
        if (q && !`${e.title}\n${e.summary}\n${e.body}`.toLowerCase().includes(q)) return false;
        return true;
      });
      return { entries: filtered.map(({ body: _b, ...rest }) => rest), total: filtered.length };
    },
    '/api/knowledge/entries/read': (_body: unknown, url: string) => {
      const id = new URL(url, 'http://localhost').searchParams.get('id')!;
      const entry = entries.find((e) => e.id === id);
      if (!entry) return reply({ error: '条目不存在' }, 404);
      return { entry: structuredClone(entry), revisions: structuredClone(revisionsByEntry[id] ?? []) };
    },
    '/api/knowledge/entries/save': (body: Partial<Entry>) => {
      if (body.id) {
        entries = entries.map((e) => (e.id === body.id ? { ...e, ...body, updatedAt: now } : e));
        return { entry: structuredClone(entries.find((e) => e.id === body.id)!) };
      }
      const created: Entry = {
        id: 'k-new',
        base: body.base || 'aurora-eng',
        title: body.title || '',
        summary: body.summary || '',
        body: body.body || '',
        kind: body.kind || 'fact',
        confidence: body.confidence || 'confirmed',
        status: 'active',
        supersededBy: null,
        supersededReason: null,
        sources: [],
        externalKey: null,
        createdAt: now,
        createdBy: { kind: 'owner' },
        updatedAt: now,
        updatedBy: { kind: 'owner' },
      };
      entries = [created, ...entries];
      return { entry: structuredClone(created) };
    },
    '/api/knowledge/entries/supersede': (body: { id: string; reason: string; supersededBy?: string | null }) => {
      entries = entries.map((e) =>
        e.id === body.id
          ? { ...e, status: 'superseded', supersededReason: body.reason, supersededBy: body.supersededBy || null }
          : e,
      );
      return { entry: structuredClone(entries.find((e) => e.id === body.id)!) };
    },
    '/api/knowledge/entries/remove': ({ id }: { id: string }) => {
      entries = entries.filter((e) => e.id !== id);
      return { ok: true };
    },
    '/api/knowledge/bases/save': (body: { oldName?: string; name: string; description: string; shared: boolean }) => {
      if (body.oldName) {
        const idx = bases.findIndex((b) => b.name === body.oldName);
        if (idx >= 0)
          bases[idx] = { ...bases[idx], name: body.name, description: body.description, shared: body.shared };
        entries = entries.map((e) => (e.base === body.oldName ? { ...e, base: body.name } : e));
        return { base: structuredClone(bases[idx]) };
      }
      const added = {
        name: body.name,
        description: body.description,
        shared: body.shared,
        activeCount: 0,
        totalCount: 0,
        createdAt: now,
        updatedAt: now,
      };
      bases.push(added);
      return { base: structuredClone(added) };
    },
    '/api/knowledge/bases/remove': ({ name }: { name: string }) => {
      if (name === 'aurora-eng') return reply({ error: '请先从项目「webapp」移除这个知识库' }, 400);
      const idx = bases.findIndex((b) => b.name === name);
      if (idx >= 0) bases.splice(idx, 1);
      return { ok: true };
    },
  });

  const user = userEvent.setup();
  window.history.replaceState(null, '', '/#knowledge/k-1');
  render(<App />);
  const detail = () => document.querySelector<HTMLElement>('.md-detail')!;

  // Hash #knowledge/k-1 selects k-1 directly and displays sources (with Feishu link) and revisions.
  expect(await screen.findByRole('heading', { level: 2, name: '发布前必须运行完整测试' })).toBeTruthy();
  expect(within(detail()).getByText('核心研发协作群')).toBeTruthy();
  expect(within(detail()).getByText('林雾')).toBeTruthy();
  expect(within(detail()).getByText('om_kb_001')).toBeTruthy();
  expect(
    within(detail())
      .getByRole('link', { name: /在飞书中打开/ })
      .getAttribute('href'),
  ).toBe('https://applink.feishu.cn/client/message/open?message_id=om_kb_001');
  expect(within(detail()).getByText(/修改了正文/)).toBeTruthy();
  expect(within(detail()).getAllByText(/话题「发布流程讨论」/).length).toBeGreaterThanOrEqual(2);

  // Per-field inline save of confidence sends full entry record preserving title, summary, body, kind, base.
  await user.selectOptions(within(detail()).getByLabelText('可信度'), 'single_source');
  await waitFor(() =>
    expect(bodyOf(fetch, '/api/knowledge/entries/save')).toEqual({
      id: 'k-1',
      base: 'aurora-eng',
      title: '发布前必须运行完整测试',
      summary: '合入主干前要求 npm test 全部通过。',
      body: '任何涉及状态文件的改动都必须跑完完整测试并备份。',
      kind: 'convention',
      confidence: 'single_source',
    }),
  );

  // Filter by status 已失效 shows k-old muted; search queries backend with Chinese substring.
  await user.click(screen.getByRole('button', { name: '已失效' }));
  expect(await screen.findByText('旧版构建脚本说明')).toBeTruthy();
  expect(document.querySelector('.md-item--muted')).toBeTruthy();
  await user.click(screen.getByRole('button', { name: '有效' }));
  const search = screen.getByLabelText('搜索条目');
  await user.type(search, '值班{Enter}');
  await waitFor(() => expect(entryQueries.some((u) => u.includes('query=%E5%80%BC%E7%8F%AD'))).toBe(true));
  expect(await screen.findByText('值班交接联系人')).toBeTruthy();
  await user.clear(search);
  await user.type(search, '{Enter}');

  // Supersede k-1 with reason and supersededBy k-2.
  await user.click(screen.getByRole('button', { name: /发布前必须运行完整测试/ }));
  await user.click(await within(detail()).findByRole('button', { name: '标记失效' }));
  await user.type(within(detail()).getByLabelText('失效原因'), '规则已升级');
  await user.selectOptions(within(detail()).getByLabelText('取代条目'), 'k-2');
  await user.click(within(detail()).getByRole('button', { name: '确认失效' }));
  await waitFor(() =>
    expect(bodyOf(fetch, '/api/knowledge/entries/supersede')).toEqual({
      id: 'k-1',
      reason: '规则已升级',
      supersededBy: 'k-2',
    }),
  );

  // Inline create entry.
  await user.click(screen.getByRole('button', { name: '新建条目' }));
  await user.type(within(detail()).getByLabelText('标题'), '新条目');
  await user.type(within(detail()).getByLabelText('摘要'), '一句话摘要');
  await user.type(within(detail()).getByLabelText('正文'), '详细说明正文');
  await user.click(within(detail()).getByRole('button', { name: '创建' }));
  await waitFor(() =>
    expect(bodyOf(fetch, '/api/knowledge/entries/save')).toEqual({
      base: 'aurora-eng',
      title: '新条目',
      summary: '一句话摘要',
      body: '详细说明正文',
      kind: 'fact',
      confidence: 'confirmed',
    }),
  );
  await waitFor(() => expect(window.location.hash).toBe('#knowledge/k-new'));

  // Delete entry with confirmation.
  await user.click(within(detail()).getByRole('button', { name: '删除' }));
  expect(within(dialog()).getByRole('heading', { name: '删除条目？' })).toBeTruthy();
  await user.click(within(dialog()).getByRole('button', { name: '删除' }));
  await waitFor(() => expect(bodyOf(fetch, '/api/knowledge/entries/remove')).toEqual({ id: 'k-new' }));

  // Knowledge base settings: create, rename, and delete rejection.
  await user.click(screen.getByRole('button', { name: '知识库设置' }));
  expect(within(detail()).getByRole('heading', { level: 2, name: '知识库设置' })).toBeTruthy();

  // Create a new base.
  await user.click(within(detail()).getByRole('button', { name: '新建知识库' }));
  const baseForm = detail().querySelector<HTMLElement>('.kb-base-create')!;
  await user.type(within(baseForm).getByLabelText('名称'), 'ops-notes');
  await user.type(within(baseForm).getByLabelText('说明'), '运维知识');
  await user.selectOptions(within(baseForm).getByLabelText('范围'), 'shared');
  await user.click(within(baseForm).getByRole('button', { name: '创建' }));
  await waitFor(() =>
    expect(bodyOf(fetch, '/api/knowledge/bases/save')).toEqual({
      name: 'ops-notes',
      description: '运维知识',
      shared: true,
    }),
  );

  // Attempt to delete attached base aurora-eng -> backend refusal shown in toast.
  const auroraCard = within(detail()).getAllByText('aurora-eng')[0].closest<HTMLElement>('.kb-base-card')!;
  await user.click(within(auroraCard).getByRole('button', { name: '删除' }));
  await user.click(within(dialog()).getByRole('button', { name: '删除' }));
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(screen.getByRole('alert').textContent).toContain('请先从项目「webapp」移除这个知识库');

  // Rename aurora-eng -> sends oldName.
  await user.click(within(auroraCard).getByRole('button', { name: '名称' }));
  const renameInput = within(auroraCard).getByLabelText<HTMLInputElement>('名称');
  await user.clear(renameInput);
  await user.type(renameInput, 'aurora-core{Enter}');
  await waitFor(() =>
    expect(bodyOf(fetch, '/api/knowledge/bases/save')).toEqual({
      oldName: 'aurora-eng',
      name: 'aurora-core',
      description: '核心研发知识',
      shared: false,
    }),
  );
});

test('agent configurations: dontAsk only for Claude, multi-word commands validation, apiOnly switch and preserving all fields on edit', async () => {
  const state = sampleState();
  state.agentConfigs.push({
    id: 'c-api',
    name: 'worker · Claude · 受限',
    machineId: 'm-1',
    kind: 'claude',
    model: 'sonnet',
    permissionMode: 'dontAsk',
    allowedCommands: ['butler route messages', 'mkdir -p images', 'norn skill read'],
    description: '旧说明',
    apiOnly: true,
  });
  const fetch = stubFetch({
    '/api/state': () => state,
    '/api/agent-configs/save': (body: ConsoleState['agentConfigs'][number]) => {
      if (body.id === 'c-1' && body.apiOnly) {
        return reply({ error: '这是默认的 Agent 配置，不能改成「只给接口运行用」' }, 400);
      }
      state.agentConfigs = state.agentConfigs.map((c) => (c.id === body.id ? { ...body, id: c.id } : c));
      return { id: body.id || 'c-new' };
    },
  });
  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole('button', { name: /^Agent 配置/ }));
  const detail = () => document.querySelector<HTMLElement>('.md-detail')!;

  // List marks apiOnly configs with a badge.
  const apiItem = screen.getByRole('button', { name: /worker · Claude · 受限/ });
  expect(within(apiItem).getByText('仅接口运行')).toBeTruthy();

  // Attempting to enable apiOnly on the default config shows the backend refusal.
  await user.click(within(detail()).getByRole('switch', { name: '只给接口运行用' }));
  expect((await screen.findByRole('alert')).textContent).toContain('这是默认的 Agent 配置，不能改成「只给接口运行用」');

  // Switch to the apiOnly Claude config: dontAsk is shown, 设为默认 is hidden.
  await user.click(apiItem);
  expect(within(detail()).queryByRole('button', { name: '设为默认' })).toBeNull();
  const modeSelect = within(detail()).getByLabelText<HTMLSelectElement>('权限模式');
  expect(modeSelect.value).toBe('dontAsk');
  expect(
    [...modeSelect.options].some((o) => o.value === 'dontAsk' && o.text.includes('不询问：没放行的操作一律拒绝')),
  ).toBe(true);

  // Editing description preserves apiOnly, permissionMode, and multi-word allowedCommands.
  const descSection = within(detail()).getByRole('heading', { level: 3, name: '说明' }).closest('section')!;
  await user.click(within(descSection).getByRole('button', { name: '编辑' }));
  const descInput = within(detail()).getByLabelText('说明');
  await user.clear(descInput);
  await user.type(descInput, '只跑分派步骤');
  await user.click(within(detail()).getByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(bodyOf(fetch, '/api/agent-configs/save')).toEqual({
      id: 'c-api',
      name: 'worker · Claude · 受限',
      machineId: 'm-1',
      kind: 'claude',
      model: 'sonnet',
      permissionMode: 'dontAsk',
      allowedCommands: ['butler route messages', 'mkdir -p images', 'norn skill read'],
      description: '只跑分派步骤',
      openToMembers: false,
      apiOnly: true,
    }),
  );

  // Editing allowedCommands rejects shell metacharacters before sending, and saves valid multi-word commands.
  await user.click(within(detail()).getByRole('button', { name: '只允许执行的命令' }));
  const cmdInput = within(detail()).getByLabelText('只允许执行的命令');
  await user.clear(cmdInput);
  await user.type(cmdInput, 'mkdir -p images; rm -rf /');
  await user.click(within(detail()).getByRole('button', { name: '保存' }));
  expect(within(detail()).getByRole('alert').textContent).toContain('不允许的符号');

  await user.clear(cmdInput);
  await user.type(cmdInput, 'butler route messages{Enter}mkdir -p images');
  await user.click(within(detail()).getByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(bodyOf(fetch, '/api/agent-configs/save')).toMatchObject({
      id: 'c-api',
      allowedCommands: ['butler route messages', 'mkdir -p images'],
      apiOnly: true,
    }),
  );

  // Switching to Codex config does not show permissionMode / dontAsk.
  await user.click(screen.getByRole('button', { name: /machine-b · Codex/ }));
  expect(within(detail()).queryByLabelText('权限模式')).toBeNull();
});

test('api runs page: lists runs, filters by config, shows full reply, failure code and reason, conversation transcript, and polls active runs', async () => {
  const state = sampleState();
  state.agentConfigs.push({
    id: 'c-api',
    name: 'worker · Claude · 分派',
    machineId: 'm-1',
    kind: 'claude',
    permissionMode: 'dontAsk',
    apiOnly: true,
  });
  const now = Date.now();
  const runs = [
    {
      id: 'run-done',
      config: 'worker · Claude · 分派',
      label: '分派第 12 轮',
      state: 'done' as const,
      startedAt: now - 65_000,
      endedAt: now - 50_000,
      replyHead: '已完成分派，共处理 3 条消息',
    },
    {
      id: 'run-failed',
      config: 'machine-b · Claude',
      label: '超时测试',
      state: 'failed' as const,
      startedAt: now - 120_000,
      endedAt: now - 60_000,
      failure: 'timeout' as const,
      reason: '超过 15 分钟没有结束',
    },
  ];
  const requestedUrls: string[] = [];
  stubFetch({
    '/api/state': () => state,
    '/api/runs': (_body: unknown, url: string) => {
      requestedUrls.push(url);
      const parsed = new URL(url, 'http://localhost');
      const config = parsed.searchParams.get('config');
      const filtered = config
        ? runs.filter((r) => r.config === config || (config === 'c-api' && r.config === 'worker · Claude · 分派'))
        : runs;
      return { runs: filtered };
    },
    '/api/runs/run-done': () => ({
      ...runs[0],
      reply: '已完成分派，共处理 **3 条**消息。\n\n- 详细结论：全部路由到对应话题。\n\n```sh\nnorn status\n```',
    }),
    '/api/runs/run-done/conversation': () => ({
      id: 'run-done',
      entries: [
        { from: 'owner', at: '2026-12-09T04:00:00.000Z', text: '请分派最近消息' },
        { from: 'agent', at: '2026-12-09T04:00:15.000Z', text: '- 已完成分派，共处理 `3` 条消息。' },
      ],
      incomplete: false,
    }),
    '/api/runs/run-failed': () => runs[1],
    '/api/runs/run-failed/conversation': () =>
      reply({ error: '这次运行还没有会话，没有对话可读', code: 'no_conversation' }, 404),
  });
  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole('button', { name: /^接口运行/ }));
  const detail = () => document.querySelector<HTMLElement>('.md-detail')!;

  // Retention notice and list items appear.
  expect(screen.getByText(/保留 7 天/)).toBeTruthy();
  expect(await screen.findByRole('button', { name: /分派第 12 轮/ })).toBeTruthy();
  expect(screen.getByRole('button', { name: /超时测试/ })).toBeTruthy();

  // First item is selected by default: full reply and conversation transcript render as Markdown.
  expect(await within(detail()).findByText(/详细结论：全部路由到对应话题/)).toBeTruthy();
  const replyBox = detail().querySelector<HTMLElement>('.run-reply')!;
  expect(replyBox.querySelector('strong')?.textContent).toBe('3 条');
  expect(replyBox.querySelector('ul li')).toBeTruthy();
  expect(replyBox.querySelector('pre code')?.textContent).toContain('norn status');
  expect(await within(detail()).findByText('请分派最近消息')).toBeTruthy();
  const transcriptItems = detail().querySelectorAll<HTMLElement>('.transcript-text');
  expect(transcriptItems[1]?.querySelector('ul li')).toBeTruthy();
  expect(transcriptItems[1]?.querySelector('code')?.textContent).toBe('3');

  // Select failed run: shows localized failure label, code, raw reason, and conversation 404 message.
  await user.click(screen.getByRole('button', { name: /超时测试/ }));
  expect(await within(detail()).findByText('超时')).toBeTruthy();
  expect(within(detail()).getByText('timeout')).toBeTruthy();
  expect(within(detail()).getByText('超过 15 分钟没有结束')).toBeTruthy();
  expect(await within(detail()).findByText('这次运行还没有会话，没有对话可读')).toBeTruthy();

  // Filter by Agent configuration.
  await user.selectOptions(screen.getByLabelText('Agent 配置'), 'c-api');
  await waitFor(() => expect(requestedUrls.some((u) => u.includes('config=c-api'))).toBe(true));
  expect(screen.queryByRole('button', { name: /超时测试/ })).toBeNull();
  expect(screen.getByRole('button', { name: /分派第 12 轮/ })).toBeTruthy();
});

test('api runs page polls while a run is active and stops polling once it finishes', async () => {
  vi.useFakeTimers();
  const state = sampleState();
  const startedAt = Date.now() - 5000;
  let finished = false;
  const fetch = stubFetch({
    '/api/state': () => state,
    '/api/runs': () => ({
      runs: [
        finished
          ? {
              id: 'run-live',
              config: 'machine-b · Claude',
              label: '实时轮询测试',
              state: 'done',
              startedAt,
              endedAt: startedAt + 8000,
              replyHead: '运行已完成',
            }
          : {
              id: 'run-live',
              config: 'machine-b · Claude',
              label: '实时轮询测试',
              state: 'running',
              startedAt,
            },
      ],
    }),
    '/api/runs/run-live': () =>
      finished
        ? {
            id: 'run-live',
            config: 'machine-b · Claude',
            label: '实时轮询测试',
            state: 'done',
            startedAt,
            endedAt: startedAt + 8000,
            reply: '运行已完成，这是最终回复。',
          }
        : {
            id: 'run-live',
            config: 'machine-b · Claude',
            label: '实时轮询测试',
            state: 'running',
            startedAt,
          },
    '/api/runs/run-live/conversation': () => ({ id: 'run-live', entries: [], incomplete: false }),
  });

  window.history.replaceState(null, '', '#runs');
  render(<App />);
  await flush();
  expect(screen.getByRole('heading', { level: 1, name: '接口运行' })).toBeTruthy();
  expect(screen.getByText('正在运行…')).toBeTruthy();
  const initialRunsCalls = callsTo(fetch, '/api/runs?limit=50');
  expect(initialRunsCalls).toBe(1);

  finished = true;
  await flush(3000);
  expect(callsTo(fetch, '/api/runs?limit=50')).toBe(2);
  expect(screen.getByText('运行已完成，这是最终回复。')).toBeTruthy();

  // Once all runs are finished, polling stops.
  await flush(6000);
  expect(callsTo(fetch, '/api/runs?limit=50')).toBe(2);
});
