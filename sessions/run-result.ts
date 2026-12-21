import type { SessionEvent } from './session-types.ts';
import type { Sessions } from './sessions.ts';

export type Background = { turns: string[]; original?: string };
export type Conclusion = { reply?: string; note?: string; unconfirmed?: true };
const missing = '这一轮没有最终回复';

export function backgroundFallback(background: Background, reason: 'blocked' | 'timeout'): Conclusion {
  const note = reason === 'blocked' ? '后台工作停在等待操作上' : '后台工作没有在期限内完成';
  return { reply: background.original, note: (background.original ? '' : missing + '，') + note };
}

// A continuation has no input of its own for this run. Follow only descendants of
// the original turn, including through intermediate turns with no final answer.
export function runResult(
  sessions: Pick<Sessions, 'finalReply'>,
  event: Extract<SessionEvent, { type: 'turn.ended' }>,
  input: string,
  pending: Background | undefined,
  deadline: number,
  clip: (text: string) => string,
): Conclusion | { wait: Background } | undefined {
  if (pending) {
    if (!event.continuesTurnId || !pending.turns.includes(event.continuesTurnId)) return;
    if (event.at >= deadline) return backgroundFallback(pending, 'timeout');
  } else {
    if (!event.inputs.includes(input)) return;
    if (event.unconfirmed) return { unconfirmed: true, note: '无法确认是否完成' };
    if (event.reason === 'cancelled') return { note: '这一轮已取消' };
  }
  const text = event.withoutFinal?.includes(input) ? undefined : sessions.finalReply(event)?.trim();
  const reply = text ? clip(text) : undefined;
  if (pending && !reply) {
    if (event.turnId && !pending.turns.includes(event.turnId)) pending.turns.push(event.turnId);
    return { wait: pending };
  }
  if (!pending && event.backgroundPending && event.turnId) return { wait: { turns: [event.turnId], original: reply } };
  return reply ? { reply } : { note: missing };
}
