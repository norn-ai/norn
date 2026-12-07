// The resident agent of a direct chat (see Binding.resident): one agent that takes the owner's messages there, which Topics runs as a topic
// a day (see Topics.toResident). This file holds what does not need the topics: when a day ends, and the words that Bridge gives the agent.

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
  '[Bridge] 今天的会话要结束了。用几行写下还没收尾的事：谁在等什么、哪个话题在等结果、你答应了所有者什么。这段话会原样交给明天的你，不用回复所有者。';

// The handoff of the session of yesterday, for a session that began while it was being written and so did not get it in its first prompt.
export const lateHandoff = (handoff: string) => `[Bridge] 昨天的交接：\n${handoff}`;

// A topic that the resident agent opened and whose task has not ended, as the first prompt of a session lists it.
export type OpenedTopic = { title: string; id: string; status: string };

// What the first prompt of a session says before the message that started it: that the session is new, the handoff of the session before
// it when that one wrote one, and the topics that the resident opened and that have not ended.
export function sessionPreamble({ handoff, opened }: { handoff?: string; opened: OpenedTopic[] }) {
  const parts = ['[Bridge] 这是今天新的会话。'];
  if (handoff) parts.push(`昨天的交接：\n${handoff}`);
  if (opened.length) {
    const lines = opened.map((topic) => `- ${topic.title}（话题 ID ${topic.id}，${topic.status}）`);
    parts.push(['你开过、还没结束的话题：', ...lines].join('\n'));
  } else {
    parts.push('你开过、还没结束的话题：没有。');
  }
  return parts.join('\n\n');
}
