import { useEffect, useMemo, useState } from 'react';
import type { ConsoleRun } from '../../../server/console-state.ts';
import type { ConsoleSchedule } from '../../../schedules/schedules.ts';
import { parseCron, phrase, upcoming, when, zone } from '../../../schedules/cron.ts';
import type { Binding } from '../../../feishu/contracts.ts';
import type { TriggerKind } from '../../../schedules/contracts.ts';
import { request } from '../api.ts';
import { ActionButton } from '../components/ActionButton.tsx';
import { Badge } from '../components/Badge.tsx';
import { EmptyState } from '../components/EmptyState.tsx';
import { Icon } from '../components/Icon.tsx';
import { AutoTextarea, InlineCheckGroup, InlineText, PropRow, PropSection } from '../components/InlineFields.tsx';
import { MarkdownContent } from '../components/MarkdownContent.tsx';
import { MarkdownSection } from '../components/MarkdownSection.tsx';
import { CreateFooter, DetailHeader, MasterDetail, MasterItem } from '../components/MasterDetail.tsx';
import {
  checkScheduleName,
  formatDateTime,
  formatRelativeTime,
  runOutcomeStatus,
  scheduleCooldownLabel,
  scheduleEventResult,
  scheduleHeadline,
  scheduleModeLabel,
  scheduleRunMeta,
  scheduleStatus,
} from '../model.ts';
import { nextAfterDelete } from './pageInfo.ts';
import type { MasterDetailPageProps } from './pageInfo.ts';

const nameHint = '从你的角度说清这个任务做什么，最多 20 个字';

type StatusFilter = 'all' | 'enabled' | 'paused';

function CronPreviewBox({ cron, timeZone }: { cron: string; timeZone: string }) {
  const preview = useMemo(() => {
    const trimmed = cron.trim();
    if (!trimmed) return null;
    try {
      const parsed = parseCron(trimmed);
      const tz = zone(timeZone.trim());
      const runs = upcoming(parsed, tz, Date.now(), 5).map((t) => when(t, tz, { weekday: true }));
      return { ok: true as const, phrase: phrase(parsed), runs };
    } catch (e) {
      return { ok: false as const, message: e.message };
    }
  }, [cron, timeZone]);

  if (!preview) return null;
  if (!preview.ok) return <p className="prop-hint schedule-preview-error">{preview.message}</p>;
  return (
    <div className="schedule-preview">
      <div className="schedule-preview-head">
        <strong>{preview.phrase}</strong>
        <span>接下来 5 次运行</span>
      </div>
      {preview.runs.length > 0 ? (
        <ul className="schedule-preview-list">
          {preview.runs.map((time) => (
            <li key={time}>{time}</li>
          ))}
        </ul>
      ) : (
        <p className="prop-hint">这个时间表达式之后不会再运行</p>
      )}
    </div>
  );
}

function RunItem({ run }: { run: ConsoleRun }) {
  const [open, setOpen] = useState(false);
  const status = runOutcomeStatus(run.outcome);
  const meta = scheduleRunMeta(run);
  const summary =
    run.outcome === 'failed'
      ? run.reason || '运行失败'
      : run.outcome === 'done'
        ? run.conclusion || '（无回复）'
        : run.reason || status.label;
  const iconName =
    run.outcome === 'done' || run.outcome === 'started'
      ? 'check-circle'
      : run.outcome === 'failed'
        ? 'x-circle'
        : run.outcome === 'running'
          ? 'clock'
          : 'minus-circle';

  return (
    <div className={open ? 'run-item open' : 'run-item'}>
      <button type="button" className="run-row-btn" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <span className={`run-icon ${status.tone}`}>
          <Icon name={iconName} />
        </span>
        <span className="run-row-summary">{summary}</span>
        {meta && <span className="run-row-meta">{meta}</span>}
        <time className="run-row-time" dateTime={new Date(run.due).toISOString()}>
          {formatDateTime(run.due)}
        </time>
        <span className="run-row-chevron">
          <Icon name="chevron-down" />
        </span>
      </button>
      {open && (
        <div className="run-expanded">
          <div className="schedule-run-head">
            <Badge tone={status.tone}>{status.label}</Badge>
            <time dateTime={new Date(run.due).toISOString()}>
              {formatDateTime(run.due)}
              {run.last ? ` 至 ${formatDateTime(run.last)}` : ''}
            </time>
            {meta && <span className="schedule-run-meta">{meta}</span>}
          </div>
          {run.reason && (
            <MarkdownContent className={run.outcome === 'failed' ? 'schedule-run-error' : 'schedule-run-note'}>
              {run.reason}
            </MarkdownContent>
          )}
          {/* A failed independent run keeps the final reply of its agent too, which tells the owner what the agent ran into. */}
          {(run.outcome === 'done' || run.conclusion) &&
            (run.conclusion ? (
              <MarkdownContent className="schedule-run-conclusion">{run.conclusion}</MarkdownContent>
            ) : (
              <p className="schedule-run-conclusion">（无回复）</p>
            ))}
        </div>
      )}
    </div>
  );
}

function CreateSchedulePane({
  bindings,
  onCancel,
  onCreated,
  onDirtyChange,
}: {
  bindings: Binding[];
  onCancel: () => void;
  onCreated: (id: string) => Promise<void>;
  onDirtyChange: (key: string, dirty: boolean) => void;
}) {
  const groupBindings = useMemo(() => bindings.filter((b) => b.enabled && b.chatType === 'group'), [bindings]);
  const [name, setName] = useState('');
  const [bindingId, setBindingId] = useState(groupBindings[0]?.id ?? '');
  const [trigger, setTrigger] = useState<TriggerKind>('cron');
  const [cron, setCron] = useState('');
  const [timeZone, setTimeZone] = useState('Asia/Shanghai');
  const [pickedSenders, setPickedSenders] = useState<string[]>([]);
  const [task, setTask] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const dirty = Boolean(
    name || trigger !== 'cron' || cron || timeZone !== 'Asia/Shanghai' || pickedSenders.length || task,
  );
  useEffect(() => {
    onDirtyChange('create:schedule', dirty);
    return () => onDirtyChange('create:schedule', false);
  }, [dirty, onDirtyChange]);

  const currentBinding = bindings.find((b) => b.id === bindingId);
  const seenBots = currentBinding?.seenBots ?? [];
  const nameError = name ? checkScheduleName(name) : null;
  const canCreate = Boolean(
    name.trim() &&
    !nameError &&
    bindingId &&
    task.trim() &&
    (trigger === 'message' || (cron.trim() && timeZone.trim())),
  );

  async function submit() {
    const invalidName = checkScheduleName(name);
    if (invalidName) {
      setError(invalidName);
      return;
    }
    setBusy(true);
    setError('');
    try {
      const result = await request<{ id: string }>('/schedules/save', {
        name: name.trim(),
        bindingId,
        trigger,
        mode: 'run',
        ...(trigger === 'cron'
          ? { cron: cron.trim(), timeZone: timeZone.trim() }
          : pickedSenders.length
            ? { senderIds: pickedSenders }
            : {}),
        task,
      });
      await onCreated(result.id);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <DetailHeader title="新建自动化任务" />
      <div className="md-detail-scroll">
        <PropSection title="触发配置">
          <PropRow label="名称" hint={nameHint}>
            <input aria-label="名称" value={name} onChange={(e) => setName(e.target.value)} />
            {nameError && (
              <p className="inline-error" role="alert">
                {nameError}
              </p>
            )}
          </PropRow>
          <PropRow label="来源">
            <select
              aria-label="来源"
              value={bindingId}
              onChange={(e) => {
                setBindingId(e.target.value);
                setPickedSenders([]);
              }}
            >
              {groupBindings.length === 0 && <option value="">没有可用的群聊绑定</option>}
              {groupBindings.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
          </PropRow>
          <PropRow label="触发方式">
            <select aria-label="触发方式" value={trigger} onChange={(e) => setTrigger(e.target.value as TriggerKind)}>
              <option value="cron">定时</option>
              <option value="message">收到消息时</option>
            </select>
          </PropRow>
          {trigger === 'cron' ? (
            <>
              <PropRow label="时间">
                <input
                  className="mono"
                  aria-label="时间（cron 表达式）"
                  placeholder="例如：0 9 * * 1-5"
                  value={cron}
                  onChange={(e) => setCron(e.target.value)}
                />
                <CronPreviewBox cron={cron} timeZone={timeZone} />
              </PropRow>
              <PropRow label="时区">
                <input
                  className="mono"
                  aria-label="时区"
                  placeholder="Asia/Shanghai"
                  value={timeZone}
                  onChange={(e) => setTimeZone(e.target.value)}
                />
              </PropRow>
            </>
          ) : (
            <PropRow label="限定发送者">
              {seenBots.length === 0 ? (
                <p className="prop-hint">这个群里还没有见过其他机器人，先不限定</p>
              ) : (
                <div className="inline-check-group">
                  {seenBots.map((bot) => (
                    <label key={bot.id} className="checkbox inline-check">
                      <input
                        type="checkbox"
                        checked={pickedSenders.includes(bot.id)}
                        onChange={() =>
                          setPickedSenders((list) =>
                            list.includes(bot.id) ? list.filter((x) => x !== bot.id) : [...list, bot.id],
                          )
                        }
                      />
                      <span>{bot.name || bot.id}</span>
                    </label>
                  ))}
                  {pickedSenders.length === 0 && <p className="prop-hint">不选时，群里任何其他机器人发消息都会触发</p>}
                </div>
              )}
            </PropRow>
          )}
        </PropSection>
        <PropSection title="说明">
          <AutoTextarea
            aria-label="任务文字"
            minRows={5}
            placeholder="写清楚到点或收到消息后需要 Agent 做什么"
            value={task}
            onChange={setTask}
          />
        </PropSection>
      </div>
      <CreateFooter canCreate={canCreate} busy={busy} error={error} onCancel={onCancel} onCreate={submit} />
    </>
  );
}

export function SchedulesPage({
  state,
  refresh,
  toast,
  confirm,
  selectedId,
  onSelect,
  creating,
  onStartCreate,
  onCancelCreate,
  onCreated,
  onDeleted,
  onDirtyChange,
}: MasterDetailPageProps) {
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [bindingFilter, setBindingFilter] = useState('');
  const bindingName = (id: string) => state.bindings.find((b) => b.id === id)?.name ?? '已删除的绑定';

  const filtered = state.schedules
    .filter((s) => (statusFilter === 'enabled' ? !s.paused : statusFilter === 'paused' ? s.paused : true))
    .filter((s) => (bindingFilter ? s.bindingId === bindingFilter : true));

  // Keep the explicitly selected schedule visible in the detail pane even if toggling pause/resume moves it out of
  // the active filter, so the user does not lose the item they just acted on.
  const selected = !creating
    ? ((selectedId ? state.schedules.find((s) => s.id === selectedId) : undefined) ?? filtered[0] ?? null)
    : null;

  async function act(id: string, path: string, message?: string) {
    await request(path, { id });
    if (message) toast(message);
    await refresh();
  }

  async function saveName(s: ConsoleSchedule, name: string) {
    await request('/schedules/save', { id: s.id, name });
    await refresh();
  }

  // Always send the full editable fields for this schedule type so untouched fields are preserved. Of a schedule triggered by external
  // events the console edits only the task, which has no time and no senders.
  async function saveField(
    s: ConsoleSchedule,
    patch: { cron?: string; timeZone?: string; senderIds?: string[] | null; task?: string },
  ) {
    if (s.trigger === 'event') {
      await request('/schedules/save', { id: s.id, task: patch.task ?? s.task });
    } else if (s.trigger === 'message') {
      await request('/schedules/save', {
        id: s.id,
        senderIds: 'senderIds' in patch ? patch.senderIds : s.senderIds?.length ? s.senderIds : null,
        task: patch.task ?? s.task,
      });
    } else {
      await request('/schedules/save', {
        id: s.id,
        cron: patch.cron ?? s.cron ?? '',
        timeZone: patch.timeZone ?? s.timeZone ?? 'Asia/Shanghai',
        task: patch.task ?? s.task,
      });
    }
    await refresh();
  }

  const listFilters = (
    <>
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
        aria-label="筛选来源"
        value={bindingFilter}
        onChange={(e) => setBindingFilter(e.target.value)}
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

  const listItems = filtered.map((s) => {
    const latest = s.runs.at(-1);
    const status = scheduleStatus({ ...s, lastOutcome: latest?.outcome });
    const isMessage = s.trigger === 'message';
    const isEvent = s.trigger === 'event';
    return (
      <MasterItem
        key={s.id}
        active={selected?.id === s.id}
        muted={s.paused}
        onClick={() => onSelect(s.id)}
        title={scheduleHeadline(s)}
        badge={<Badge tone={status.tone}>{status.label}</Badge>}
        meta={
          <>
            <Icon name={isMessage ? 'chat' : isEvent ? 'route' : 'clock'} />
            <span>{isMessage ? '收到消息时' : isEvent ? '收到外部事件时' : s.phrase}</span>
          </>
        }
        aside={
          latest ? (
            <time dateTime={new Date(latest.due).toISOString()} title={formatDateTime(latest.due)}>
              {formatRelativeTime(latest.due)}
            </time>
          ) : (
            '暂无运行'
          )
        }
      />
    );
  });

  let detail;
  if (creating) {
    detail = (
      <CreateSchedulePane
        bindings={state.bindings}
        onCancel={onCancelCreate}
        onCreated={onCreated}
        onDirtyChange={onDirtyChange}
      />
    );
  } else if (!selected) {
    detail = (
      <div className="md-detail-empty">
        <EmptyState
          icon="clock"
          title={state.schedules.length === 0 ? '还没有自动化任务' : '没有符合条件的自动化任务'}
        />
      </div>
    );
  } else {
    const runs = selected.runs.slice().reverse();
    const events = (selected.recentEvents ?? []).slice().reverse();
    const latest = selected.runs.at(-1);
    const status = scheduleStatus({ ...selected, lastOutcome: latest?.outcome });
    const isMessage = selected.trigger === 'message';
    const isEvent = selected.trigger === 'event';
    const shortId = selected.id.slice(0, 8);
    const sourceName = bindingName(selected.bindingId);
    const currentBinding = state.bindings.find((b) => b.id === selected.bindingId);
    const seenBots = currentBinding?.seenBots ?? [];
    const known = new Set(seenBots.map((b) => b.id));
    const senderOptions = [
      ...seenBots.map((b) => ({ id: b.id, label: b.name || b.id })),
      ...(selected.senderIds ?? []).filter((id) => !known.has(id)).map((id) => ({ id, label: id })),
    ];

    detail = (
      <div key={selected.id} className="md-detail">
        <DetailHeader
          title={scheduleHeadline(selected)}
          badge={<Badge tone={status.tone}>{status.label}</Badge>}
          actions={
            <>
              {/* A schedule triggered by external events runs for an event only: a run without one would not show what it does. */}
              {!isEvent && (
                <ActionButton
                  className="icon"
                  disabled={selected.active}
                  title={selected.active ? '正在运行' : '立即运行'}
                  run={() => act(selected.id, '/schedules/run', '已触发立即运行')}
                  onError={(msg) => toast(msg, 'error')}
                >
                  <span className="sr-only">立即运行</span>
                  <Icon name="play" />
                </ActionButton>
              )}
              <ActionButton
                className="icon"
                title={selected.paused ? '恢复' : '暂停'}
                run={async () => {
                  if (selectedId !== selected.id) onSelect(selected.id);
                  await act(
                    selected.id,
                    selected.paused ? '/schedules/resume' : '/schedules/pause',
                    selected.paused ? '任务已恢复' : '任务已暂停',
                  );
                }}
                onError={(msg) => toast(msg, 'error')}
              >
                <span className="sr-only">{selected.paused ? '恢复' : '暂停'}</span>
                <Icon name={selected.paused ? 'refresh' : 'pause'} />
              </ActionButton>
              <button
                type="button"
                className="icon danger"
                aria-label="删除"
                title="删除"
                onClick={() =>
                  confirm({
                    title: '删除自动化任务？',
                    body: `${sourceName} · ${shortId} 删除后不再运行，运行记录一并删除。`,
                    confirmLabel: '删除',
                    onConfirm: async () => {
                      const nextId = nextAfterDelete(
                        filtered.map((s) => s.id),
                        selected.id,
                      );
                      await act(selected.id, '/schedules/remove');
                      onDeleted(nextId);
                    },
                  })
                }
              >
                <Icon name="trash" />
              </button>
            </>
          }
        />
        <div className="md-detail-split">
          <div className="md-detail-main">
            {/* An event schedule of mode none only records its events: it has no task to show or edit. */}
            {!(isEvent && selected.mode === 'none') && (
              <MarkdownSection
                title="说明"
                fieldKey={`schedule-task-${selected.id}`}
                ariaLabel="任务文字"
                value={selected.task}
                minRows={4}
                onSave={(task) => saveField(selected, { task })}
                onDirtyChange={onDirtyChange}
                after={
                  isMessage && selected.pendingCount ? (
                    <p className="prop-hint schedule-pending">{`还有 ${selected.pendingCount} 条消息等这次运行结束`}</p>
                  ) : undefined
                }
              />
            )}

            {isEvent && (
              <PropSection title="最近的事件" action={<span className="run-count-pill">{events.length}</span>}>
                {events.length > 0 ? (
                  <ul className="schedule-events">
                    {events.map((e, i) => (
                      <li key={`${e.at}-${e.id}-${i}`}>
                        <time dateTime={new Date(e.at).toISOString()}>{formatDateTime(e.at)}</time>
                        <span>{`${e.id} · ${scheduleEventResult(e)}`}</span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <EmptyState icon="route" title="还没有收到事件" />
                )}
              </PropSection>
            )}

            <PropSection title="最近运行" action={<span className="run-count-pill">{runs.length}</span>}>
              {runs.length > 0 ? (
                <div className="run-list">
                  {runs.map((r, i) => (
                    <RunItem key={`${r.due}-${r.at}-${i}`} run={r} />
                  ))}
                </div>
              ) : (
                <EmptyState icon="clock" title="暂无运行记录" />
              )}
            </PropSection>
          </div>

          <aside className="md-detail-props">
            <PropSection title="活动">
              <PropRow label="下次运行">
                <span className="prop-static mono">
                  {isMessage
                    ? '按消息触发'
                    : isEvent
                      ? '按外部事件触发'
                      : selected.paused
                        ? '已暂停'
                        : selected.next != null
                          ? formatDateTime(selected.next)
                          : '不会再运行'}
                </span>
              </PropRow>
              <PropRow label="上次运行">
                <span className="prop-static mono">{latest ? formatDateTime(latest.due) : '暂无运行'}</span>
              </PropRow>
              <PropRow label="累计运行">
                <span className="prop-static mono">{`${selected.count} 次`}</span>
              </PropRow>
            </PropSection>

            <PropSection title="配置">
              <PropRow label="名称" hint={nameHint}>
                <InlineText
                  fieldKey={`schedule-name-${selected.id}`}
                  ariaLabel="名称"
                  value={selected.name ?? ''}
                  onSave={(name) => saveName(selected, name)}
                  onDirtyChange={onDirtyChange}
                />
              </PropRow>
              <PropRow label="来源">
                <span className="prop-static">{sourceName}</span>
              </PropRow>
              <PropRow label="模式">
                <span className="prop-static">{scheduleModeLabel(selected.mode, selected.topicTitle)}</span>
              </PropRow>
              <PropRow label="编号">
                <span className="prop-static mono">{shortId}</span>
              </PropRow>
            </PropSection>

            <PropSection title="触发器">
              <PropRow label="触发方式">
                <span className="prop-static">{isMessage ? '收到消息时' : isEvent ? '收到外部事件时' : '定时'}</span>
              </PropRow>
              {isEvent ? (
                <>
                  <PropRow label="接收地址">
                    <span className="prop-static mono">{selected.address}</span>
                  </PropRow>
                  <PropRow label="冷却">
                    <span className="prop-static">{scheduleCooldownLabel(selected.cooldown ?? 2)}</span>
                  </PropRow>
                  {selected.pendingCount ? (
                    <PropRow label="待处理">
                      <span className="prop-static schedule-pending">{`${selected.pendingCount} 个事件`}</span>
                    </PropRow>
                  ) : null}
                </>
              ) : isMessage ? (
                <>
                  <PropRow label="限定发送者">
                    <InlineCheckGroup
                      options={senderOptions}
                      selected={selected.senderIds ?? []}
                      emptyHint="这个群里还没有见过其他机器人，先不限定"
                      noneSelectedHint="不选时，群里任何其他机器人发消息都会触发"
                      onSave={(next) => saveField(selected, { senderIds: next.length ? next : null })}
                      onError={(msg) => toast(msg, 'error')}
                    />
                  </PropRow>
                  {selected.pendingCount ? (
                    <PropRow label="待处理">
                      <span className="prop-static schedule-pending">{`${selected.pendingCount} 条消息`}</span>
                    </PropRow>
                  ) : null}
                </>
              ) : (
                <>
                  <PropRow label="计划">
                    <span className="prop-static">{selected.phrase}</span>
                  </PropRow>
                  <PropRow label="cron">
                    <InlineText
                      fieldKey={`schedule-cron-${selected.id}`}
                      ariaLabel="时间（cron 表达式）"
                      mono
                      value={selected.cron || ''}
                      onSave={(cron) => saveField(selected, { cron: cron.trim() })}
                      onDirtyChange={onDirtyChange}
                      renderPreview={(draft) => (
                        <CronPreviewBox cron={draft} timeZone={selected.timeZone || 'Asia/Shanghai'} />
                      )}
                    />
                  </PropRow>
                  <PropRow label="时区">
                    <InlineText
                      fieldKey={`schedule-tz-${selected.id}`}
                      ariaLabel="时区"
                      mono
                      value={selected.timeZone || 'Asia/Shanghai'}
                      onSave={(timeZone) => saveField(selected, { timeZone: timeZone.trim() })}
                      onDirtyChange={onDirtyChange}
                      renderPreview={(draft) => <CronPreviewBox cron={selected.cron || ''} timeZone={draft} />}
                    />
                  </PropRow>
                </>
              )}
            </PropSection>
          </aside>
        </div>
      </div>
    );
  }

  return (
    <MasterDetail
      title="自动化任务"
      createLabel="新建自动化任务"
      onCreate={onStartCreate}
      filters={listFilters}
      list={listItems}
      listEmpty={filtered.length === 0 ? <p className="md-items-empty">暂无任务</p> : undefined}
      detail={detail}
    />
  );
}
