import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, test, vi } from 'vitest';
import type { SessionEvent } from '../../../sessions/session-types.ts';
import { reply, rootsFromState, sampleState, stubFetch } from '../test/fixtures.ts';
import { SessionsPage } from './SessionsPage.tsx';

afterEach(() => {
  vi.useRealTimers();
});

const baseAt = Date.UTC(2026, 9, 12, 2, 0, 0);

function ev(seq: number, body: Record<string, unknown>, session = 'sess-aaaa1111'): SessionEvent {
  return {
    session,
    at: baseAt + seq * 1000,
    cursor: String(seq),
    ...body,
  } as SessionEvent;
}

const flush = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));

test('reads session events when detail has sessions, shows messages even when machine is offline, and renders task goal as Markdown', async () => {
  const state = sampleState();
  const fetch = stubFetch({
    '/api/graph/roots': () => rootsFromState(state),
    '/api/topics/detail?id=t-1': {
      id: 't-1',
      title: '修复登录页',
      state: 'ready',
      error: '',
      createdAt: baseAt,
      chatName: '个人助手',
      agentName: 'feishu-t1',
      adopted: false,
      task: { goal: '修复 **登录页** 按钮\n\n- 补单测', state: 'open' },
      sessions: ['sess-aaaa1111'],
      transcript: { status: 'offline', machineName: 'machine-b' },
    },
    '/api/sessions/events': (_body: unknown, url: string) => {
      const params = new URL(url, 'http://localhost').searchParams;
      expect(params.getAll('session')).toEqual(['sess-aaaa1111']);
      expect(params.get('types')).toBe('input,reply,turn.started,turn.ended,failed');
      return {
        more: false,
        events: [
          ev(1, { type: 'input', input: 'i-1', text: '请排查 401 问题' }),
          ev(2, { type: 'turn.started', inputs: ['i-1'] }),
          ev(3, { type: 'reply', phase: 'progress', text: '先检查刷新逻辑' }),
          ev(4, { type: 'reply', phase: 'progress', text: '已修复：\n\n- 串行化刷新\n- 补单测' }),
          ev(5, {
            type: 'turn.ended',
            inputs: ['i-1'],
            replied: true,
            interrupted: false,
            reason: 'completed',
            final: '4',
          }),
        ],
      };
    },
  });

  const user = userEvent.setup();
  render(<SessionsPage state={state} selectedId="t-1" onSelect={vi.fn()} bindingId="" onBindingChange={vi.fn()} />);

  const detail = document.querySelector<HTMLElement>('.md-detail')!;
  expect(await within(detail).findByText('收到的输入和 Agent 每一轮的回复')).toBeTruthy();
  expect(await within(detail).findByText('请排查 401 问题')).toBeTruthy();
  expect(within(detail).getByText('串行化刷新')).toBeTruthy();
  // Machine offline transcript message must NOT appear when sessions has data.
  expect(within(detail).queryByText(/不在线，读不到对话记录/)).toBeNull();

  // Task goal is rendered as Markdown.
  const taskSection = within(detail).getByText('任务').closest('section')!;
  expect(taskSection.querySelector('strong')?.textContent).toBe('登录页');
  expect(taskSection.querySelector('li')?.textContent).toBe('补单测');

  // Progress segment is folded by default and expands on click.
  const toggle = within(detail).getByText('中途说的话（1 段）');
  const details = toggle.closest('details')!;
  expect(details.open).toBe(false);
  await user.click(toggle);
  expect(details.open).toBe(true);
  expect(within(details).getByText('先检查刷新逻辑')).toBeTruthy();
  expect(fetch.mock.calls.some(([url]) => url.startsWith('/api/sessions/events?'))).toBe(true);
});

test('loads older messages before the oldest cursor and prepends them', async () => {
  const state = sampleState();
  const calls: string[] = [];
  stubFetch({
    '/api/graph/roots': () => rootsFromState(state),
    '/api/topics/detail?id=t-1': {
      id: 't-1',
      title: '修复登录页',
      state: 'closed',
      error: '',
      createdAt: baseAt,
      chatName: '个人助手',
      agentName: 'feishu-t1',
      adopted: false,
      sessions: ['sess-aaaa1111'],
      transcript: { status: 'no_session' },
    },
    '/api/sessions/events': (_body: unknown, url: string) => {
      calls.push(url);
      const before = new URL(url, 'http://localhost').searchParams.get('before');
      if (!before) {
        return {
          more: true,
          events: [
            ev(10, { type: 'input', input: 'i-2', text: '较新的消息' }),
            ev(11, { type: 'turn.started', inputs: ['i-2'] }),
            ev(12, { type: 'reply', phase: 'final', text: '较新的回复' }),
            ev(13, {
              type: 'turn.ended',
              inputs: ['i-2'],
              replied: true,
              interrupted: false,
              reason: 'completed',
              final: '12',
            }),
          ],
        };
      }
      expect(before).toBe('10');
      return {
        more: false,
        events: [
          ev(1, { type: 'input', input: 'i-1', text: '更早的消息' }),
          ev(2, { type: 'turn.started', inputs: ['i-1'] }),
          ev(3, { type: 'reply', phase: 'final', text: '更早的回复' }),
          ev(4, {
            type: 'turn.ended',
            inputs: ['i-1'],
            replied: true,
            interrupted: false,
            reason: 'completed',
            final: '3',
          }),
        ],
      };
    },
  });

  state.topics[0].state = 'closed';
  const user = userEvent.setup();
  render(<SessionsPage state={state} selectedId="t-1" onSelect={vi.fn()} bindingId="" onBindingChange={vi.fn()} />);

  // Switch to 全部 because topic is closed.
  await user.click(screen.getByRole('button', { name: '全部' }));
  const detail = document.querySelector<HTMLElement>('.md-detail')!;
  expect(await within(detail).findByText('较新的回复')).toBeTruthy();

  const loadOlder = within(detail).getByRole('button', { name: '加载更早的消息' });
  await user.click(loadOlder);
  expect(await within(detail).findByText('更早的消息')).toBeTruthy();
  expect(within(detail).queryByRole('button', { name: '加载更早的消息' })).toBeNull();

  const texts = [...detail.querySelectorAll('.transcript-text')].map((el) => el.textContent);
  expect(texts).toEqual(['更早的消息', '更早的回复', '较新的消息', '较新的回复']);
});

test('polls with after cursor every 4s while open, drains when more is true, and stops once closed', async () => {
  vi.useFakeTimers();
  const state = sampleState();
  const afterCursors: (string | null)[] = [];
  let pollStep = 0;

  stubFetch({
    '/api/graph/roots': () => rootsFromState(state),
    '/api/topics/detail?id=t-1': {
      id: 't-1',
      title: '修复登录页',
      state: 'ready',
      error: '',
      createdAt: baseAt,
      chatName: '个人助手',
      agentName: 'feishu-t1',
      adopted: false,
      sessions: ['sess-aaaa1111'],
      transcript: { status: 'no_session' },
    },
    '/api/sessions/events': (_body: unknown, url: string) => {
      const after = new URL(url, 'http://localhost').searchParams.get('after');
      afterCursors.push(after);
      if (after === null) {
        return {
          more: false,
          events: [ev(1, { type: 'input', input: 'i-1', text: '第一条输入' })],
        };
      }
      pollStep += 1;
      if (pollStep === 1) {
        return {
          more: true,
          events: [ev(2, { type: 'turn.started', inputs: ['i-1'] })],
        };
      }
      if (pollStep === 2) {
        return {
          more: false,
          events: [
            ev(3, { type: 'reply', phase: 'final', text: '新到的回复' }),
            ev(4, {
              type: 'turn.ended',
              inputs: ['i-1'],
              replied: true,
              interrupted: false,
              reason: 'completed',
              final: '3',
            }),
          ],
        };
      }
      return { more: false, events: [] };
    },
  });

  const { rerender } = render(
    <SessionsPage state={state} selectedId="t-1" onSelect={vi.fn()} bindingId="" onBindingChange={vi.fn()} />,
  );

  await flush();
  const detail = document.querySelector<HTMLElement>('.md-detail')!;
  expect(within(detail).getByText('第一条输入')).toBeTruthy();
  expect(afterCursors).toEqual([null]);

  // First 4s tick: after=1 returns more=true with cursor 2, immediately follows up with after=2.
  await flush(4000);
  expect(afterCursors).toEqual([null, '1', '2']);
  expect(within(detail).getByText('新到的回复')).toBeTruthy();

  // Close the topic in state: polling must stop.
  const closedState = structuredClone(state);
  closedState.topics[0].state = 'closed';
  rerender(
    <SessionsPage state={closedState} selectedId="t-1" onSelect={vi.fn()} bindingId="" onBindingChange={vi.fn()} />,
  );
  const callsAfterClose = afterCursors.length;
  await flush(12000);
  expect(afterCursors.length).toBe(callsAfterClose);
});

test('falls back to transcript with the 7-day hint only when sessions is empty, and renders ask report summary as Markdown', async () => {
  const state = sampleState();
  state.asks.push({
    id: 'ask-1',
    title: '评审后台改动',
    bindingId: 'b-1',
    state: 'closed',
    report: { achieved: true, summary: '结论：**全部通过**\n\n- 覆盖边界情况' },
    createdAt: baseAt + 1000,
    lastActiveAt: baseAt + 2000,
    closedAt: baseAt + 2000,
  });

  const fetch = stubFetch({
    '/api/graph/roots': () => rootsFromState(state),
    '/api/asks/detail?id=ask-1': {
      ...state.asks[0],
      sessions: [],
      transcript: {
        status: 'ok',
        incomplete: false,
        entries: [
          { from: 'owner', at: '2026-10-12T02:00:00Z', text: '请评审改动' },
          { from: 'agent', at: '2026-10-12T02:01:00Z', text: '已确认 `ok`' },
        ],
      },
    },
  });

  const user = userEvent.setup();
  render(<SessionsPage state={state} selectedId="ask-1" onSelect={vi.fn()} bindingId="" onBindingChange={vi.fn()} />);

  await user.click(screen.getByRole('button', { name: '全部' }));
  await user.click(await screen.findByRole('button', { name: /评审后台改动/ }));

  const detail = document.querySelector<HTMLElement>('.md-detail')!;
  expect(
    await within(detail).findByText(
      '会话的记录在结束 7 天后删除，这里是机器上的对话文件里最近 100 条，只含收到的消息和最终回复',
    ),
  ).toBeTruthy();
  expect(within(detail).getByText('请评审改动')).toBeTruthy();
  expect(detail.querySelector('.transcript-text code')?.textContent).toBe('ok');

  // Ask report summary is rendered as Markdown.
  const reportSection = within(detail).getByText('结论').closest('section')!;
  expect(reportSection.querySelector('strong')?.textContent).toBe('全部通过');
  expect(reportSection.querySelector('li')?.textContent).toBe('覆盖边界情况');

  // Must not call /api/sessions/events when sessions is empty.
  expect(fetch.mock.calls.some(([url]) => url.startsWith('/api/sessions/events'))).toBe(false);
});

test('shows empty state, error state, session divider, and truncated reply note', async () => {
  const state = sampleState();
  state.topics.push({
    ...state.topics[0],
    id: 't-err',
    title: '报错会话',
  });
  stubFetch({
    '/api/graph/roots': () => rootsFromState(state),
    '/api/topics/detail?id=t-1': {
      id: 't-1',
      title: '修复登录页',
      state: 'ready',
      error: '',
      createdAt: baseAt,
      chatName: '个人助手',
      agentName: 'feishu-t1',
      adopted: false,
      sessions: ['sess-1111aaaa', 'sess-2222bbbb'],
      transcript: { status: 'no_session' },
    },
    '/api/topics/detail?id=t-2': {
      id: 't-2',
      title: '升级依赖',
      state: 'failed',
      error: '',
      createdAt: baseAt,
      chatName: '个人助手',
      agentName: 'feishu-t2',
      adopted: false,
      sessions: ['sess-empty'],
      transcript: { status: 'no_session' },
    },
    '/api/sessions/events': (_body: unknown, url: string) => {
      const sessions = new URL(url, 'http://localhost').searchParams.getAll('session');
      if (sessions.includes('sess-empty')) return { more: false, events: [] };
      if (sessions.includes('sess-err')) return reply({ error: '没有这个会话' }, 404);
      return {
        more: false,
        events: [
          ev(1, { type: 'input', input: 'i-1', text: '旧会话输入' }, 'sess-1111aaaa'),
          ev(2, { type: 'input', input: 'i-2', text: '新会话输入' }, 'sess-2222bbbb'),
          ev(3, { type: 'turn.started', inputs: ['i-2'] }, 'sess-2222bbbb'),
          ev(4, { type: 'reply', phase: 'final', text: '长回复正文', truncated: true }, 'sess-2222bbbb'),
          ev(
            5,
            { type: 'turn.ended', inputs: ['i-2'], replied: true, interrupted: false, reason: 'completed', final: '4' },
            'sess-2222bbbb',
          ),
        ],
      };
    },
  });

  const { rerender } = render(
    <SessionsPage state={state} selectedId="t-1" onSelect={vi.fn()} bindingId="" onBindingChange={vi.fn()} />,
  );

  const detail = document.querySelector<HTMLElement>('.md-detail')!;
  expect(await within(detail).findByText('长回复正文')).toBeTruthy();
  expect(within(detail).getByText(/新的会话（ID sess-222）/)).toBeTruthy();
  expect(within(detail).getByText('回复过长，已截断，完整内容请到 Agent 所在的终端查看')).toBeTruthy();

  // Switch to t-2 (empty events)
  rerender(<SessionsPage state={state} selectedId="t-2" onSelect={vi.fn()} bindingId="" onBindingChange={vi.fn()} />);
  expect(await within(detail).findByText('这个会话还没有消息')).toBeTruthy();

  // Error reading events
  stubFetch({
    '/api/graph/roots': () => rootsFromState(state),
    '/api/topics/detail?id=t-err': {
      id: 't-err',
      title: '报错会话',
      state: 'ready',
      error: '',
      createdAt: baseAt,
      chatName: '个人助手',
      agentName: 'feishu-terr',
      adopted: false,
      sessions: ['sess-err'],
      transcript: { status: 'no_session' },
    },
    '/api/sessions/events': reply({ error: '没有这个会话' }, 404),
  });
  rerender(<SessionsPage state={state} selectedId="t-err" onSelect={vi.fn()} bindingId="" onBindingChange={vi.fn()} />);
  expect(await within(detail).findByText('读取消息失败：没有这个会话')).toBeTruthy();
});
