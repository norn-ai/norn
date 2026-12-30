import type { App } from '../feishu/contracts.ts';
import { mayBeSent, postOf, type Account, type OutgoingMessage, type OwnerMessages } from '../feishu/owner-messages.ts';
import { mentionedNames } from '../feishu/outbound-cards.ts';
import type { Route } from './outbox.ts';
import type { Outgoing, Way } from './owner-sink.ts';
import { explained } from './send-words.ts';

// Sending a draft by Feishu's own API, as the owner who is logged in to the app of its route. Everything that this takes besides a token is
// in the route, so a retry asks for nothing again and its messages go where the first ones went. The ids of what went out are Feishu's, which
// the owner channel does not know, so the receipt keeps them apart from those of the channel.

// app(id) returns an app or throws; account is the owner who is logged in to it, if there is one.
export type OfficialDeps = {
  app: (id: string) => App;
  account: (a: App) => Account | undefined;
  messages: OwnerMessages;
};

export function officialWay(
  { app, account, messages }: OfficialDeps,
  route: Extract<Route, { by: 'official' }>,
  { key, body }: Outgoing,
): Way {
  let sender: { app: App; token: string };
  const send = (message: OutgoingMessage, uuid: string) =>
    messages.send(sender.app, sender.token, route.place, message, uuid);
  return {
    // Feishu itself says beside the message by which app it was sent.
    takesPrefix: false,
    forgets: true,
    async ready() {
      try {
        const a = app(route.app);
        const current = account(a);
        // The people of the chat would see one draft come from two people, who can have the same name.
        if (current && current.openId !== route.account.id)
          throw Error(`这份草稿要以 ${route.account.name} 的身份发送，现在登录的是另一个账号 ${current.name}`);
        sender = { app: a, token: await messages.token(a) };
      } catch (e) {
        throw Error(explained(e?.message) || '未知错误');
      }
    },
    failure: (e) => explained((e as Error | undefined)?.message) || '未知错误',
    unsure: mayBeSent,
    text: async () => ({
      ...(await send(postOf(body.text, route.people, route.answered), key)),
      owner: route.account.name,
    }),
    async attachment({ id, kind }) {
      const file_key = route.keys[id];
      const content = kind === 'image' ? { image_key: file_key } : { file_key };
      return (await send({ msg_type: kind, content }, id)).messageId;
    },
    receipt: ({ messageId, at, owner }, attachments) => ({
      at,
      owner,
      official: {
        app: route.appName,
        messageId,
        ...(attachments && { attachments }),
        mentioned: mentionedNames(route.answered, route.people),
      },
    }),
  };
}
