import type { App, OwnerLogin } from '../feishu/contracts.ts';
import { mayBeSent, postOf, type OutgoingMessage, type OwnerMessages } from '../feishu/owner-messages.ts';
import type { Route } from './outbox.ts';
import type { Outgoing, Way } from './owner-sink.ts';
import { explained } from './send-words.ts';

// Sending a draft by Feishu's own API, as the owner who is logged in to the app of its route. Everything that this takes besides a token is
// in the route, so a retry asks for nothing again and its messages go where the first ones went. The ids of what went out are Feishu's, which
// the owner channel does not know, so the receipt keeps them apart from those of the channel.

// app(id) returns an app or throws; login is the login of its owner, if there is one.
export type OfficialDeps = {
  app: (id: string) => App;
  login: (a: App) => OwnerLogin | undefined;
  messages: OwnerMessages;
};

export function officialWay(
  { app, login, messages }: OfficialDeps,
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
        const name = login(a)?.name;
        // The people of the chat would see one draft come from two people.
        if (name !== undefined && name !== route.owner)
          throw Error(`这份草稿要以 ${route.owner} 的身份发送，现在登录的是 ${name}`);
        sender = { app: a, token: await messages.token(a) };
      } catch (e) {
        throw Error(explained(e?.message) || '未知错误');
      }
    },
    failure: (e) => explained((e as Error | undefined)?.message) || '未知错误',
    unsure: mayBeSent,
    text: async () => ({ ...(await send(postOf(body.text, route.people, route.answered), key)), owner: route.owner }),
    async attachment({ id, kind }) {
      const file_key = route.keys[id];
      const content = kind === 'image' ? { image_key: file_key } : { file_key };
      return (await send({ msg_type: kind, content }, id)).messageId;
    },
    receipt: ({ messageId, at, owner }, attachments) => ({
      at,
      owner,
      official: { app: route.appName, messageId, ...(attachments && { attachments }) },
    }),
  };
}
