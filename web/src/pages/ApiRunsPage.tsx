import { useCallback, useEffect, useState } from 'react';
import type { TranscriptEntry } from '../../../machines/link.ts';
import type { RunListed, RunView } from '../../../topics/api-runs.ts';
import { request } from '../api.ts';
import { Badge } from '../components/Badge.tsx';
import { EmptyState } from '../components/EmptyState.tsx';
import { Icon } from '../components/Icon.tsx';
import { PropSection } from '../components/InlineFields.tsx';
import { MarkdownContent } from '../components/MarkdownContent.tsx';
import { DetailHeader, MasterDetail, MasterItem } from '../components/MasterDetail.tsx';
import { TranscriptList } from '../components/TranscriptList.tsx';
import { apiRunFailureLabel, apiRunStatus, formatDateTime, formatDuration, formatLogTime } from '../model.ts';
import type { BridgeState } from '../useBridge.ts';

type RunConversation = {
  id: string;
  entries: TranscriptEntry[];
  incomplete: boolean;
};

type Props = {
  state: BridgeState;
  selectedId: string;
  onSelect: (id: string) => void;
};

const listLimit = 50;
const conversationLimit = 100;
const activePollMs = 3000;

const isActiveRun = (state: RunListed['state']) => state === 'starting' || state === 'running';

function runSummaryText(run: RunListed): string {
  if (run.state === 'failed') {
    return [apiRunFailureLabel(run.failure), run.reason].filter(Boolean).join('：') || '运行失败';
  }
  if (run.state === 'done') {
    return run.replyHead || '（无回复文字）';
  }
  return run.state === 'starting' ? '正在启动 Agent…' : '正在运行…';
}

function RunDetail({ run, now }: { run: RunListed; now: number }) {
  const [detail, setDetail] = useState<RunView | null>(null);
  const [detailLoading, setDetailLoading] = useState(true);
  const [detailError, setDetailError] = useState('');
  const [conversation, setConversation] = useState<RunConversation | null>(null);
  const [convLoading, setConvLoading] = useState(true);
  const [convError, setConvError] = useState('');

  const fetchDetailAndConversation = useCallback(
    (showLoading: boolean, cancelled: () => boolean) => {
      if (showLoading) {
        setDetailLoading(true);
        setDetailError('');
        setConvLoading(true);
        setConvError('');
      }
      request<RunView>(`/runs/${encodeURIComponent(run.id)}`).then(
        (data) => {
          if (cancelled()) return;
          setDetail(data);
          setDetailError('');
          setDetailLoading(false);
        },
        (e: Error) => {
          if (cancelled()) return;
          setDetailError(e.message || '加载运行详情失败');
          setDetailLoading(false);
        },
      );
      request<RunConversation>(`/runs/${encodeURIComponent(run.id)}/conversation?limit=${conversationLimit}`).then(
        (data) => {
          if (cancelled()) return;
          setConversation(data);
          setConvError('');
          setConvLoading(false);
        },
        (e: Error) => {
          if (cancelled()) return;
          setConversation(null);
          setConvError(e.message || '读取对话记录失败');
          setConvLoading(false);
        },
      );
    },
    [run.id],
  );

  // Refetch whenever the selected run changes or its state transitions from active to finished.
  useEffect(() => {
    let isCancelled = false;
    const cancelled = () => isCancelled;
    setDetail(null);
    setConversation(null);
    fetchDetailAndConversation(true, cancelled);
    return () => {
      isCancelled = true;
    };
  }, [fetchDetailAndConversation, run.state]);

  const current = detail ?? run;
  const status = apiRunStatus(current.state);
  const durationMs = (current.endedAt ?? now) - current.startedAt;
  const failureLabel = apiRunFailureLabel(current.failure);

  return (
    <>
      <DetailHeader
        title={current.label || current.config}
        badge={<Badge tone={status.tone}>{status.label}</Badge>}
        subtitle={
          <time className="mono" dateTime={new Date(current.startedAt).toISOString()}>
            {formatDateTime(current.startedAt)}
          </time>
        }
      />
      <div className="md-detail-body session-detail">
        {detailLoading && !detail && <p className="session-detail-loading">正在加载运行详情…</p>}
        {detailError && <div className="card-error">{detailError}</div>}

        <PropSection title="运行信息">
          <dl className="detail-grid">
            <div>
              <dt>Agent 配置</dt>
              <dd>{current.config}</dd>
            </div>
            <div>
              <dt>标签</dt>
              <dd>{current.label || '—'}</dd>
            </div>
            <div>
              <dt>状态</dt>
              <dd>{current.state === 'starting' ? '运行中（启动中）' : status.label}</dd>
            </div>
            <div>
              <dt>用时</dt>
              <dd className="mono">{formatDuration(durationMs)}</dd>
            </div>
            <div>
              <dt>开始时间</dt>
              <dd className="mono">{formatLogTime(current.startedAt)}</dd>
            </div>
            <div>
              <dt>结束时间</dt>
              <dd className="mono">{current.endedAt ? formatLogTime(current.endedAt) : '—'}</dd>
            </div>
            <div>
              <dt>运行 ID</dt>
              <dd className="mono">{current.id}</dd>
            </div>
          </dl>
        </PropSection>

        {current.state === 'failed' && (
          <PropSection title="失败原因">
            <div className="run-failure-head">
              {failureLabel && <Badge tone="error">{failureLabel}</Badge>}
              {current.failure && <code className="mono run-failure-code">{current.failure}</code>}
            </div>
            {current.reason && <p className="detail-error">{current.reason}</p>}
          </PropSection>
        )}

        {(current.state === 'done' || detail?.reply) && (
          <PropSection title="最终回复">
            {detailLoading && !detail ? (
              <p className="detail-empty">正在加载完整回复…</p>
            ) : detail?.reply ? (
              <MarkdownContent className="run-reply">{detail.reply}</MarkdownContent>
            ) : (
              <p className="detail-empty">这次运行没有回复文字</p>
            )}
          </PropSection>
        )}

        <PropSection
          title="对话记录"
          action={<span className="detail-hint">最近 {conversationLimit} 条，只含收到的消息和最终回复</span>}
        >
          {convLoading ? (
            <p className="detail-empty">正在加载对话记录…</p>
          ) : convError ? (
            <p className="detail-empty">{convError}</p>
          ) : conversation ? (
            <TranscriptList entries={conversation.entries} incomplete={conversation.incomplete} />
          ) : (
            <p className="detail-empty">暂无对话记录</p>
          )}
        </PropSection>
      </div>
    </>
  );
}

export function ApiRunsPage({ state, selectedId, onSelect }: Props) {
  const [configFilter, setConfigFilter] = useState('');
  const [runs, setRuns] = useState<RunListed[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [now, setNow] = useState(() => Date.now());

  const loadRuns = useCallback(
    async (showLoading: boolean) => {
      if (showLoading) setLoading(true);
      try {
        const query = configFilter
          ? `?config=${encodeURIComponent(configFilter)}&limit=${listLimit}`
          : `?limit=${listLimit}`;
        const data = await request<{ runs: RunListed[] }>(`/runs${query}`);
        setRuns(data.runs);
        setError('');
        setNow(Date.now());
      } catch (e) {
        setError((e as Error).message || '加载运行记录失败');
      } finally {
        if (showLoading) setLoading(false);
      }
    },
    [configFilter],
  );

  useEffect(() => {
    void loadRuns(true);
  }, [loadRuns]);

  const hasActive = runs.some((r) => isActiveRun(r.state));

  // Poll every few seconds while any listed run is still starting or running.
  useEffect(() => {
    if (!hasActive) return;
    const timer = window.setInterval(() => {
      void loadRuns(false);
    }, activePollMs);
    return () => window.clearInterval(timer);
  }, [hasActive, loadRuns]);

  const active = runs.find((r) => r.id === selectedId) ?? runs[0] ?? null;

  const filters = (
    <>
      <select
        className="sessions-source-filter"
        aria-label="Agent 配置"
        value={configFilter}
        onChange={(e) => setConfigFilter(e.target.value)}
      >
        <option value="">全部配置</option>
        {state.agentConfigs.map((c) => (
          <option key={c.id} value={c.id}>
            {c.name}
          </option>
        ))}
      </select>
      <p className="prop-hint">运行记录保留 7 天，到期自动清理。</p>
    </>
  );

  const list = runs.length
    ? runs.map((run) => {
        const status = apiRunStatus(run.state);
        const duration = formatDuration((run.endedAt ?? now) - run.startedAt);
        const meta = [run.label ? run.config : '', formatDateTime(run.startedAt)].filter(Boolean).join(' · ');
        return (
          <MasterItem
            key={run.id}
            active={active?.id === run.id}
            problem={run.state === 'failed'}
            title={run.label || run.config}
            badge={<Badge tone={status.tone}>{status.label}</Badge>}
            meta={meta}
            aside={<span className="mono">{duration}</span>}
            summary={runSummaryText(run)}
            onClick={() => onSelect(run.id)}
          />
        );
      })
    : null;

  const listEmpty = loading ? (
    <p className="md-items-empty">正在加载运行记录…</p>
  ) : error ? (
    <p className="md-items-empty">{error}</p>
  ) : runs.length === 0 ? (
    <p className="md-items-empty">暂无运行记录</p>
  ) : undefined;

  const detail = active ? (
    <RunDetail key={active.id} run={active} now={now} />
  ) : (
    <div className="md-detail-empty">
      <EmptyState icon="play" title="暂无接口运行记录" />
    </div>
  );

  return (
    <MasterDetail
      title="接口运行"
      extraActions={
        <button type="button" className="icon" aria-label="刷新" title="刷新" onClick={() => void loadRuns(false)}>
          <Icon name="refresh" />
        </button>
      }
      filters={filters}
      list={list}
      listEmpty={listEmpty}
      detail={detail}
    />
  );
}
