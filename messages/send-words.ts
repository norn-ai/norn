import { publicText } from '../store/core.ts';
import { wallTime } from '../feishu/outbound-cards.ts';
import { clip } from '../feishu/request-cards.ts';
import { cutShort } from '../tasks/task-core.ts';
import type { Attachment, Body } from '../feishu/outbound-cards.ts';
import type { Delivery } from '../tasks/task-types.ts';
import type { Progress, Unanswered } from './outbox.ts';

// What is said of a draft whose send did not succeed, in one place for its card, the web page, its agent and the log: what of it went out,
// what did not, and what may have, since a send can end without anyone knowing (see Unanswered). Everything comes from the delivery and the
// progress of its send, so that it is the same after a restart.

type Draft = Pick<Delivery, 'key' | 'body' | 'error'>;

const noResult = '之前那次发送没有结果，可能已经发出';
const stopped = '发送时 Bridge 重启了';
// Why the last send ended, by the error of its delivery. A draft that is put back to waiting to be sent again has none when Bridge stops then.
const causeOf = (error: string | null) => (error === null || error === cutShort ? stopped : error);

// What another side says in an error, for the owner and the agent to read among other words: without credentials, of a length that leaves
// room for these, and without the full stop at its end, since they go on after it.
const longest = 500;
export const explained = (message: unknown) => clip(publicText(message), longest).replace(/[\s.。]+$/, '');

// Why a draft that Feishu refused goes through the channel when the owner sends it again, and the longest reason for the channel, for
// measuring a card.
export const refusedBefore = (reason: string) => `上一次发送被拒绝，${reason}`;
export const longestReason = refusedBefore('字'.repeat(longest));

// What a person calls attachment a: 图片 <name> or 文件 <name>.
export const label = (a: Attachment) => `${a.kind === 'image' ? '图片' : '文件'} ${a.name}`;

// The message of draft d that goes out next: its text, under the key of the delivery, or the first of its attachments that did not go out;
// nothing once all of them did.
export function nextMessage(
  d: Pick<Draft, 'key' | 'body'>,
  progress: Progress,
): { id: string; attachment?: Attachment } | undefined {
  if (!progress.text) return { id: d.key };
  const attachment = (d.body as Body).attachments?.find((a) => !Object.hasOwn(progress.attachments, a.id));
  return attachment && { id: attachment.id, attachment };
}

// The send without an answer that leaves open whether draft d, or the part of it that goes out next, went out already; nothing when it
// surely did not.
export function unansweredSend(d: Draft, progress: Progress): Unanswered | undefined {
  const next = nextMessage(d, progress);
  if (!next) return undefined;
  if (progress.unanswered?.id === next.id) return progress.unanswered;
  // A text that the owner changed goes out as another message, which settles nothing about the one before.
  if (!progress.text && (d.body as Body).unansweredBefore) return { id: next.id, later: causeOf(d.error) };
}

export const attachmentsOut = (progress: Progress) => Object.keys(progress.attachments).length;
// What went out when the text and the first n attachments did, and not all.
export const wentOutBefore = (n: number) => `正文${n ? `和前 ${n} 个附件` : ''}已发出`;
// What goes before the reason in the error of a delivery whose attachment a did not go out, after the text and the first n attachments did.
export const notOut = (n: number, a: Attachment) => `${wentOutBefore(n)}，${label(a)} 没有发出去：`;
// The error of a delivery that could not go on for reason, by what of it went out before.
export const notBegun = (progress: Progress, reason: string) =>
  progress.text ? `${wentOutBefore(attachmentsOut(progress))}，其余没有发出去：${reason}` : reason;

// Why the last send of draft d did not succeed, and what sending it again does (hint) when an earlier send may have gone out; nothing for a
// draft that nobody sent yet.
export function failedSend(d: Draft, progress: Progress): { said: string; hint?: string } | undefined {
  if (d.error === null) return undefined;
  const { attachments = [], docAccess } = d.body as Body;
  const next = nextMessage(d, progress);
  if (!next) {
    const cut = `${docAccess ? '开放文档权限' : '记录结果'}时 Bridge 重启了`;
    const how = d.error === cutShort ? cut : `这次没有做完：${d.error}`;
    return { said: `正文${attachments.length ? '和附件' : ''}已发出，${how}` };
  }
  const unanswered = unansweredSend(d, progress);
  // A stop of Bridge before the next message was asked for.
  if (!unanswered) return { said: `发送失败：${d.error === cutShort ? notBegun(progress, stopped) : d.error}` };
  const { attachment } = next;
  const what = attachment ? `${wentOutBefore(attachmentsOut(progress))}，${label(attachment)} ${noResult}` : noResult;
  const { later, reason = causeOf(d.error) } = unanswered;
  return {
    said: later === undefined ? `${what}：${reason}` : `${what}；这次没有发出去：${later}`,
    hint: hintOf(d.body as Body, unanswered, attachment),
  };
}

// How long after the first request Feishu surely still sends one message for a uuid. It says an hour; the rest is for clocks that differ and
// for the way of a click.
const onceMs = 55 * 60000;
// What sending again does after a send that may have gone out: the channel sends a text and an image once under their ids, and a file on
// every request, Feishu's API sends each once within a time (see at of Unanswered), and a changed text has another id.
function hintOf({ unansweredBefore }: Body, { at }: Unanswered, attachment?: Attachment) {
  // The words may be read on a later day, so the time always has its date.
  const until = at !== undefined && wallTime(at + onceMs, 0);
  if (until && attachment) return `${until} 前重发不会重复，之后再发可能会多发一个`;
  if (until && !unansweredBefore)
    return `${until} 前原样重发不会重复，之后再发可能会多发一条；改了正文再发，也可能会多发一条`;
  if (attachment) return attachment.kind === 'image' ? '重发不会重复' : '重发可能会多发一个';
  return unansweredBefore ? '再发可能会多发一条' : '原样重发不会重复；改了正文再发，可能会多发一条';
}

// How draft d ended, which the owner did not send, or not to its end: unsent says so of what surely did not go out, and stoppedSending of
// what may have.
export function endedUnsent(
  d: Draft,
  progress: Progress,
  { unsent, stoppedSending }: { unsent: string; stoppedSending: string },
): string {
  const unanswered = unansweredSend(d, progress);
  if (!progress.text) return unanswered ? `${stoppedSending}，${noResult}` : unsent;
  const { attachments = [], docAccess } = d.body as Body;
  const n = attachmentsOut(progress);
  const sent = `已发出正文${n ? `和 ${n} 个附件` : ''}`;
  const next = nextMessage(d, progress);
  if (!next) return docAccess ? `${sent}，不能确定文档权限有没有开放` : sent;
  if (!unanswered) return `${sent}，其余${unsent}`;
  const rest = attachments.length - n - 1 ? `其余${unsent}` : stoppedSending;
  return `${sent}；${label(next.attachment!)} ${noResult}；${rest}`;
}
