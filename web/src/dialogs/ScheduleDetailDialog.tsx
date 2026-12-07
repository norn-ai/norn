import type { ConsoleRun, ConsoleSchedule } from '../../../console-state.ts';
import { Badge } from '../components/Badge.tsx';
import { CloseButton, Dialog } from '../components/Dialog.tsx';
import {
  formatDateTime,
  runOutcomeStatus,
  scheduleModeLabel,
  scheduleRunMeta,
  scheduleStatus,
  scheduleTriggerLabel,
} from '../model.ts';

function DetailRunItem({ run }: { run: ConsoleRun }) {
  const status = runOutcomeStatus(run.outcome);
  const meta = scheduleRunMeta(run);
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
      {run.reason && (
        <p className={run.outcome === 'failed' ? 'schedule-run-error' : 'schedule-run-note'}>{run.reason}</p>
      )}
      {run.outcome === 'done' && (
        <p className="schedule-run-conclusion">{run.conclusion ? run.conclusion : '（无回复）'}</p>
      )}
    </li>
  );
}

// Full detail view of an automation task: configuration metadata, full task text, and all retained runs.
export function ScheduleDetailDialog({
  schedule: s,
  bindingName,
  onClose,
}: {
  schedule: ConsoleSchedule;
  bindingName: string;
  onClose: () => void;
}) {
  const status = scheduleStatus(s);
  const runs = s.runs.slice().reverse();
  const isCron = s.trigger !== 'message';

  return (
    <Dialog open onClose={onClose} className="dialog-session-detail">
      <div className="dialog-body session-detail">
        <div className="dialog-head session-detail-head">
          <div className="session-detail-title">
            <h2>{bindingName}</h2>
            <Badge tone={status.tone}>{status.label}</Badge>
            <code className="schedule-id">{s.id.slice(0, 8)}</code>
          </div>
          <div className="session-detail-actions">
            <CloseButton onClick={onClose} />
          </div>
        </div>

        <section className="detail-section">
          <h3>任务配置</h3>
          <dl className="detail-grid">
            <div>
              <dt>触发方式</dt>
              <dd>{scheduleTriggerLabel(s)}</dd>
            </div>
            <div>
              <dt>模式</dt>
              <dd>{scheduleModeLabel(s.mode, s.topicTitle)}</dd>
            </div>
            {isCron && (
              <div>
                <dt>cron 表达式</dt>
                <dd className="mono">{s.cron || '—'}</dd>
              </div>
            )}
            {isCron && (
              <div>
                <dt>下次运行</dt>
                <dd className="mono">{s.paused ? '已暂停' : s.next != null ? formatDateTime(s.next) : '不会再运行'}</dd>
              </div>
            )}
            {!isCron && s.pendingCount ? (
              <div>
                <dt>待处理消息</dt>
                <dd>{`还有 ${s.pendingCount} 条消息等这次运行结束`}</dd>
              </div>
            ) : null}
          </dl>
        </section>

        <section className="detail-section">
          <h3>任务文字</h3>
          <p className="schedule-detail-task">{s.task}</p>
        </section>

        <section className="detail-section">
          <div className="detail-section-head">
            <h3>{`运行记录（共 ${runs.length} 条）`}</h3>
            <span className="detail-hint">保留最近 20 次运行</span>
          </div>
          {runs.length > 0 ? (
            <ul className="schedule-runs">
              {runs.map((r, i) => (
                <DetailRunItem key={`${r.due}-${r.at}-${i}`} run={r} />
              ))}
            </ul>
          ) : (
            <p className="detail-empty">暂无运行记录</p>
          )}
        </section>
      </div>
    </Dialog>
  );
}
