import { publicText } from '../store/core.ts';
import { outgoingText } from '../feishu/outbound-cards.ts';
import type { ChannelOperations } from '../capabilities/owner-channel.ts';
import type { Machine } from '../capabilities/contracts.ts';
import type { Outbox, Route } from './outbox.ts';
import type { Outgoing, Way } from './owner-sink.ts';
import { explained } from './send-words.ts';

// Sending a draft through the owner channel, on the machine whose client loaded one (see machines/owner-channel.ts), and the words for what
// goes wrong with the channel, also as it reads (see Messages).

// What is wrong when no machine offers the owner channel.
export const noChannel = '没有在线的机器提供所有者通道';
const noAnswer = '所有者通道没有响应';
// An explanation that says only that the channel did not answer, with or without the name of the channel (see owner-channel.ts).
const onlyNoAnswer = /^(所有者通道|[a-z][a-z0-9-]* ?)?没有响应$/;
// A short, safe error explanation for an unexpected failure or a card-update log. A refusal of the owner channel keeps its full public explanation below.
export const brief = (e: Error | undefined) => publicText(e?.message).split('\n')[0].slice(0, 200);
// The reason a send or a read failed, shared by owner-channel calls and the sink. Unknown errors retain only their short public explanation.
export function failure(owner: Machine | null, e: any) {
  if (!owner) return noChannel;
  if (e?.code === 'client_offline') return `${owner.name} 的 Bridge 客户端不在线`;
  if (e?.code === 'disconnected') return `${owner.name} 的 Bridge 客户端在回答之前断开了`;
  if (e?.code === 'channel_unconfigured') return `${owner.name} 的 Bridge 客户端没有配置所有者通道`;
  if (e?.timedOut) return noAnswer;
  if (e?.code === 'channel_unreachable') {
    const why = explained(e.message);
    return !why || onlyNoAnswer.test(why) ? noAnswer : `所有者通道出错：${why}`;
  }
  if (e?.code === 'channel_refused') return '所有者通道拒绝了这次发送：' + explained(e.message);
  return brief(e) || '未知错误';
}
// Whether what an owner-channel call that failed with e was to send may have gone out all the same: the call went to the channel, and no
// answer came back, or the channel could not tell.
const mayHaveGoneOut = (e: any) =>
  e?.timedOut === true || e?.code === 'channel_unreachable' || e?.code === 'disconnected';
// How long an image or a file may take to reach Feishu through the owner channel, and how long it may take to open the docs of a message, in ms.
const uploadMs = 120000;
export const docsMs = 60000;
// The type of an image by its first bytes, for the kinds that Feishu shows as pictures; undefined for anything else.
export function imageType(b: Buffer) {
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (/^GIF8[79]a/.test(b.subarray(0, 6).toString('latin1'))) return 'image/gif';
  if (b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP')
    return 'image/webp';
  if (b.subarray(0, 2).toString('latin1') === 'BM') return 'image/bmp';
}

// owner() is the machine whose client has the owner channel, null when no machine offers one, and it throws when several do.
export type ChannelDeps = { owner: () => Machine | null; channelOps: ChannelOperations };

// The text goes as a reply when the address has replyTo (inside the thread of the message it replies to when the address has thread), else to
// the chat, and its attachments where the text went. The delivery's key is the channel's client id of the text, which it sends at most once,
// and an attachment's id that of the attachment; the channel sends a file again on every request.
export function channelWay(
  { owner, channelOps, outbox }: ChannelDeps & { outbox: Outbox },
  { reason }: Extract<Route, { by: 'channel' }>,
  { key, to, body }: Outgoing,
): Way {
  let machine: Machine | null = null;
  return {
    takesPrefix: true,
    forgets: false,
    async ready() {
      machine = owner();
      if (!machine) throw Error(noChannel);
    },
    failure: (e) => failure(machine, e),
    unsure: mayHaveGoneOut,
    text(prefixed) {
      const params = { clientId: key, text: outgoingText(body.text, prefixed), mentions: body.mentions };
      return to.replyTo
        ? channelOps.ownerReply(machine!, { messageId: to.replyTo, ...params, ...(to.thread && { thread: true }) })
        : channelOps.ownerSend(machine!, { chatId: to.chatId, ...params });
    },
    async attachment(a, { threadRoot }) {
      const bytes = outbox.read(a.id);
      const params = {
        chatId: to.chatId,
        ...(to.replyTo && { replyTo: to.replyTo }),
        clientId: a.id,
        name: a.name,
        data: bytes.toString('base64'),
      };
      const timing = { timeoutMs: uploadMs };
      if (a.kind === 'image') {
        const image = { ...params, mimeType: imageType(bytes) ?? '', ...(to.thread && { thread: true }) };
        return (await channelOps.ownerImage(machine!, image, timing)).messageId;
      }
      if (to.thread && !threadRoot) throw Error('所有者通道没有说回复发进了哪个话题');
      const file = { ...params, ...(to.thread && { threadRoot }) };
      return (await channelOps.ownerFile(machine!, file, timing)).messageId;
    },
    // That the docs could not be opened does not undo the send, and the receipt says so.
    async openDocs({ messageId }, role) {
      try {
        return await channelOps.ownerDocAccess(machine!, { messageId, role }, { timeoutMs: docsMs });
      } catch (e) {
        return { docs: [], docsError: failure(machine, e) };
      }
    },
    receipt: (text, attachments) => ({
      ...text,
      ...(attachments && { attachments }),
      ...(reason && { notOfficial: reason }),
    }),
  };
}
