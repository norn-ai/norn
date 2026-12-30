import type { Call } from '../machines/operations.ts';
import type { Machine } from '../machines/contracts.ts';
import type { ClientApi } from '../machines/link.ts';
export type { Mention, OwnerChat } from '../machines/contracts.ts';
export type { OwnerMessage, Sent, DocGrant } from '../machines/owner-channel.ts';
// The ref of the input of a task that is message messageId of the channel named channel. A ref that is no message of the channel does not
// start with <name>:, so the refs of a channel stay valid while its name stays.
export const ownerRef = (channel: string, messageId: string) => `${channel}:${messageId}`;

export function ownerChannel(call: Call) {
  return {
    ownerReply: (m: Machine, params: ClientApi['ownerReply']['params'], options?: { timeoutMs?: number }) =>
      call(m, 'ownerReply', params, options),
    ownerSend: (m: Machine, params: ClientApi['ownerSend']['params'], options?: { timeoutMs?: number }) =>
      call(m, 'ownerSend', params, options),
    ownerImage: (m: Machine, params: ClientApi['ownerImage']['params'], options?: { timeoutMs?: number }) =>
      call(m, 'ownerImage', params, options),
    ownerFile: (m: Machine, params: ClientApi['ownerFile']['params'], options?: { timeoutMs?: number }) =>
      call(m, 'ownerFile', params, options),
    ownerDocAccess: (m: Machine, params: ClientApi['ownerDocAccess']['params'], options?: { timeoutMs?: number }) =>
      call(m, 'ownerDocAccess', params, options),
    ownerDocAccessAt: (m: Machine, params: ClientApi['ownerDocAccessAt']['params'], options?: { timeoutMs?: number }) =>
      call(m, 'ownerDocAccessAt', params, options),
    ownerMessage: (m: Machine, params: ClientApi['ownerMessage']['params'], options?: { timeoutMs?: number }) =>
      call(m, 'ownerMessage', params, options),
    ownerChat: (m: Machine, params: ClientApi['ownerChat']['params'], options?: { timeoutMs?: number }) =>
      call(m, 'ownerChat', params, options),
  };
}
export type ChannelOperations = ReturnType<typeof ownerChannel>;
