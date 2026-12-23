import { describe, expect, test } from 'vitest';
import type { SessionEvent } from '../../sessions/session-types.ts';
import { assembleSessionMessages } from './session-messages.ts';

const baseAt = Date.UTC(2026, 9, 12, 2, 0, 0);

function ev(
  seq: number,
  body: Extract<SessionEvent, { type: 'input' | 'reply' | 'turn.started' | 'turn.ended' | 'failed' }> extends infer T
    ? T extends SessionEvent
      ? Omit<T, 'session' | 'at' | 'cursor'>
      : never
    : never,
  session = 'sess-aaaa1111bbbb',
): SessionEvent {
  return {
    session,
    at: baseAt + seq * 1000,
    cursor: String(seq),
    ...body,
  } as SessionEvent;
}

describe('assembleSessionMessages', () => {
  test('uses turn.ended.final as the turn reply and folds earlier/other progress segments with count', () => {
    const events: SessionEvent[] = [
      ev(1, { type: 'input', input: 'i-1', text: '请排查登录 401' }),
      ev(2, { type: 'turn.started', inputs: ['i-1'] }),
      ev(3, { type: 'reply', phase: 'progress', progress: 1, text: '先看一下日志' }),
      ev(4, { type: 'reply', phase: 'progress', progress: 2, text: '定位到 token 刷新竞态' }),
      ev(5, { type: 'reply', phase: 'progress', progress: 3, text: '已经修复并验证通过。', truncated: true }),
      ev(6, {
        type: 'turn.ended',
        inputs: ['i-1'],
        replied: true,
        interrupted: false,
        reason: 'completed',
        final: '5',
      }),
    ];

    const items = assembleSessionMessages(events);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      kind: 'input',
      cursor: '1',
      text: '请排查登录 401',
    });
    expect(items[1]).toMatchObject({
      kind: 'reply',
      cursor: '5',
      text: '已经修复并验证通过。',
      truncated: true,
    });
    expect(items[1].kind === 'reply' && items[1].note).toBeUndefined();
    if (items[1].kind === 'reply') {
      expect(items[1].progress).toEqual([
        { cursor: '3', at: baseAt + 3000, text: '先看一下日志' },
        { cursor: '4', at: baseAt + 4000, text: '定位到 token 刷新竞态' },
      ]);
    }
  });

  test('picks phase: final directly (Codex) without a fallback note', () => {
    const events: SessionEvent[] = [
      ev(1, { type: 'turn.started', inputs: ['i-1'] }),
      ev(2, { type: 'reply', phase: 'progress', progress: 1, text: '正在运行测试' }),
      ev(3, { type: 'reply', phase: 'final', text: '全部测试通过。' }),
      ev(4, { type: 'turn.ended', inputs: ['i-1'], replied: true, interrupted: false, reason: 'completed' }),
    ];

    const items = assembleSessionMessages(events);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: 'reply',
      cursor: '3',
      text: '全部测试通过。',
      progress: [{ cursor: '2', at: baseAt + 2000, text: '正在运行测试' }],
    });
    expect(items[0].kind === 'reply' && items[0].note).toBeUndefined();
  });

  test('falls back to the last reply with the right note for all four end reasons and an open turn', () => {
    // 1. completed without final
    const completed = assembleSessionMessages([
      ev(1, { type: 'turn.started', inputs: ['i-1'] }),
      ev(2, { type: 'reply', phase: 'progress', text: '段落一' }),
      ev(3, { type: 'reply', phase: 'progress', text: '段落二' }),
      ev(4, { type: 'turn.ended', inputs: ['i-1'], replied: false, interrupted: false, reason: 'completed' }),
    ]);
    expect(completed[0]).toMatchObject({
      kind: 'reply',
      text: '段落二',
      note: '这一轮没有指明最终回复，这是它最后说的一段',
      progress: [{ cursor: '2', at: baseAt + 2000, text: '段落一' }],
    });

    // 2. cancelled
    const cancelled = assembleSessionMessages([
      ev(1, { type: 'turn.started', inputs: ['i-1'] }),
      ev(2, { type: 'reply', phase: 'progress', text: '做到一半' }),
      ev(3, { type: 'turn.ended', inputs: ['i-1'], replied: false, interrupted: true, reason: 'cancelled' }),
    ]);
    expect(cancelled[0]).toMatchObject({
      kind: 'reply',
      text: '做到一半',
      note: '这一轮已取消，这是它最后说的一段',
    });

    // 3. unconfirmed
    const unconfirmed = assembleSessionMessages([
      ev(1, { type: 'turn.started', inputs: ['i-1'] }),
      ev(2, { type: 'reply', phase: 'progress', text: '等待确认' }),
      ev(3, {
        type: 'turn.ended',
        inputs: ['i-1'],
        replied: false,
        interrupted: false,
        unconfirmed: true,
        reason: 'unconfirmed',
      }),
    ]);
    expect(unconfirmed[0]).toMatchObject({
      kind: 'reply',
      text: '等待确认',
      note: '这一轮无法确认是否完成，这是它最后说的一段',
    });

    // 4a. ended abruptly by next turn.started
    const nextTurn = assembleSessionMessages([
      ev(1, { type: 'turn.started', inputs: ['i-1'] }),
      ev(2, { type: 'reply', phase: 'progress', text: '上一轮的进展' }),
      ev(3, { type: 'turn.started', inputs: ['i-2'] }),
      ev(4, { type: 'reply', phase: 'final', text: '新一轮的回复' }),
      ev(5, {
        type: 'turn.ended',
        inputs: ['i-2'],
        replied: true,
        interrupted: false,
        reason: 'completed',
        final: '4',
      }),
    ]);
    expect(nextTurn[0]).toMatchObject({
      kind: 'reply',
      text: '上一轮的进展',
      note: '这一轮没有正常结束，这是它最后说的一段',
    });
    expect(nextTurn[1]).toMatchObject({
      kind: 'reply',
      text: '新一轮的回复',
    });
    expect(nextTurn[1].kind === 'reply' && nextTurn[1].note).toBeUndefined();

    // 4b. ended abruptly by failed(exited)
    const exited = assembleSessionMessages([
      ev(1, { type: 'turn.started', inputs: ['i-1'] }),
      ev(2, { type: 'reply', phase: 'progress', text: '退出前说的话' }),
      ev(3, { type: 'failed', inputs: ['i-1'], reason: 'exited' }),
    ]);
    expect(exited[0]).toMatchObject({
      kind: 'reply',
      text: '退出前说的话',
      note: '这一轮没有正常结束，这是它最后说的一段',
    });

    // 5. still open turn
    const open = assembleSessionMessages([
      ev(1, { type: 'turn.started', inputs: ['i-1'] }),
      ev(2, { type: 'reply', phase: 'progress', text: '还在执行中' }),
    ]);
    expect(open[0]).toMatchObject({
      kind: 'reply',
      text: '还在执行中',
      note: '这一轮还没有结束',
    });
  });

  test('annotates failed inputs with failureWords and keeps retry inputs', () => {
    const events: SessionEvent[] = [
      ev(1, { type: 'input', input: 'i-1', text: '帮我跑测试' }),
      ev(2, { type: 'failed', inputs: ['i-1'], reason: 'withdrawn' }),
      ev(3, { type: 'input', input: 'i-2', text: '帮我跑测试' }),
    ];

    const items = assembleSessionMessages(events);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      kind: 'input',
      cursor: '1',
      text: '帮我跑测试',
      failureNote: '没能处理：还没交给 Agent 就被收回了',
    });
    expect(items[1]).toMatchObject({
      kind: 'input',
      cursor: '3',
      text: '帮我跑测试',
    });
    expect(items[1].kind === 'input' && items[1].failureNote).toBeUndefined();
  });

  test('treats replies before the first turn.started as an incomplete leading turn', () => {
    const events: SessionEvent[] = [
      ev(10, { type: 'reply', phase: 'progress', text: '前半截的进展' }),
      ev(11, { type: 'reply', phase: 'progress', text: '前半截的回复' }),
      ev(12, {
        type: 'turn.ended',
        inputs: ['i-0'],
        replied: true,
        interrupted: false,
        reason: 'completed',
        final: '11',
      }),
      ev(13, { type: 'turn.started', inputs: ['i-1'] }),
      ev(14, { type: 'reply', phase: 'final', text: '下一轮' }),
      ev(15, {
        type: 'turn.ended',
        inputs: ['i-1'],
        replied: true,
        interrupted: false,
        reason: 'completed',
        final: '14',
      }),
    ];

    const items = assembleSessionMessages(events);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      kind: 'reply',
      cursor: '11',
      text: '前半截的回复',
      progress: [{ cursor: '10', at: baseAt + 10000, text: '前半截的进展' }],
    });
    expect(items[0].kind === 'reply' && items[0].note).toBeUndefined();
    expect(items[1]).toMatchObject({
      kind: 'reply',
      cursor: '14',
      text: '下一轮',
    });
  });

  test('orders mid-turn inputs before the turn reply and omits turns without replies', () => {
    const events: SessionEvent[] = [
      ev(1, { type: 'turn.started', inputs: ['i-0'] }),
      ev(2, { type: 'turn.ended', inputs: ['i-0'], replied: false, interrupted: false, reason: 'completed' }),
      ev(3, { type: 'turn.started', inputs: ['i-1'] }),
      ev(4, { type: 'reply', phase: 'progress', text: '正在处理' }),
      ev(5, { type: 'input', input: 'i-2', text: '顺便也看下日志' }),
      ev(6, { type: 'reply', phase: 'progress', text: '两件事都看完了' }),
      ev(7, {
        type: 'turn.ended',
        inputs: ['i-1', 'i-2'],
        replied: true,
        interrupted: false,
        reason: 'completed',
        final: '6',
      }),
    ];

    const items = assembleSessionMessages(events);
    expect(items.map((item) => item.kind)).toEqual(['input', 'reply']);
    expect(items[0]).toMatchObject({ kind: 'input', cursor: '5', text: '顺便也看下日志' });
    expect(items[1]).toMatchObject({ kind: 'reply', cursor: '6', text: '两件事都看完了' });
  });

  test('inserts a session divider between adjacent entries from different sessions', () => {
    const events: SessionEvent[] = [
      ev(1, { type: 'input', input: 'i-1', text: '第一段会话的问题' }, 'sess-1111aaaa'),
      ev(2, { type: 'turn.started', inputs: ['i-1'] }, 'sess-1111aaaa'),
      ev(3, { type: 'reply', phase: 'final', text: '第一段会话的回答' }, 'sess-1111aaaa'),
      ev(
        4,
        { type: 'turn.ended', inputs: ['i-1'], replied: true, interrupted: false, reason: 'completed', final: '3' },
        'sess-1111aaaa',
      ),
      ev(5, { type: 'input', input: 'i-2', text: '新会话继续处理' }, 'sess-2222bbbb'),
      ev(6, { type: 'turn.started', inputs: ['i-2'] }, 'sess-2222bbbb'),
      ev(7, { type: 'reply', phase: 'final', text: '新会话已完成' }, 'sess-2222bbbb'),
      ev(
        8,
        { type: 'turn.ended', inputs: ['i-2'], replied: true, interrupted: false, reason: 'completed', final: '7' },
        'sess-2222bbbb',
      ),
    ];

    const items = assembleSessionMessages(events);
    expect(items.map((item) => item.kind)).toEqual(['input', 'reply', 'divider', 'input', 'reply']);
    expect(items[2]).toMatchObject({
      kind: 'divider',
      session: 'sess-2222bbbb',
      at: baseAt + 5000,
    });
  });

  test('deduplicates events loaded more than once', () => {
    const events: SessionEvent[] = [
      ev(1, { type: 'input', input: 'i-1', text: '你好' }),
      ev(2, { type: 'turn.started', inputs: ['i-1'] }),
      ev(3, { type: 'reply', phase: 'progress', text: '思考中' }),
      ev(4, { type: 'reply', phase: 'progress', text: '你好！' }),
      ev(5, {
        type: 'turn.ended',
        inputs: ['i-1'],
        replied: true,
        interrupted: false,
        reason: 'completed',
        final: '4',
      }),
    ];

    const once = assembleSessionMessages(events);
    const twice = assembleSessionMessages([...events, ...events]);
    expect(twice).toEqual(once);
  });
});
