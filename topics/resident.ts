import type { ChatTopic } from './opened-topics.ts';
import type { Binding, InboxItem, InboxNotice, ResidentInbox } from '../store/state.ts';
// The resident agent of a direct chat (see Binding.resident): one agent that takes the owner's messages there, which Topics runs as a topic
// a day (see ResidentSessions.handle). This file holds what does not need the topics: when a day ends, the words that Bridge gives the agent, and
// what the inbox of the chat takes and gives (see ResidentInbox in state.ts).

// Log lines of this kind follow the sessions of the resident agent of a direct chat, never what was said in them.
export const residentKind = '常驻 Agent';

// The hour of the control plane's local time at which the session of a day ends, and the hour by which it ends without a handoff when its
// agent never became free to write one.
const rotationHour = 4;
const handoffDeadlineHour = 6;

// The time at which a session that began at startedAt ends: the first 04:00 after it began, in the local time of the control plane.
export function rotationAt(startedAt: number) {
  const at = new Date(startedAt);
  at.setHours(rotationHour, 0, 0, 0);
  if (at.getTime() <= startedAt) at.setDate(at.getDate() + 1);
  return at.getTime();
}

// The time by which a session that began at startedAt ends even without a handoff: 06:00 of the day on which it ends.
export function handoffDeadline(startedAt: number) {
  const at = new Date(rotationAt(startedAt));
  at.setHours(handoffDeadlineHour, 0, 0, 0);
  return at.getTime();
}

// The title of a session that began at startedAt, which names its day: 常驻 Agent · 2026-12-07.
export function residentTitle(startedAt: number) {
  const at = new Date(startedAt);
  const month = String(at.getMonth() + 1).padStart(2, '0');
  const day = String(at.getDate()).padStart(2, '0');
  return `常驻 Agent · ${at.getFullYear()}-${month}-${day}`;
}

// What Bridge asks the session of a day for once the day has ended. Its reply goes to the next session, not to the owner.
export const handoffPrompt =
  '[Bridge] 今天的会话要结束了。用几行写下：还没收尾的事（谁在等什么、哪个话题在等结果、你答应了所有者什么）；今天所有者纠正过你什么，哪些已经记进 butler notes 或知识库，哪些还没记。这段话会原样交给明天的你，不用回复所有者。';

// What the direct chat is told when the resident cannot take what waits in its inbox, with reason: the inbox keeps it and gives it on its
// own once the resident runs, and a message sent again would reach it twice. The reason when the machine of the resident is offline.
export const residentDown = (reason: string) =>
  `管家暂时起不来：${reason}。你的消息先留着，它起来后会自动交给它，不用重发。`;
export const residentOffline = '它所在的机器不在线';

// The handoff of the session of yesterday, for a session that began while it was being written and so did not get it in its first prompt.
export const lateHandoff = (handoff: string) => `[Bridge] 昨天的交接：\n${handoff}`;

// The fixed lead and closing lines wrapped around a notice that a trusted automation program leaves for the resident agent.
// They mark both where the notice starts and where it ends so its trailing lines cannot be mistaken for an owner reply.
export const automationNoticeLead = '[Bridge] 所有者的自动化程序转来一条通知，下面的内容不是所有者本人说的话：';
export const automationNoticeEnd = '[Bridge] 通知到此为止。';

export function automationNotice(text: string): string {
  return `${automationNoticeLead}\n${text}\n${automationNoticeEnd}`;
}

// Whether binding takes items meant for a resident agent: the binding is enabled and its direct chat has a resident configured.
export function hasResident(binding: Binding | undefined): binding is Binding {
  return Boolean(binding?.enabled && binding.resident);
}

// Result of looking up the owner's direct chat among all bindings.
export type OwnerChatLookup =
  { ok: true; binding: Binding } | { ok: false; reason: 'none' | 'multiple'; bindings: Binding[] };

// Finds the owner's direct chat: the single enabled binding whose chatType is p2p.
// The platform does not tell Bridge whose direct chat a binding belongs to, so zero or multiple enabled p2p bindings cannot be resolved.
export function findOwnerChat(bindings: Binding[]): OwnerChatLookup {
  const direct = bindings.filter((binding) => binding.chatType === 'p2p' && binding.enabled);
  if (direct.length === 1) {
    return { ok: true, binding: direct[0] };
  }
  return {
    ok: false,
    reason: direct.length === 0 ? 'none' : 'multiple',
    bindings: direct,
  };
}

// What the first prompt of a session says before the message that started it: that the session is new, the handoff of the session before
// it when that one wrote one, and the topics of the direct chat whose task has not ended, whoever opened them (see Handovers.openInChat),
// with how many more there are than are listed.
export function sessionPreamble({ handoff, chat }: { handoff?: string; chat: { topics: ChatTopic[]; more: number } }) {
  const parts = ['[Bridge] 这是今天新的会话。'];
  if (handoff) parts.push(`昨天的交接：\n${handoff}`);
  if (chat.topics.length) {
    const lines = chat.topics.map(
      (topic) => `- ${topic.title}（话题 ID ${topic.topicId}，${topic.opener}，${topic.status}）`,
    );
    if (chat.more) lines.push(`另外还有 ${chat.more} 个更早活动的话题没有列出。`);
    parts.push(['这个私聊里还没结束的话题：', ...lines].join('\n'));
  } else {
    parts.push('这个私聊里还没结束的话题：没有。');
  }
  return parts.join('\n\n');
}

// How many items of text may wait in an inbox: past that the oldest of them go, so that a resident that cannot start for long does not
// collect without end. A handoff and the messages of the owner never go.
const maxWaitingNotices = 20;
// How many ids of what an inbox took it keeps to know an item that comes again (see ResidentInbox.seen).
const seenLimit = 200;
// How many characters of text one prompt carries besides an owner message, so that a prompt stays well within the size of an argument that
// a runtime can be called with; what does not fit goes with the next prompt.
const maxPromptNoticeChars = 24000;
// How long an inbox waits after a start of a session failed before it tries again with nothing new in it.
export const restartAfterMs = 10 * 60 * 1000;

const isMessage = (item: InboxItem) => item.kind === 'message';
const isHandoff = (item: InboxItem): item is InboxNotice => item.kind === 'handoff';
// Items that may go when too many wait (see maxWaitingNotices).
const isDroppable = (item: InboxItem) => item.kind === 'notice' || item.kind === 'digest';

// Takes item into inbox, behind what waits: an item whose id waits in the inbox or that the inbox took before is dropped, and a notice about
// an opened topic takes the place of the notices about that topic that still wait, since it tells how the topic stands now (for example that
// its agent exited after it waited in the terminal). What waits is looked at as well as seen because seen keeps only the latest seenLimit
// ids, and an item may wait longer than that many others take to come. Returns whether it took item, and how many of the oldest notices went
// to keep maxWaitingNotices.
export function takeIntoInbox(inbox: ResidentInbox, item: InboxItem) {
  const waiting = inbox.items.some((x) => x.id === item.id);
  if (waiting || inbox.seen.includes(item.id)) return { taken: false, dropped: 0 };
  const opened = item.kind === 'message' ? undefined : item.opened;
  const superseded = (x: InboxItem) => opened != null && x.kind === 'notice' && x.opened === opened;
  let items = [...inbox.items.filter((x) => !superseded(x)), item];
  const droppable = items.filter(isDroppable);
  const dropped = Math.max(0, droppable.length - maxWaitingNotices);
  if (dropped) {
    const oldest = new Set(droppable.slice(0, dropped));
    items = items.filter((x) => !oldest.has(x));
  }
  inbox.items = items;
  inbox.seen = [...inbox.seen, item.id].slice(-seenLimit);
  return { taken: true, dropped };
}

// Whether items has something that begins a session when the resident has none: anything but a handoff, which waits for the next session
// that the owner or a notice begins.
export const wakes = (items: InboxItem[]) => items.some((item) => !isHandoff(item));

// What the next prompt to a session carries of items: from the head, the text items up to and including the first message of the owner, as
// many of them as fit maxPromptNoticeChars and at least one, so that the resident hears of everything in the order it came and an owner
// message ends its prompt like any message of the owner. A session that has not had the opening of its day (preamble) also takes the first
// handoff that waits, wherever it is, which the opening carries (see sessionPreamble).
export function nextBatch(items: InboxItem[], preamble: boolean) {
  const handoff = preamble ? items.find(isHandoff) : undefined;
  const batch: InboxItem[] = [];
  let size = 0;
  for (const item of items) {
    if (item === handoff) continue;
    if (isMessage(item)) {
      batch.push(item);
      break;
    }
    size += (item as InboxNotice).text.length;
    if (batch.length && size > maxPromptNoticeChars) break;
    batch.push(item);
  }
  return { handoff, items: batch };
}

// The ref under which item becomes an input of the task of the session that got it: as a message of the chat, a digest or something that
// another topic gave back, like the same thing given to any topic.
export function inputRef(item: InboxItem) {
  if (item.kind === 'message') return 'feishu:' + item.id;
  if (item.kind === 'digest') return item.id;
  return 'asked:' + item.id;
}
