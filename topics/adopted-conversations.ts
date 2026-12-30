import { isRootWithdrawn } from '../feishu/platform.ts';
import { agentNameOf } from './agent-name.ts';
import { slash } from './commands.ts';
import { adoptedGone } from './lifecycle.ts';
import { brief } from './notices.ts';
import { mayRead } from './opened-topics.ts';
import { visibleTopics } from './storage.ts';
import type { Store } from './storage.ts';
import type { App, Binding } from '../feishu/contracts.ts';
import type { Topic } from './contracts.ts';
import type { Topics } from './topics.ts';

// How long what came for an ended topic waits for its conversation before the owner hears of it, and how long a notice that did not go out
// waits before it is tried again: the owner usually quits an agent to open its conversation again at once.
const tellAfterMs = 10 * 60000;

// The conversation of an agent that a topic took over: its machine, the kind of the agent, and the id that the agent gives it.
export type Conversation = { machineId: string; kind: string; conversation: string };

// The conversations of the agents that topics took over (see Adoption). The process of such an agent belongs to the owner, who quits it and
// opens the same conversation again in another one. The topic ends with the process and Bridge cannot start it again, but the conversation
// goes on: in the same topic once the owner adopts it again in the same chat (see restorable), or in another topic, in another chat or
// under another root. What comes for an ended topic is therefore for its conversation. It waits in the topic until the conversation is
// adopted again, or goes on to the open topic that has the conversation now (see passOn).
export class AdoptedConversations {
  #store: Store;
  #topics: Topics;

  constructor({ store, topics }: { store: Store; topics: Topics }) {
    this.#store = store;
    this.#topics = topics;
  }

  // Whether topic t adopted an agent and ended, so that what comes for it waits for its conversation. The topic of an /adopt that took over
  // no agent has no conversation.
  waits(t: Topic) {
    return t.state === 'closed' && !t.going && Boolean(t.adopted?.kind && t.machineId && t.conversation);
  }

  // Whether open topic self has the conversation of the topic with id id, so that it may do what only that topic may: it is that topic, or
  // that topic ended and what comes for it goes to self (see passOn).
  async standsFor(self: Topic, id: string) {
    if (self.id === id) return true;
    const from = this.#topics.find(id);
    if (!from || !this.waits(from)) return false;
    return (await this.#openOf(conversationOf(from))).includes(self) && this.#mayTake(from, self);
  }

  // The ended topic of binding b in which conversation goes on when an agent on it is adopted there: the one that ended last. There is none
  // while an open topic has the conversation, since the process that this topic holds is alive and the topic stays its own, and none when
  // the root message of that topic was withdrawn, since nothing can be posted under it.
  async restorable(a: App, b: Binding, conversation: Conversation): Promise<Topic | undefined> {
    const topics = this.#topics;
    for (const t of await this.#openOf(conversation)) {
      if ((await topics.statusOf(t)) !== 'closed') return undefined;
      // The process is gone, which the topic has not read yet.
      await topics.queue(t, () => topics.lifecycle.end(t, adoptedGone, 'Agent 会话已结束'));
    }
    let last: Topic | undefined;
    for (const t of visibleTopics(this.#store.data)) {
      if (t.bindingId !== b.id || !this.waits(t) || !same(conversationOf(t), conversation)) continue;
      if (!last || endOf(t) >= endOf(last)) last = t;
    }
    if (!last || last.rootWithdrawn) return undefined;
    if (!(await this.#rootGone(a, last))) return last;
    topics.update(last, { rootWithdrawn: true });
    return undefined;
  }

  // Whether the root message of topic t is known to be gone. Feishu that cannot be asked says nothing of it.
  async #rootGone(a: App, t: Topic) {
    try {
      return !(await this.#topics.deps.message(a, t.rootId));
    } catch (e) {
      return isRootWithdrawn(e);
    }
  }

  // In the queue of ended topic from: what waits in it goes to the open topic that has its conversation now, when that topic may take it
  // (see mayTake). Each input and each message leaves this topic as it enters the other, in one write, under the id that it has, so that a
  // restart neither loses it nor gives it twice. A message goes on only when an owner wrote it: one of a member was written to the agent in
  // that thread, and the other topic would take it for the owner's. What cannot go on waits here, and the owner hears of it after a while
  // (see tick).
  async passOn(from: Topic) {
    if (!this.waits(from) || !waitingIn(from)) return;
    const open = await this.#openOf(conversationOf(from));
    // The states are looked at again after the wait, right before the move.
    if (!this.waits(from)) return;
    const to = open.filter((t) => t.state === 'open' && this.#mayTake(from, t)).at(-1);
    if (to) this.#move(from, to);
    if (waitingIn(from) && !from.held)
      this.#topics.update(from, { held: { tellAt: this.#topics.now() + tellAfterMs } });
  }

  #move(from: Topic, to: Topic) {
    const inputs = from.carry ?? [];
    const messages = (from.pending ?? []).filter((m) => m.sender?.owner);
    if (!inputs.length && !messages.length) return;
    const carried = to.carry ?? [];
    to.carry = [...carried, ...inputs.filter((x) => !carried.some((y) => y.id === x.id))];
    for (const { id } of inputs) if (from.given?.[id]) to.given = { ...to.given, [id]: from.given[id] };
    // The messages of the thread before this one are not in the thread of the other topic.
    to.pending = [...(to.pending ?? []), ...messages.map(({ inThread: _, ...m }) => m)];
    const rest = (from.pending ?? []).filter((m) => !messages.includes(m));
    delete from.carry;
    delete from.given;
    if (rest.length) from.pending = rest;
    else {
      delete from.pending;
      delete from.held;
    }
    this.#store.save();
    this.#store.log('话题转交', `${agentNameOf(from)}：对话现在由话题「${to.title}」接管，等着的内容已转给它`);
    // Not awaited: this runs in the queue of from, and no queue waits for another one.
    void this.#topics.track(this.#topics.queue(to, () => this.#topics.lifecycle.giveWaiting(to)));
    for (const m of messages) void this.#topics.track(this.#topics.reactions.dropOf(from, m.messageId));
  }

  // Every ended topic in which something waits passes it on when it can (see passOn). Not awaited, since a caller may be in the queue of a
  // topic.
  passAllOn() {
    for (const t of visibleTopics(this.#store.data)) {
      if (this.waits(t) && waitingIn(t)) void this.#topics.track(this.#topics.queue(t, () => this.passOn(t)));
    }
  }

  // Every 10 seconds (see Topics.tick): what waits goes on when it can, and once it waited for tellAfterMs the owner hears of it, once until
  // the conversation is adopted again. Never rejects.
  tick() {
    for (const t of visibleTopics(this.#store.data)) {
      if (!this.waits(t) || !waitingIn(t)) continue;
      void this.#topics.track(
        this.#topics
          .queue(t, async () => {
            await this.passOn(t);
            await this.#tell(t);
          })
          .catch((e) => this.#store.log('话题转交', `${agentNameOf(t)}：${brief(e)}`, 'error')),
      );
    }
  }

  // In the queue of ended topic t: tells the owner that something waits in it, in its thread, or in person when the thread takes nothing,
  // as one whose root message was withdrawn, or belongs to a chat that the owner disabled. A notice that went out neither way is tried
  // again later.
  async #tell(t: Topic) {
    const now = this.#topics.now();
    if (!this.waits(t) || !t.held || t.held.told || now < t.held.tellAt) return;
    const text = await this.#heldText(t);
    const inThread = !t.rootWithdrawn && this.#topics.chats.of(t)?.enabled;
    let told = Boolean(inThread && (await this.#topics.notify(t, text)));
    if (!told) {
      try {
        await this.#topics.tellOwners(t.appId, `话题「${t.title}」：${text}`);
        told = true;
      } catch (e) {
        this.#store.log('话题转交', `${agentNameOf(t)}：没能告诉所有者有内容在等，${brief(e)}`, 'error');
      }
    }
    this.#topics.update(t, { held: told ? { ...t.held, told: true } : { tellAt: now + tellAfterMs } });
  }

  async #heldText(t: Topic) {
    const chat = `「${this.#topics.chats.of(t)?.name}」`;
    const again = `再在${chat}里发送 ${slash.adopt} 接管它，之后自动投递。`;
    const what = `有 ${waitingIn(t)} 条发给 Agent 的内容还没有投递`;
    if ((await this.#openOf(conversationOf(t))).length)
      return `${what}：原来的对话现在由另一个聊天里的话题接管，这里的内容不会转到那里。先在那个话题里发送 ${slash.release}，${again}`;
    return `${what}：原来的对话现在没有话题接管。在终端里打开它，${again}`;
  }

  // The open topics that have conversation, the oldest first (see latest). One whose agent went on to another conversation in its terminal,
  // as after /clear, has that one.
  async #openOf(conversation: Conversation) {
    const found: Topic[] = [];
    for (const t of visibleTopics(this.#store.data)) {
      if (t.state !== 'open' || t.adopted?.kind !== conversation.kind || t.machineId !== conversation.machineId)
        continue;
      if ((await this.#topics.conversationOf(t)) === conversation.conversation) found.push(t);
    }
    return found.sort((a, b) => (a.restoredAt ?? a.createdAt) - (b.restoredAt ?? b.createdAt));
  }

  // Whether topic to may take what came for topic from: only what the people who read the chat of to may read (see mayRead). What came in
  // the direct chat of the owner never goes into a group, nor does what came in one group go into another.
  #mayTake(from: Topic, to: Topic) {
    return mayRead(from, { chatId: to.chatId, direct: this.#topics.chats.of(to)?.chatType === 'p2p' });
  }
}

// The conversation of topic t, which adopted an agent and ended (see AdoptedConversations.waits).
const conversationOf = (t: Topic): Conversation => ({
  machineId: t.machineId!,
  kind: t.adopted!.kind!,
  conversation: t.conversation!,
});

const same = (a: Conversation, b: Conversation) =>
  a.machineId === b.machineId && a.kind === b.kind && a.conversation === b.conversation;

// A topic of an earlier release may have ended without a time.
const endOf = (t: Topic) => t.endedAt ?? t.createdAt;

// How many inputs and messages wait in topic t.
const waitingIn = (t: Topic) => (t.carry?.length ?? 0) + (t.pending?.length ?? 0);
