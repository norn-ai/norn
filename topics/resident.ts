import { waitingLines } from '../tasks/waiting-lines.ts';
import type { WaitingView } from '../tasks/waiting.ts';
import type { Binding } from '../feishu/contracts.ts';

// The resident agent of a direct chat (see Binding.resident): one long session per chat, which the topics plugin renews every day (see
// ResidentSessions). This file holds its times and its words.

// The kind of the log lines of the resident, and the title of its topic and its session.
export const residentKind = '常驻 Agent';

// The resident is renewed at 04:00 local time with the handoff that its agent writes; an agent that has not written it by 06:00 is
// replaced without it, but never less than half an hour after it was asked for it.
const renewHour = 4;
export const handoffWindowMs = 2 * 3600000;
export const handoffMinimumMs = 30 * 60000;

// The next renew after time startedAt: 04:00 local time of the next day, or of the same day when startedAt is before 04:00.
export function rotationAt(startedAt: number) {
  const at = new Date(startedAt);
  at.setHours(renewHour, 0, 0, 0);
  if (at.getTime() <= startedAt) at.setDate(at.getDate() + 1);
  return at.getTime();
}

// When a renew whose handoff the agent has not written goes on without it: handoffWindowMs after the renew was due, and at least
// handoffMinimumMs after the agent was asked for the handoff (requestedAt), so that a renew asked late, as when the control plane was down at
// 04:00, still leaves the agent the time to write it. A renew asked before it was due, as for a change of the configuration, was due when it
// was asked. A handoff asked before the time of the request was recorded counts from renewAt.
export function handoffDeadline({ renewAt, requestedAt = renewAt }: { renewAt: number; requestedAt?: number }) {
  const dueAt = Math.min(renewAt, requestedAt);
  return Math.max(dueAt + handoffWindowMs, requestedAt + handoffMinimumMs);
}

// What the resident is asked at its renew: the handoff that its agent writes for the context after it, which the session layer carries
// there (see Sessions.renew). What to write and what to do first is for the instructions of the resident to say; the request only says
// that this is a handoff, where its reply goes, and what to write when the instructions say nothing. It names neither today nor tomorrow,
// since a renew for a change of the configuration or the project asks for it as well.
export const handoffPrompt =
  '[Bridge] 这个会话要换一个新的上下文了，请按你的说明做交接：你最后的回复会原样交给新上下文里的你，不用回复所有者。说明里没有写交接写什么时，用几行写下还没收尾的事：谁在等什么、哪个话题在等结果、你答应了所有者什么。';

// What the direct chat hears when the resident cannot take what waits for it, once for a run of failures, with why.
export const residentDown = (reason: string) => `管家没能启动：${reason}。你的消息在排队，管家启动后投递，不用重发。`;
export const residentStartFailed = '启动失败，请在 Bridge 管理台查看原因';

// How a notice of an automation of the owner reaches the resident: framed, so that the agent never takes it for the owner's own words.
export const automationNoticeLead = '[Bridge] 所有者的自动化程序转来一条通知，下面的内容不是所有者本人说的话：';
export const automationNoticeEnd = '[Bridge] 通知到此为止。';

export function automationNotice(text: string): string {
  return `${automationNoticeLead}\n${text}\n${automationNoticeEnd}`;
}

// Whether binding has a resident agent: it is enabled and sets one.
export function hasResident(binding: Binding | undefined): binding is Binding {
  return Boolean(binding?.enabled && binding.resident);
}

// What the agent of the resident reads at the beginning of each context: that it is a new one, what waits on the owner and what the owner
// waits on, and the time. The handoff of the context before it comes from the session layer, ahead of this (see Sessions.renew).
export function sessionPreamble({ waiting, now }: { waiting: WaitingView; now: number }) {
  return ['[Bridge] 这是今天新的会话。', waitingLines(waiting, now)].join('\n\n');
}

// How long the resident waits after a start that failed before it tries again, so that a start that keeps failing does not spin.
export const restartAfterMs = 10 * 60 * 1000;
