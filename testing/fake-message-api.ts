import type { App } from '../feishu/contracts.ts';

// Feishu's message API as the tests of the official way need it (see official-send-test.ts): chats with their messages, threads and members,
// uploads by the app, and what a user sends, which it keeps in the order in which people see it. A test can make any step fail.

export type Person = { name: string; id: string };
type Item = {
  message_id: string;
  create_time: string;
  thread_id?: string;
  deleted?: boolean;
  sender: { id: string; id_type: string; sender_type: string };
};
export type Seen = {
  app: string;
  chat: string;
  replyTo?: string;
  inThread?: boolean;
  type: string;
  content: any;
  uuid: string;
};
// What a step does instead of answering as it should.
// - lost: the request never arrives, and the connection ends.
// - unanswered: it is carried out, and the connection ends before the answer.
// - stuck and stuckAfter: the same two, but the connection never ends.
// - an answer: Feishu says this and does nothing. {request} in it becomes the credentials that the request carried.
export type Fault = 'lost' | 'unanswered' | 'stuck' | 'stuckAfter' | { status: number; body: object };

const hour = 3600000;
const ok = (data: object = {}) => ({ status: 200, body: { code: 0, data } });

export class FakeMessageApi {
  // The open_id of a person differs from app to app.
  static openId = (app: Pick<App, 'id'>, person: Person) => `ou_${app.id}_${person.id}`;
  readonly seen: Seen[] = [];
  // Every request in its order, by what it was for.
  readonly steps: string[] = [];
  // Asked before each step, with its name and its place among the steps.
  fault: (step: string, index: number) => Fault | undefined = () => undefined;
  members: Record<string, Person[]> = {};
  private readonly now: () => number;
  private readonly lists = new Map<
    string,
    { at: number; id: string; from?: Person; thread?: string; deleted?: true }[]
  >();
  private readonly answered = new Map<string, { at: number; id: string }>();
  private count = 0;
  private readonly stuck: PromiseWithResolvers<never>[] = [];
  constructor(now: () => number) {
    this.now = now;
  }
  private hang(): Promise<never> {
    const request = Promise.withResolvers<never>();
    this.stuck.push(request);
    return request.promise;
  }
  // Ends the connections that never end, once nothing listens for what becomes of them.
  release() {
    for (const { reject } of this.stuck) reject(Error('released'));
  }
  // Puts a message into chat, or into the thread that is named instead of a chat.
  put(where: string, message: { at: number; id: string; from?: Person; thread?: string; deleted?: true }) {
    this.lists.set(where, [...(this.lists.get(where) ?? []), message]);
  }
  // What people read of what was sent: the text of a post, or the key of an image or a file.
  contents() {
    return this.seen.map(({ type, content }) =>
      type === 'post'
        ? content.zh_cn.content
            .map((line: any[]) => line.map((n) => (n.tag === 'at' ? `<${n.user_id}>` : n.text)).join(''))
            .join('\n')
        : (content.image_key ?? content.file_key),
    );
  }
  async step<T>(name: string, work: () => T): Promise<T | { status: number; body: object }> {
    const fault = this.fault(name, this.steps.push(name) - 1);
    if (fault === 'lost') throw TypeError('fetch failed');
    if (fault === 'stuck') return this.hang();
    if (typeof fault === 'object') return fault;
    const done = work();
    if (fault === 'unanswered') throw TypeError('fetch failed');
    return fault === 'stuckAfter' ? this.hang() : done;
  }
  // Takes an image or a file from the app, and resolves to its key.
  async upload(kind: 'image' | 'file') {
    const answer = await this.step('upload ' + kind, () => ok({ key: `${kind}_key` }));
    const { code, msg, data } = (answer as { body: any }).body;
    if (code) throw Object.assign(Error(`飞书接口错误 ${code}：${msg}`), { code });
    return data.key as string;
  }
  fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    const { status, body } = (await this.route(url, init!)) as { status: number; body: object };
    const carried = `${new Headers(init!.headers).get('authorization')} ${init!.body instanceof URLSearchParams ? init!.body : ''}`;
    return new Response(JSON.stringify(body).replaceAll('{request}', carried), { status });
  };
  private route(url: URL, init: RequestInit) {
    const { pathname, searchParams: query } = url;
    if (pathname === '/open-apis/authen/v2/oauth/token')
      return this.step('renew', () => {
        const refresh = new URLSearchParams(String(init.body)).get('refresh_token')!;
        const app = /private-refresh-(\w+?)(?:-new)?$/.exec(refresh)![1];
        return {
          status: 200,
          body: {
            code: 0,
            access_token: `private-access-${app}-new`,
            refresh_token: `private-refresh-${app}-new`,
            expires_in: 7200,
            refresh_token_expires_in: 604800,
            scope: ownerScopes.join(' '),
          },
        };
      });
    const app = /^Bearer private-access-(\w+?)(?:-new)?$/.exec(
      new Headers(init.headers).get('authorization') ?? '',
    )?.[1];
    if (!app) return Promise.resolve({ status: 400, body: { code: 99991668, msg: 'Invalid access token' } });
    if (pathname === '/open-apis/authen/v1/user_info')
      return this.step('me', () =>
        ok({ open_id: FakeMessageApi.openId({ id: app }, { name: '所有者', id: 'owner' }) }),
      );
    const members = /^\/open-apis\/im\/v1\/chats\/([^/]+)\/members$/.exec(pathname);
    if (members)
      return this.step('members', () => {
        const all = (this.members[members[1]] ?? []).map((p) => ({
          member_id: FakeMessageApi.openId({ id: app }, p),
          name: p.name,
        }));
        return ok(this.page(all, query));
      });
    if (pathname === '/open-apis/im/v1/messages' && init.method === 'GET')
      return this.step('list ' + query.get('container_id_type'), () => this.list(app, query));
    const reply = /^\/open-apis\/im\/v1\/messages\/([^/]+)\/reply$/.exec(pathname);
    if (reply || (pathname === '/open-apis/im/v1/messages' && query.get('receive_id_type') === 'chat_id'))
      return this.step('send', () => this.send(app, reply?.[1], JSON.parse(String(init.body))));
    throw Error('unexpected request ' + pathname);
  }
  private page<T>(all: T[], query: URLSearchParams) {
    const from = Number(query.get('page_token') ?? 0),
      to = from + Number(query.get('page_size') ?? 20);
    return { items: all.slice(from, to), has_more: to < all.length, page_token: String(to) };
  }
  private list(app: string, query: URLSearchParams) {
    const thread = query.get('container_id_type') === 'thread';
    const [start, end] = ['start_time', 'end_time'].map((name) => query.get(name));
    // Feishu refuses a time range for a thread.
    if (thread && (start || end)) return { status: 400, body: { code: 230001, msg: 'invalid param' } };
    const items: Item[] = (this.lists.get(query.get('container_id')!) ?? [])
      .filter(({ at }) => thread || (at >= Number(start) * 1000 && at < (Number(end) + 1) * 1000))
      .sort((a, b) => (query.get('sort_type') === 'ByCreateTimeDesc' ? b.at - a.at : a.at - b.at))
      .map((m) => ({
        message_id: m.id,
        create_time: String(m.at),
        ...(m.thread && { thread_id: m.thread }),
        ...(m.deleted && { deleted: true }),
        sender: m.from
          ? { id: FakeMessageApi.openId({ id: app }, m.from), id_type: 'open_id', sender_type: 'user' }
          : { id: 'cli_other', id_type: 'app_id', sender_type: 'app' },
      }));
    return ok(this.page(items, query));
  }
  private send(app: string, replyTo: string | undefined, body: any) {
    const before = this.answered.get(body.uuid);
    if (before && this.now() - before.at < hour) return ok({ message_id: before.id, create_time: String(before.at) });
    const id = `om_sent_${++this.count}`;
    this.answered.set(body.uuid, { at: this.now(), id });
    this.seen.push({
      app,
      chat: body.receive_id ?? '',
      ...(replyTo && { replyTo }),
      ...(body.reply_in_thread && { inThread: true }),
      type: body.msg_type,
      content: JSON.parse(body.content),
      uuid: body.uuid,
    });
    return ok({ message_id: id, create_time: String(this.now()) });
  }
}

// What a login of an owner is granted.
const ownerScopes = [
  'im:message',
  'im:message.send_as_user',
  'im:message.group_msg:get_as_user',
  'im:message.p2p_msg:get_as_user',
  'im:chat.members:read',
  'offline_access',
];
