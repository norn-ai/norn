import { titleOf } from '../feishu/attachments.ts';
import {
  contextBlock,
  chainHeader,
  threadHeader,
  contextLine,
  contextLimits,
  newestWithinLimits,
  seenUntil,
  speakerTag,
  unseenMessages,
  within,
} from '../feishu/thread-context.ts';
import { isOwner } from './access.ts';
import { brief } from './notices.ts';
import { agentNameOf } from './agent-name.ts';
import type { Store } from '../store/core.ts';
import type { App, Binding, Topic } from '../store/state.ts';
import type { Platforms } from '../feishu/platform.ts';
import type { ThreadMessage } from '../feishu/thread-messages.ts';
import type { Message } from './inbound.ts';

// What the agent is given for a message that only mentions the bot, which arrives without any text (see bareMention), and the title of a
// topic that such a message opens when the root post of its thread has no text to name it.
export const bareMentionText = '（只 @ 了机器人，没有写别的：请根据上面话题里的消息处理）';
export const bareMentionTitle = '话题里的消息';

export type ThreadContextDeps = {
  store: Store;
  threadMessages: Platforms['threadMessages'];
  replyChain: Platforms['replyChain'];
  message: Platforms['message'];
  members: Platforms['members'];
  threadTimeoutMs: () => number;
  attach: (a: App, t: Topic, msg: Message, cwd: string | undefined) => Promise<string>;
  update: (t: Topic, fields: Partial<Topic>) => void;
};

// Reads unseen Feishu thread messages and quoted reply chains to prepend as context before prompting an agent, resolves chat member names
// for speaker tags, and names topics opened by a bare @mention from their root post.
export class ThreadContext {
  declare private deps: ThreadContextDeps;

  constructor(deps: ThreadContextDeps) {
    this.deps = deps;
  }

  // Names topic t, which a bare mention in a thread opened under the fixed title, after what the root post of the thread says, in the way
  // a message names a topic (see titleOf). The title stays when the post has no text, when it cannot be read in time, and when something
  // else renamed the topic meanwhile. The launch of the agent may start before the post is read and then shows the fixed title as its
  // label; that is accepted, because preparing the workspace normally takes far longer than reading one message. Never rejects.
  async nameFromRoot(a: App, b: Binding, t: Topic, postId: string) {
    try {
      const root = await within(this.deps.threadTimeoutMs(), this.deps.message(a, postId));
      const title = root && titleOf(root);
      if (title && t.title === bareMentionTitle) this.deps.update(t, { title });
    } catch (e) {
      this.deps.store.log('话题上下文', `${a.name} → ${b.name}：没有读到话题的首条消息，${brief(e)}`, 'error');
    }
  }

  // The context of message msg, which is in a thread: the messages of the thread that the agent of topic t was not given before, as the
  // text to put in front of the message, and the time up to which the thread is given with it (the topic records it once the message has
  // reached the agent). The attachments of those messages are written like those of msg (see Attachments.attach). Resolves to nothing when reading the
  // thread fails or takes too long, which is logged once: the message is given to the agent without context. Never rejects.
  async thread(a: App, b: Binding, t: Topic, msg: Message, cwd: string | undefined) {
    try {
      const after = t.contextAt ?? t.createdAt;
      const read = await within(
        this.deps.threadTimeoutMs(),
        this.deps.threadMessages(a, msg.messageId, { after, limit: contextLimits.fetched }),
      );
      const unseen = unseenMessages(read.messages, a, t, {
        messageId: msg.messageId,
        after,
        held: t.messageIds,
        alreadyInContext: msg.contextMessageId,
      });
      const names = await this.writersOf(a, t, unseen);
      const tag = (m: ThreadMessage) => speakerTag(a, m, names);
      const { chosen, omitted } = newestWithinLimits(unseen, (m) => contextLine(tag(m), m.content));
      const lines: string[] = [];
      for (const m of chosen) lines.push(contextLine(tag(m), await this.deps.attach(a, t, m, cwd)));
      return {
        text: lines.length
          ? contextBlock(lines, { header: threadHeader, omitted, truncated: read.truncated })
          : undefined,
        seenUntil: seenUntil(read.messages, msg.messageId, chosen),
      };
    } catch (e) {
      this.deps.store.log('话题上下文', `${a.name} → ${b.name}：没有读到话题里的其他消息，${brief(e)}`, 'error');
    }
  }

  // The context of message msg, which opens topic t by quoting a chain of replies outside any thread (see Message.inReplyChain): the root
  // of the chain, and the replies of the chain before msg as far as the limits of the context allow, as the text to put in front of the
  // message. The root is always given, since it is usually the question itself; the limits apply to the replies. The root and the replies
  // are left out when they are the post of a schedule that msg.context holds already. The attachments of the messages are written like
  // those of msg (see Attachments.attach). Resolves to nothing when the chain has nothing but msg or cannot be read in time, which is logged once: the
  // message is given to the agent without context. Never rejects.
  async chain(a: App, b: Binding, t: Topic, msg: Message, cwd: string | undefined) {
    const { rootId, before } = msg.inReplyChain!;
    try {
      const read = await within(
        this.deps.threadTimeoutMs(),
        this.deps.replyChain(a, t.chatId, rootId, { before, limit: contextLimits.messages }),
      );
      const given = (m: ThreadMessage) => m.messageId !== msg.messageId && m.messageId !== msg.contextMessageId;
      const root = read.root && given(read.root) ? read.root : undefined;
      const replies = read.messages.filter(given).reverse();
      const names = await this.writersOf(a, t, root ? [root, ...replies] : replies);
      const tag = (m: ThreadMessage) => speakerTag(a, m, names);
      const line = async (m: ThreadMessage) => contextLine(tag(m), await this.deps.attach(a, t, m, cwd));
      const { chosen, omitted } = newestWithinLimits(replies, (m) => contextLine(tag(m), m.content));
      const first = root && (await line(root));
      const lines: string[] = [];
      for (const m of chosen) lines.push(await line(m));
      if (!first && !lines.length) return undefined;
      return contextBlock(lines, { header: chainHeader, omitted, truncated: read.truncated, first });
    } catch (e) {
      this.deps.store.log('话题上下文', `${a.name} → ${b.name}：没有读到回复链里的其他消息，${brief(e)}`, 'error');
    }
  }

  // The names of the people who wrote messages, by open id, from the members of the chat of topic t; without the permission to read the
  // members, or when it fails, they are named by id (see speakerTag). Never rejects.
  async writersOf(a: App, t: Topic, messages: ThreadMessage[]) {
    const names = new Map<string, string>();
    if (!messages.some((m) => m.senderType === 'user' && !isOwner(a, m.senderId))) return names;
    try {
      for (const member of await within(this.deps.threadTimeoutMs(), this.deps.members(a, t.chatId)))
        names.set(member.openId, member.name);
    } catch (e) {
      this.deps.store.log('话题上下文', `${agentNameOf(t)}：没有读到群成员的名字，${brief(e)}`, 'error');
    }
    return names;
  }
}
