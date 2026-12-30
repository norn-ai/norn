import type { App } from '../feishu/contracts.ts';
import { channelOf, personToMention } from '../feishu/outbound-cards.ts';
import type { Address, Body } from '../feishu/outbound-cards.ts';
import { isId } from '../feishu/owner-messages.ts';
import type { OfficialMessage, OwnerMessages, Place, Somebody } from '../feishu/owner-messages.ts';
import type { OwnerMessage } from '../capabilities/owner-channel.ts';
import type { Found, OfficialIds, Realm, Source } from './official-ids.ts';

// Finds out what the chat, the quoted message and the mentioned people of a draft are called on Feishu's open platform. The draft names them
// by the ids of the owner channel, and nothing translates one into the other but what both sides say of the same thing: the time at which a
// message was sent, exact to the millisecond, and the names of people. Whatever does not match exactly one thing, or contradicts what was
// found before or what else is found, rejects with the reason, for the owner to read: a guess could answer somebody else's message or mention
// a stranger.

const noSender = '飞书官方接口没有给出被引用消息的发送人（可能是机器人），不能 @ 对方';

// The draft to find these for: the app whose login reads them, where it goes and what it says, and the message it quotes, if any.
export type Wanted = { app: App; to: Address; body: Body; quoted?: OwnerMessage };
// Where it goes, the people whom its text mentions, and the person whom it answers and mentions besides (see personToMention).
export type Targets = { place: Place; people: Somebody[]; answered?: Somebody };

// What Feishu and the channel say, now or before, cannot all be true, and nothing tells what of it is wrong.
class Contradiction extends Error {}

export class OfficialLookup {
  readonly #ids: OfficialIds;
  readonly #channel: () => string | null;
  readonly #messages: OwnerMessages;
  readonly #log: (text: string) => void;
  // channel() is the name of the owner channel that is there, or was last, and null when none came since Bridge started.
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
  // Whose ids a draft holds. One whose ids matter is not asked for while its channel has no name (see missing).
  #source({ app, to }: Wanted): Source {
    return { app: app.appId, channel: channelOf(to, this.#channel()) ?? '' };
  }
  #known(wanted: Wanted, kind: Realm['kind'], id: string) {
    return this.#ids.of({ ...this.#source(wanted), kind }, id);
  }
  // The quoted message of a draft into a thread, when it is known and so is its sender, if they are to be mentioned. Then nothing has to be
  // looked for in the thread.
  #knownInThread(wanted: Wanted) {
    const sender = personToMention(wanted);
    if (sender && !this.#known(wanted, 'user', sender.id)) return undefined;
    return this.#known(wanted, 'message', wanted.to.replyTo!);
  }
  // What is missing of what the channel has to tell for a draft, which can be said without asking Feishu.
  missing(wanted: Wanted): string | undefined {
    const { to, body, quoted } = wanted;
    // The owner uses another channel by now, and what is found for the ids of the one before would go on to count for them.
    const current = this.#channel();
    if (to.channel && current && current !== to.channel) return '起草以后换了所有者通道，不能核对消息和人的官方 ID';
    // Until a client named the channel after Bridge started, nothing tells what the ids of a draft that does not say whose they are were found
    // to be, or belie.
    if ((to.replyTo || body.mentions.length) && !channelOf(to, current))
      return '所有者通道还没有连上，不能核对消息和人的官方 ID';
    // The channel gives it with every draft: another one, or one from before, is that of another chat.
    if (!isId(to.openChatId, 'oc')) return '所有者通道没有给出这个聊天的官方 ID';
    if (!to.replyTo) return;
    if (!quoted) return '没有被引用的消息的发送时间';
    if (to.thread && !quoted.root && !this.#knownInThread(wanted)) return '所有者通道没有给出话题的第一条消息';
  }
  // Everything that the draft needs, for a reply sent by the account with that open_id. A draft for which something is missing is not asked for.
  async find(wanted: Wanted, account: string, signal: AbortSignal): Promise<Targets> {
    const { to } = wanted;
    const chatId = to.openChatId!;
    const replyTo = to.replyTo && (await this.#quotedMessage(wanted, account, signal));
    const people = await this.#people(wanted, chatId, signal);
    const place = { chatId, ...(replyTo && { replyTo }), ...(to.thread && { thread: true as const }) };
    const sender = personToMention(wanted);
    if (!sender) return { place, people };
    const openId = this.#known(wanted, 'user', sender.id);
    if (!openId) throw Error(noSender);
    // The card says that the reply mentions them, as the channel does not tell whose message it is.
    if (openId === account) throw Error('被引用的消息是登录的账号自己发的，不能 @ 自己');
    return { place, people, answered: { id: openId, name: sender.name } };
  }
  // The id of the message that the draft quotes. What tells which message it is, and who sent it, is kept only once all of it agrees; when it
  // does not, nothing that is known of any of it can be trusted, and the next draft finds everything out again.
  async #quotedMessage(wanted: Wanted, account: string, signal: AbortSignal): Promise<string> {
    const { to } = wanted;
    const quoted = wanted.quoted!;
    const { sender, root } = quoted;
    const found: Found[] = [];
    try {
      const known = to.thread ? this.#knownInThread(wanted) : undefined;
      if (known) {
        checkOwner(quoted, this.#known(wanted, 'user', sender.id), account);
        return known;
      }
      const { messageId, senderId } = await (to.thread
        ? this.#inThread(wanted, found, signal)
        : this.#inMainFlow(wanted, signal));
      found.push({ kind: 'message', id: quoted.messageId, official: messageId, foundBy: 'time' });
      const { id, name } = sender;
      if (senderId) found.push({ kind: 'user', id, name, official: senderId, foundBy: 'sender' });
      // Whom Feishu knows as a person it names, so a message that does not name the known person who sent this one may be another.
      else if (this.#known(wanted, 'user', sender.id)) throw new Contradiction(noSender);
      if (senderId && sender.bot) throw new Contradiction('所有者通道说被引用的消息是机器人发的，飞书说是某个人发的');
      checkOwner(quoted, senderId, account);
      if (!this.#ids.record(this.#source(wanted), found))
        throw new Contradiction('被引用的消息或者它的发送人的官方 ID 和以前查到的不一致');
      return messageId;
    } catch (e) {
      if (e instanceof Contradiction) {
        this.#ids.forget(this.#source(wanted), [
          ...found,
          { kind: 'message', id: quoted.messageId },
          { kind: 'user', id: sender.id },
          ...(root ? [{ kind: 'message' as const, id: root.messageId }] : []),
        ]);
        this.#log(`${e.message}：相关的官方 ID 记录已经删除，这份草稿改走所有者通道`);
      }
      throw e;
    }
  }
  // The one message of the main flow of a chat that was sent when the channel says that it was.
  async #inChat(app: App, chatId: string, { at }: { at: number }, what: string, signal: AbortSignal) {
    const all = await this.#messages.messagesAt(app, chatId, at, signal);
    return only(
      all.filter((m) => m.at === at),
      what,
    );
  }
  async #inMainFlow({ app, to, quoted }: Wanted, signal: AbortSignal): Promise<OfficialMessage> {
    const message = await this.#inChat(app, to.openChatId!, quoted!, '被引用的消息', signal);
    // Feishu puts a reply to a message that has a thread into the thread, where the owner did not send it. In a topic group it belongs there.
    if (message.threadId && !quoted!.topicGroup) throw Error('被引用的消息下面有话题，官方接口只能回复到话题里');
    return message;
  }
  // The reply inside a thread that the draft quotes. The history of the chat does not list it, so its thread is found by its first message,
  // which goes into found.
  async #inThread({ app, to, quoted }: Wanted, found: Found[], signal: AbortSignal): Promise<OfficialMessage> {
    const { at, root } = quoted!;
    const first = await this.#inChat(app, to.openChatId!, root!, '话题的第一条消息', signal);
    if (!first.threadId) throw Error('飞书官方接口没有给出话题的 ID');
    found.push({ kind: 'message', id: root!.messageId, official: first.messageId, foundBy: 'time' });
    const matches: OfficialMessage[] = [];
    for await (const m of this.#messages.threadMessages(app, first.threadId, signal)) {
      if (m.threadId !== first.threadId) throw new Contradiction('飞书官方接口给出的消息不在这个话题里');
      if (m.at < at) break;
      if (m.at === at) matches.push(m);
    }
    return only(matches, '被引用的消息');
  }
  // The people whom the draft mentions, with their open_id. The agent wrote both the id and the name, and the owner sees the name alone: an id
  // that is not known, or known to be of somebody with another name, does not tell who is meant. Then the name is looked for among the members
  // of the chat, for this draft only.
  async #people(wanted: Wanted, chatId: string, signal: AbortSignal): Promise<Somebody[]> {
    const { app, body } = wanted;
    const source = this.#source(wanted);
    const people: Somebody[] = [];
    let members: Somebody[] | undefined;
    for (const { id, name } of body.mentions) {
      const known = this.#ids.named(source, { id, name });
      if (known) {
        people.push({ id: known, name });
        continue;
      }
      members ??= await this.#messages.members(app, chatId, signal);
      const named = members.filter((m) => m.name === name);
      if (named.length > 1) throw Error(`群成员里有不止一位 ${name}`);
      // Somebody whom the channel is known to call otherwise only has the same name. With the id of the draft they changed their name.
      const theirs = named[0] && this.#ids.channelId({ ...source, kind: 'user' }, named[0].id);
      if (!named[0] || (theirs && theirs !== id)) throw Error(`群成员里没有找到 ${name}`);
      people.push(named[0]);
    }
    return people;
  }
}

// Throws when the channel says that the owner wrote the quoted message and Feishu that another one than the account that is logged in did, or
// the other way round: the channel and the login are then not of one person, or one of them speaks of another message. The card says whom the
// reply mentions by what the channel says.
function checkOwner({ own }: OwnerMessage, senderId: string | undefined, account: string) {
  if (senderId && own !== undefined && own !== (senderId === account))
    throw new Contradiction('所有者通道和飞书登录用的不是同一个账号');
}

function only(matches: OfficialMessage[], what: string): OfficialMessage {
  if (!matches.length) throw Error(`在飞书官方接口里没有找到${what}`);
  if (matches.length > 1) throw Error(`和${what}同时发出的消息不止一条，分不清是哪一条`);
  if (matches[0].withdrawn) throw Error(`${what}已经撤回`);
  return matches[0];
}
