import type { App, Binding, Person } from '../feishu/contracts.ts';
import type { NormalizedMessage } from '@larksuite/channel';
// Who may do what on the bot path. The owners of an app are the people on its allowlist. They alone decide: they click the cards that ask for a
// decision and use the commands /adopt, /release and /stop. Everyone else in a chat can at most write to the bot, and only where a binding
// is open to the members of its group: everywhere in the chat, or only in the topics that an owner opened. Another bot that @-mentions the
// bot counts as one of those members, never as an owner.

// Whether the user with open id userId is an owner of app a.
export const isOwner = (a: Pick<App, 'allowedUsers'>, userId: string | undefined) =>
  Boolean(userId) && a.allowedUsers.includes(userId!);
// Whether every member of the chat of binding b may write to the bot, so that the agents of its topics talk to them: in a group binding
// whose members open topics and talk in them (members), and in one whose members talk in the topics that an owner opened (replies). A
// direct chat never is open. Everything that exists because members talk to an agent follows this, whether or not they may open topics.
export const openToMembers = (b: Pick<Binding, 'chatType' | 'access'>) =>
  b.chatType === 'group' && (b.access === 'members' || b.access === 'replies');
// Whether a message of a member of the chat of binding b may open a topic there: only in a group binding whose access is members. Where
// only the owners open topics (replies), a member's message that no topic holds is dropped, as anyone's is in a chat for the owners only;
// a topic that holds it was opened by an owner, or by a member before the binding changed, and takes it.
export const membersOpenTopics = (b: Pick<Binding, 'chatType' | 'access'>) =>
  b.chatType === 'group' && b.access === 'members';
// Whether a start in binding b of a topic or a background ask that opener opened runs only as an agent configuration that is open to members
// (see startableConfigs): when a member opened it, and, whoever opened it, when the members of the group of b talk to the agents of its
// topics (see openToMembers), since they talk to the agent of every topic there, as much as to one that the binding fixes. A start without
// an opener counts as an owner's, and one without a binding as one of a chat for the owners only.
export const startsForMembers = (
  opener: Pick<Person, 'owner'> | undefined,
  b: Pick<Binding, 'chatType' | 'access'> | undefined,
) => opener?.owner === false || Boolean(b && openToMembers(b));
// Whether the agents of the topics of binding b may get digests of the owner's Feishu messages (see ApiDigests). The owner's standing rule
// (2026-12-09): a digest carries the owner's other chats and direct messages, and an agent in a binding that is open to the members of its
// group answers those members, so none reaches such a binding until the owner decides otherwise. digestsRefused is what a refused caller
// reads.
export const takesDigests = (b: Pick<Binding, 'chatType' | 'access'>) => !openToMembers(b);
export const digestsRefused = '这个群的成员能和话题的 Agent 说话，摘要不会转交给这样的话题';
// Whether a message came from a bot or an app rather than a person (Feishu's events say 'bot' or 'app').
export const isBotMessage = (msg: Partial<Pick<NormalizedMessage, 'senderType'>>) =>
  msg.senderType === 'bot' || msg.senderType === 'app';
// The sender of message msg as Topics reads it; none for a message without a sender, which comes from neither a person nor another bot on
// the bot path. Another bot (see Platforms.receive) is never an owner, whatever its id, and is known by its id alone. Feishu's events carry
// no name for any sender: the channel library takes the names from the chat's member list, which Feishu gives without its bots, and it
// knows a bot's name only when someone @-mentioned that bot in the chat a few minutes before. A name that one message of a bot has and the
// next lacks would give the same bot two tags in one topic, while its id comes with every message and is the id under which the console
// lists the bots seen in the group (see Binding.seenBots).
export function senderOf(
  a: Pick<App, 'allowedUsers'>,
  msg: Partial<Pick<NormalizedMessage, 'senderId' | 'senderName' | 'senderType'>>,
): Person | undefined {
  if (!msg.senderId) return undefined;
  if (isBotMessage(msg)) return { id: msg.senderId, owner: false, bot: true };
  const person: Person = { id: msg.senderId, owner: isOwner(a, msg.senderId) };
  if (msg.senderName) person.name = msg.senderName;
  return person;
}
// How a prompt names the owner when sender tags are needed.
export const ownerTag = '[所有者]';
// What a sender who is not an owner is, as a prompt and the log name it: a member of the group, or another bot.
export const roleOf = (p: Person) => (p.bot ? '其他机器人' : '群成员');
// How a prompt names its sender: 所有者 for an owner, else the name (the id when there is none, which is always so for another bot) and what
// the sender is (see roleOf). A name is only text that Feishu holds for a person, so brackets and line breaks are taken out of it, and it is
// cut short: it must not pass for another tag or for an owner.
export function senderTag(p: Person) {
  if (p.owner) return ownerTag;
  const name = (p.name ?? '')
    .replace(/[\[\]（）()]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return `[${[...(name || p.id)].slice(0, 40).join('')}（${roleOf(p)}）]`;
}
