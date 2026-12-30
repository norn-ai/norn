import { isRootWithdrawn, messageUuid } from '../feishu/platform.ts';
import { agentNameOf } from './agent-name.ts';
import { slash } from './commands.ts';
import { adoptedGone } from './lifecycle.ts';
import { topicConsumer } from './topics.ts';
import { brief } from './notices.ts';
import { visibleTopics } from './storage.ts';
import { latestForTask } from './task-routing.ts';
import type { Store } from './storage.ts';
import type { App, Binding } from '../feishu/contracts.ts';
import type { Topic } from './contracts.ts';
import type { Topics } from './topics.ts';

// How long what came for an ended topic waits for its conversation before the owner hears of it, and how long a notice that did not go out
// waits before it is tried again: the owner usually quits an agent to open its conversation again at once.
const tellAfterMs = 10 * 60000;
// How long a takeover waits for the topic to read what its last session said, and how often it looks. The events are on disk, so this takes
// as long as the thread takes to show them.
const readOutMs = 60000;
const lookEveryMs = 20;

// The conversation of an agent that a topic took over: its machine, the kind of the agent, and the id that the agent gives it.
export type Conversation = { machineId: string; kind: string; conversation: string };

// The conversations of the agents that topics took over (see Adoption). The process of such an agent belongs to the owner, who quits it and
// opens the same conversation again in another one. The topic ends with the process and Bridge cannot start it again, but the topic goes on
// once the owner adopts the conversation again in the same chat (see restorable). What comes for an ended topic waits in it until then, and
// never goes to another topic: the people of another thread are not those whom it was written for, and only one topic may have it, or the
// agent would get it twice.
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
    return t.state === 'closed' && !t.going && hasConversation(t);
  }

  // The ended topic of binding b in which conversation goes on when an agent on it is adopted there: the one that ended last. There is none
  // while an open topic of b has the conversation, since the process that this topic holds is alive and the topic stays its own; none when
  // the root message of the topic was withdrawn, since nothing can be posted under it; and none when its task goes on elsewhere, since the
  // replies of the agent would go there (see task-routing.ts). The topics of an earlier release may share a task over several chats.
  async restorable(a: App, b: Binding, conversation: Conversation): Promise<Topic | undefined> {
    const topics = this.#topics;
    for (const t of await this.#openOf(conversation)) {
      if (t.bindingId !== b.id) continue;
      if ((await topics.statusOf(t)) !== 'closed') return undefined;
      // The process is gone, which the topic has not read yet. It ends once it does.
      await this.#readOut(t);
      await topics.queue(t, () => topics.lifecycle.end(t, adoptedGone, 'Agent 会话已结束'));
    }
    const last = this.#lastEnded(b.id, conversation);
    if (!last || last.rootWithdrawn || !this.#latestOfTask(last)) return undefined;
    if (this.#holdersOfTask(last).some((t) => t !== last && t.state === 'open')) return undefined;
    await this.#readOut(last);
    if (!(await this.rootGone(a, last))) return last;
    topics.update(last, { rootWithdrawn: true });
    return undefined;
  }

  // Resolves once topic t has read all that its last session said, which closed: only then the thread has the last replies of the agent, and
  // the topic knows which of its inputs the agent never got (see Topics.inputsFailed), which its next session is to get. Rejects when it
  // takes too long, so that the owner tries again.
  async #readOut(t: Topic) {
    const topics = this.#topics;
    const read = () => !t.session || topics.sessions.hasReadOut(t.session, topicConsumer(t.id));
    for (let waited = 0; !read(); waited += lookEveryMs) {
      if (waited >= readOutMs) throw Error(`${agentNameOf(t)}：话题还没有读完上一个会话的事件`);
      await new Promise((resolve) => setTimeout(resolve, lookEveryMs));
    }
  }

  // Whether the root message of topic t is known to be gone. Feishu that cannot be asked says nothing of it.
  async rootGone(a: App, t: Topic) {
    try {
      return !(await this.#topics.deps.message(a, t.rootId));
    } catch (e) {
      return isRootWithdrawn(e);
    }
  }

  #lastEnded(bindingId: string, conversation: Conversation) {
    let last: Topic | undefined;
    for (const t of visibleTopics(this.#store.data)) {
      if (t.bindingId !== bindingId || !this.waits(t) || !recorded(t, conversation)) continue;
      if (!last || endOf(t) >= endOf(last)) last = t;
    }
    return last;
  }

  // The topics that hold the task of topic t.
  #holdersOfTask(t: Topic) {
    const task = this.#store.links.idFor(t.id);
    if (!task) return [];
    const holders = this.#store.links.holders(task);
    return visibleTopics(this.#store.data).filter((x) => holders.has(x.id));
  }

  // Whether what the agent of topic t replies goes to the thread of t.
  #latestOfTask(t: Topic) {
    const task = this.#store.links.idFor(t.id);
    return !task || latestForTask(visibleTopics(this.#store.data), this.#store.links, task) === t;
  }

  // Whether ended topic t may still go on with its conversation, by the records (see restorable): no later topic of its chat has it.
  #mayGoOn(t: Topic) {
    if (t.rootWithdrawn || !this.#latestOfTask(t)) return false;
    const conversation = conversationOf(t);
    const open = visibleTopics(this.#store.data).some(
      (x) => x.state === 'open' && x.bindingId === t.bindingId && recorded(x, conversation),
    );
    return !open && this.#lastEnded(t.bindingId, conversation) === t;
  }

  // Every 10 seconds (see Topics.tick): the owner hears of what waited in an ended topic for tellAfterMs. Never rejects.
  tick() {
    for (const t of visibleTopics(this.#store.data)) {
      if (!this.waits(t) || !this.#untold(t)) continue;
      const tellAt = t.held?.tellAt;
      if (tellAt === undefined)
        this.#topics.update(t, { held: { ...t.held, tellAt: this.#topics.now() + tellAfterMs } });
      else if (this.#topics.now() >= tellAt)
        void this.#topics.track(
          this.#topics
            .queue(t, () => this.#tell(t))
            .catch((e) => this.#store.log('话题转交', `${agentNameOf(t)}：${brief(e)}`, 'error')),
        );
    }
  }

  // Whether something waits in ended topic t that the owner has yet to hear of. The owner hears once that something waits for the
  // conversation to be adopted again. What will never be given is lost to the agent, so there the owner hears of all of it.
  #untold(t: Topic) {
    const waiting = waitingIn(t);
    const told = t.held?.told;
    if (!waiting || told === undefined) return waiting > 0;
    return waiting > told && !this.#mayGoOn(t);
  }

  // In the queue of ended topic t: tells the owner what waits in it, in its thread, or in person when the thread takes nothing, as one whose
  // root message was withdrawn, or belongs to a chat that the owner disabled. A notice that went out neither way is tried again later.
  async #tell(t: Topic) {
    if (!this.waits(t) || !this.#untold(t) || this.#topics.now() < (t.held?.tellAt ?? 0)) return;
    const waiting = waitingIn(t);
    const mayGoOn = this.#mayGoOn(t);
    const text = mayGoOn ? await this.#waitingText(t) : lostText(waiting);
    const inThread = !t.rootWithdrawn && this.#topics.chats.of(t)?.enabled;
    // Names what the owner hears of now, the same for a try that a stop of the control plane cut short: what waits is told once each time that
    // the topic ended, and what will never be given is told again when there is more of it.
    const telling = `held ${t.id} ${endOf(t)} ${t.held?.told ?? 'first'}`;
    let sent = Boolean(inThread && (await this.#topics.notify(t, text, messageUuid(telling))));
    if (!sent) {
      try {
        await this.#topics.tellOwners(t.appId, `话题「${t.title}」：${text}`, telling);
        sent = true;
      } catch (e) {
        this.#store.log('话题转交', `${agentNameOf(t)}：没能告诉所有者有内容在等，${brief(e)}`, 'error');
      }
    }
    if (sent) this.#topics.update(t, { held: { told: mayGoOn ? 0 : waiting } });
    else this.#topics.update(t, { held: { ...t.held, tellAt: this.#topics.now() + tellAfterMs } });
  }

  async #waitingText(t: Topic) {
    const chat = `「${this.#topics.chats.of(t)?.name}」`;
    const again = `再在${chat}里发送 ${slash.adopt} 接管它，之后自动投递。`;
    const what = `有 ${waitingIn(t)} 条发给 Agent 的内容还没有投递`;
    if ((await this.#openOf(conversationOf(t))).length)
      return `${what}：原来的对话现在由另一个聊天里的话题接管，这里的内容不会转到那里。先在那个话题里发送 ${slash.release}，${again}`;
    return `${what}：原来的对话现在没有话题接管。在终端里打开它，${again}`;
  }

  // The open topics that have conversation. One whose agent went on to another conversation in its terminal, as after /clear, has that one.
  async #openOf(conversation: Conversation) {
    const found: Topic[] = [];
    for (const t of visibleTopics(this.#store.data)) {
      if (t.state !== 'open' || t.adopted?.kind !== conversation.kind || t.machineId !== conversation.machineId)
        continue;
      if ((await this.#topics.conversationOf(t)) === conversation.conversation) found.push(t);
    }
    return found;
  }
}

const lostText = (waiting: number) =>
  `有 ${waiting} 条发给 Agent 的内容没有投递，以后也不会投递：这个话题不会再被接回。需要这些内容时，请在接管这段对话的话题里让 Agent 重新查看。`;

const hasConversation = (t: Topic) => Boolean(t.adopted?.kind && t.machineId && t.conversation);

// The conversation that topic t recorded, which adopted an agent (see hasConversation).
const conversationOf = (t: Topic): Conversation => ({
  machineId: t.machineId!,
  kind: t.adopted!.kind!,
  conversation: t.conversation!,
});

// Whether conversation is the one that topic t recorded.
export const recorded = (t: Topic, { machineId, kind, conversation }: Conversation) =>
  t.machineId === machineId && t.adopted?.kind === kind && t.conversation === conversation;

// A topic of an earlier release may have ended without a time.
const endOf = (t: Topic) => t.endedAt ?? t.createdAt;

// How many inputs and messages wait in topic t, with those that its last session had and that the topic has yet to read the outcome of.
const waitingIn = (t: Topic) => {
  const messages = new Set([...(t.pending ?? []), ...(t.unread ?? [])].map((m) => m.messageId));
  return (t.carry?.length ?? 0) + messages.size;
};
