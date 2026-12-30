import { mentionsIn } from '../feishu/draft-mentions.ts';
import type { App } from '../feishu/contracts.ts';
import { senderToMention } from '../feishu/outbound-cards.ts';
import type { Address, Body } from '../feishu/outbound-cards.ts';
import { isId } from '../feishu/owner-messages.ts';
import type { OfficialMessage, OwnerMessages, Place, Somebody } from '../feishu/owner-messages.ts';
import type { OwnerMessage } from '../capabilities/owner-channel.ts';
import type { FoundBy, OfficialIds, Realm } from './official-ids.ts';

// Finds out what the chat, the quoted message and the mentioned people of a draft are called on Feishu's open platform. The draft names them
// by the ids of the owner channel, and nothing translates one into the other but what both sides say of the same thing: the time at which a
// message was sent, exact to the millisecond, and the names of people. Whatever does not match exactly one thing, or contradicts what was
// found before, rejects with the reason, for the owner to read: a guess could answer somebody else's message or mention a stranger.

const noSender = '飞书官方接口没有给出被引用消息的发送人（可能是机器人），不能 @ 对方';

// The draft to find these for: the app whose login reads them, where it goes and what it says, and the message it quotes, if any.
export type Wanted = { app: App; to: Address; body: Body; quoted?: OwnerMessage };

export class OfficialLookup {
  readonly #ids: OfficialIds;
  readonly #channel: () => string | null;
  readonly #messages: OwnerMessages;
  readonly #log: (text: string) => void;
  // channel() is the name of the owner channel, whose ids the drafts hold.
  constructor(deps: {
    ids: OfficialIds;
    channel: () => string | null;
    messages: OwnerMessages;
    log: (text: string) => void;
  }) {
    this.#ids = deps.ids;
    this.#channel = deps.channel;
    this.#messages = deps.messages;
    this.#log = deps.log;
  }
  #realm(app: App, kind: Realm['kind']): Realm {
    // A draft whose ids matter is not asked for while the channel has no name (see missing).
    return { app: app.appId, channel: this.#channel() ?? '', kind };
  }
  #known(app: App, kind: Realm['kind'], id: string) {
    return this.#ids.of(this.#realm(app, kind), id);
  }
  #record(app: App, kind: Realm['kind'], id: string, official: string, foundBy: FoundBy) {
    if (this.#ids.record(this.#realm(app, kind), id, official, foundBy)) return;
    const contradiction = `${kind === 'user' ? '被引用的消息的发送人' : '消息'}的官方 ID 和以前查到的不一致`;
    this.#log(`${contradiction}：以前的记录已经删除，这份草稿改走所有者通道`);
    throw Error(contradiction);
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
    const { to, body, quoted } = wanted;
    // Until a client named the channel after Bridge started, nothing tells what the ids of the draft were found to be, or belie.
    if ((to.replyTo || body.mentions.length) && this.#channel() === null)
      return '所有者通道还没有连上，不能核对消息和人的官方 ID';
    // The channel gives it with every draft: another one, or one from before, is that of another chat.
    if (!isId(to.openChatId, 'oc')) return '所有者通道没有给出这个聊天的官方 ID';
    if (!to.replyTo) return;
    if (!quoted) return '没有被引用的消息的发送时间';
    if (to.thread && !quoted.root && !this.#knownInThread(wanted)) return '所有者通道没有给出话题的第一条消息';
  }
  // Where the draft goes. A draft for which something is missing is not asked for.
  async place(wanted: Wanted, signal: AbortSignal): Promise<Place> {
    const { app, to, quoted } = wanted;
    const chatId = to.openChatId!;
    if (!to.replyTo) return { chatId };
    if (to.thread) {
      const known = this.#knownInThread(wanted);
      return { chatId, replyTo: known ?? (await this.#inThread(app, chatId, quoted!, signal)), thread: true };
    }
    const message = await this.#inChat(app, chatId, quoted!, '被引用的消息', signal);
    // Feishu puts a reply to a message that has a thread into the thread, where the owner did not send it. In a topic group it belongs there.
    if (message.threadId && !quoted!.topicGroup) throw Error('被引用的消息下面有话题，官方接口只能回复到话题里');
    this.#found(app, quoted!, message);
    return { chatId, replyTo: message.messageId };
  }
  // The one message of the main flow of a chat that was sent when the channel says that it was.
  async #inChat(app: App, chatId: string, { at }: { at: number }, what: string, signal: AbortSignal) {
    const all = await this.#messages.messagesAt(app, chatId, at, signal);
    return only(
      all.filter((m) => m.at === at),
      what,
    );
  }
  // The reply inside a thread that the channel calls quoted. The history of the chat does not list it, so its thread is found by its root.
  async #inThread(app: App, chatId: string, quoted: OwnerMessage, signal: AbortSignal): Promise<string> {
    const what = '话题的第一条消息';
    const root = await this.#inChat(app, chatId, quoted.root!, what, signal);
    if (!root.threadId) throw Error('飞书官方接口没有给出话题的 ID');
    this.#record(app, 'message', quoted.root!.messageId, root.messageId, 'time');
    const matches: OfficialMessage[] = [];
    for await (const m of this.#messages.threadMessages(app, root.threadId, signal)) {
      if (m.at < quoted.at) break;
      if (m.at === quoted.at) matches.push(m);
    }
    const message = only(matches, '被引用的消息');
    this.#found(app, quoted, message);
    return message.messageId;
  }
  // Records a message that was found by its time, and with it who sent it. Whom Feishu knows as a person it names, so a message that does not
  // name the known person who sent the one that the channel quotes may be another.
  #found(app: App, quoted: OwnerMessage, { messageId, senderId }: OfficialMessage) {
    if (!senderId && this.#known(app, 'user', quoted.sender.id)) throw Error(noSender);
    this.#record(app, 'message', quoted.messageId, messageId, 'time');
    if (senderId) this.#record(app, 'user', quoted.sender.id, senderId, 'sender');
  }
  // The person whom the draft answers and has to mention besides (see senderToMention), once place found the message. The account that sends
  // the reply is not mentioned in one to its own message.
  answered(wanted: Wanted, account: string): Somebody | undefined {
    const { app, quoted } = wanted;
    const openId = quoted && this.#known(app, 'user', quoted.sender.id);
    // The card says whom the reply mentions by what the channel knows of its own account.
    if (openId && quoted.own !== undefined && quoted.own !== (openId === account))
      throw Error('所有者通道和飞书登录用的不是同一个账号');
    const sender = senderToMention(wanted);
    if (!sender) return undefined;
    if (!openId) throw Error(noSender);
    return openId === account ? undefined : { id: openId, name: sender.name };
  }
  // The people whom the draft mentions, with their open_id. Who is not known yet is looked for by the name in the text among the members of
  // the chat, for this draft only.
  async people(wanted: Wanted, chatId: string, signal: AbortSignal): Promise<Somebody[]> {
    const { app, body } = wanted;
    const people: Somebody[] = [];
    let members: Somebody[] | undefined;
    const places = mentionsIn(body.text, body.mentions, senderToMention(wanted));
    for (const { id, name } of body.mentions) {
      // A new draft is refused for this (see Messages.checked), but one from before that check can still wait.
      if (!places.some(({ person }) => person.id === id)) throw Error(`正文里的 @${name} 对不上唯一的人`);
      const known = this.#known(app, 'user', id);
      if (known) {
        people.push({ id: known, name });
        continue;
      }
      members ??= await this.#messages.members(app, chatId, signal);
      const named = members.filter((m) => m.name === name);
      if (named.length > 1) throw Error(`群成员里有不止一位 ${name}`);
      // Somebody whom the channel is known to call otherwise only has the same name.
      const other = named[0] && this.#ids.channelId(this.#realm(app, 'user'), named[0].id);
      if (!named[0] || other) throw Error(`群成员里没有找到 ${name}`);
      people.push(named[0]);
    }
    return people;
  }
}

function only(matches: OfficialMessage[], what: string): OfficialMessage {
  if (!matches.length) throw Error(`在飞书官方接口里没有找到${what}`);
  if (matches.length > 1) throw Error(`和${what}同时发出的消息不止一条，分不清是哪一条`);
  if (matches[0].withdrawn) throw Error(`${what}已经撤回`);
  return matches[0];
}
