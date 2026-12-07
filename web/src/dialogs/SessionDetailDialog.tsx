import { useEffect, useState } from 'react';
import type { ConsoleTopic, ConsoleTopicDetail, TopicTranscript } from '../../../console-state.ts';
import { request } from '../api.ts';
import { Badge } from '../components/Badge.tsx';
import { CloseButton, Dialog } from '../components/Dialog.tsx';
import { Icon } from '../components/Icon.tsx';
import { formatTranscriptTime, taskStatus, topicStatus } from '../model.ts';

type Props = {
  topic: ConsoleTopic;
  onClose: () => void;
};

function transcriptEmptyMessage(transcript: Exclude<TopicTranscript, { status: 'ok' }>) {
  if (transcript.status === 'no_session') return '这个会话没有对话记录';
  if (transcript.status === 'offline') return `机器 ${transcript.machineName} 不在线，读不到对话记录`;
  if (transcript.status === 'not_found') return '这台机器上找不到这个会话的记录文件';
  return `读取对话记录失败：${transcript.message}`;
}

export function SessionDetailDialog({ topic, onClose }: Props) {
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
    <Dialog open onClose={onClose} className="dialog-session-detail">
      <div className="dialog-body session-detail">
        <div className="dialog-head session-detail-head">
          <div className="session-detail-title">
            <h2>{detail?.title ?? topic.title}</h2>
            <Badge tone={status.tone}>{status.label}</Badge>
          </div>
          <div className="session-detail-actions">
            {detail?.feishuUrl && (
              <a className="secondary session-feishu-link" href={detail.feishuUrl} target="_blank" rel="noreferrer">
                在飞书中打开
                <Icon name="out" />
              </a>
            )}
            <CloseButton onClick={onClose} />
          </div>
        </div>

        {loading && <p className="session-detail-loading">正在加载会话详情…</p>}
        {!loading && error && <p className="error">{error}</p>}
        {!loading && detail && (
          <>
            <section className="detail-section">
              <h3>任务</h3>
              {detail.task ? (
                <div className="detail-task">
                  {taskBadge && <Badge tone={taskBadge.tone}>{taskBadge.label}</Badge>}
                  <p>{detail.task.goal}</p>
                </div>
              ) : (
                <p className="detail-empty">暂无任务记录</p>
              )}
            </section>

            <section className="detail-section">
              <h3>运行位置</h3>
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
                  <dd className="mono">{[detail.agentName, detail.agent].filter(Boolean).join(' · ') || '—'}</dd>
                </div>
                <div>
                  <dt>分支</dt>
                  <dd className="mono">{detail.branch || '—'}</dd>
                </div>
              </dl>
              {detail.state === 'failed' && detail.error && <p className="detail-error">{detail.error}</p>}
            </section>

            <section className="detail-section">
              <div className="detail-section-head">
                <h3>对话记录</h3>
                <span className="detail-hint">最近 100 条，只含收到的消息和最终回复</span>
              </div>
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
            </section>
          </>
        )}
      </div>
    </Dialog>
  );
}
