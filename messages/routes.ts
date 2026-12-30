import { fits } from '../feishu/message-cards.ts';
import { postOf } from '../feishu/owner-messages.ts';
import type { App } from '../feishu/contracts.ts';
import type { Address, Attachment, Body } from '../feishu/outbound-cards.ts';
import type { Account, OwnerMessages, Somebody } from '../feishu/owner-messages.ts';
import type { OwnerMessage } from '../capabilities/owner-channel.ts';
import { unclearMention } from '../feishu/draft-mentions.ts';
import { docLinks, personToMention } from '../feishu/outbound-cards.ts';
import type { OfficialLookup } from './official-lookup.ts';
import type { Outbox, Route } from './outbox.ts';
import { explained, label } from './send-words.ts';

// Which way a draft goes out: by Feishu's own API with the owner's login to the app of the topic, or through the owner channel. What shows
// without asking Feishu decides it (expected), so the card tells the way before the owner sends. Everything that the official way needs is
// then found and uploaded (prepare) before anything of the draft goes out, so that a draft never goes out half by one way and half by the
// other. When that fails nothing goes out: the owner confirmed another message than the channel would send (see ownerSink). The owner reads why a
// draft goes through the channel when it would have gone by the official way otherwise; an app without a login, a draft that the judgment sent
// and one that opens docs are the usual cases, and not worth a word.
//
// The owner can switch the official way off (the setting official-send). Then every app is as one without a login, and nothing but this module
// knows of the setting. It is read anew each time that a way is found, so for a draft that waits a switch is what a login that ends or appears
// is: the version of the draft changes, and its card has to be seen again (see Messages.checkShown). A draft that is under way keeps its way
// (see boundRoute), and so does one that prepare works on.

// Where a draft comes from: the app of its topic, if it is still there, whether the owner confirmed the draft rather than the judgment
// sending it, and the message that it quotes.
export type Origin = { app?: App; confirmed: boolean; quoted?: OwnerMessage };
export type Draft = Origin & { to: Address; body: Body };
// A way as a card tells of it: as whom Feishu sends the message, and the app, with its name, that Feishu says beside it.
export type Expected =
  { by: 'channel'; reason?: string } | { by: 'official'; app: string; appName: string; account: Somebody };
type ByOfficial<W> = Extract<W, { by: 'official' }>;

// How long finding the ids of a draft may take, in ms.
const lookupMs = 60000;

type Deps = {
  // Whether the owner has the official way switched on now.
  officialSend: () => boolean;
  account: (a: App) => Account | undefined;
  lookup: OfficialLookup;
  messages: OwnerMessages;
  outbox: Pick<Outbox, 'read'>;
  // Whether the owner channel can open the docs of a text that goes out by Feishu's own API (see Clients.opensDocsAt).
  opensDocsAt: () => boolean;
};

export class Routes {
  readonly #deps: Deps;
  constructor(deps: Deps) {
    this.#deps = deps;
  }
  // The login of the owner to app, whether or not the official way is on: the card of a draft has to have room for what it says of it once the
  // way is switched on (see Messages.cardFits).
  login(app: App | undefined): Account | undefined {
    return app && this.#deps.account(app);
  }
  // The account that can send for app by the official way as it is switched now.
  #account(app: App | undefined): Account | undefined {
    return this.#deps.officialSend() ? this.login(app) : undefined;
  }
  // Whether a draft from a topic of app can go out by Feishu's own API at all: the owner is logged in to app, and that login works.
  open(app: App | undefined): boolean {
    return Boolean(this.#account(app)?.valid);
  }
  // The way that draft takes when the owner sends it now, unless what the official way needs cannot be had (see prepare).
  expected(draft: Draft): Expected {
    const reason = this.unclear(draft);
    return reason === undefined ? this.#asMentioned(draft) : { by: 'channel', reason: explained(reason) };
  }
  // Why draft cannot go out by Feishu's own API as its text names the people to mention, when nothing else that shows by now is in the way: the
  // agent that drafts it can write it otherwise. The channel, which reads the text itself, takes it either way.
  unclear(draft: Draft): string | undefined {
    return this.#asMentioned(draft).by === 'official' ? unclearMention(draft) : undefined;
  }
  // The way of draft, provided that it is clear whom its text mentions.
  #asMentioned(draft: Draft): Expected {
    const { app } = draft;
    const account = this.#account(app);
    // Each message that an app sends as the owner has to be confirmed by them.
    if (!app || !account || !draft.confirmed) return { by: 'channel' };
    const reason = this.#obstacle({ ...draft, app }, account);
    if (reason) return { by: 'channel', reason: explained(reason) };
    return {
      by: 'official',
      app: app.id,
      appName: app.name,
      account: { id: account.openId, name: account.name },
    };
  }
  #obstacle(draft: Draft & { app: App }, account: Account): string | undefined {
    if (!account.valid) return account.reason;
    const { text, mentions } = draft.body;
    // The people are not known yet, but every open_id is as long as this one.
    const known = ({ name }: { name: string }) => ({ id: 'ou_' + '0'.repeat(32), name });
    const sender = personToMention(draft);
    if (!fits(postOf(text, mentions.map(known), sender && known(sender)).content))
      return '正文太长，官方接口的一条消息放不下';
    return this.#deps.lookup.missing(draft) ?? this.#closedDocs(draft.body);
  }
  // Why the docs of body could not be opened after it went out by Feishu's own API, which opens none itself.
  #closedDocs(body: Body): string | undefined {
    if (docLinks(body).length && !this.#deps.opensDocsAt()) return '所有者通道不能给不经它发出的消息开放文档权限';
  }
  // The route of draft by the official way, as whom and by which app expected says: the owner confirmed it for these. Nothing of the draft goes
  // out here. Rejects with why it cannot go this way, for the owner to read.
  async prepare(draft: Draft, expected: ByOfficial<Expected>): Promise<ByOfficial<Route>> {
    const app = draft.app!;
    const { lookup, messages } = this.#deps;
    try {
      // A login that cannot be renewed any more only shows now.
      await messages.token(app);
      const signal = AbortSignal.timeout(lookupMs);
      const targets = await lookup.find({ ...draft, app }, expected.account.id, signal);
      const keys: Record<string, string> = {};
      for (const a of draft.body.attachments ?? []) keys[a.id] = await this.#upload(app, a);
      // Another channel can have come during all this, or the first one since Bridge started.
      const closed = this.#closedDocs(draft.body);
      if (closed) throw Error(closed);
      return { ...expected, ...targets, keys };
    } catch (e) {
      throw Error(explained(e?.message) || '未知错误');
    }
  }
  async #upload(app: App, a: Attachment): Promise<string> {
    try {
      return await this.#deps.messages.upload(app, a.kind, a.name, this.#deps.outbox.read(a.id));
    } catch (e) {
      throw Error(`${label(a)} 没有上传成功：${explained(e?.message)}`);
    }
  }
}
