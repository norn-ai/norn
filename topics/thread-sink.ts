import { isSilentReply, noSupplement } from '../sessions/silent-reply.ts';
import { visibleTopics } from './storage.ts';
import { brief } from './notices.ts';
import { latestForTask } from './task-routing.ts';
import { sendReply } from '../feishu/reply-cards.ts';
import { openToMembers } from './access.ts';
import { withUploadedImages } from './reply-images.ts';
import { mentionMembers, membersOrNone, defaultMemberWaitMs } from '../feishu/mentions.ts';
import type { Store } from './storage.ts';
import type { App } from '../feishu/contracts.ts';
import type { Topic } from './contracts.ts';
import type { Platforms } from '../feishu/platform.ts';
import type { Sink } from '../tasks/task-types.ts';
// The sink that shows a task's output where the topic whose task it is talks: the agent's replies go there as cards (see Topics.pull), into
// the topic's thread, or for a session of the resident agent into the main flow of the direct chat (see Topics.post). Its address is the
// task id, from which it finds the topic, and what it sends is a reply ({text, truncated?}).
export const threadSinkName = 'thread';
// The first line of what an error says, as the logs show it.
// The sink of the topics in store: app(id) is the app of a topic and post(topic,{card}) posts where the topic talks and resolves to the id
// of the card's message (see Topics.post). members(app,chatId) lists the members of a chat; in a topic of a binding that is
// open to its members (see openToMembers), an @name in a reply that matches exactly one of them goes out as a mention (see mentionMembers),
// and a failing or slow lookup only leaves the names as text. In every other topic (a binding for the owners only, a direct chat, or a binding
// that is gone) the text goes out unchanged and the members are not even fetched: there the agent works for the owner and its reply is
// addressed to the owner, so an @name in it describes a person ("the draft mentions @Alice") and converting it would notify someone who was
// never meant to be called. In a group open to its members the agent's role prompts tell it to write @name to call people, so it converts there. It posts the cards of the reply (see sendReply) in order, and the first one that
// fails ends the reply: the cards after it are dropped rather than posted after a gap, and most failures (Feishu not connected) would meet
// them too. Before it makes the cards, the images that the text names are uploaded (see withUploadedImages): readImage(topic,path) reads a
// file on the machine of the topic, directoryOf(topic) is the directory there that a relative path starts from (see Topics.directoryOf),
// and uploadImage(app,content) uploads the file to Feishu as that app, resolving to the image_key. It resolves to the ids of the cards, and
// rejects with a message that says how many went out and why the next did not, which the core keeps as the delivery's error.
export function threadSink({
  store,
  app,
  post,
  members,
  directoryOf,
  readImage,
  uploadImage,
  memberWaitMs: waitMs = defaultMemberWaitMs,
}: {
  store: Pick<Store, 'data' | 'links'>;
  app: (id: string) => App;
  post: (t: Topic, content: { card: object }) => Promise<string>;
  members: Platforms['members'];
  directoryOf: (t: Topic) => Promise<string | undefined>;
  readImage: (t: Topic, path: string) => Promise<Buffer>;
  uploadImage: (a: App, content: Buffer) => Promise<string>;
  memberWaitMs?: number;
}): Sink {
  return {
    async send(to, body) {
      const ids: string[] = [];
      try {
        const t = latestForTask(visibleTopics(store.data), store.links, String(to));
        if (!t) throw Error('没有这个任务的话题：' + String(to));
        const replyBody = body as { text: string; truncated?: boolean };
        const { truncated } = replyBody;
        // TurnReplies delivers the marker only when a person expects an answer.
        // Change only the card, leaving the recorded message intact.
        const text = isSilentReply(replyBody) ? noSupplement : replyBody.text;
        const binding = store.data.bindings.find((b) => b.id === t.bindingId);
        // Only a reply with an @ in a binding open to its members asks for the members.
        const mentions = Boolean(binding && openToMembers(binding)) && text.includes('@');
        const chatMembers = mentions ? await membersOrNone(members(app(t.appId), t.chatId), waitMs) : [];
        const shown = await withUploadedImages(text, {
          read: (path) => readImage(t, path),
          upload: (content) => uploadImage(app(t.appId), content),
          directory: () => directoryOf(t),
        });
        const reply = {
          text: mentionMembers(shown.text, chatMembers),
          truncated,
          imageKeys: shown.imageKeys,
        };
        for await (const id of sendReply(reply, (card) => post(t, { card }))) ids.push(id);
        return ids;
      } catch (e) {
        throw Error(`${ids.length ? `只发出了前 ${ids.length} 张卡片` : '未发出'}，${brief(e)}`);
      }
    },
  };
}
