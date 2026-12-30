import type { App } from '../feishu/contracts.ts';
import type { Address, Body } from '../feishu/outbound-cards.ts';
import type { OfficialMessage, OwnerMessages, Place, Somebody } from '../feishu/owner-messages.ts';
import type { OwnerMessage } from '../capabilities/owner-channel.ts';
import type { FoundBy, OfficialIds, Realm } from './official-ids.ts';

// Finds out what the chat, the quoted message and the mentioned people of a draft are called on Feishu's open platform. The draft names them
// by the ids of the owner channel, and nothing translates one into the other but what both sides say of the same thing: the time at which a
// message was sent, exact to the millisecond, and the names of people. Whatever does not match exactly one thing rejects with the reason,
// for the owner to read: a guess could answer somebody else's message or mention a stranger.

// The draft to find these for: the app whose login reads them, where it goes and what it says, and the message it quotes, if any.
export type Wanted = { app: App; to: Address; body: Body; quoted?: OwnerMessage };

// The sender of the message that a draft answers, if the reply has to mention them besides the people of the draft: in a group a reply
// mentions whom it answers, or they would not be notified (see reply in machines/owner-channel.ts).
export function senderToMention({ to, body, quoted }: Omit<Wanted, 'app'>): OwnerMessage['sender'] | undefined {
  if (!quoted || !to.replyTo || to.chatType === 'p2p') return undefined;
  return body.mentions.some(({ id }) => id === quoted.sender.id) ? undefined : quoted.sender;
}

export class OfficialLookup {
  readonly #ids: OfficialIds;
  readonly #channel: () => string | null;
  readonly #messages: OwnerMessages;
  // channel() is the name of the owner channel, whose ids the drafts hold.
  constructor(deps: { ids: OfficialIds; channel: () => string | null; messages: OwnerMessages }) {
    this.#ids = deps.ids;
    this.#channel = deps.channel;
    this.#messages = deps.messages;
  }
  #realm(app: App, kind: Realm['kind']): Realm {
    return { app: app.appId, channel: this.#channel() ?? '', kind };
  }
  #known(app: App, kind: Realm['kind'], id: string) {
    return this.#ids.of(this.#realm(app, kind), id);
  }
  #record(app: App, kind: Realm['kind'], id: string, official: string, foundBy: FoundBy) {
    this.#ids.record(this.#realm(app, kind), id, official, foundBy);
  }
  #chat(app: App, to: Address) {
    return to.openChatId || this.#known(app, 'chat', to.chatId);
  }
  // The quoted message of a draft into a thread, when it is known and so is its sender, if they are to be mentioned. Then nothing has to be
  // looked for in the thread.
  #knownInThread(wanted: Wanted) {
    const { app, to } = wanted;
    const sender = senderToMention(wanted);
    if (sender && !this.#known(app, 'user', sender.id)) return undefined;
    return this.#known(app, 'message', to.replyTo!);
  }
  // What is missing of what the channel has to tell for a draft, which can be said without asking Feishu.
  missing(wanted: Wanted): string | undefined {
    const { app, to, quoted } = wanted;
    if (!this.#chat(app, to)) return '所有者通道没有给出这个聊天的官方 ID';
    if (!to.replyTo) return;
    if (!quoted) return '没有被引用的消息的发送时间';
    if (to.thread && !quoted.root && !this.#knownInThread(wanted)) return '所有者通道没有给出话题的第一条消息';
  }
  // Where the draft goes. A draft for which something is missing is not asked for.
  async place(wanted: Wanted, signal: AbortSignal): Promise<Place> {
    const { app, to, quoted } = wanted;
    const chatId = this.#chat(app, to)!;
    if (to.openChatId) this.#record(app, 'chat', to.chatId, chatId, 'channel');
    if (!to.replyTo) return { chatId };
    if (to.thread) {
      const known = this.#knownInThread(wanted);
      return { chatId, replyTo: known ?? (await this.#inThread(app, chatId, quoted!, signal)), thread: true };
    }
    const message = await this.#inChat(app, chatId, quoted!, '被引用的消息', signal);
    // Feishu puts a reply to a message that has a thread into the thread, where the owner did not send it. In a topic group it belongs there.
    if (message.thread_id && !quoted!.topicGroup) throw Error('被引用的消息下面有话题，官方接口只能回复到话题里');
    this.#found(app, quoted!, message);
    return { chatId, replyTo: message.message_id };
  }
  // The one message of the main flow of a chat that was sent when the channel says that it was.
  async #inChat(app: App, chatId: string, { at }: { at: number }, what: string, signal: AbortSignal) {
    const all = await this.#messages.messagesAt(app, chatId, at, signal);
    return only(
      all.filter((m) => Number(m.create_time) === at),
      what,
    );
  }
  // The reply inside a thread that the channel calls quoted. The history of the chat does not list it, so its thread is found by its root.
  async #inThread(app: App, chatId: string, quoted: OwnerMessage, signal: AbortSignal): Promise<string> {
    const what = '话题的第一条消息';
    const root = await this.#inChat(app, chatId, quoted.root!, what, signal);
    if (!root.thread_id) throw Error('飞书官方接口没有给出话题的 ID');
    this.#record(app, 'message', quoted.root!.messageId, root.message_id, 'time');
    const matches: OfficialMessage[] = [];
    for await (const m of this.#messages.threadMessages(app, root.thread_id, signal)) {
      if (Number(m.create_time) < quoted.at) break;
      if (Number(m.create_time) === quoted.at) matches.push(m);
    }
    const message = only(matches, '被引用的消息');
    this.#found(app, quoted, message);
    return message.message_id;
  }
  // Records a message that was found by its time, and with it who sent it.
  #found(app: App, quoted: OwnerMessage, { message_id, sender }: OfficialMessage) {
    this.#record(app, 'message', quoted.messageId, message_id, 'time');
    if (sender?.id && sender.id_type === 'open_id' && sender.sender_type === 'user')
      this.#record(app, 'user', quoted.sender.id, sender.id, 'sender');
  }
  // The person whom the draft answers and has to mention besides (see senderToMention), once place found the message. The owner who is logged
  // in is not mentioned in a reply to their own message.
  async answered(wanted: Wanted, signal: AbortSignal): Promise<Somebody | undefined> {
    const { app } = wanted;
    const sender = senderToMention(wanted);
    if (!sender) return undefined;
    const openId = this.#known(app, 'user', sender.id);
    if (!openId) throw Error('飞书官方接口没有给出被引用消息的发送人（可能是机器人），不能 @ 对方');
    // Only an owner of the app can be logged in to it.
    if (app.allowedUsers.includes(openId) && openId === (await this.#messages.account(app, signal))) return undefined;
    return { name: sender.name, openId };
  }
  // The open_id of each person whom the draft mentions, by the name in its text. Who is not known yet is looked for by that name among the
  // members of the chat, for this draft only.
  async people({ app, body: { mentions } }: Wanted, chatId: string, signal: AbortSignal) {
    const people: Record<string, string> = {};
    let members: { openId: string; name: string }[] | undefined;
    for (const { id, name } of mentions) {
      if (mentions.some((other) => other.name === name && other.id !== id)) throw Error(`@${name} 指的不止一个人`);
      const known = this.#known(app, 'user', id);
      if (known) {
        people[name] = known;
        continue;
      }
      members ??= await this.#messages.members(app, chatId, signal);
      const named = members.filter((m) => m.name === name);
      if (named.length > 1) throw Error(`群成员里有不止一位 ${name}`);
      // Somebody whom the channel is known to call otherwise only has the same name.
      const other = named[0] && this.#ids.channelId(this.#realm(app, 'user'), named[0].openId);
      if (!named[0] || other) throw Error(`群成员里没有找到 ${name}`);
      people[name] = named[0].openId;
    }
    return people;
  }
}

function only(matches: OfficialMessage[], what: string): OfficialMessage {
  if (!matches.length) throw Error(`在飞书官方接口里没有找到${what}`);
  if (matches.length > 1) throw Error(`和${what}同时发出的消息不止一条，分不清是哪一条`);
  if (matches[0].deleted) throw Error(`${what}已经撤回`);
  return matches[0];
}
