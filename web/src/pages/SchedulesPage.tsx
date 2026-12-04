import type { ConsoleRun, ConsoleSchedule } from '../../../console-state.ts';
import { Badge } from '../components/Badge.tsx';
import { EmptyState } from '../components/EmptyState.tsx';
import { Icon } from '../components/Icon.tsx';
import { formatDateTime, runOutcomeStatus, scheduleModeLabel, scheduleStatus } from '../model.ts';
import type { BridgeState } from '../useBridge.ts';

function RunRow({ run }: { run: ConsoleRun }) {
  const status = runOutcomeStatus(run.outcome);
  const meta = [
    run.n != null ? `第 ${run.n} 次` : '',
    run.sentCount ? `发了 ${run.sentCount} 条消息` : '',
    run.outcome === 'done' && run.topicId ? '已绑定话题' : '',
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <li className="schedule-run">
      <div className="schedule-run-head">
        <Badge tone={status.tone}>{status.label}</Badge>
        <time dateTime={new Date(run.due).toISOString()}>
          {formatDateTime(run.due)}
          {run.last ? ` 至 ${formatDateTime(run.last)}` : ''}
        </time>
        {meta && <span className="schedule-run-meta">{meta}</span>}
      </div>
      {run.reason && <p className={run.outcome === 'failed' ? 'topic-error' : 'schedule-run-note'}>{run.reason}</p>}
      {run.outcome === 'done' && (
        <p className="schedule-run-conclusion">{run.conclusion ? run.conclusion : '（无回复）'}</p>
      )}
    </li>
  );
}

function ScheduleCard({ schedule: s, bindingName }: { schedule: ConsoleSchedule; bindingName: string }) {
  const status = scheduleStatus(s);
  const runs = s.runs.slice().reverse();

  return (
    <article className="card">
      <div className="card-head">
        <span className="card-icon card-icon--generic">
          <Icon name="log" />
        </span>
        <div className="card-title">
          <div className="card-title-row">
            <strong>{bindingName}</strong>
            <code>{s.id.slice(0, 8)}</code>
            <span className="meta-tag">{scheduleModeLabel(s.mode, s.topicTitle)}</span>
            <Badge tone={status.tone}>{status.label}</Badge>
          </div>
          <p>
            <span>
              {s.phrase}（{s.timeZone}，cron：{s.cron}）
            </span>
            {!s.paused && <span>下次运行：{s.next != null ? formatDateTime(s.next) : '不会再运行'}</span>}
          </p>
        </div>
      </div>
      <div className="card-detail">
        <span className="schedule-task">{s.task}</span>
      </div>
      <div className="schedule-runs-wrap">
        {runs.length > 0 ? (
          <ul className="schedule-runs">
            {runs.map((r, i) => (
              <RunRow key={`${r.due}-${r.at}-${i}`} run={r} />
            ))}
          </ul>
        ) : (
          <p className="schedule-run-empty">暂无运行记录</p>
        )}
      </div>
    </article>
  );
}

export function SchedulesPage({ state }: { state: BridgeState }) {
  const bindingName = (id: string) => state.bindings.find((b) => b.id === id)?.name ?? '已删除的绑定';

  return (
    <section className="page">
      <div className="section-heading">
        <h2>定时任务</h2>
      </div>
      <div className="stack">
        {state.schedules.length > 0 ? (
          state.schedules.map((s) => <ScheduleCard key={s.id} schedule={s} bindingName={bindingName(s.bindingId)} />)
        ) : (
          <EmptyState icon="log" title="暂无定时任务。你可以在飞书话题里让 Agent 用 bridge-schedule 建立定时任务。" />
        )}
      </div>
    </section>
  );
}
