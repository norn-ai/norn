import { useEffect, useState } from 'react';
import type { ConsoleAsk, ConsoleAskDetail } from '../../../server/console-state.ts';
import type { ConsoleTopic } from '../../../topics/console-topics.ts';
import type { ConsoleTopicDetail, TopicTranscript } from '../../../topics/topic-detail.ts';
import { request } from '../api.ts';
import { Badge } from '../components/Badge.tsx';
import { EmptyState } from '../components/EmptyState.tsx';
import { Icon } from '../components/Icon.tsx';
import { PropSection } from '../components/InlineFields.tsx';
import { MarkdownContent } from '../components/MarkdownContent.tsx';
import { DetailHeader, MasterDetail, MasterItem } from '../components/MasterDetail.tsx';
import { SessionMessages } from '../components/SessionMessages.tsx';
import { TranscriptList } from '../components/TranscriptList.tsx';
import {
  askSource,
  formatDateTime,
  formatRelativeTime,
  isAskOpen,
  sessionStatus,
  taskStatus,
  topicSource,
} from '../model.ts';
import type { BridgeState } from '../useBridge.ts';

type Scope = 'open' | 'all';
type SessionEntry = { kind: 'topic'; topic: ConsoleTopic } | { kind: 'ask'; ask: ConsoleAsk };

const entryId = (entry: SessionEntry) => (entry.kind === 'topic' ? entry.topic.id : entry.ask.id);
const entryCreatedAt = (entry: SessionEntry) => (entry.kind === 'topic' ? entry.topic.createdAt : entry.ask.createdAt);

type Props = {
  state: BridgeState;
  selectedId: string;
  onSelect: (id: string) => void;
  bindingId: string;
  onBindingChange: (bindingId: string) => void;
};

function transcriptEmptyMessage(transcript: Exclude<TopicTranscript, { status: 'ok' }>) {
  if (transcript.status === 'no_session') return '这个会话没有对话记录';
  if (transcript.status === 'offline') return `机器 ${transcript.machineName} 不在线，读不到对话记录`;
  if (transcript.status === 'not_found') return '这台机器上找不到这个会话的记录文件';
  return `读取对话记录失败：${transcript.message}`;
}

function MessagesSection({
  sessions,
  transcript,
  open,
}: {
  sessions?: string[];
  transcript?: TopicTranscript;
  open: boolean;
}) {
  const sessionList = sessions ?? [];
  const hasSessions = sessionList.length > 0;
  return (
    <PropSection
      title="消息"
      action={
        <span className="detail-hint">
          {hasSessions
            ? '收到的输入和 Agent 每一轮的回复'
            : '会话的记录在结束 7 天后删除，这里是机器上的对话文件里最近 100 条，只含收到的消息和最终回复'}
        </span>
      }
    >
      {hasSessions ? (
        <SessionMessages sessions={sessionList} open={open} />
      ) : !transcript ? (
        <p className="detail-empty">这个会话没有对话记录</p>
      ) : transcript.status !== 'ok' ? (
        <p className="detail-empty">{transcriptEmptyMessage(transcript)}</p>
      ) : (
        <TranscriptList entries={transcript.entries} incomplete={transcript.incomplete} />
      )}
    </PropSection>
  );
}

function SessionDetail({ topic }: { topic: ConsoleTopic }) {
  const [detail, setDetail] = useState<ConsoleTopicDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');
    setDetail(null);
    request<ConsoleTopicDetail>(`/topics/detail?id=${encodeURIComponent(topic.id)}`).then(
      (data) => {
        if (cancelled) return;
        setDetail(data);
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
  }, [topic.id]);

  const status = sessionStatus({ state: detail?.state ?? topic.state, status: topic.status });
  const taskBadge = detail?.task ? taskStatus(detail.task.state) : null;

  return (
    <>
      <DetailHeader
        title={detail?.title ?? topic.title}
        badge={<Badge tone={status.tone}>{status.label}</Badge>}
        subtitle={
          <time className="mono" dateTime={new Date(topic.createdAt).toISOString()}>
            {formatDateTime(topic.createdAt)}
          </time>
        }
        actions={
          detail?.feishuUrl ? (
            <a className="secondary session-feishu-link" href={detail.feishuUrl} target="_blank" rel="noreferrer">
              在飞书中打开
              <Icon name="out" />
            </a>
          ) : undefined
        }
      />

      <div className="md-detail-body session-detail">
        {loading && <p className="session-detail-loading">正在加载会话详情…</p>}
        {!loading && error && <div className="card-error">{error}</div>}
        {!loading && detail && (
          <>
            <PropSection title="任务">
              {detail.task ? (
                <div className="detail-task">
                  {taskBadge && <Badge tone={taskBadge.tone}>{taskBadge.label}</Badge>}
                  <MarkdownContent className="detail-task-body">{detail.task.goal}</MarkdownContent>
                </div>
              ) : (
                <p className="detail-empty">暂无任务记录</p>
              )}
            </PropSection>

            <PropSection title="运行位置">
              <dl className="detail-grid">
                <div>
                  <dt>来源</dt>
                  <dd>{detail.chatName || '—'}</dd>
                </div>
                <div>
                  <dt>项目</dt>
                  <dd>{detail.projectName || '—'}</dd>
                </div>
                <div>
                  <dt>Agent 配置</dt>
                  <dd>{detail.agentConfigName || (detail.adopted ? '接管会话' : '—')}</dd>
                </div>
                <div>
                  <dt>机器</dt>
                  <dd className="mono">{detail.machineName || '—'}</dd>
                </div>
                <div>
                  <dt>Agent</dt>
                  <dd className="mono">{detail.agentName || '—'}</dd>
                </div>
                <div>
                  <dt>分支</dt>
                  <dd className="mono">{detail.branch || '—'}</dd>
                </div>
              </dl>
              {['failed', 'closed'].includes(detail.state) && detail.error && (
                <p className="detail-error">{detail.error}</p>
              )}
            </PropSection>

            <MessagesSection
              sessions={detail.sessions}
              transcript={detail.transcript}
              open={topic.state !== 'closed' && topic.state !== 'failed'}
            />
          </>
        )}
      </div>
    </>
  );
}

function AskDetail({ ask }: { ask: ConsoleAsk }) {
  const [detail, setDetail] = useState<ConsoleAskDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');
    setDetail(null);
    request<ConsoleAskDetail>(`/asks/detail?id=${encodeURIComponent(ask.id)}`).then(
      (data) => {
        if (cancelled) return;
        setDetail(data);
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
  }, [ask.id]);

  const current = detail ?? ask;
  const status = sessionStatus(current);

  return (
    <>
      <DetailHeader
        title={current.title}
        badge={<Badge tone={status.tone}>{status.label}</Badge>}
        subtitle={
          <time className="mono" dateTime={new Date(current.createdAt).toISOString()}>
            {formatDateTime(current.createdAt)}
          </time>
        }
      />

      <div className="md-detail-body session-detail">
        {loading && <p className="session-detail-loading">正在加载会话详情…</p>}
        {!loading && error && <div className="card-error">{error}</div>}
        {!loading && detail && (
          <>
            {detail.report && (
              <PropSection title="结论">
                <div className="detail-task">
                  <Badge tone={detail.report.achieved ? 'ok' : 'error'}>
                    {detail.report.achieved ? '已完成' : '失败'}
                  </Badge>
                  {detail.report.summary ? (
                    <MarkdownContent className="detail-task-body">{detail.report.summary}</MarkdownContent>
                  ) : (
                    <p>（无回复）</p>
                  )}
                </div>
              </PropSection>
            )}

            <PropSection title="运行信息">
              <dl className="detail-grid">
                <div>
                  <dt>来源</dt>
                  <dd>{askSource(detail)}</dd>
                </div>
                <div>
                  <dt>创建时间</dt>
                  <dd className="mono">
                    <time dateTime={new Date(detail.createdAt).toISOString()}>{formatDateTime(detail.createdAt)}</time>
                  </dd>
                </div>
                <div>
                  <dt>最近活动时间</dt>
                  <dd className="mono">
                    <time dateTime={new Date(detail.lastActiveAt).toISOString()}>
                      {formatDateTime(detail.lastActiveAt)}
                    </time>
                  </dd>
                </div>
                {detail.closedAt != null && (
                  <div>
                    <dt>结束时间</dt>
                    <dd className="mono">
                      <time dateTime={new Date(detail.closedAt).toISOString()}>{formatDateTime(detail.closedAt)}</time>
                    </dd>
                  </div>
                )}
              </dl>
              {detail.state === 'failed' && detail.error && <p className="detail-error">{detail.error}</p>}
            </PropSection>

            <MessagesSection
              sessions={detail.sessions}
              transcript={detail.transcript}
              open={ask.state !== 'closed' && ask.state !== 'failed'}
            />
          </>
        )}
      </div>
    </>
  );
}

export function SessionsPage({ state, selectedId, onSelect, bindingId, onBindingChange }: Props) {
  const [scope, setScope] = useState<Scope>('open');

  const filtered: SessionEntry[] = [
    ...state.topics
      .filter((t) => (scope === 'open' ? t.state !== 'closed' : true))
      .filter((t) => (bindingId ? t.bindingId === bindingId : true))
      .map((topic): SessionEntry => ({ kind: 'topic', topic })),
    ...state.asks
      .filter((a) => (scope === 'open' ? isAskOpen(a) : true))
      .filter((a) => (bindingId ? a.bindingId === bindingId : true))
      .map((ask): SessionEntry => ({ kind: 'ask', ask })),
  ].sort((a, b) => entryCreatedAt(b) - entryCreatedAt(a));

  const active = filtered.find((entry) => entryId(entry) === selectedId) ?? filtered[0];

  const filters = (
    <>
      <div className="segmented" role="group" aria-label="会话范围">
        <button
          type="button"
          className={scope === 'open' ? 'segmented-button active' : 'segmented-button'}
          aria-pressed={scope === 'open'}
          onClick={() => setScope('open')}
        >
          未结束
        </button>
        <button
          type="button"
          className={scope === 'all' ? 'segmented-button active' : 'segmented-button'}
          aria-pressed={scope === 'all'}
          onClick={() => setScope('all')}
        >
          全部
        </button>
      </div>
      <select
        className="sessions-source-filter"
        aria-label="来源"
        value={bindingId}
        onChange={(e) => onBindingChange(e.target.value)}
      >
        <option value="">全部来源</option>
        {state.bindings.map((b) => (
          <option key={b.id} value={b.id}>
            {b.name}
          </option>
        ))}
      </select>
    </>
  );

  const list = filtered.length
    ? filtered.map((entry) => {
        if (entry.kind === 'ask') {
          const a = entry.ask;
          const status = sessionStatus(a);
          return (
            <MasterItem
              key={a.id}
              active={active ? entryId(active) === a.id : false}
              muted={a.state === 'closed'}
              problem={a.state === 'failed'}
              title={a.title}
              badge={<Badge tone={status.tone}>{status.label}</Badge>}
              meta={askSource(a)}
              aside={
                <time dateTime={new Date(a.createdAt).toISOString()} title={formatDateTime(a.createdAt)}>
                  {formatRelativeTime(a.createdAt)}
                </time>
              }
              onClick={() => onSelect(a.id)}
            />
          );
        }
        const t = entry.topic;
        const status = sessionStatus(t);
        const project = state.projects.find((p) => p.id === t.projectId);
        const meta = [topicSource(t, state.bindings), project?.name].filter(Boolean).join(' · ');
        return (
          <MasterItem
            key={t.id}
            active={active ? entryId(active) === t.id : false}
            muted={t.state === 'closed'}
            problem={t.state === 'failed'}
            title={t.title}
            badge={<Badge tone={status.tone}>{status.label}</Badge>}
            meta={meta}
            aside={
              <time dateTime={new Date(t.createdAt).toISOString()} title={formatDateTime(t.createdAt)}>
                {formatRelativeTime(t.createdAt)}
              </time>
            }
            onClick={() => onSelect(t.id)}
          />
        );
      })
    : null;

  const detail = active ? (
    active.kind === 'ask' ? (
      <AskDetail key={active.ask.id} ask={active.ask} />
    ) : (
      <SessionDetail key={active.topic.id} topic={active.topic} />
    )
  ) : (
    <div className="md-detail-empty">
      <EmptyState icon="thread" title={scope === 'open' ? '当前没有未结束的会话。' : '暂无会话记录。'} />
    </div>
  );

  return (
    <MasterDetail
      title="会话"
      filters={filters}
      list={list}
      listEmpty={
        filtered.length ? undefined : (
          <p className="md-items-empty">{scope === 'open' ? '没有未结束的会话' : '暂无会话'}</p>
        )
      }
      detail={detail}
    />
  );
}
