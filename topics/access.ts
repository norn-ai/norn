import type { App, Binding, Person } from '../store/state.ts';
import type { NormalizedMessage } from '@larksuite/channel';
// Who may do what on the bot path. The owners of an app are the people on its allowlist. They alone decide: they click the cards that ask for a
// decision and use the commands /adopt, /release and /stop. Everyone else in a chat can at most write to the bot, and only where a binding
// is open to the members of its group.

// Whether the user with open id userId is an owner of app a.
export const isOwner = (a: Pick<App, 'allowedUsers'>, userId: string | undefined) =>
  Boolean(userId) && a.allowedUsers.includes(userId!);
// Whether every member of the chat of binding b may write to the bot: only a group binding can be open, a direct chat never is.
export const openToMembers = (b: Pick<Binding, 'chatType' | 'access'>) =>
  b.chatType === 'group' && b.access === 'members';
// The sender of message msg as Topics reads it; none for a message without a sender, which does not come from a person on the bot path.
export function senderOf(
  a: Pick<App, 'allowedUsers'>,
  msg: Partial<Pick<NormalizedMessage, 'senderId' | 'senderName'>>,
) {
  if (!msg.senderId) return undefined;
  const person: Person = { id: msg.senderId, owner: isOwner(a, msg.senderId) };
  if (msg.senderName) person.name = msg.senderName;
  return person;
}
// How a prompt names the owner when sender tags are needed.
export const ownerTag = '[所有者]';
// How a prompt names its sender: 所有者 for an owner, else the name (the id when Feishu gave none) and 群成员. A name is only text that Feishu
// holds for a person, so brackets and line breaks are taken out of it, and it is cut short: it must not pass for another tag or for an owner.
export function senderTag(p: Person) {
  if (p.owner) return ownerTag;
  const name = (p.name ?? '')
    .replace(/[\[\]（）()]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return `[${[...(name || p.id)].slice(0, 40).join('')}（群成员）]`;
}
