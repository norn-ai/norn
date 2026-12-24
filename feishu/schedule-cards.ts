import { card, plain, grey, decidedBy, clip } from './request-cards.ts';
import { summaryOf } from './message-cards.ts';
import { hideAddressesInPlainText } from './card-text.ts';
import type { ButtonValue, Decider } from './request-cards.ts';
import type { Mode, TriggerKind } from '../schedules/contracts.ts';
// Feishu cards (JSON 2.0) about schedules: the card that asks a person to confirm a schedule that the agent of a topic submitted, or a change
// to one (see AgentSchedules), and what it shows once clicked or expired, without buttons; the card of a run that goes into a topic; and the
// card that tells the owners that a run failed (see Schedules).
//
// Every card says what happened in its header, in the colour of the outcome. The subtitle of a confirmation card and of a failure card
// names the schedule and says when it runs. The card of a run has no subtitle: its title is the same for every schedule, and its name, run
// number and time stand as fields.
// A card calls a schedule by its name (see names.ts) and never by its id, which means nothing to a person; a confirmation card keeps the
// short id in its grey notes, for the agents and the console that take it. The facts that a person checks stand as small labelled fields,
// two to a row; the details that only some readers need, such as the cron expression, the time zone and what a mode means, follow as grey
// notes, so that the card does not read as one block of text. The task is the agent's text: it is shown as plain text, never as markdown, in
// a panel that is open when the task is short and folded when it is long, so that a long task does not push the facts and the buttons out
// of view.
//
// A confirmation card shows a view of the schedule: {kind add|update, name (as people read it, after the change), formerName (for a
// change, the name the schedule had), scheduleId (the short id, once there is one), trigger, phrase, cron, timeZone, next (wall times of the
// next runs, when they are shown), task, taskChanged, mode, here (whether mode into goes into this topic), topicTitle, binding (what it says
// of the binding), before (for a changed time, the time it had: {phrase, cron, timeZone})}. A schedule triggered by external events has
// no time but a cooldown in minutes, with the cooldown it had for a changed one, the path of its event id, and resident when it goes into
// the resident agent; its mode says what happens to an event that no task holds a link of. Its cards call it an 自动化任务, since it runs
// at no time, and never show its secret, which only the agent that submitted it is given (see ScheduleEvents).
type Time = { phrase: string; cron: string; timeZone: string };
export type View = {
  kind: 'add' | 'update';
  name: string;
  formerName?: string;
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
  cooldown?: number;
  formerCooldown?: number;
  idField?: string;
  resident?: boolean;
};
// How a card ends (see settledCard): confirmed or cancelled by who, expired, or failed for reason.
export type Outcome =
  { result: 'confirmed' | 'cancelled'; who: Decider } | { result: 'expired' } | { result: 'failed'; reason: string };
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
// The tag beside a field or the task where a change makes the schedule differ from what it was.
const changedTag = "<text_tag color='orange'>已修改</text_tag>";
// A task of at most this many lines and characters shows open; a longer one is folded.
const openTask = { lines: 4, length: 200 };
// How much of the task the card of a run shows. The run gives the agent the whole task, and its card only marks the run in the thread, so
// the task is cut to a length that fits a card whatever characters it holds: a schedule made through the interface had no confirmation card
// to measure it, and its task may be as long as any prompt.
const runTaskShown = 1000;
// How long the one line of the task on a failure card is: enough to recognise the task in a direct chat that lists the failures of every
// schedule of the app.
const taskLineLength = 40;

// When a schedule of trigger kind runs, in words: its time, the messages that it waits for, or external events.
const triggerWords = (trigger: TriggerKind | undefined, phrase: string) =>
  trigger === 'message' ? `收到消息时（${phrase}）` : trigger === 'event' ? '收到外部事件时' : phrase;
// What a card calls a schedule: one that runs at no time, as one triggered by external events, is an 自动化任务.
const kindWord = (v: Pick<View, 'trigger'>) => (v.trigger === 'event' ? '自动化任务' : '定时任务');
// A cooldown in minutes in words, on a card. An event schedule always has one (see Schedules.checkEvent).
const cooldownWords = (minutes: number | undefined) => (minutes === 0 ? '不冷却，每个事件单独交' : `${minutes} 分钟`);

// A card whose header says what happened (title), in its colour (template), and, when subtitle is given, which schedule. summary, when
// given, is what the chat list and notifications show instead of the title.
function headed(header: { title: string; subtitle?: string; template: string; summary?: string }, elements: object[]) {
  const base = card(header.title, header.template, elements);
  return {
    ...base,
    config: { ...base.config, ...(header.summary && { summary: summaryOf(header.summary) }) },
    header: {
      ...base.header,
      ...(header.subtitle && {
        subtitle: { tag: 'plain_text', content: hideAddressesInPlainText(header.subtitle) },
      }),
    },
  };
}

// A fact on a card: its label, its value, whether a change made it differ from what the schedule had, and a line under the value, such as
// what it was before.
type Field = { label: string; value: string; changed?: boolean; under?: string };
// A label is Bridge's own words, so it can be markdown, which carries its grey and the tag of a change. The value may come from a person
// or the agent, so it is plain text.
function fieldColumn(field: Field) {
  const label = `<font color='grey'>${field.label}</font>` + (field.changed ? ' ' + changedTag : '');
  return {
    tag: 'column',
    width: 'weighted',
    weight: 1,
    vertical_spacing: '4px',
    elements: [
      { tag: 'markdown', content: label, text_size: 'notation' },
      plain(field.value),
      ...(field.under ? [grey(field.under)] : []),
    ],
  };
}
// Fields two to a row, in their order. A field left over at the end has its row to itself and keeps its left edge with the fields above.
function fieldRows(fields: Field[]) {
  const rows: object[] = [];
  for (let i = 0; i < fields.length; i += 2)
    rows.push({ tag: 'column_set', horizontal_spacing: '16px', columns: fields.slice(i, i + 2).map(fieldColumn) });
  return rows;
}

const isShort = (task: string) => task.split('\n').length <= openTask.lines && [...task].length <= openTask.length;
// The task in a panel that a click opens or folds; changed marks a task that a change replaced.
function taskPanel(task: string, { open, changed = false }: { open: boolean; changed?: boolean }) {
  return {
    tag: 'collapsible_panel',
    expanded: open,
    header: {
      title: { tag: 'markdown', content: '**任务**' + (changed ? ' ' + changedTag : '') },
      icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', size: '16px 16px' },
      icon_position: 'right',
      icon_expanded_angle: -180,
    },
    border: { color: 'grey', corner_radius: '5px' },
    padding: '8px',
    elements: [plain(task)],
  };
}

function modeLabel(v: View) {
  if (v.trigger === 'event') return '对不上时：' + eventModeLabel(v);
  if (v.mode === 'run') return '独立运行';
  return v.here ? '发进这个话题' : `发进话题「${v.topicTitle ?? '已删除的话题'}」`;
}
// What an event schedule does with an event that no task holds a link of.
function eventModeLabel(v: View) {
  if (v.mode === 'run') return '独立运行';
  if (v.mode === 'none') return '不另外处理';
  if (v.resident) return '交给常驻 Agent';
  return v.here ? '发进这个话题' : `发进话题「${v.topicTitle ?? '已删除的话题'}」`;
}
function modeMeaning(v: View) {
  if (v.trigger === 'event') return eventMeaning(v);
  if (v.mode === 'run')
    return '每次运行由新的 Agent 在后台执行，不开飞书话题；有需要通知的内容时以机器人发消息，最终回复记为运行结论。';
  return v.here ? '每次运行把任务发给这个话题里的 Agent。' : '每次运行把任务发给那个话题里的 Agent。';
}
function eventMeaning(v: View) {
  const fallback =
    v.mode === 'run'
      ? '由新的 Agent 在后台独立运行，任务文字后面附上事件'
      : v.mode === 'none'
        ? '只在最近的事件里记下'
        : v.resident
          ? '把事件交给常驻 Agent'
          : v.here
            ? '把事件发给这个话题里的 Agent'
            : '把事件发给那个话题里的 Agent';
  return `事件里的链接对上某个任务挂着的链接时，事件交给那个任务的 Agent；对不上时${fallback}。`;
}
// Whether a change gives schedule v another name, as people read it: also when a schedule without a name gets another task, whose first
// line it is called by.
const renamed = (v: View) => v.formerName != null && v.formerName !== v.name;
// The facts of schedule v: which it is, by its name, with the name it had for a changed name, and its binding; when it runs, with the time
// it had for a changed time; its next run, when the card lists the runs; and its mode.
function facts(v: View): Field[] {
  const name: Field = {
    label: '名称',
    value: v.name,
    ...(renamed(v) && { changed: true, under: '原来：' + v.formerName }),
  };
  const when: Field =
    v.trigger === 'message' || v.trigger === 'event'
      ? { label: '触发', value: triggerWords(v.trigger, v.phrase) }
      : { label: '时间', value: v.phrase, ...(v.before && { changed: true, under: '原来：' + v.before.phrase }) };
  const cooldown: Field[] =
    v.trigger === 'event'
      ? [
          {
            label: '冷却',
            value: cooldownWords(v.cooldown),
            ...(v.formerCooldown != null &&
              v.formerCooldown !== v.cooldown && { changed: true, under: '原来：' + cooldownWords(v.formerCooldown) }),
          },
        ]
      : [];
  return [
    name,
    { label: '聊天', value: v.binding },
    when,
    ...cooldown,
    ...(v.next ? [{ label: '下次运行', value: v.next[0] ?? '不会再运行' }] : []),
    { label: '模式', value: modeLabel(v) },
  ];
}
// Where the time of schedule v comes from, or the id of its events: the time zone and the expression of the time and of the time it had.
function sourceNotes(v: View): string[] {
  if (v.trigger === 'event') return [v.idField ? `事件 ID：取 JSON 里的 ${v.idField}` : '事件 ID：请求体的 SHA-256'];
  if (v.trigger === 'message') return [];
  return [
    `时区 ${v.timeZone}，cron：${v.cron}`,
    ...(v.before ? [`原来：时区 ${v.before.timeZone}，cron：${v.before.cron}`] : []),
  ];
}
// What the mode of schedule v means, and what its confirmation brings about besides.
function meaningNotes(v: View): string[] {
  // The secret goes to the agent once the schedule is added, never onto a card, which the people of the chat may read.
  const secret = '确认之后，Bridge 把接收地址和密钥交给这个话题里的 Agent，只给这一次；卡片上不显示密钥。';
  return [modeMeaning(v), ...(v.trigger === 'event' && v.kind === 'add' ? [secret] : [])];
}
// What a person reads only to make sure: its notes, the runs after the next one, and the short id of a schedule that exists, which an agent
// or the console may ask for.
function details(v: View) {
  const lines = [
    ...sourceNotes(v),
    ...(v.next && v.next.length > 1 ? ['之后：' + v.next.slice(1).join('、')] : []),
    ...meaningNotes(v),
    ...(v.scheduleId ? ['ID：' + v.scheduleId] : []),
  ];
  return grey(lines.join('\n'));
}
// What the card that asks to confirm schedule v tells of it, in the same words, for the web page on which the owner can confirm it too (see
// AgentSchedules.waitingProposals), which has its task, its chat and its next runs from elsewhere: its name, when it runs, how, its
// cooldown when it has one, the notes that a person reads to make sure, and for a change what the schedule is before it.
export type Facts = {
  name: string;
  schedule: string;
  mode: string;
  cooldown?: string;
  notes: string[];
  current?: { id: string; name: string; schedule: string; cooldown?: string };
};
export function factsOf(v: View): Facts {
  const cooldown = (minutes: number | undefined) =>
    v.trigger === 'event' ? { cooldown: cooldownWords(minutes) } : undefined;
  return {
    name: v.name,
    schedule: triggerWords(v.trigger, v.phrase),
    mode: modeLabel(v),
    ...cooldown(v.cooldown),
    notes: [...sourceNotes(v), ...meaningNotes(v)],
    ...(v.scheduleId && {
      current: {
        id: v.scheduleId,
        name: v.formerName ?? v.name,
        schedule: triggerWords(v.trigger, v.before?.phrase ?? v.phrase),
        ...cooldown(v.formerCooldown ?? v.cooldown),
      },
    }),
  };
}
// What every confirmation card says of schedule v, whatever its outcome. A schedule of mode none has no task to show.
const about = (v: View) => [
  ...fieldRows(facts(v)),
  ...(v.task ? [taskPanel(v.task, { open: isShort(v.task), changed: v.taskChanged })] : []),
  details(v),
];
const header = (v: View, result: Result) => ({
  title: headings[v.kind][result].replace('定时任务', kindWord(v)),
  subtitle: `${v.name} · ${triggerWords(v.trigger, v.phrase)}`,
  template: templates[result],
});

const button = (content: string, type: string, value: ButtonValue) => ({
  tag: 'column',
  width: 'auto',
  elements: [{ tag: 'button', text: { tag: 'plain_text', content }, type, behaviors: [{ type: 'callback', value }] }],
});
// The card that asks to confirm schedule v of proposal id, valid until expires (a wall time). Its buttons carry the proposal's id, which
// is new for every card: the channel drops a click that repeats the card, person and button value of an earlier one.
export function pendingCard(v: View, id: string, expires: string) {
  return headed(header(v, 'pending'), [
    plain(
      v.kind === 'add'
        ? `这个话题里的 Agent 提交了一个${v.trigger === 'event' ? '收到外部事件时触发的自动化任务' : '定时任务'}，核对无误后点「确认」才会生效。`
        : `这个话题里的 Agent 提交了对${kindWord(v)}「${v.formerName ?? v.name}」的修改，核对无误后点「确认」才会生效。`,
    ),
    ...about(v),
    grey(`到 ${expires} 前有效，过期没有确认就不会生效`),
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
// The card once settled as outcome.
export function settledCard(v: View, outcome: Outcome) {
  return headed(header(v, outcome.result), [...about(v), endLine(outcome)]);
}
// The line of a settled card that says how it ended.
function endLine(outcome: Outcome) {
  switch (outcome.result) {
    case 'confirmed':
      return decidedBy('确认', outcome.who);
    case 'cancelled':
      return decidedBy('取消', outcome.who);
    case 'expired':
      return plain('过期前没有确认，没有生效');
    case 'failed':
      return plain('没有生效：' + outcome.reason);
  }
}

// A run of a schedule that goes into a topic: the schedule's name, the run's number, the schedule's time in words, the wall time that the
// run was due, and the task.
export type RunView = { name: string; n: number; phrase: string; time: string; task: string };
// The card of run r in the thread of its topic, under which the agent's reply to the task follows. Every run card has the same title, so
// its summary names the schedule, for the chat list and notifications. The topic's people saw the task when the schedule was confirmed, so
// it stays folded. The card is not drawn again later.
export function runCard(r: RunView) {
  const title = '定时任务执行';
  return headed({ title, template: 'wathet', summary: `${title}：${r.name}` }, [
    ...fieldRows([
      { label: '名称', value: r.name },
      { label: '执行次数', value: `第 ${r.n} 次` },
      { label: '时间', value: r.time },
      { label: '周期', value: r.phrase },
    ]),
    taskPanel(clip(r.task, runTaskShown), { open: false }),
  ]);
}

// A failed run: the schedule's name, how it is triggered and when in words, its task, the chat of its binding, the run's number when it
// started, the wall time that it was due, and why it failed.
export type Failure = {
  name: string;
  trigger: TriggerKind;
  phrase: string;
  task: string;
  chat: string;
  n?: number;
  time: string;
  reason: string;
};
// The first line of a task, cut to taskLineLength; an ellipsis marks that more of the task follows.
function taskLine(task: string) {
  const [first, ...rest] = task.trim().split('\n');
  const line = first.trim();
  if ([...line].length > taskLineLength) return clip(line, taskLineLength);
  return rest.length ? line + '…' : line;
}
// The card that tells the owners in their direct chats that run f failed: the reason first, since it is what the owner acts on, then which
// task, chat and run, and when.
export function failureCard(f: Failure) {
  const kind = f.trigger === 'cron' ? '定时任务' : '自动化任务';
  return headed(
    {
      title: kind + '运行失败',
      subtitle: `${f.name} · ${triggerWords(f.trigger, f.phrase)}`,
      template: 'red',
      summary: `${f.name} 运行失败：${f.reason}`,
    },
    failureRows(f),
  );
}
// What an event schedule did not hand over (see ScheduleEvents.fallbackAnswered): its name, task and chat, when, and why.
export type Undelivered = Pick<Failure, 'name' | 'task' | 'chat' | 'time' | 'reason'>;
// The card that tells the owners in their direct chats that events of event schedule f were not handed over, which is no failed run: no
// run took place. Laid out like the card of a failed run.
export function undeliveredCard(f: Undelivered) {
  return headed(
    {
      title: '外部事件没有交出去',
      subtitle: `${f.name} · ${triggerWords('event', '')}`,
      template: 'red',
      summary: `${f.name} 的外部事件没有交出去：${f.reason}`,
    },
    failureRows(f),
  );
}
// The rows of a card about a failure: the reason first, then the task, the chat, the run when there was one, and the time.
function failureRows(f: Undelivered & { n?: number }) {
  return [
    ...fieldRows([{ label: '原因', value: f.reason }]),
    ...fieldRows([
      { label: '任务', value: taskLine(f.task) },
      { label: '聊天', value: f.chat },
      ...(f.n != null ? [{ label: '运行', value: `第 ${f.n} 次` }] : []),
      { label: '时间', value: f.time },
    ]),
  ];
}
