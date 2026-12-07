import { useMemo, useState } from 'react';
import type { ConsoleSchedule } from '../../../console-state.ts';
import { parseCron, phrase, upcoming, when, zone } from '../../../cron.ts';
import type { Binding, TriggerKind } from '../../../state.ts';
import { request } from '../api.ts';
import { FormDialog, useFields } from './FormDialog.tsx';

type CronPreview =
  { state: 'empty' } | { state: 'error'; message: string } | { state: 'ok'; phrase: string; runs: string[] };

// Computes the Chinese description and next 5 wall-clock run times using the same cron engine as the server.
function buildCronPreview(cronText: string, timeZoneText: string): CronPreview {
  const trimmedCron = cronText.trim();
  if (!trimmedCron) return { state: 'empty' };
  try {
    const parsed = parseCron(trimmedCron);
    const tz = zone(timeZoneText.trim());
    const runs = upcoming(parsed, tz, Date.now(), 5).map((t) => when(t, tz, { weekday: true }));
    return { state: 'ok', phrase: phrase(parsed), runs };
  } catch (e) {
    return { state: 'error', message: e.message };
  }
}

// Create a new run-mode automation task or edit an existing one. Source and trigger cannot be changed after creation.
export function ScheduleDialog({
  schedule,
  bindings,
  onClose,
  onSaved,
}: {
  schedule?: ConsoleSchedule;
  bindings: Binding[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const groupBindings = useMemo(() => bindings.filter((b) => b.enabled && b.chatType === 'group'), [bindings]);
  const initialBindingId = schedule?.bindingId ?? groupBindings[0]?.id ?? '';
  const initialTrigger: TriggerKind = schedule?.trigger ?? 'cron';

  const { values, set, field } = useFields({
    bindingId: initialBindingId,
    trigger: initialTrigger,
    cron: schedule?.cron || '',
    timeZone: schedule?.timeZone || 'Asia/Shanghai',
    task: schedule?.task || '',
  });
  const [pickedSenders, setPickedSenders] = useState<string[]>(schedule?.senderIds ?? []);

  const currentBinding = bindings.find((b) => b.id === values.bindingId);
  const currentBindingName = currentBinding?.name ?? '已删除的绑定';
  const trigger = values.trigger as TriggerKind;

  // Combine bots observed in this group with any already-configured sender IDs so editing never hides a saved ID.
  const senderOptions = useMemo(() => {
    const seen = currentBinding?.seenBots ?? [];
    const known = new Set(seen.map((b) => b.id));
    const extras = pickedSenders.filter((id) => !known.has(id)).map((id) => ({ id, name: undefined }));
    return [...seen, ...extras];
  }, [currentBinding, pickedSenders]);

  const preview = useMemo(
    () => (trigger === 'cron' ? buildCronPreview(values.cron, values.timeZone) : { state: 'empty' as const }),
    [trigger, values.cron, values.timeZone],
  );

  function toggleSender(id: string) {
    setPickedSenders((list) => (list.includes(id) ? list.filter((x) => x !== id) : [...list, id]));
  }

  async function save() {
    if (schedule) {
      await request('/schedules/save', {
        id: schedule.id,
        ...(trigger === 'cron'
          ? { cron: values.cron.trim(), timeZone: values.timeZone.trim() }
          : { senderIds: pickedSenders.length ? pickedSenders : null }),
        task: values.task,
      });
    } else {
      await request('/schedules/save', {
        bindingId: values.bindingId,
        trigger,
        mode: 'run',
        ...(trigger === 'cron'
          ? { cron: values.cron.trim(), timeZone: values.timeZone.trim() }
          : pickedSenders.length
            ? { senderIds: pickedSenders }
            : {}),
        task: values.task,
      });
    }
    onSaved();
  }

  return (
    <FormDialog
      title={schedule ? '编辑自动化任务' : '新建自动化任务'}
      submitLabel="保存"
      className="schedule-dialog"
      onSubmit={save}
      onClose={onClose}
    >
      {schedule ? (
        <label>
          来源
          <input readOnly value={currentBindingName} />
        </label>
      ) : (
        <label>
          来源
          <select
            required
            value={values.bindingId}
            onChange={(e) => {
              set('bindingId', e.target.value);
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
        </label>
      )}

      {schedule ? (
        <label>
          触发方式
          <input readOnly value={trigger === 'message' ? '收到消息时' : '定时'} />
        </label>
      ) : (
        <label>
          触发方式
          <select {...field('trigger')}>
            <option value="cron">定时</option>
            <option value="message">收到消息时</option>
          </select>
        </label>
      )}

      {trigger === 'cron' ? (
        <>
          <div className="form-grid">
            <label>
              时间（cron 表达式）
              <input className="mono" required placeholder="例如：0 9 * * 1-5" {...field('cron')} />
            </label>
            <label>
              时区
              <input className="mono" required placeholder="Asia/Shanghai" {...field('timeZone')} />
            </label>
          </div>
          {preview.state === 'error' && <p className="field-hint schedule-preview-error">{preview.message}</p>}
          {preview.state === 'ok' && (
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
                <p className="field-hint">这个时间表达式之后不会再运行</p>
              )}
            </div>
          )}
        </>
      ) : (
        <fieldset>
          <legend>限定发送者</legend>
          {senderOptions.length === 0 ? (
            <p className="field-hint">这个群里还没有见过其他机器人，先不限定</p>
          ) : (
            <>
              {senderOptions.map((bot) => (
                <label key={bot.id} className="checkbox">
                  <input
                    type="checkbox"
                    checked={pickedSenders.includes(bot.id)}
                    onChange={() => toggleSender(bot.id)}
                  />
                  <span>{bot.name || bot.id}</span>
                </label>
              ))}
              {pickedSenders.length === 0 && <p className="field-hint">不选时，群里任何其他机器人发消息都会触发</p>}
            </>
          )}
        </fieldset>
      )}

      <label>
        任务文字
        <textarea required rows={5} placeholder="写清楚到点或收到消息后需要 Agent 做什么" {...field('task')} />
      </label>
    </FormDialog>
  );
}
