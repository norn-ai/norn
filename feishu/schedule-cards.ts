import { card, plain, by } from './request-cards.ts';
import type { ButtonValue } from './request-cards.ts';
import type { Mode, TriggerKind } from '../schedules/contracts.ts';
// Feishu cards (JSON 2.0) that ask a person to confirm a schedule that the agent of a topic submitted, or a change to one (see
// AgentSchedules), and what they show once clicked or expired, without buttons. A card shows a view of the schedule: {kind add|update,
// scheduleId (the short id, once there is one), phrase, cron, timeZone, next (wall times of the next runs, when they are shown), task,
// taskChanged, mode, here (whether mode into goes into this topic), topicTitle, binding (what it says of the binding), before (for a
// changed time, the time it had: {phrase, cron, timeZone})}. The task is the agent's text, shown as plain text, never as markdown.
type Time = { phrase: string; cron: string; timeZone: string };
export type View = {
  kind: 'add' | 'update';
  scheduleId?: string;
  trigger?: TriggerKind;
  phrase: string;
  cron?: string;
  timeZone?: string;
  next?: string[];
  task: string;
  taskChanged: boolean;
  mode: Mode;
  here: boolean;
  topicTitle?: string | null;
  binding: string;
  before?: Time;
};
// How a card ends (see settledCard): confirmed or cancelled by the person openId, expired, or failed for reason.
export type Outcome = { result: 'confirmed' | 'cancelled' | 'expired' | 'failed'; openId?: string; reason?: string };
type Result = 'pending' | Outcome['result'];
const headings: Record<View['kind'], Record<Result, string>> = {
  add: {
    pending: '确认定时任务',
    confirmed: '定时任务已生效',
    cancelled: '定时任务已取消',
    expired: '定时任务的确认已过期',
    failed: '定时任务没有生效',
  },
  update: {
    pending: '确认修改定时任务',
    confirmed: '定时任务已修改',
    cancelled: '修改已取消',
    expired: '修改的确认已过期',
    failed: '修改没有生效',
  },
};
const templates: Record<Result, string> = {
  pending: 'blue',
  confirmed: 'green',
  cancelled: 'grey',
  expired: 'grey',
  failed: 'red',
};
const heading = (v: View, result: Result) => headings[v.kind][result] + (v.scheduleId ? ' · ' + v.scheduleId : '');
const time = (x: Time) => `${x.phrase}（${x.timeZone}，cron：${x.cron}）`;
function mode(v: View) {
  if (v.mode === 'run')
    return '独立运行。每次运行由新的 Agent 在后台执行，不开飞书话题；有需要通知的内容时以机器人发消息，最终回复记为运行结论';
  return v.here
    ? '发进这个话题。每次运行把任务发给这个话题里的 Agent'
    : `发进话题「${v.topicTitle ?? '已删除的话题'}」。每次运行把任务发给那个话题里的 Agent`;
}
// What every card says of schedule v: when, in words with the expression and the time zone, and the time it had; the next runs, when
// given; the task; the mode; and the binding.
const about = (v: View) => [
  v.trigger === 'message'
    ? plain(`触发方式：收到消息时（${v.phrase}）`)
    : plain(
        '时间：' +
          time({ phrase: v.phrase, cron: v.cron!, timeZone: v.timeZone! }) +
          (v.before ? '\n原来的时间：' + time(v.before) : ''),
      ),
  ...(v.next
    ? [plain(v.next.length ? `接下来 ${v.next.length} 次运行：\n${v.next.join('\n')}` : '之后不会再运行')]
    : []),
  plain(`任务${v.taskChanged ? '（已修改）' : ''}：\n${v.task}`),
  plain('模式：' + mode(v)),
  plain('会话绑定：' + v.binding),
];
const button = (content: string, type: string, value: ButtonValue) => ({
  tag: 'column',
  width: 'auto',
  elements: [{ tag: 'button', text: { tag: 'plain_text', content }, type, behaviors: [{ type: 'callback', value }] }],
});
// The card that asks to confirm schedule v of proposal id, valid until expires (a wall time). Its buttons carry the proposal's id, which
// is new for every card: the channel drops a click that repeats the card, person and button value of an earlier one.
export function pendingCard(v: View, id: string, expires: string) {
  return card(heading(v, 'pending'), templates.pending, [
    plain(
      v.kind === 'add'
        ? '这个话题里的 Agent 提交了一个定时任务，核对无误后点「确认」才会生效。'
        : `这个话题里的 Agent 提交了对定时任务 ${v.scheduleId} 的修改，核对无误后点「确认」才会生效。`,
    ),
    ...about(v),
    plain(`到 ${expires} 前有效，过期没有确认就不会生效`),
    {
      tag: 'column_set',
      horizontal_spacing: '8px',
      columns: [
        button('确认', 'primary', { schedule: 'confirm', proposal: id }),
        button('取消', 'default', { schedule: 'cancel', proposal: id }),
      ],
    },
  ]);
}
// The card once settled: result confirmed or cancelled by the person openId, expired, or failed for reason.
export function settledCard(v: View, { result, openId, reason }: Outcome) {
  // A click that confirmed or cancelled has the person who clicked.
  const end = {
    confirmed: () => by('已确认', openId!),
    cancelled: () => by('已取消', openId!),
    expired: () => plain('过期前没有确认，没有生效'),
    failed: () => plain('没有生效：' + reason),
  }[result]();
  return card(heading(v, result), templates[result], [...about(v), end]);
}
