import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, test, vi } from 'vitest';
import type { GraphNode, GraphRootsResponse, GraphTreeResponse } from '../../../tasks/graph-types.ts';
import { App } from '../App.tsx';
import { deferred, reply, rootsFromState, sampleState, stubFetch } from '../test/fixtures.ts';
import { SessionsPage } from './SessionsPage.tsx';

afterEach(() => {
  vi.useRealTimers();
  window.history.replaceState(null, '', '/');
});

const now = Date.UTC(2026, 9, 12, 8, 0, 0);

// Deliberately scrambled by lastActiveAt so sorting is genuinely verified.
function sampleRoots(): GraphRootsResponse {
  return {
    roots: [
      {
        node: {
          key: 'topic:t-1',
          kind: 'topic',
          id: 't-1',
          title: '修复登录页',
          bindingId: 'b-1',
          state: 'ready',
          status: 'working',
          outcome: 'open',
          origin: 'message',
          createdAt: now - 3_600_000,
          activeAt: now - 300_000,
          live: true,
        },
        descendants: 0,
        unfinishedDescendants: 0,
        workingDescendants: 0,
        lastActiveAt: now - 300_000,
        bindingIds: ['b-1'],
      },
      {
        node: {
          key: 'topic:t-done',
          kind: 'topic',
          id: 't-done',
          title: '已归档的历史任务',
          bindingId: 'b-1',
          state: 'closed',
          outcome: 'achieved',
          origin: 'message',
          createdAt: now - 86_400_000,
          activeAt: now - 43_200_000,
        },
        descendants: 0,
        unfinishedDescendants: 0,
        workingDescendants: 0,
        lastActiveAt: now - 43_200_000,
        bindingIds: ['b-1'],
      },
      {
        node: {
          key: 'topic:t-closed-with-unfinished',
          kind: 'topic',
          id: 't-closed-with-unfinished',
          title: '根已结束但下游没有结束',
          bindingId: 'b-1',
          state: 'closed',
          outcome: 'achieved',
          origin: 'message',
          createdAt: now - 6_000_000,
          activeAt: now - 1_200_000,
        },
        descendants: 2,
        unfinishedDescendants: 1,
        workingDescendants: 0,
        lastActiveAt: now - 180_000,
        bindingIds: ['b-1'],
      },
      {
        node: {
          key: 'topic:t-res',
          kind: 'topic',
          id: 't-res',
          title: '日常协作助手',
          bindingId: 'b-2',
          state: 'ready',
          status: 'idle',
          resident: true,
          createdAt: now - 86_400_000,
          activeAt: now - 60_000,
          live: true,
        },
        descendants: 0,
        unfinishedDescendants: 0,
        workingDescendants: 0,
        lastActiveAt: now - 60_000,
        bindingIds: ['b-2'],
      },
      {
        node: {
          key: 'topic:t-all-over',
          kind: 'topic',
          id: 't-all-over',
          title: '活跃但下游已全结束',
          bindingId: 'b-1',
          state: 'ready',
          status: 'idle',
          outcome: 'open',
          origin: 'message',
          createdAt: now - 5_000_000,
          activeAt: now - 200_000,
          live: true,
        },
        descendants: 4,
        unfinishedDescendants: 0,
        workingDescendants: 0,
        lastActiveAt: now - 200_000,
        bindingIds: ['b-1'],
      },
      {
        node: {
          key: 'schedule:s-auto',
          kind: 'schedule',
          id: 's-auto',
          title: '每日依赖安全扫描',
          bindingId: 'b-1',
          state: 'active',
          outcome: 'running',
          phrase: '每天 07:00',
          createdAt: now - 10_000_000,
          activeAt: now - 240_000,
          live: true,
        },
        descendants: 0,
        unfinishedDescendants: 0,
        workingDescendants: 0,
        lastActiveAt: now - 240_000,
        bindingIds: ['b-1'],
      },
      {
        node: {
          key: 'topic:t-root',
          kind: 'topic',
          id: 't-root',
          title: '规划管理台关系图',
          bindingId: 'b-1',
          state: 'ready',
          status: 'working',
          outcome: 'open',
          origin: 'message',
          createdAt: now - 7_200_000,
          activeAt: now - 600_000,
          live: true,
        },
        descendants: 3,
        unfinishedDescendants: 2,
        workingDescendants: 1,
        lastActiveAt: now - 120_000,
        bindingIds: ['b-1', 'b-2'],
      },
    ],
  };
}

function sampleTree(opts?: { omitted?: number; withSchedule?: boolean; childCount?: number }): GraphTreeResponse {
  const nodes: GraphTreeResponse['nodes'] = [
    {
      key: 'topic:t-root',
      kind: 'topic',
      id: 't-root',
      title: '规划管理台关系图',
      bindingId: 'b-1',
      state: 'ready',
      status: 'working',
      outcome: 'open',
      origin: 'message',
      createdAt: now - 7_200_000,
      activeAt: now - 600_000,
      live: true,
    },
    {
      key: 'ask:ask-1',
      kind: 'ask',
      id: 'ask-1',
      title: '评审布局纯函数',
      bindingId: 'b-2',
      state: 'open',
      status: 'working',
      delegated: true,
      createdAt: now - 5_400_000,
      activeAt: now - 120_000,
      live: true,
    },
    {
      key: 'ask:ask-plain',
      kind: 'ask',
      id: 'ask-plain',
      title: '查询边界错误码',
      bindingId: 'b-2',
      state: 'closed',
      outcome: 'achieved',
      createdAt: now - 4_800_000,
      activeAt: now - 300_000,
    },
    {
      key: 'topic:t-child',
      kind: 'topic',
      id: 't-child',
      title: '接管后续改动',
      bindingId: 'b-2',
      state: 'ready',
      status: 'working',
      outcome: 'open',
      origin: 'adopted',
      createdAt: now - 3_600_000,
      activeAt: now - 240_000,
      live: true,
    },
  ];
  const edges: GraphTreeResponse['edges'] = [
    { from: 'topic:t-root', to: 'ask:ask-1', kind: 'delegated', tree: true },
    { from: 'topic:t-root', to: 'ask:ask-plain', kind: 'asked', tree: true },
    { from: 'topic:t-root', to: 'topic:t-child', kind: 'continued', tree: true },
  ];
  if (opts?.withSchedule) {
    nodes.push({
      key: 'schedule:s-in-tree',
      kind: 'schedule',
      id: 's-in-tree',
      title: '巡检定时任务',
      bindingId: 'b-1',
      state: 'active',
      phrase: '每天 08:00',
      createdAt: now - 2_000_000,
      activeAt: now - 100_000,
    });
    edges.push({ from: 'topic:t-root', to: 'schedule:s-in-tree', kind: 'opened', tree: true });
  }
  if (opts?.childCount) {
    for (let i = 0; i < opts.childCount; i += 1) {
      const id = `ask-extra-${i + 1}`;
      nodes.push({
        key: `ask:${id}`,
        kind: 'ask',
        id,
        title: `扩展子任务 #${i + 1}`,
        bindingId: 'b-2',
        state: 'closed',
        outcome: 'achieved',
        createdAt: now - (3_000_000 - i * 1000),
        activeAt: now - (2_000_000 - i * 1000),
      });
      edges.push({ from: 'topic:t-root', to: `ask:${id}`, kind: 'asked', tree: true });
    }
  }
  return { nodes, edges, omitted: opts?.omitted ?? 0 };
}

test('list: sorts scrambled roots by lastActiveAt, keeps a root that is over in 未结束 while a session under it is not, no auto-select, clicks leaf & schedule, filters by bindingIds, search empty text', async () => {
  const state = sampleState();
  state.bindings.push({
    id: 'b-2',
    name: '所有者私聊',
    appId: 'app-1',
    chatId: 'oc_direct',
    chatType: 'p2p',
    requireMention: false,
    enabled: true,
  });

  stubFetch({
    '/api/state': state,
    '/api/graph/roots': sampleRoots(),
    '/api/topics/detail?id=t-1': {
      id: 't-1',
      title: '修复登录页',
      state: 'ready',
      error: '',
      createdAt: now - 3_600_000,
      chatName: '个人助手',
      agentName: 'feishu-t1',
      adopted: false,
      sessions: [],
      transcript: { status: 'no_session' },
    },
  });

  window.history.replaceState(null, '', '#sessions');
  const user = userEvent.setup();
  render(<App />);

  // Wait for roots to load; nothing is auto-selected so right pane shows empty state.
  expect(await screen.findByText('下面 3 个会话 · 1 个在工作')).toBeTruthy();
  expect(screen.getByText('选择一个会话查看详情')).toBeTruthy();
  expect(screen.getByText('下面 4 个会话')).toBeTruthy();
  // Nothing is at work under it, though one session is not over, which keeps the root in 未结束.
  expect(screen.getByText('下面 2 个会话')).toBeTruthy();
  expect(screen.queryByText(/ 0 个/)).toBeNull();

  // Sorted descending by lastActiveAt.
  const titles = () => [...document.querySelectorAll('.md-items .md-item-title')].map((el) => el.textContent);
  expect(titles()).toEqual([
    '日常协作助手',
    '规划管理台关系图',
    '根已结束但下游没有结束',
    '活跃但下游已全结束',
    '每日依赖安全扫描',
    '修复登录页',
  ]);

  // Resident row shows 「常驻」 and no descendant count.
  const resBtn = screen.getByRole('button', { name: /日常协作助手/ });
  expect(within(resBtn).getByText(/常驻 · 所有者私聊/)).toBeTruthy();
  expect(within(resBtn).queryByText(/下面/)).toBeNull();

  // Clicking a leaf root opens its detail on the right and updates URL.
  await user.click(screen.getByRole('button', { name: /修复登录页/ }));
  expect(window.location.hash).toBe('#sessions/t-1');
  expect(await within(document.querySelector<HTMLElement>('.md-detail')!).findByText('feishu-t1')).toBeTruthy();

  // Filter by bindingIds includes t-root via descendant binding b-2.
  await user.selectOptions(screen.getByLabelText('来源'), 'b-2');
  expect(titles()).toEqual(['日常协作助手', '规划管理台关系图']);
  await user.selectOptions(screen.getByLabelText('来源'), '');

  // Search empty state shows exact spec message.
  await user.type(screen.getByLabelText('搜索标题'), '不存在的词');
  expect(screen.getByText('没有标题含「不存在的词」的会话')).toBeTruthy();
  await user.clear(screen.getByLabelText('搜索标题'));

  // Clicking a standalone automation task root jumps to #automations/<id>.
  await user.click(screen.getByRole('button', { name: /每日依赖安全扫描/ }));
  expect(window.location.hash).toBe('#automations/s-auto');
});

test('list: initial load error shows retry button and recovers; refresh error clears on next success without clearing missing notice', async () => {
  vi.useFakeTimers();
  const state = sampleState();
  let call = 0;
  stubFetch({
    '/api/graph/roots': () => {
      call += 1;
      if (call === 1) return reply({ error: '服务暂时不可用' }, 500);
      if (call === 2) return sampleRoots();
      if (call === 3) return reply({ error: '网络超时' }, 502);
      return sampleRoots();
    },
  });

  render(
    <SessionsPage
      state={state}
      selectedId="nonexistent-id"
      onSelect={vi.fn()}
      bindingId=""
      onBindingChange={vi.fn()}
    />,
  );

  // Initial load failure shows error + 重试 button (no old flat list fallback).
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(screen.getByText(/会话列表加载失败：服务暂时不可用/)).toBeTruthy();
  const retryBtn = screen.getByRole('button', { name: '重试' });
  expect(screen.queryByText('升级依赖')).toBeNull();

  // Click 重试 -> succeeds; missing session ID triggers 「这个会话已经不在了」.
  await act(async () => {
    fireEvent.click(retryBtn);
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(screen.getByText('规划管理台关系图')).toBeTruthy();
  expect(screen.getByText('这个会话已经不在了')).toBeTruthy();

  // Next 10s poll fails -> shows refresh failure notice alongside missing notice.
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  expect(screen.getByText(/会话列表没能刷新：网络超时/)).toBeTruthy();
  expect(screen.getByText('这个会话已经不在了')).toBeTruthy();

  // Next 10s poll succeeds -> refresh failure disappears automatically, missing notice remains!
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  expect(screen.queryByText(/会话列表没能刷新/)).toBeNull();
  expect(screen.getByText('这个会话已经不在了')).toBeTruthy();
});

function findNodeEl(key: string): HTMLElement {
  const el = [...document.querySelectorAll<HTMLElement>('[data-node-key]')].find(
    (node) => node.getAttribute('data-node-key') === key,
  );
  if (!el) throw new Error(`node not found: ${key}`);
  return el;
}

test('graph: renders all nodes without folding, node click detail, schedule click jump, omitted banner, dynamic legend, card meta & empty title fallback, refresh & in-flight skip', async () => {
  vi.useFakeTimers();
  const state = sampleState();
  let treeCall = 0;
  const slowPoll = deferred();
  const treeUrls: string[] = [];

  stubFetch({
    '/api/state': state,
    '/api/graph/roots': sampleRoots(),
    '/api/graph/tree': (_body: unknown, url: string) => {
      treeUrls.push(url);
      treeCall += 1;
      if (treeCall === 1) {
        const tree = sampleTree({ omitted: 15, withSchedule: true, childCount: 8 });
        tree.nodes[tree.nodes.length - 1]!.title = '';
        return tree;
      }
      if (treeCall === 2) return slowPoll.promise;
      if (treeCall === 3) return reply({ error: '树接口超时' }, 500);
      return sampleTree({ omitted: 0, withSchedule: true, childCount: 8 });
    },
    '/api/asks/detail?id=ask-1': {
      id: 'ask-1',
      title: '评审布局纯函数',
      bindingId: 'b-2',
      state: 'open',
      status: 'working',
      createdAt: now - 5_400_000,
      lastActiveAt: now - 120_000,
      sessions: [],
      transcript: { status: 'no_session' },
    },
  });

  window.history.replaceState(null, '', '#sessions/t-root');
  render(<App />);
  await act(() => vi.advanceTimersByTimeAsync(0));
  await act(() => vi.advanceTimersByTimeAsync(10));

  // Uses ?node= parameter, header has only 返回列表 + root title (no badge/summary).
  expect(treeUrls[0]).toBe('/api/graph/tree?node=topic%3At-root');
  const toolbar = document.querySelector<HTMLElement>('.graph-toolbar')!;
  expect(within(toolbar).getByRole('button', { name: '返回列表' })).toBeTruthy();
  expect(within(toolbar).getByRole('heading', { level: 1, name: '规划管理台关系图' })).toBeTruthy();
  expect(toolbar.querySelector('.badge')).toBeNull();

  // Omitted > 0 banner is shown.
  expect(screen.getByText('只画了最近活动的 400 个，另有 15 个更早的会话没有画。')).toBeTruthy();

  // All 13 nodes render with no folding ("还有 N 个" is gone).
  expect(document.querySelectorAll('[data-node-key]')).toHaveLength(13);
  expect(screen.queryByText(/还有 \d+ 个/)).toBeNull();

  // Card line 2 shows 「种类 · 状态」 and empty title falls back to 「—」.
  expect(findNodeEl('topic:t-root').querySelector('.graph-node-meta')?.textContent).toBe('话题 · 工作中');
  expect(findNodeEl('ask:ask-extra-8').querySelector('.graph-node-title')?.textContent).toBe('—');

  // Dynamic legend distinguishes 后台会话 (ask) vs 交办 (delegated) swatch classes.
  fireEvent.click(screen.getByRole('button', { name: '图例' }));
  const legend = document.querySelector<HTMLElement>('.graph-legend')!;
  expect(legend.querySelector('.graph-swatch--ask')).toBeTruthy();
  expect(legend.querySelector('.graph-swatch--delegated')).toBeTruthy();

  // Auto-refresh at 10s starts slowPoll; a second 10s tick while slowPoll is still pending MUST skip!
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  expect(treeCall).toBe(2);
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  expect(treeCall).toBe(2);

  // Resolve slowPoll.
  await act(async () => {
    slowPoll.resolve(sampleTree({ omitted: 0, withSchedule: true, childCount: 8 }));
    await vi.advanceTimersByTimeAsync(0);
  });

  // Next poll fails -> shows error banner 「关系图没能刷新：树接口超时」.
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  expect(treeCall).toBe(3);
  expect(screen.getByText('关系图没能刷新：树接口超时')).toBeTruthy();

  // Clicking a node opens its detail and updates URL to #sessions/<rootId>/<nodeId>.
  await act(async () => {
    fireEvent.click(findNodeEl('ask:ask-1'));
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(window.location.hash).toBe('#sessions/t-root/ask-1');
  expect(within(document.querySelector<HTMLElement>('.graph-detail')!).getByText('评审布局纯函数')).toBeTruthy();

  // Clicking an automation task node jumps to #automations/<id>.
  fireEvent.click(findNodeEl('schedule:s-in-tree'));
  expect(window.location.hash).toBe('#automations/s-in-tree');
});

test('routing: supports all URL forms, non-root single-ID redirect via replaceState, missing ID notice, and browser back/forward', async () => {
  const state = sampleState();
  state.asks.push({
    id: 'ask-1',
    title: '评审布局纯函数',
    bindingId: 'b-2',
    state: 'open',
    status: 'working',
    createdAt: now - 5_400_000,
    lastActiveAt: now - 120_000,
  });

  const treeCalls: string[] = [];
  stubFetch({
    '/api/state': state,
    '/api/graph/roots': sampleRoots(),
    '/api/graph/tree': (_body: unknown, url: string) => {
      treeCalls.push(url);
      if (url.includes('missing')) return reply({ error: '没有这个会话' }, 404);
      return sampleTree();
    },
    '/api/asks/detail?id=ask-1': {
      id: 'ask-1',
      title: '评审布局纯函数',
      bindingId: 'b-2',
      state: 'open',
      status: 'working',
      createdAt: now - 5_400_000,
      lastActiveAt: now - 120_000,
      sessions: [],
      transcript: { status: 'no_session' },
    },
    '/api/topics/detail?id=t-root': {
      id: 't-root',
      title: '规划管理台关系图',
      state: 'ready',
      error: '',
      createdAt: now - 7_200_000,
      chatName: '个人助手',
      agentName: 'feishu-root',
      adopted: false,
      sessions: [],
      transcript: { status: 'no_session' },
    },
  });

  // 1. Direct open of a non-root single ID (#sessions/ask-1) resolves root via /api/graph/tree?node=ask%3Aask-1
  //    and replaces URL to #sessions/t-root/ask-1 using replaceState (no extra history entry).
  const replaceSpy = vi.spyOn(window.history, 'replaceState');
  window.history.replaceState(null, '', '#sessions/ask-1');
  replaceSpy.mockClear();

  const user = userEvent.setup();
  render(<App />);

  await waitFor(() => expect(window.location.hash).toBe('#sessions/t-root/ask-1'));
  expect(treeCalls[0]).toBe('/api/graph/tree?node=ask%3Aask-1');
  expect(replaceSpy).toHaveBeenCalledWith(null, '', '#sessions/t-root/ask-1');
  expect(await within(document.querySelector<HTMLElement>('.graph-detail')!).findByText('评审布局纯函数')).toBeTruthy();

  // 2. Clicking the root node itself opens #sessions/t-root/t-root.
  fireEvent.click(findNodeEl('topic:t-root'));
  expect(window.location.hash).toBe('#sessions/t-root/t-root');
  expect(await within(document.querySelector<HTMLElement>('.graph-detail')!).findByText('feishu-root')).toBeTruthy();

  // 3. Clicking 返回列表 goes to #sessions.
  await user.click(screen.getByRole('button', { name: '返回列表' }));
  expect(window.location.hash).toBe('#sessions');
  expect(document.querySelector('.md-list')).toBeTruthy();

  // 4. Simulating browser Back (popstate to #sessions/t-root) re-opens the tree without detail.
  window.history.replaceState(null, '', '#sessions/t-root');
  await act(async () => {
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  expect(await screen.findByRole('button', { name: '返回列表' })).toBeTruthy();
  expect(document.querySelector('.graph-detail')).toBeNull();

  // 5. Navigating to a nonexistent ID stays in list, shows 「这个会话已经不在了」, does not select another session.
  window.history.replaceState(null, '', '#sessions/does-not-exist');
  await act(async () => {
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  expect(await screen.findByText('这个会话已经不在了')).toBeTruthy();
  expect(document.querySelector('.md-list')).toBeTruthy();
  expect(screen.getByText('选择一个会话查看详情')).toBeTruthy();

  replaceSpy.mockRestore();
});

test('leaf root: viewing a leaf root detail stays in list+detail when a poll adds descendants, and enters tree on second click', async () => {
  vi.useFakeTimers();
  const state = sampleState();
  let poll = 0;
  stubFetch({
    '/api/state': state,
    '/api/graph/roots': () => {
      poll += 1;
      const data = sampleRoots();
      if (poll >= 2) {
        const leaf = data.roots.find((r) => r.node.id === 't-1')!;
        leaf.descendants = 2;
        leaf.unfinishedDescendants = 2;
        leaf.workingDescendants = 1;
      }
      return data;
    },
    '/api/graph/tree': sampleTree(),
    '/api/topics/detail?id=t-1': {
      id: 't-1',
      title: '修复登录页',
      state: 'ready',
      error: '',
      createdAt: now - 3_600_000,
      chatName: '个人助手',
      agentName: 'feishu-t1',
      adopted: false,
      sessions: [],
      transcript: { status: 'no_session' },
    },
  });

  window.history.replaceState(null, '', '#sessions');
  render(<App />);
  await act(() => vi.advanceTimersByTimeAsync(0));

  // Click leaf root t-1 -> opens detail in list view.
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: /修复登录页/ }));
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(document.querySelector('.md-list')).toBeTruthy();
  expect(within(document.querySelector<HTMLElement>('.md-detail')!).getByText('feishu-t1')).toBeTruthy();

  // 10s poll gives t-1 descendants -> MUST stay in list+detail, showing 「下面 2 个会话 · 1 个在工作」 on t-1's row.
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  expect(document.querySelector('.md-list')).toBeTruthy();
  expect(
    within(screen.getByRole('button', { name: /修复登录页/ })).getByText('下面 2 个会话 · 1 个在工作'),
  ).toBeTruthy();
  expect(within(document.querySelector<HTMLElement>('.md-detail')!).getByText('feishu-t1')).toBeTruthy();

  // Clicking t-1 again now enters tree view.
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: /修复登录页/ }));
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(screen.getByRole('button', { name: '返回列表' })).toBeTruthy();
});

test('reload & navigation: reload preserves selected node & queries ?node=<selected>, tree 404 returns to list, back restores scroll+focus', async () => {
  const state = sampleState();
  state.asks.push({
    id: 'ask-1',
    title: '评审布局纯函数',
    bindingId: 'b-2',
    state: 'open',
    status: 'working',
    createdAt: now - 5_400_000,
    lastActiveAt: now - 120_000,
  });

  let return404 = false;
  const treeUrls: string[] = [];
  stubFetch({
    '/api/state': state,
    '/api/graph/roots': sampleRoots(),
    '/api/graph/tree': (_body: unknown, url: string) => {
      treeUrls.push(url);
      if (return404) return reply({ error: '没有这个会话' }, 404);
      return sampleTree();
    },
    '/api/asks/detail?id=ask-1': {
      id: 'ask-1',
      title: '评审布局纯函数',
      bindingId: 'b-2',
      state: 'open',
      status: 'working',
      createdAt: now - 5_400_000,
      lastActiveAt: now - 120_000,
      sessions: [],
      transcript: { status: 'no_session' },
    },
  });

  // Start at #sessions, scroll list to 280px, open tree, then return -> scrollTop=280 and focus returns to row.
  window.history.replaceState(null, '', '#sessions');
  const user = userEvent.setup();
  const view = render(<App />);
  const rootBtn = await screen.findByRole('button', { name: /规划管理台关系图/ });
  const listEl = document.querySelector<HTMLElement>('.md-items')!;
  listEl.scrollTop = 280;
  fireEvent.scroll(listEl);

  await user.click(rootBtn);
  await screen.findByLabelText(/评审布局纯函数/);
  // Focus enters the graph when opening a tree.
  expect(document.activeElement?.getAttribute('data-id')).toBe('topic:t-root');

  // Return to list restores scrollTop and focuses the previously opened root row.
  await user.click(screen.getByRole('button', { name: '返回列表' }));
  await screen.findByRole('button', { name: /规划管理台关系图/ });
  expect(document.querySelector<HTMLElement>('.md-items')!.scrollTop).toBe(280);
  expect(document.activeElement?.getAttribute('data-root-id')).toBe('t-root');

  // Full page reload on #sessions/t-root/ask-1 preserves selected node and queries ?node=ask%3Aask-1.
  view.unmount();
  window.history.replaceState(null, '', '#sessions/t-root/ask-1');
  treeUrls.length = 0;
  const view2 = render(<App />);
  const reloadedDetail = await screen.findByLabelText('会话详情');
  expect(await within(reloadedDetail).findByText('评审布局纯函数')).toBeTruthy();
  expect(treeUrls[0]).toBe('/api/graph/tree?node=ask%3Aask-1');

  // Navigating to #sessions/t-root/no-such-node stays on root tree, unselected, showing 「这个会话已经不在了」.
  window.history.replaceState(null, '', '#sessions/t-root/no-such-node');
  await act(async () => {
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  expect(await screen.findByText('这个会话已经不在了')).toBeTruthy();
  expect(screen.getByRole('button', { name: '返回列表' })).toBeTruthy();
  expect(document.querySelector('.graph-detail')).toBeNull();

  // Tree API 404 returns to list with 「这个会话已经不在了」.
  view2.unmount();
  return404 = true;
  window.history.replaceState(null, '', '#sessions/t-root');
  render(<App />);
  expect(await screen.findByText('这个会话已经不在了')).toBeTruthy();
  expect(document.querySelector('.md-list')).toBeTruthy();
});

test('items 8-12: immediate tree fetch on node switch, 404 selected node falls back to root tree, back clears notice, search empty right pane, keyboard close returns focus', async () => {
  const state = sampleState();
  state.asks.push({
    id: 'ask-1',
    title: '评审布局纯函数',
    bindingId: 'b-2',
    state: 'open',
    status: 'working',
    createdAt: now - 5_400_000,
    lastActiveAt: now - 120_000,
  });

  const treeUrls: string[] = [];
  let failAsk1 = false;
  stubFetch({
    '/api/state': state,
    '/api/graph/roots': sampleRoots(),
    '/api/graph/tree': (_body: unknown, url: string) => {
      treeUrls.push(url);
      if (failAsk1 && url.includes('ask%3Aask-1')) return reply({ error: '没有这个会话' }, 404);
      return sampleTree();
    },
    '/api/asks/detail?id=ask-1': {
      id: 'ask-1',
      title: '评审布局纯函数',
      bindingId: 'b-2',
      state: 'open',
      status: 'working',
      createdAt: now - 5_400_000,
      lastActiveAt: now - 120_000,
      sessions: [],
      transcript: { status: 'no_session' },
    },
    '/api/topics/detail?id=t-root': {
      id: 't-root',
      title: '规划管理台关系图',
      state: 'ready',
      error: '',
      createdAt: now - 7_200_000,
      chatName: '个人助手',
      agentName: 'feishu-root',
      adopted: false,
      sessions: [],
      transcript: { status: 'no_session' },
    },
  });

  // Item 11: search empty right pane shows 没有标题含「<词>」的会话 (not 当前没有未结束的会话。).
  window.history.replaceState(null, '', '#sessions');
  const user = userEvent.setup();
  const view = render(<App />);
  await screen.findByRole('button', { name: /规划管理台关系图/ });
  await user.type(screen.getByLabelText('搜索标题'), '无结果词');
  const rightPane = document.querySelector<HTMLElement>('.md-detail-empty')!;
  expect(rightPane.textContent).toContain('没有标题含「无结果词」的会话');
  expect(rightPane.textContent).not.toContain('当前没有未结束的会话');

  // Open tree view.
  await user.clear(screen.getByLabelText('搜索标题'));
  await user.click(screen.getByRole('button', { name: /规划管理台关系图/ }));
  await screen.findByLabelText(/评审布局纯函数/);
  expect(treeUrls).toEqual(['/api/graph/tree?node=topic%3At-root']);

  // Item 8: switching selected node immediately fetches /api/graph/tree?node=<newKey>.
  const askNodeEl = [...document.querySelectorAll<HTMLElement | SVGElement>('[data-node-key]')].find(
    (el) => el.getAttribute('data-node-key') === 'ask:ask-1',
  )!;
  fireEvent.click(askNodeEl);
  await screen.findByLabelText('会话详情');
  expect(treeUrls).toContain('/api/graph/tree?node=ask%3Aask-1');

  // Item 12: closing detail via keyboard (detail === 0) returns focus to the previously selected node.
  const closeBtn = screen.getByRole('button', { name: '关闭详情' });
  closeBtn.focus();
  fireEvent.click(closeBtn, { detail: 0 });
  expect(document.querySelector('.graph-detail')).toBeNull();
  expect(document.activeElement?.getAttribute('data-node-key') || document.activeElement?.getAttribute('data-id')).toBe(
    'ask:ask-1',
  );

  // Item 9: 404 on selected node retries with root key, stays on root tree, deselects node, shows notice.
  failAsk1 = true;
  fireEvent.click(askNodeEl);
  expect(await screen.findByText('这个会话已经不在了')).toBeTruthy();
  expect(screen.getByRole('button', { name: '返回列表' })).toBeTruthy();
  expect(document.querySelector('.graph-detail')).toBeNull();

  // Item 10: clicking 返回列表 clears 「这个会话已经不在了」.
  await user.click(screen.getByRole('button', { name: '返回列表' }));
  await screen.findByRole('button', { name: /规划管理台关系图/ });
  expect(screen.queryByText('这个会话已经不在了')).toBeNull();
  view.unmount();
});

test('round-7 must-fix 1: adding or removing a node on 10s poll does not reset viewport or steal focus', async () => {
  vi.useFakeTimers();
  const state = sampleState();
  let poll = 0;
  stubFetch({
    '/api/state': state,
    '/api/graph/roots': sampleRoots(),
    '/api/graph/tree': () => {
      poll += 1;
      if (poll === 1) return sampleTree({ childCount: 4 });
      if (poll === 2) return sampleTree({ childCount: 5 });
      return sampleTree({ childCount: 3 });
    },
  });

  window.history.replaceState(null, '', '#sessions/t-root');
  render(<App />);
  await act(() => vi.advanceTimersByTimeAsync(0));
  await act(() => vi.advanceTimersByTimeAsync(10));

  const backBtn = screen.getByRole('button', { name: '返回列表' });
  backBtn.focus();
  expect(document.activeElement).toBe(backBtn);

  const vpTransform = () => document.querySelector<HTMLElement>('.react-flow__viewport')?.style.transform ?? '';
  const before = vpTransform();

  // Poll adds a node -> must NOT reset viewport or steal focus from backBtn.
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  expect(poll).toBe(2);
  expect(vpTransform()).toBe(before);
  expect(document.activeElement).toBe(backBtn);

  // Poll removes 2 nodes -> must NOT reset viewport or steal focus from backBtn.
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  expect(poll).toBe(3);
  expect(vpTransform()).toBe(before);
  expect(document.activeElement).toBe(backBtn);
});

test('round-7 must-fix 2: small pointer movement (3px) does not trigger pane drag', async () => {
  const state = sampleState();
  stubFetch({
    '/api/state': state,
    '/api/graph/roots': sampleRoots(),
    '/api/graph/tree': sampleTree(),
  });

  window.history.replaceState(null, '', '#sessions/t-root');
  render(<App />);
  await screen.findByLabelText(/评审布局纯函数/);

  const pane = document.querySelector<HTMLElement>('.react-flow__pane')!;
  const vpTransform = () => document.querySelector<HTMLElement>('.react-flow__viewport')?.style.transform ?? '';
  const before = vpTransform();

  const mouseEv = (type: string, clientX: number, clientY: number) => {
    const ev = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX, clientY });
    Object.defineProperty(ev, 'view', { value: window });
    return ev;
  };
  fireEvent(pane, mouseEv('mousedown', 200, 200));
  fireEvent(window, mouseEv('mousemove', 203, 200));
  expect(pane.classList.contains('dragging')).toBe(false);
  expect(vpTransform()).toBe(before);
  fireEvent(window, mouseEv('mouseup', 203, 200));
});

test('round-7 must-fix 3: direct link to a lower node centers on it on init and does not re-position on 10s poll', async () => {
  vi.useFakeTimers();
  const state = sampleState();
  let poll = 0;
  stubFetch({
    '/api/state': state,
    '/api/graph/roots': sampleRoots(),
    '/api/graph/tree': () => {
      poll += 1;
      return sampleTree({ childCount: 12 });
    },
    '/api/asks/detail?id=ask-extra-12': {
      id: 'ask-extra-12',
      title: '扩展子任务 #12',
      bindingId: 'b-2',
      state: 'closed',
      createdAt: now - 3_000_000,
      lastActiveAt: now - 2_000_000,
      sessions: [],
      transcript: { status: 'no_session' },
    },
  });

  window.history.replaceState(null, '', '#sessions/t-root/ask-extra-12');
  render(<App />);
  await act(() => vi.advanceTimersByTimeAsync(0));
  await act(() => vi.advanceTimersByTimeAsync(10));

  const vpEl = () => document.querySelector<HTMLElement>('.react-flow__viewport')!;
  const initialTransform = vpEl().style.transform;
  // On init, viewport should have positioned to ask-extra-12 (far down the tree, y << -200).
  const match = initialTransform.match(/translate\(([-\d.]+)px,\s*([-\d.]+)px\)/);
  expect(match).toBeTruthy();
  expect(Number(match![2])).toBeLessThan(-200);

  // Subsequent 10s poll must NOT change viewport transform.
  const beforePoll = poll;
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  expect(poll).toBe(beforePoll + 1);
  expect(vpEl().style.transform).toBe(initialTransform);
});

test('round-7 must-fix 4: 404 on selected node while root is alive keeps missing notice visible after time passes', async () => {
  vi.useFakeTimers();
  const state = sampleState();
  state.asks.push({
    id: 'ask-1',
    title: '评审布局纯函数',
    bindingId: 'b-2',
    state: 'open',
    status: 'working',
    createdAt: now - 5_400_000,
    lastActiveAt: now - 120_000,
  });

  let failAsk1 = false;
  stubFetch({
    '/api/state': state,
    '/api/graph/roots': sampleRoots(),
    '/api/graph/tree': (_body: unknown, url: string) => {
      if (failAsk1 && url.includes('ask%3Aask-1')) return reply({ error: '没有这个会话' }, 404);
      return sampleTree();
    },
  });

  window.history.replaceState(null, '', '#sessions/t-root');
  render(<App />);
  await act(() => vi.advanceTimersByTimeAsync(0));
  await act(() => vi.advanceTimersByTimeAsync(10));

  failAsk1 = true;
  await act(async () => {
    fireEvent.click(findNodeEl('ask:ask-1'));
    await vi.advanceTimersByTimeAsync(0);
  });

  // Notice must STILL be visible after effects settle and time passes (not cleared 3ms later).
  await act(() => vi.advanceTimersByTimeAsync(500));
  expect(screen.getByText('这个会话已经不在了')).toBeTruthy();
  expect(document.querySelector('.graph-detail')).toBeNull();
});

test('the notice of a session that is gone does not stay on the tree opened after it', async () => {
  stubFetch({
    '/api/state': sampleState(),
    '/api/graph/roots': sampleRoots(),
    '/api/graph/tree': (_body: unknown, url: string) =>
      url.includes('t-root') ? sampleTree() : reply({ error: '没有这个会话' }, 404),
  });
  window.history.replaceState(null, '', '#sessions/no-such-session');
  render(<App />);
  expect(await screen.findByText('这个会话已经不在了')).toBeTruthy();

  window.history.replaceState(null, '', '#sessions/t-root');
  await act(async () => {
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await screen.findByRole('button', { name: '返回列表' });
  await screen.findByLabelText(/评审布局纯函数/);
  expect(screen.queryByText('这个会话已经不在了')).toBeNull();
});

test('graph: only nodes at work or waiting for the owner have an accent border, idle and suspended ones a plain one, and the legend explains the states that the tree has', async () => {
  const tree = sampleTree();
  const root = tree.nodes[0];
  const children: GraphNode[] = [
    ['working', { status: 'working' }],
    ['waiting', { status: 'waiting' }],
    ['stuck', { status: 'stuck' }],
    ['idle', { status: 'idle' }],
    ['suspended', { status: 'suspended' }],
    // What it reported earlier says nothing against the work that it has now.
    ['again', { status: 'working', outcome: 'dropped' }],
    ['dropped', { status: 'suspended', outcome: 'dropped' }],
    ['over', { state: 'closed', status: undefined, live: undefined }],
  ].map(([id, fields]) => ({
    key: `ask:${id as string}`,
    kind: 'ask',
    id: id as string,
    title: id as string,
    bindingId: 'b-1',
    state: 'open',
    createdAt: now,
    activeAt: now,
    live: true,
    ...(fields as Partial<GraphNode>),
  }));
  tree.nodes = [root, ...children];
  tree.edges = children.map(({ key }) => ({ from: root.key, to: key, kind: 'asked', tree: true }));
  stubFetch({ '/api/state': sampleState(), '/api/graph/roots': sampleRoots(), '/api/graph/tree': tree });
  window.history.replaceState(null, '', '#sessions/t-root');
  render(<App />);
  await screen.findByLabelText(/^suspended ·/);

  const marks = ['graph-node--ok', 'graph-node--warn', 'graph-node--error', 'graph-node--faded'];
  const shown = children.map(({ key, id }) => {
    const card = findNodeEl(key);
    return [
      id,
      card.querySelector('.graph-node-meta')?.textContent,
      marks.filter((mark) => card.classList.contains(mark)).join(' '),
    ];
  });
  expect(shown).toEqual([
    ['working', '后台会话 · 工作中', 'graph-node--ok'],
    ['waiting', '后台会话 · 等待确认', 'graph-node--warn'],
    ['stuck', '后台会话 · 等待处理', 'graph-node--warn'],
    ['idle', '后台会话 · 空闲', ''],
    ['suspended', '后台会话 · 已挂起', ''],
    ['again', '后台会话 · 工作中', 'graph-node--ok'],
    ['dropped', '后台会话 · 已挂起', 'graph-node--error'],
    ['over', '后台会话 · 已结束', 'graph-node--faded'],
  ]);

  fireEvent.click(screen.getByRole('button', { name: '图例' }));
  const states = screen.getByText('状态', { selector: '.graph-legend-heading' }).nextElementSibling!;
  expect([...states.querySelectorAll('strong')].map((el) => el.textContent)).toEqual([
    '工作中',
    '等待确认',
    '等待处理',
    '空闲',
    '已挂起',
    '已结束',
    '红色边框',
  ]);
  expect(states.textContent).toContain('已挂起：Agent 已退出，来了新消息会接着做');
});

test('the detail of a session goes on saying what its agent is doing now, not what it did when the detail was opened', async () => {
  vi.useFakeTimers();
  const state = sampleState();
  state.asks.push({
    id: 'ask-1',
    title: '评审布局纯函数',
    bindingId: 'b-1',
    state: 'open',
    status: 'working',
    createdAt: now - 5_400_000,
    lastActiveAt: now - 120_000,
  });
  const detail = { ...state.asks[0], sessions: [], transcript: { status: 'no_session' } };
  stubFetch({
    '/api/state': () => state,
    '/api/graph/roots': () => rootsFromState(state),
    '/api/asks/detail?id=ask-1': detail,
  });
  window.history.replaceState(null, '', '#sessions/ask-1');
  render(<App />);
  await act(() => vi.advanceTimersByTimeAsync(0));
  await act(() => vi.advanceTimersByTimeAsync(10));
  const badge = () => document.querySelector('.md-detail-head .badge')?.textContent;
  expect(badge()).toBe('工作中');

  state.asks[0].status = 'suspended';
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  expect(badge()).toBe('已挂起');
});
