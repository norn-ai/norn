import { isRecord, publicText } from '../store/core.ts';
import { openPlatformUrl } from './auth-http.ts';
import { mentionsIn } from './draft-mentions.ts';
import { linksIn } from './outbound-cards.ts';
import { clip } from './request-cards.ts';
import type { App, OwnerLogin } from './contracts.ts';
import type { Platforms } from './platform.ts';

// Feishu's message API as the owner of an app uses it with their login (see OwnerLogins): reading the messages and the members of a chat, to
// find out what the ids of the owner channel are called there, and sending messages, which Feishu shows as theirs, sent by way of the app.
// Images and files are uploaded by the app itself, and the owner may send what it uploaded.

// A message that Feishu lists: when it was sent (ms), the thread that hangs under it or that it is in, whether it was withdrawn, and the
// open_id of the person who sent it, which one of an app or a bot does not have.
export type OfficialMessage = {
  messageId: string;
  at: number;
  threadId?: string;
  withdrawn: boolean;
  senderId?: string;
};
// Where a message goes: a chat, or as a reply to a message, inside its thread when thread is true.
export type Place = { chatId: string; replyTo?: string; thread?: true };
// A person: their open_id for the app, and their name.
export type Somebody = { id: string; name: string };
// The account that is logged in to an app, by its open_id there, and whether its login works.
export type Account = OwnerLogin & { openId: string };
export type OutgoingMessage = { msg_type: 'post' | 'image' | 'file'; content: object };

// A call that ended without telling whether Feishu carried it out. Every other failure says that it did not.
class Unanswered extends Error {}
export const mayBeSent = (e: unknown) => e instanceof Unanswered;

const readMs = 15000;
const sendMs = 30000;
const uploadMs = 120000;
const pageSize = 50;
// Where reading a list ends when Feishu never says that it does. No chat has as many members as this, and a search has long run out of time.
const mostPages = 200;
// Feishu is still sending an earlier request with the same uuid.
const stillSending = 230049;

type Deps = {
  fetch: typeof globalThis.fetch;
  // The access token of the owner's login to an app; rejects with what the owner has to do.
  token: (a: App) => Promise<string>;
  uploadImage: Platforms['uploadImage'];
  request: Platforms['request'];
};

export class OwnerMessages {
  readonly #deps: Deps;
  constructor(deps: Deps) {
    this.#deps = deps;
  }
  token(a: App): Promise<string> {
    return this.#deps.token(a);
  }
  // The messages of the chat that were sent in the second of the time at (ms). Replies inside a thread are not among them.
  async messagesAt(a: App, chatId: string, at: number, signal: AbortSignal): Promise<OfficialMessage[]> {
    const second = Math.floor(at / 1000);
    const range = { container_id_type: 'chat', container_id: chatId, start_time: second, end_time: second + 1 };
    const messages: OfficialMessage[] = [];
    for await (const m of this.#pages(a, '/im/v1/messages', { ...range, page_size: pageSize }, signal))
      messages.push(messageOf(m));
    return messages;
  }
  // The messages of a thread, the newest first. Feishu takes no range of time for a thread.
  async *threadMessages(a: App, threadId: string, signal: AbortSignal): AsyncGenerator<OfficialMessage> {
    const query = { container_id_type: 'thread', container_id: threadId, sort_type: 'ByCreateTimeDesc' };
    for await (const m of this.#pages(a, '/im/v1/messages', { ...query, page_size: pageSize }, signal))
      yield messageOf(m);
  }
  // The people of a chat.
  async members(a: App, chatId: string, signal: AbortSignal): Promise<Somebody[]> {
    const query = { member_id_type: 'open_id', page_size: 100 };
    const path = `/im/v1/chats/${encodeURIComponent(chatId)}/members`;
    const members: Somebody[] = [];
    for await (const m of this.#pages(a, path, query, signal)) {
      if (!isRecord(m) || !isId(m.member_id, 'ou') || typeof m.name !== 'string') throw Error(incomplete);
      members.push({ id: m.member_id, name: m.name });
    }
    return members;
  }
  // Uploads an image or a file as the app, and resolves to its key, which a message names. It sends nothing.
  async upload(a: App, kind: 'image' | 'file', name: string, bytes: Buffer): Promise<string> {
    const uploading = kind === 'image' ? this.#deps.uploadImage(a, bytes) : this.#uploadFile(a, name, bytes);
    // The client of the app has no time limit of its own.
    const late = Promise.withResolvers<never>();
    const timer = setTimeout(() => late.reject(Error('飞书没有响应')), uploadMs);
    timer.unref();
    try {
      const key = await Promise.race([uploading, late.promise]);
      if (typeof key !== 'string' || !key) throw Error('飞书没有给出上传后的 key');
      return key;
    } catch (e) {
      throw Error(redacted(String(e?.message ?? e), a));
    } finally {
      clearTimeout(timer);
    }
  }
  async #uploadFile(a: App, name: string, bytes: Buffer): Promise<string> {
    const answer = await this.#deps.request(a, {
      method: 'POST',
      url: '/open-apis/im/v1/files',
      headers: { 'Content-Type': 'multipart/form-data' },
      data: { file_type: 'stream', file_name: name, file: bytes },
    });
    return answer?.file_key;
  }
  // Sends message to place as the owner whose token it is. Feishu sends one message for a uuid however often it is asked within an hour.
  // Rejects with an error for which mayBeSent is true when nobody can tell whether the message went out.
  async send(a: App, token: string, place: Place, message: OutgoingMessage, uuid: string) {
    const { msg_type } = message;
    const body = { msg_type, content: JSON.stringify(message.content), uuid };
    const data = await (place.replyTo
      ? this.#call(a, token, `/im/v1/messages/${encodeURIComponent(place.replyTo)}/reply`, sendMs, {
          body: { ...body, ...(place.thread && { reply_in_thread: true }) },
        })
      : this.#call(a, token, '/im/v1/messages', sendMs, {
          query: { receive_id_type: 'chat_id' },
          body: { ...body, receive_id: place.chatId },
        }));
    // Feishu names every message that it sent, so without a name nobody can tell what became of this one.
    if (!isId(data.message_id, 'om')) throw new Unanswered('飞书没有给出消息的 ID');
    return { messageId: data.message_id, at: Number(data.create_time) || Date.now() };
  }
  // The items of every page of a list. It rejects when it cannot read them all: what is missing could be a second match, or the only one.
  async *#pages(a: App, path: string, query: Record<string, string | number>, signal: AbortSignal) {
    let next = '';
    for (let pages = 0; pages < mostPages; pages++) {
      const token = await this.#deps.token(a);
      const page = await this.#call(a, token, path, readMs, { query: { ...query, page_token: next }, signal });
      const { items, has_more: more, page_token: following } = page;
      // This comes before the items: whoever reads them can have enough of them, and never ask for the rest.
      const complete = more === false || (more === true && typeof following === 'string' && following !== '');
      if (!Array.isArray(items) || !complete) throw Error(incomplete);
      yield* items as unknown[];
      if (!more) return;
      next = following as string;
    }
    throw Error(incomplete);
  }
  // One request with a token of the owner: a POST when it has a body. The words of Feishu in an error are for the owner to read, so they
  // never carry the token, whatever Feishu repeats.
  async #call(
    a: App,
    token: string,
    path: string,
    timeoutMs: number,
    { query = {}, body, signal }: { query?: Record<string, string | number>; body?: object; signal?: AbortSignal },
  ): Promise<Record<string, unknown>> {
    const url = new URL(openPlatformUrl(a.domain) + '/open-apis' + path);
    for (const [name, value] of Object.entries(query)) if (value !== '') url.searchParams.set(name, String(value));
    let status: number, answer: unknown;
    try {
      const response = await this.#deps.fetch(url, {
        method: body ? 'POST' : 'GET',
        headers: {
          authorization: 'Bearer ' + token,
          ...(body && { 'content-type': 'application/json; charset=utf-8' }),
        },
        ...(body && { body: JSON.stringify(body) }),
        redirect: 'error',
        signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]),
      });
      status = response.status;
      answer = await response.json();
    } catch {
      throw new Unanswered('飞书没有响应');
    }
    if (!isRecord(answer) || typeof answer.code !== 'number') throw new Unanswered(`飞书返回 HTTP ${status}`);
    if (status < 300 && answer.code === 0) return isRecord(answer.data) ? answer.data : {};
    const words = `飞书接口错误 ${answer.code}：${redacted(String(answer.msg ?? ''), a, token)}`;
    const refused = status < 500 && ![408, 499].includes(status) && ![0, stillSending].includes(answer.code);
    throw refused ? Error(words) : new Unanswered(words);
  }
}

const incomplete = '飞书给出的列表不完整';
// Whether value is an id of Feishu's open platform with the prefix kind. Another kind of id of the same thing has another prefix.
export const isId = (value: unknown, kind: 'oc' | 'om' | 'omt' | 'ou'): value is string =>
  typeof value === 'string' && new RegExp(`^${kind}_\\S+$`).test(value);

// An item of a list of messages. It throws for one of which something is missing: it could be the message that is looked for.
function messageOf(item: unknown): OfficialMessage {
  if (!isRecord(item)) throw Error(incomplete);
  const { message_id: messageId, create_time: at, thread_id: threadId = '', deleted: withdrawn = false, sender } = item;
  if (
    !isId(messageId, 'om') ||
    typeof at !== 'string' ||
    !/^\d+$/.test(at) ||
    !(threadId === '' || isId(threadId, 'omt')) ||
    typeof withdrawn !== 'boolean'
  )
    throw Error(incomplete);
  const isPerson =
    isRecord(sender) && sender.sender_type === 'user' && sender.id_type === 'open_id' && isId(sender.id, 'ou');
  return {
    messageId,
    at: Number(at),
    ...(threadId && { threadId }),
    withdrawn,
    ...(isPerson && { senderId: sender.id as string }),
  };
}

// What Feishu says, at a length that fits among other words and without credentials: neither those of this request nor anything else as
// long as a token.
function redacted(words: string, a: App, token = a.appSecret): string {
  const hidden = '[已隐藏]';
  const known = words.replaceAll(token, hidden).replaceAll(a.appSecret, hidden);
  return clip(publicText(known.replace(/[\w.-]{32,}/g, hidden)), 300);
}

// The message that says text exactly as it is written, except that each place that mentions one of people (see mentionsIn) becomes a mention
// of the person with that open_id. It is a post, whose nodes are taken literally: in a message of the type text Feishu would read <at …>,
// **…** and [..](..) of the text as markup, and mention people whom the draft does not. A reply also mentions the person answered, as
// Feishu's own client does: where the text has their name after an @, else before the text, on a line of its own when the text starts with a
// list or a block of code.
export function postOf(text: string, people: Somebody[], answered?: Somebody): OutgoingMessage {
  const content: object[][] = [[]];
  const add = (part: string) => {
    for (const [i, line] of part.split(/\r\n|\r|\n/).entries()) {
      if (i) content.push([]);
      content.at(-1)!.push(...literal(line));
    }
  };
  const places = mentionsIn(text, people, answered);
  let from = 0;
  for (const { at, end, person } of places) {
    add(text.slice(from, at));
    content.at(-1)!.push({ tag: 'at', user_id: person.id });
    from = end;
  }
  add(text.slice(from));
  // A paragraph without nodes would not show, so an empty line holds a space.
  for (const line of content) if (!line.length) line.push({ tag: 'text', text: ' ' });
  if (answered && !places.some(({ person }) => person.id === answered.id)) {
    const at = { tag: 'at', user_id: answered.id };
    if (/^\s*(?:[-*+]\s|\d{1,9}[.)]\s|```)/.test(text)) content.unshift([at]);
    else content[0].unshift(at, { tag: 'text', text: ' ' });
  }
  return { msg_type: 'post', content: { zh_cn: { content } } };
}
// The nodes of text that mentions nobody. Its links are nodes of their own, since a post does not make links of plain text.
function literal(text: string): object[] {
  const nodes: object[] = [];
  let from = 0;
  for (const { at, end, url } of linksIn(text)) {
    // Feishu refuses a message with an address that is not valid.
    if (!URL.canParse(url)) continue;
    if (at > from) nodes.push({ tag: 'text', text: text.slice(from, at) });
    nodes.push({ tag: 'a', text: url, href: url });
    from = end;
  }
  if (from < text.length) nodes.push({ tag: 'text', text: text.slice(from) });
  return nodes;
}
