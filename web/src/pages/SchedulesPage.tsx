import { useState } from 'react';
import type { ConsoleRun, ConsoleSchedule } from '../../../console-state.ts';
import { request } from '../api.ts';
import { ActionButton } from '../components/ActionButton.tsx';
import { Badge } from '../components/Badge.tsx';
import { EmptyState } from '../components/EmptyState.tsx';
import { Icon } from '../components/Icon.tsx';
import {
  formatDateTime,
  runOutcomeStatus,
  scheduleModeLabel,
  scheduleRunMeta,
  scheduleStatus,
  scheduleTriggerLabel,
} from '../model.ts';
import type { PageProps } from './pageInfo.ts';

type StatusFilter = 'all' | 'enabled' | 'paused';

type Props = PageProps & {
  openSchedule: (schedule?: ConsoleSchedule) => void;
  openDetail: (schedule: ConsoleSchedule) => void;
};

// Heuristic for showing an inline expand toggle on task text clamped to 3 lines.
const isLongTask = (task: string) => task.length > 140 || task.split('\n').length > 3;

function LatestRun({ run }: { run: ConsoleRun }) {
  const status = runOutcomeStatus(run.outcome);
  const meta = scheduleRunMeta(run);
  return (
    <div className="schedule-latest-body">
      <div className="schedule-run-head">
        <Badge tone={status.tone}>{status.label}</Badge>
        <time dateTime={new Date(run.due).toISOString()}>
          {formatDateTime(run.due)}
          {run.last ? ` 至 ${formatDateTime(run.last)}` : ''}
        </time>
        {meta && <span className="schedule-run-meta">{meta}</span>}
      </div>
      {run.reason && (
        <p className={run.outcome === 'failed' ? 'schedule-run-error' : 'schedule-run-note'}>{run.reason}</p>
      )}
      {run.outcome === 'done' && (
        <p className="schedule-run-conclusion schedule-run-conclusion--clamped">
          {run.conclusion ? run.conclusion : '（无回复）'}
        </p>
      )}
    </div>
  );
}

function ScheduleCard({
  schedule: s,
  bindingName,
  refresh,
  toast,
  confirm,
  openSchedule,
  openDetail,
}: Omit<Props, 'state'> & { schedule: ConsoleSchedule; bindingName: string }) {
  const [expanded, setExpanded] = useState(false);
  const status = scheduleStatus(s);
  const latest = s.runs.at(-1);
  const isCron = s.trigger !== 'message';
  const shortId = s.id.slice(0, 8);
  const longTask = isLongTask(s.task);

  async function act(path: string, message?: string) {
    await request(path, { id: s.id });
    if (message) toast(message);
    await refresh();
  }

  return (
    <article className={s.paused ? 'card card--muted' : 'card'}>
      <div className="card-head">
        <span className="card-icon card-icon--generic">
          <Icon name="clock" />
        </span>
        <div className="card-title">
          <div className="card-title-row">
            <strong>{bindingName}</strong>
            <span className="meta-tag">{scheduleModeLabel(s.mode, s.topicTitle)}</span>
            <Badge tone={status.tone}>{status.label}</Badge>
            <code className="schedule-id">{shortId}</code>
          </div>
          <p>
            <span>{scheduleTriggerLabel(s)}</span>
            {isCron && !s.paused && <span>下次运行：{s.next != null ? formatDateTime(s.next) : '不会再运行'}</span>}
            {s.pendingCount ? (
              <span className="schedule-pending">{`还有 ${s.pendingCount} 条消息等这次运行结束`}</span>
            ) : null}
          </p>
        </div>
        <div className="card-actions">
          <ActionButton
            disabled={s.active}
            title={s.active ? '正在运行' : undefined}
            run={() => act('/schedules/run', '已触发立即运行')}
            onError={(message) => toast(message, 'error')}
          >
            立即运行
          </ActionButton>
          <ActionButton
            run={() => act(s.paused ? '/schedules/resume' : '/schedules/pause', s.paused ? '任务已恢复' : '任务已暂停')}
            onError={(message) => toast(message, 'error')}
          >
            {s.paused ? '恢复' : '暂停'}
          </ActionButton>
          <button type="button" className="secondary" onClick={() => openSchedule(s)}>
            编辑
          </button>
          <button
            type="button"
            className="text-button danger"
            onClick={() =>
              confirm({
                title: '删除自动化任务？',
                body: `${bindingName} · ${shortId} 删除后不再运行，运行记录一并删除。`,
                confirmLabel: '删除',
                onConfirm: () => act('/schedules/remove'),
              })
            }
          >
            删除
          </button>
        </div>
      </div>
      <div className="card-detail schedule-task-row">
        <span className={expanded ? 'schedule-task' : 'schedule-task schedule-task--clamped'}>{s.task}</span>
        {longTask && (
          <button type="button" className="text-button schedule-task-toggle" onClick={() => setExpanded((v) => !v)}>
            {expanded ? '收起' : '展开'}
          </button>
        )}
      </div>
      <div className="schedule-latest">
        {latest ? <LatestRun run={latest} /> : <p className="schedule-run-empty">暂无运行记录</p>}
        <button type="button" className="text-button schedule-runs-link" onClick={() => openDetail(s)}>
          {s.runs.length > 0 ? `查看全部记录（${s.runs.length}）` : '查看详情'}
        </button>
      </div>
    </article>
  );
}

export function SchedulesPage({ state, refresh, toast, confirm, openSchedule, openDetail }: Props) {
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [bindingId, setBindingId] = useState('');
  const bindingName = (id: string) => state.bindings.find((b) => b.id === id)?.name ?? '已删除的绑定';

  const filtered = state.schedules
    .filter((s) => (statusFilter === 'enabled' ? !s.paused : statusFilter === 'paused' ? s.paused : true))
    .filter((s) => (bindingId ? s.bindingId === bindingId : true));

  return (
    <section className="page">
      <div className="sessions-toolbar">
        <div className="segmented" role="group" aria-label="任务状态">
          {(
            [
              ['all', '全部'],
              ['enabled', '启用'],
              ['paused', '已暂停'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              className={statusFilter === id ? 'segmented-button active' : 'segmented-button'}
              aria-pressed={statusFilter === id}
              onClick={() => setStatusFilter(id)}
            >
              {label}
            </button>
          ))}
        </div>
        <select
          className="sessions-source-filter"
          aria-label="来源"
          value={bindingId}
          onChange={(e) => setBindingId(e.target.value)}
        >
          <option value="">全部来源</option>
          {state.bindings.map((b) => (
            <option key={b.id} value={b.id}>
              {b.name}
            </option>
          ))}
        </select>
      </div>
      <div className="stack">
        {filtered.length > 0 ? (
          filtered.map((s) => (
            <ScheduleCard
              key={s.id}
              schedule={s}
              bindingName={bindingName(s.bindingId)}
              refresh={refresh}
              toast={toast}
              confirm={confirm}
              openSchedule={openSchedule}
              openDetail={openDetail}
            />
          ))
        ) : (
          <EmptyState
            icon="clock"
            title={state.schedules.length === 0 ? '还没有自动化任务' : '没有符合条件的自动化任务'}
          />
        )}
      </div>
    </section>
  );
}
