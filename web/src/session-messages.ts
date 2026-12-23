import { failureWords } from '../../sessions/handoff.ts';
import type { FailureReason, SessionEvent, SessionId } from '../../sessions/session-types.ts';

export const MESSAGE_EVENT_TYPES = ['input', 'reply', 'turn.started', 'turn.ended', 'failed'] as const;
export const TRUNCATED_REPLY_NOTE = '回复过长，已截断，完整内容请到 Agent 所在的终端查看';

export type ProgressSegment = {
  cursor: string;
  at: number;
  text: string;
  truncated?: true;
};

export type SessionMessageItem =
  | {
      kind: 'input';
      key: string;
      session: SessionId;
      cursor: string;
      at: number;
      text: string;
      failureNote?: string;
    }
  | {
      kind: 'reply';
      key: string;
      session: SessionId;
      cursor: string;
      at: number;
      text: string;
      truncated?: true;
      note?: string;
      progress: ProgressSegment[];
    }
  | {
      kind: 'divider';
      key: string;
      session: SessionId;
      at: number;
    };

type ReplyEvent = Extract<SessionEvent, { type: 'reply' }>;
type TurnEndedEvent = Extract<SessionEvent, { type: 'turn.ended' }>;
type OpenTurn = { session: SessionId; replies: ReplyEvent[] };
type TurnEnding = { kind: 'ended'; event: TurnEndedEvent } | { kind: 'abrupt' } | { kind: 'open' };
type MessageEntry = Exclude<SessionMessageItem, { kind: 'divider' }>;

// Merges session events from multiple pages, deduplicating by cursor and sorting by ascending sequence number.
export function mergeSessionEvents(existing: SessionEvent[], incoming: SessionEvent[]): SessionEvent[] {
  const byCursor = new Map<string, SessionEvent>();
  for (const event of existing) byCursor.set(event.cursor, event);
  for (const event of incoming) byCursor.set(event.cursor, event);
  return [...byCursor.values()].sort((a, b) => Number(a.cursor) - Number(b.cursor));
}

function fallbackNote(ending: TurnEnding): string {
  if (ending.kind === 'open') return '这一轮还没有结束';
  if (ending.kind === 'abrupt') return '这一轮没有正常结束，这是它最后说的一段';
  if (ending.event.unconfirmed || ending.event.reason === 'unconfirmed') {
    return '这一轮无法确认是否完成，这是它最后说的一段';
  }
  if (ending.event.reason === 'cancelled') return '这一轮已取消，这是它最后说的一段';
  return '这一轮没有指明最终回复，这是它最后说的一段';
}

function buildReplyEntry(turn: OpenTurn, ending: TurnEnding): MessageEntry | undefined {
  if (turn.replies.length === 0) return undefined;

  let finalReply: ReplyEvent | undefined;
  if (ending.kind === 'ended' && ending.event.final !== undefined) {
    finalReply = turn.replies.find((reply) => reply.cursor === ending.event.final);
  }
  if (!finalReply) {
    for (let i = turn.replies.length - 1; i >= 0; i -= 1) {
      if (turn.replies[i].phase === 'final') {
        finalReply = turn.replies[i];
        break;
      }
    }
  }

  let note: string | undefined;
  if (!finalReply) {
    finalReply = turn.replies[turn.replies.length - 1];
    note = fallbackNote(ending);
  }

  const progress: ProgressSegment[] = turn.replies
    .filter((reply) => reply !== finalReply)
    .map((reply) => ({
      cursor: reply.cursor,
      at: reply.at,
      text: reply.text,
      ...(reply.truncated && { truncated: true as const }),
    }));

  return {
    kind: 'reply',
    key: `reply-${finalReply.cursor}`,
    session: turn.session,
    cursor: finalReply.cursor,
    at: finalReply.at,
    text: finalReply.text,
    ...(finalReply.truncated && { truncated: true as const }),
    ...(note && { note }),
    progress,
  };
}

// Pure assembly of console message entries from session events: pairs inputs with failure notes,
// groups replies into turns (folding non-final progress above the turn reply), orders by cursor,
// and inserts dividers whenever adjacent entries belong to different sessions.
export function assembleSessionMessages(events: SessionEvent[]): SessionMessageItem[] {
  const unique = mergeSessionEvents([], events);

  const failedInputs = new Map<string, FailureReason>();
  for (const event of unique) {
    if (event.type !== 'failed') continue;
    for (const inputId of event.inputs) {
      failedInputs.set(`${event.session}\0${inputId}`, event.reason);
    }
  }

  const entries: MessageEntry[] = [];
  const openTurns = new Map<SessionId, OpenTurn>();

  const closeTurn = (session: SessionId, ending: TurnEnding) => {
    const turn = openTurns.get(session);
    if (!turn) return;
    openTurns.delete(session);
    const entry = buildReplyEntry(turn, ending);
    if (entry) entries.push(entry);
  };

  for (const event of unique) {
    if (event.type === 'input') {
      const reason = failedInputs.get(`${event.session}\0${event.input}`);
      entries.push({
        kind: 'input',
        key: `input-${event.cursor}`,
        session: event.session,
        cursor: event.cursor,
        at: event.at,
        text: event.text,
        ...(reason && { failureNote: `没能处理：${failureWords[reason]}` }),
      });
      continue;
    }

    if (event.type === 'turn.started') {
      closeTurn(event.session, { kind: 'abrupt' });
      openTurns.set(event.session, { session: event.session, replies: [] });
      continue;
    }

    if (event.type === 'reply') {
      let turn = openTurns.get(event.session);
      if (!turn) {
        turn = { session: event.session, replies: [] };
        openTurns.set(event.session, turn);
      }
      turn.replies.push(event);
      continue;
    }

    if (event.type === 'turn.ended') {
      closeTurn(event.session, { kind: 'ended', event });
      continue;
    }

    if (event.type === 'failed' && event.reason === 'exited') {
      closeTurn(event.session, { kind: 'abrupt' });
    }
  }

  for (const turn of openTurns.values()) {
    const entry = buildReplyEntry(turn, { kind: 'open' });
    if (entry) entries.push(entry);
  }

  entries.sort((a, b) => Number(a.cursor) - Number(b.cursor));

  const items: SessionMessageItem[] = [];
  let previousSession: SessionId | undefined;
  for (const entry of entries) {
    if (previousSession !== undefined && previousSession !== entry.session) {
      items.push({
        kind: 'divider',
        key: `divider-${entry.cursor}`,
        session: entry.session,
        at: entry.at,
      });
    }
    items.push(entry);
    previousSession = entry.session;
  }

  return items;
}
