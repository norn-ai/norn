import { useEffect, useState } from 'react';
import type { ConsoleTopic, ConsoleTopicDetail, TopicTranscript } from '../../../server/console-state.ts';
import { request } from '../api.ts';
import { Badge } from '../components/Badge.tsx';
import { EmptyState } from '../components/EmptyState.tsx';
import { Icon } from '../components/Icon.tsx';
import { PropSection } from '../components/InlineFields.tsx';
import { DetailHeader, MasterDetail, MasterItem } from '../components/MasterDetail.tsx';
import {
  formatDateTime,
  formatRelativeTime,
  formatTranscriptTime,
  taskStatus,
  topicSource,
  topicStatus,
} from '../model.ts';
import type { BridgeState } from '../useBridge.ts';

type Scope = 'open' | 'all';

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

// source is where the topic comes from (see topicSource): a topic in the background has no chat for the detail to name.
function SessionDetail({ topic, source }: { topic: ConsoleTopic; source: string }) {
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

  const status = topicStatus(detail?.state ?? topic.state);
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
                  <p>{detail.task.goal}</p>
                </div>
              ) : (
                <p className="detail-empty">暂无任务记录</p>
              )}
            </PropSection>

            <PropSection title="运行位置">
              <dl className="detail-grid">
                <div>
                  <dt>来源</dt>
                  <dd>{topic.background ? source : detail.chatName || '—'}</dd>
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
                  <dd className="mono">{[detail.agentName, detail.agent].filter(Boolean).join(' · ') || '—'}</dd>
                </div>
                <div>
                  <dt>分支</dt>
                  <dd className="mono">{detail.branch || '—'}</dd>
                </div>
              </dl>
              {detail.state === 'failed' && detail.error && <p className="detail-error">{detail.error}</p>}
            </PropSection>

            <PropSection
              title="对话记录"
              action={<span className="detail-hint">最近 100 条，只含收到的消息和最终回复</span>}
            >
              {detail.transcript.status !== 'ok' ? (
                <p className="detail-empty">{transcriptEmptyMessage(detail.transcript)}</p>
              ) : detail.transcript.entries.length === 0 ? (
                <p className="detail-empty">暂无对话记录</p>
              ) : (
                <ol className="transcript-list">
                  {detail.transcript.entries.map((entry, index) => (
                    <li
                      key={`${entry.from}-${entry.at ?? index}-${index}`}
                      className={entry.from === 'owner' ? 'transcript-item owner' : 'transcript-item agent'}
                    >
                      <div className="transcript-meta">
                        <span className="transcript-role">{entry.from === 'owner' ? '收到' : '回复'}</span>
                        {entry.at && <time dateTime={entry.at}>{formatTranscriptTime(entry.at)}</time>}
                      </div>
                      <p className="transcript-text">
                        {entry.truncated === 'start' && <span className="transcript-truncated">（前面已截断）</span>}
                        {entry.text}
                        {entry.truncated === 'end' && <span className="transcript-truncated">（已截断）</span>}
                      </p>
                    </li>
                  ))}
                </ol>
              )}
            </PropSection>
          </>
        )}
      </div>
    </>
  );
}

export function SessionsPage({ state, selectedId, onSelect, bindingId, onBindingChange }: Props) {
  const [scope, setScope] = useState<Scope>('open');

  const filtered = state.topics
    .filter((t) => (scope === 'open' ? t.state !== 'closed' : true))
    .filter((t) => (bindingId ? t.bindingId === bindingId : true))
    .sort((a, b) => b.createdAt - a.createdAt);

  const active = filtered.find((t) => t.id === selectedId) ?? filtered[0];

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
    ? filtered.map((t) => {
        const status = topicStatus(t.state);
        const project = state.projects.find((p) => p.id === t.projectId);
        const meta = [topicSource(t, state.topics, state.bindings), project?.name].filter(Boolean).join(' · ');
        return (
          <MasterItem
            key={t.id}
            active={active?.id === t.id}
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
    <SessionDetail key={active.id} topic={active} source={topicSource(active, state.topics, state.bindings)} />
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
