import { isRecord, publicText } from '../store/core.ts';
import { openPlatformUrl } from './auth-http.ts';
import { links } from './outbound-cards.ts';
import { clip } from './request-cards.ts';
import type { App } from './contracts.ts';
import type { Platforms } from './platform.ts';

// Feishu's message API as the owner of an app uses it with their login (see OwnerLogins): reading the messages and the members of a chat, to
// find out what the ids of the owner channel are called there, and sending messages, which Feishu shows as theirs, sent by way of the app.
// Images and files are uploaded by the app itself, and the owner may send what it uploaded.

// A message as Feishu lists it. create_time is in ms.
export type OfficialMessage = {
  message_id: string;
  create_time: string;
  thread_id?: string;
  deleted?: boolean;
  sender?: { id?: string; id_type?: string; sender_type?: string };
};
// Where a message goes: a chat, or as a reply to a message, inside its thread when thread is true.
export type Place = { chatId: string; replyTo?: string; thread?: true };
// A person and their open_id for the app.
export type Somebody = { name: string; openId: string };
export type OutgoingMessage = { msg_type: 'post' | 'image' | 'file'; content: object };

// A call that ended without telling whether Feishu carried it out. Every other failure says that it did not.
class Unanswered extends Error {}
export const mayBeSent = (e: unknown) => e instanceof Unanswered;

const readMs = 15000;
const sendMs = 30000;
const uploadMs = 120000;
const pageSize = 50;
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
  // The open_id of the account that is logged in.
  async account(a: App, signal: AbortSignal): Promise<string> {
    const { open_id } = await this.#call(a, await this.#deps.token(a), '/authen/v1/user_info', readMs, { signal });
    if (typeof open_id !== 'string' || !open_id) throw Error('飞书没有给出登录账号的 ID');
    return open_id;
  }
  // The messages of the chat that were sent in the second of the time at (ms). Replies inside a thread are not among them.
  async messagesAt(a: App, chatId: string, at: number, signal: AbortSignal): Promise<OfficialMessage[]> {
    const second = Math.floor(at / 1000);
    const range = { container_id_type: 'chat', container_id: chatId, start_time: second, end_time: second + 1 };
    const messages: OfficialMessage[] = [];
    for await (const m of this.#pages<OfficialMessage>(a, '/im/v1/messages', { ...range, page_size: pageSize }, signal))
      messages.push(m);
    return messages;
  }
  // The messages of a thread, the newest first. Feishu takes no range of time for a thread.
  threadMessages(a: App, threadId: string, signal: AbortSignal): AsyncGenerator<OfficialMessage> {
    const query = { container_id_type: 'thread', container_id: threadId, sort_type: 'ByCreateTimeDesc' };
    return this.#pages(a, '/im/v1/messages', { ...query, page_size: pageSize }, signal);
  }
  // The people of a chat, with their open_id for the app.
  async members(a: App, chatId: string, signal: AbortSignal): Promise<Somebody[]> {
    const query = { member_id_type: 'open_id', page_size: 100 };
    const path = `/im/v1/chats/${encodeURIComponent(chatId)}/members`;
    const members: Somebody[] = [];
    for await (const m of this.#pages<{ member_id: string; name: string }>(a, path, query, signal))
      members.push({ openId: m.member_id, name: m.name });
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
      return await Promise.race([uploading, late.promise]);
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
    if (typeof answer?.file_key !== 'string') throw Error('飞书没有返回 file_key');
    return answer.file_key;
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
    return { messageId: String(data.message_id ?? ''), at: Number(data.create_time) || Date.now() };
  }
  async *#pages<T>(a: App, path: string, query: Record<string, string | number>, signal: AbortSignal) {
    let next: string | undefined;
    do {
      const token = await this.#deps.token(a);
      const page = await this.#call(a, token, path, readMs, { query: { ...query, page_token: next ?? '' }, signal });
      if (Array.isArray(page.items)) yield* page.items as T[];
      next = page.has_more && typeof page.page_token === 'string' ? page.page_token : undefined;
    } while (next);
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

// What Feishu says, at a length that fits among other words and without credentials: neither those of this request nor anything else as
// long as a token.
function redacted(words: string, a: App, token = a.appSecret): string {
  const hidden = '[已隐藏]';
  const known = words.replaceAll(token, hidden).replaceAll(a.appSecret, hidden);
  return clip(publicText(known.replace(/[\w.-]{32,}/g, hidden)), 300);
}

// The message that says text exactly as it is written, except that every @<name> of people mentions the person with that open_id. It is a
// post, whose nodes are taken literally: in a message of the type text Feishu would read <at …>, **…** and [..](..) of the text as markup,
// and mention people whom the draft does not. A reply also mentions the person answered, as Feishu's own client does: where the text has
// their name after an @, else before the text, on a line of its own when the text starts with a list or a block of code.
export function postOf(text: string, people: Record<string, string>, answered?: Somebody): OutgoingMessage {
  const named = answered && !Object.hasOwn(people, answered.name) && standsAlone(answered.name).test(text);
  const mentioned = named ? { ...people, [answered.name]: answered.openId } : people;
  // The longest name first, since one name can start with another.
  const names = Object.keys(mentioned)
    .sort((a, b) => b.length - a.length)
    .map((name) => (standsAlone(name).test(text) ? escaped(name) + wordEnd : escaped(name)));
  const mentions = names.length ? new RegExp(`@(${names.join('|')})`, 'u') : undefined;
  const nodesOf = (line: string) =>
    (mentions ? line.split(mentions) : [line]).flatMap((part, i) =>
      i % 2 ? [{ tag: 'at', user_id: mentioned[part] }] : literal(part),
    );
  // A paragraph without nodes would not show, so an empty line holds a space.
  const content: object[][] = text
    .split(/\r\n|\r|\n/)
    .map((line) => (line ? nodesOf(line) : [{ tag: 'text', text: ' ' }]));
  if (answered && !named) {
    const at = { tag: 'at', user_id: answered.openId };
    if (/^\s*(?:[-*+]\s|\d{1,9}[.)]\s|```)/.test(text)) content.unshift([at]);
    else content[0].unshift(at, { tag: 'text', text: ' ' });
  }
  return { msg_type: 'post', content: { zh_cn: { content } } };
}
const escaped = (name: string) => name.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
// What cannot follow a name that ends there: @赵六六 does not name 赵六.
const wordEnd = '(?![\\p{L}\\p{N}\\p{M}_])';
// Finds name after an @, where neither goes on as another name nor belongs to an address.
const standsAlone = (name: string) => new RegExp(`(?<![\\w@/\\\\?=&#\`])@${escaped(name)}${wordEnd}`, 'u');
// The nodes of text that mentions nobody. Its links are nodes of their own, since a post does not make links of plain text.
function literal(text: string): object[] {
  const nodes: object[] = [];
  let from = 0;
  for (const url of links(text)) {
    // Feishu refuses a message with an address that is not valid.
    if (!URL.canParse(url)) continue;
    const at = text.indexOf(url, from);
    if (at > from) nodes.push({ tag: 'text', text: text.slice(from, at) });
    nodes.push({ tag: 'a', text: url, href: url });
    from = at + url.length;
  }
  if (from < text.length) nodes.push({ tag: 'text', text: text.slice(from) });
  return nodes;
}
