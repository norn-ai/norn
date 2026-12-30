import { clip } from '../feishu/request-cards.ts';
import { sinkName } from './messages.ts';
import type { Judgments } from './draft-judgments.ts';
import type { Delivery, DeliveryState, Input, TaskView } from '../tasks/task-types.ts';
import { ownerRef } from '../capabilities/owner-channel.ts';
import type { OwnerMessage } from '../capabilities/owner-channel.ts';
import type { Address, Body, Receipt } from '../feishu/outbound-cards.ts';
export type Limits = { touched: number; touchedChars: number };
// A task's input is a message that the agent brought in as a source (see Messages.attach) when its ref starts with the name of the owner
// channel (see ownerRef).

export type Source = {
  messageId: string;
  chatId: string;
  chatName: string;
  sender: string;
  at: number;
  text: string;
  inThread?: boolean;
};
export type Draft = {
  chatId: string;
  chatName: string;
  replyTo?: string;
  thread?: boolean;
  state: DeliveryState;
  at: number;
  text: string;
  // The ids of the owner channel of what went out, which a draft that went out by Feishu's own API does not have.
  sent?: { messageId: string; threadRoot?: string; attachments?: string[] };
  sentBy?: 'judge' | 'owner';
};
export function sourcesOf(task: TaskView, channel: string | null, limits: Limits): Source[] {
  if (!channel) return [];
  const prefix = ownerRef(channel, '');
  return task.inputs
    .filter((input) => input.ref?.startsWith(prefix))
    .slice(-limits.touched)
    .map((input) => sourceOf(input, limits));
}

function sourceOf(input: Input, limits: Limits): Source {
  const message = input.body as OwnerMessage;
  return {
    messageId: message.messageId,
    chatId: message.chatId,
    chatName: message.chatName,
    sender: message.sender?.name ?? '',
    at: message.at,
    text: clip(message.text ?? '', limits.touchedChars),
    ...(message.inThread && { inThread: true }),
  };
}

// The messages the agent drafted as the owner, sent or not.
export function draftsOf(task: TaskView, limits: Limits, judgments: Pick<Judgments, 'get'>): Draft[] {
  return task.deliveries
    .filter((delivery) => sinkOf(delivery) === sinkName)
    .slice(-limits.touched)
    .map((delivery) => draftOf(delivery, limits, judgments));
}

function draftOf(delivery: Delivery, limits: Limits, judgments: Pick<Judgments, 'get'>): Draft {
  const to = (delivery.target as { to: Address }).to;
  const draft: Draft = {
    chatId: to.chatId,
    chatName: to.chatName,
    ...(to.replyTo && { replyTo: to.replyTo }),
    ...(to.thread && { thread: true }),
    state: delivery.state,
    at: delivery.createdAt,
    text: clip((delivery.body as Body).text ?? '', limits.touchedChars),
  };
  if (delivery.state === 'delivered') {
    const sent = sentOf(delivery.receipt as Receipt);
    if (sent) draft.sent = sent;
    // A draft from before the judgment, and one that the owner confirmed, was sent by the owner.
    draft.sentBy = judgments.get(delivery.id)?.state === 'sent' ? 'judge' : 'owner';
  }
  return draft;
}

// The ids of what went out, in the owner channel: the message, the root of its thread, and the messages of its images.
function sentOf(receipt: Receipt): Draft['sent'] {
  if (receipt.messageId === undefined) return undefined;
  const attachments = receipt.attachments?.filter((id): id is string => Boolean(id)) ?? [];
  return {
    messageId: receipt.messageId,
    ...(receipt.threadRoot && { threadRoot: receipt.threadRoot }),
    ...(attachments.length && { attachments }),
  };
}

function sinkOf(delivery: Delivery) {
  return 'sink' in delivery.target ? delivery.target.sink : undefined;
}
