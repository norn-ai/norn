// The owner channel: how Bridge reads the messages of the owner's chat account and sends messages as the owner. Bridge knows no
// implementation. A client loads one as a module from a path in its config (see owner-channel-client.ts), and the control plane reaches
// it through that client (see ClientApi in link.ts). This file is all that a module needs to know of Bridge, and a module imports only
// its types: it is loaded from outside this directory.
//
// A module is a file whose default export is a function from the settings of its config entry to an OwnerChannel, or to a promise of one.
// The ids of messages, chats and users are the channel's own: Bridge never reads inside them.
//
// A call rejects with an error that has a code, and anything else is an unexpected failure that Bridge reports as it is:
// - channel_unreachable: the channel could not be reached or did not answer within timeoutMs, or it cannot tell whether a send went out. A
//   send may or may not have gone out. The message is the reason, as for channel_refused, when the channel knows more than that there was
//   no answer; else it is empty or <name of the channel> 没有响应.
// - channel_refused: the channel answered with an error, and a send did not go out. The message is its explanation, for the agent and the
//   owner to read, and carries no credential.
// - invalid_params: the params are not as described here.
// The third error of the channel, channel_unconfigured, is not the module's: the client answers it for a machine that has no module.

import type { Mention, OwnerChat } from './contracts.ts';

export type OwnerChannelErrorCode = 'channel_unconfigured' | 'channel_unreachable' | 'channel_refused';

// A call carries timeoutMs, the most that it may take, in ms.
export type Timed<P> = P & { timeoutMs?: number };
// A read carries officialIds when Bridge can send by the open platform, which it cannot without a login of the owner there: the channel then
// also looks up openChatId of a chat and root of a message. Without it a channel asks nobody more than the read itself needs, and leaves out
// what it does not have by then.
export type Read<P> = Timed<P> & { officialIds?: true };

// A message as the channel reads it: its chat, its id, the sender, when it was sent (ms) and what it says as text, where what is not text
// is written as [图片] or [文件] <file name>. link opens it in the chat application, when the channel can give one. inThread is true for a
// reply inside a thread (in a topic group, inside a topic); the root of a thread is not inside it. own is whether the owner sent it, and bot of
// the sender whether the bot of an app did, when the channel tells: Bridge shows the owner whom a reply will mention (see reply below), and
// a bot can only be mentioned through the channel. For such a reply root is the message that the thread hangs under, with its id and when it
// was sent (ms), when the channel can tell it. Bridge finds a message on the open platform by the time at which it was sent, so at and root.at
// are exact to the millisecond.
export type OwnerMessage = OwnerChat & {
  messageId: string;
  sender: { id: string; name: string; bot?: boolean };
  at: number;
  text: string;
  link?: string;
  own?: boolean;
  inThread?: boolean;
  root?: { messageId: string; at: number };
};
// A message that went out as the owner: its id, when it was sent (ms), owner, the name of the account it went out as, and threadRoot,
// the id of the root of the thread that a reply went into.
export type Sent = { messageId: string; at: number; owner: string; threadRoot?: string };
// What became of the access asked for one doc that the channel found in a sent message: its url and title, and granted, whether the chat
// has the role now (also when it had it before), else reason, why not.
export type DocGrant = { url: string; title: string; granted: boolean; reason?: string };

export type OwnerChannel = {
  // The name of the channel, which starts the ref of every input that is one of its messages: <name>:<message id>. Lower-case letters,
  // digits and hyphens, starting with a letter, at most 32 characters. Refs that Bridge stored under a name stay valid only while the
  // channel keeps it.
  name: string;
  // Reads message messageId, and chat chatId.
  message(params: Read<{ messageId: string }>): Promise<OwnerMessage>;
  chat(params: Read<{ chatId: string }>): Promise<OwnerChat>;
  // Sends a reply that quotes message messageId in its chat, inside the thread of that message when thread is true. In a group the channel
  // mentions the sender of that message before the text, as Feishu's own client does, unless the text mentions them already or the message is
  // the owner's: they would not be notified otherwise. Bridge does the same where it sends a reply without the channel, except for a bot.
  reply(
    params: Timed<{ messageId: string; clientId: string; text: string; mentions: Mention[]; thread?: boolean }>,
  ): Promise<Sent>;
  // Sends a message to chat chatId. Both send text as the owner, with @<name> in it for each of mentions, under clientId, a UUID with
  // which the channel sends one message at most however often it is asked, keeping the text of the first request.
  send(params: Timed<{ chatId: string; clientId: string; text: string; mentions: Mention[] }>): Promise<Sent>;
  // Sends an image (data, base64 of at most 10 MiB characters, of type mimeType) to chat chatId, as a reply to message replyTo when given:
  // where a text reply would go, inside the thread of replyTo when thread is true. The channel sends the image of one clientId once.
  image(
    params: Timed<{
      chatId: string;
      clientId: string;
      name: string;
      mimeType: string;
      data: string;
      replyTo?: string;
      thread?: boolean;
    }>,
  ): Promise<{ messageId: string }>;
  // Sends a file (data, base64) to chat chatId, as a reply to message replyTo when given: inside the thread whose root is threadRoot when
  // given, else as a quote reply. A file is not idempotent: it goes out again on every call, whatever its clientId, which is why Bridge
  // records what of a send already went out. messageId is null when the channel did not name the message of the file.
  file(
    params: Timed<{
      chatId: string;
      clientId: string;
      name: string;
      data: string;
      replyTo?: string;
      threadRoot?: string;
    }>,
  ): Promise<{ messageId: string | null }>;
  // Optional. Gives the chat of message messageId, a message the owner sent, the role on each doc that the channel finds in it, and
  // resolves to what became of each. It rejects only when it could not list the docs. Without it, a draft cannot ask for docs to be opened.
  docAccess?(params: Timed<{ messageId: string; role: 'view' | 'edit' }>): Promise<{ docs: DocGrant[] }>;
  // Optional. The same for the docs of a text that the owner sent without the channel, by Feishu's own API, whose id of it the channel does not
  // know. The text was sent at the time at (ms) to chat chatId, where a reply to message replyTo would go when given, inside the thread of
  // replyTo when thread is true, and links are the addresses in it. The channel finds it as the one message there that is the owner's and was
  // sent at that very time, and waits for it for up to half of timeoutMs, since it may reach the channel later than the control plane. It
  // opens nothing and rejects with the reason when there is none or more than one, or when the message has a doc that is not among links.
  // Without it, such a text goes out through the channel.
  docAccessAt?(
    params: Timed<{
      chatId: string;
      at: number;
      replyTo?: string;
      thread?: boolean;
      links: string[];
      role: 'view' | 'edit';
    }>,
  ): Promise<{ docs: DocGrant[] }>;
};
export type OwnerChannelFactory = (settings: unknown) => OwnerChannel | Promise<OwnerChannel>;
// The operations as the control plane asks them of a client (see ClientApi in link.ts): ownerMessage for message, and so on. docAccess is
// asked for on every machine, and a channel without it refuses. Whether a channel has docAccessAt is said in the hello of its client.
type Operation = 'message' | 'chat' | 'reply' | 'send' | 'image' | 'file' | 'docAccess' | 'docAccessAt';
export type OwnerApi = {
  [K in Operation as `owner${Capitalize<K>}`]: {
    params: Parameters<Required<OwnerChannel>[K]>[0];
    result: Awaited<ReturnType<Required<OwnerChannel>[K]>>;
  };
};
