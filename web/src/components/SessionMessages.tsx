import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { SessionEvent } from '../../../sessions/session-types.ts';
import { request } from '../api.ts';
import { formatDateTime } from '../model.ts';
import {
  assembleSessionMessages,
  MESSAGE_EVENT_TYPES,
  mergeSessionEvents,
  TRUNCATED_REPLY_NOTE,
} from '../session-messages.ts';
import { MarkdownContent } from './MarkdownContent.tsx';

type SessionEventsPage = {
  events: SessionEvent[];
  more: boolean;
};

const PAGE_LIMIT = 200;
const POLL_INTERVAL_MS = 4000;
const MAX_SESSIONS_PER_REQUEST = 20;

function eventsPath(sessions: string[], cursor?: { before?: string; after?: string }): string {
  const parts = sessions.slice(-MAX_SESSIONS_PER_REQUEST).map((id) => `session=${encodeURIComponent(id)}`);
  parts.push(`types=${MESSAGE_EVENT_TYPES.join(',')}`);
  if (cursor?.before !== undefined) parts.push(`before=${encodeURIComponent(cursor.before)}`);
  if (cursor?.after !== undefined) parts.push(`after=${encodeURIComponent(cursor.after)}`);
  parts.push(`limit=${PAGE_LIMIT}`);
  return `/sessions/events?${parts.join('&')}`;
}

// Fetches, paginates, polls, and renders the session event message stream for a topic or background ask.
export function SessionMessages({ sessions, open }: { sessions: string[]; open: boolean }) {
  const sessionsKey = sessions.join('\0');
  const [events, setEvents] = useState<SessionEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [hasOlder, setHasOlder] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [olderError, setOlderError] = useState('');

  const eventsRef = useRef<SessionEvent[]>([]);
  const initializedRef = useRef(false);
  const pollingRef = useRef(false);

  const sessionList = useMemo(() => (sessionsKey ? sessionsKey.split('\0') : []), [sessionsKey]);

  useEffect(() => {
    let cancelled = false;
    initializedRef.current = false;
    pollingRef.current = false;
    eventsRef.current = [];
    setEvents([]);
    setLoading(true);
    setError('');
    setHasOlder(false);
    setLoadingOlder(false);
    setOlderError('');

    request<SessionEventsPage>(eventsPath(sessionList)).then(
      (page) => {
        if (cancelled) return;
        const merged = mergeSessionEvents([], page.events);
        eventsRef.current = merged;
        initializedRef.current = true;
        setEvents(merged);
        setHasOlder(page.more);
        setLoading(false);
      },
      (e: Error) => {
        if (cancelled) return;
        setError(e.message || '加载失败');
        setLoading(false);
      },
    );

    return () => {
      cancelled = true;
    };
  }, [sessionList]);

  useEffect(() => {
    if (!open || sessionList.length === 0) return undefined;
    let cancelled = false;

    const poll = async () => {
      if (cancelled || !initializedRef.current || pollingRef.current) return;
      pollingRef.current = true;
      try {
        const current = eventsRef.current;
        if (current.length === 0) {
          const page = await request<SessionEventsPage>(eventsPath(sessionList));
          if (cancelled || page.events.length === 0) return;
          const merged = mergeSessionEvents(eventsRef.current, page.events);
          eventsRef.current = merged;
          setEvents(merged);
          setHasOlder(page.more);
          return;
        }

        let after = current[current.length - 1].cursor;
        while (!cancelled) {
          const page = await request<SessionEventsPage>(eventsPath(sessionList, { after }));
          if (cancelled) return;
          if (page.events.length > 0) {
            const merged = mergeSessionEvents(eventsRef.current, page.events);
            eventsRef.current = merged;
            setEvents(merged);
            after = page.events[page.events.length - 1].cursor;
          }
          if (!page.more || page.events.length === 0) break;
        }
      } catch {
        // Transient polling failures keep already loaded messages visible and retry on the next tick.
      } finally {
        pollingRef.current = false;
      }
    };

    const timer = setInterval(() => {
      void poll();
    }, POLL_INTERVAL_MS);

    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [open, sessionList]);

  const loadOlder = useCallback(async () => {
    const oldest = eventsRef.current[0]?.cursor;
    if (loadingOlder || !hasOlder || oldest === undefined) return;
    setLoadingOlder(true);
    setOlderError('');
    try {
      const page = await request<SessionEventsPage>(eventsPath(sessionList, { before: oldest }));
      const merged = mergeSessionEvents(page.events, eventsRef.current);
      eventsRef.current = merged;
      setEvents(merged);
      setHasOlder(page.more);
    } catch (e) {
      setOlderError(e instanceof Error && e.message ? e.message : '加载失败');
    } finally {
      setLoadingOlder(false);
    }
  }, [hasOlder, loadingOlder, sessionList]);

  const items = useMemo(() => assembleSessionMessages(events), [events]);

  if (loading) {
    return <p className="detail-empty">正在加载消息…</p>;
  }

  if (error) {
    return <p className="detail-empty">读取消息失败：{error}</p>;
  }

  if (items.length === 0 && !hasOlder) {
    return <p className="detail-empty">这个会话还没有消息</p>;
  }

  return (
    <div className="session-messages">
      {hasOlder && (
        <div className="messages-load-older">
          <button type="button" className="secondary" disabled={loadingOlder} onClick={() => void loadOlder()}>
            {loadingOlder ? '正在加载…' : '加载更早的消息'}
          </button>
          {olderError && <p className="message-note message-note--error">读取消息失败：{olderError}</p>}
        </div>
      )}

      {items.length > 0 && (
        <ol className="transcript-list">
          {items.map((item) => {
            if (item.kind === 'divider') {
              return (
                <li key={item.key} className="message-divider" role="separator">
                  <span>
                    新的会话（ID {item.session.slice(0, 8)}）·{' '}
                    <time dateTime={new Date(item.at).toISOString()}>{formatDateTime(item.at)}</time>
                  </span>
                </li>
              );
            }

            if (item.kind === 'input') {
              return (
                <li key={item.key} className="transcript-item owner">
                  <div className="transcript-meta">
                    <span className="transcript-role">收到</span>
                    <time dateTime={new Date(item.at).toISOString()}>{formatDateTime(item.at)}</time>
                  </div>
                  <MarkdownContent className="transcript-text">{item.text}</MarkdownContent>
                  {item.failureNote && <p className="message-note message-note--error">{item.failureNote}</p>}
                </li>
              );
            }

            return (
              <li key={item.key} className="transcript-item agent">
                <div className="transcript-meta">
                  <span className="transcript-role">回复</span>
                  <time dateTime={new Date(item.at).toISOString()}>{formatDateTime(item.at)}</time>
                </div>
                {item.progress.length > 0 && (
                  <details className="message-progress">
                    <summary>中途说的话（{item.progress.length} 段）</summary>
                    <ol className="message-progress-list">
                      {item.progress.map((segment) => (
                        <li key={segment.cursor} className="message-progress-item">
                          <time dateTime={new Date(segment.at).toISOString()}>{formatDateTime(segment.at)}</time>
                          <MarkdownContent className="message-progress-text">{segment.text}</MarkdownContent>
                          {segment.truncated && <p className="message-note">{TRUNCATED_REPLY_NOTE}</p>}
                        </li>
                      ))}
                    </ol>
                  </details>
                )}
                <MarkdownContent className="transcript-text">{item.text}</MarkdownContent>
                {item.truncated && <p className="message-note">{TRUNCATED_REPLY_NOTE}</p>}
                {item.note && <p className="message-note">{item.note}</p>}
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}
