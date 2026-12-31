import { visibleTopics } from './storage.ts';
import { uuid } from '../store/core.ts';
import {
  picker,
  adoptedPicker,
  expiredPicker,
  expiredPickerNotice,
  restoredPicker,
  intro,
  nameOf,
  stillChosen,
  chosen,
  isCandidate,
  isOffered,
  unreportedNotice,
  unreadableNotice,
} from '../feishu/adoption.ts';
import { isUnreadable, lacksConversation } from '../capabilities/machine-agents.ts';
import { latest } from './task-routing.ts';
import { recorded, type Conversation } from './adopted-conversations.ts';
import { slash } from './commands.ts';
import { threadSinkName } from './thread-sink.ts';
import { agentNameOf } from './agent-name.ts';
import { pluginLabel, topicLabels } from './topics.ts';
import { brief, toast } from './notices.ts';
import { notice } from '../feishu/message-cards.ts';
import { messageUuid, passesLater } from '../feishu/platform.ts';
import type { Store } from './storage.ts';
import type { App, Binding } from '../feishu/contracts.ts';
import type { Machine } from '../capabilities/contracts.ts';
import type { Takeover, Topic } from './contracts.ts';
import type { AgentReply, ProcessInfo } from '../capabilities/machine-agents.ts';
import type { Click } from '../feishu/request-cards.ts';
import type { Choice, Candidate, Offered, Group } from '../feishu/adoption.ts';
import type { Inbound } from './inbound.ts';
import type { Topics } from './topics.ts';

const pickerLifetime = 60 * 60 * 1000;
const unchosen = '请选择要接管的 Agent';
const replaced = '所选的 Agent 已退出或已被替换，请重新选择';
const repliesMissing = '接管之前的部分回复可能没有补上';
// Why a topic does not take over an agent after all, whose session was open already: what the topic is for went meanwhile. The agent was let
// go. The message says it to the owner on the picker, and to the agent of a norn task bind.
class TakeoverRefused extends Error {}
const bindingGone = '这个聊天的绑定已停用或删除，没有接管 Agent';
const rootGone = '这个话题的第一条消息已撤回，没有接管 Agent';
const earlierRootGone = '原来的话题的第一条消息已撤回，没有接管 Agent。再试一次会新建话题';
// Why a takeover of the chosen agent failed with e, as the picker says it.
function failureNotice(e: Error & { code?: unknown }) {
  if (e instanceof TakeoverRefused) return e.message;
  if (lacksConversation(e)) return unreportedNotice;
  if (isUnreadable(e)) return unreadableNotice;
  return e.message.includes('已更换') ? replaced : '接管失败，请稍后重试';
}

// What norn task bind links its agent to: the title of the topic, and post, which posts the root message of the topic in its chat and
// resolves to its id.
export type Bind = { title: string; post: () => Promise<string> };
// The topic of the /adopt whose picker offered an agent, and what this picker shows once a topic took the agent over: a new one, or the
// earlier one that is given.
type Asked = { topic: string; card: (earlier?: Topic) => Promise<object> };
// What norn task bind tells an agent that a topic holds already, or that another bind or an adoption from a card is taking over now.
export const inTopicAlready = '这个 Agent 已经属于一个飞书话题，不用再绑定';
// What it tells an agent that has reported no conversation (see isOffered in feishu/adoption.ts). The agent that runs the command has had a
// message already, so for a Codex only starting it anew helps, which it cannot do itself.
const unreportedBind =
  '这个 Agent 没有上报会话 ID，不能绑定话题。如果是 Codex，请所有者在终端里退出它，用 codex resume --no-daemon <会话 ID> 接着这个会话，再绑定；其他 Agent 收到第一条消息后才上报，稍后再试一次';
// What it tells an agent whose records its machine cannot read.
const unreadableBind = '读不了这个 Agent 的会话记录，它的回复转发不出来，不能绑定话题';
// The error of a bind whose takeover failed with e, as the agent reads it.
function bindFailure(e: Error & { code?: unknown }) {
  if (lacksConversation(e)) return Error(unreportedBind);
  return isUnreadable(e) ? Error(unreadableBind) : e;
}

// /adopt and norn task bind from an agent outside any session: a topic takes over an agent that runs in a terminal, which the topics plugin
// did not start, as an adopted session (see Sessions.open). The picker offers the agents of the machines that nothing holds; the owner's
// choice opens the session, and /release lets the agent go again. The topic has no workspace: the agent's directory is not the plugin's to
// remove. A conversation that a topic of the same chat had before goes on in that topic (see AdoptedConversations.restorable): the topic
// keeps its id, its thread, its title and its task, and with them all that others hold of it.
//
// An agent is taken over whole or not at all (see Takeover). Until the topic records that it has the agent, anything that fails lets the agent
// go and leaves the topic as it was. From then on the agent is taken over, whatever fails, and each step that is left is tried again until it
// is done. A stop of the control plane at any point changes nothing of this.
//
// It is kept separate from Topics because its picker cards and its claims in flight have their own lifecycle.
export class Adoption {
  // In memory: the picker clicks being handled, by '<topic id> adopt'; the agents being taken over now, as '<machine id> <ref>', which a
  // second adoption must not take while the first is under way; the topics whose takeover is being gone on with; and a counter that numbers
  // picker drawings.
  readonly answering = new Map<string, Promise<unknown>>();
  #claims = new Set<string>();
  #resuming = new Set<string>();
  #renders = 0;
  #store: Store;
  #topics: Topics;

  constructor({ store, topics }: { store: Store; topics: Topics }) {
    this.#store = store;
    this.#topics = topics;
  }

  get #deps() {
    return this.#topics.deps;
  }

  // At the start of the topics: goes on with the takeovers that the stop of the control plane cut short (see goOn).
  async start() {
    await Promise.all(this.#left().map((t) => this.#resume(t)));
  }

  // Every 10 seconds (see Topics.tick): goes on with the takeovers that have steps left. Never rejects.
  tick() {
    for (const t of this.#left()) void this.#topics.track(this.#resume(t));
  }

  // Both startup and ticks finish interrupted takeovers and expire abandoned pickers.
  #left() {
    const now = this.#topics.now();
    return this.#store.data.topics.filter((t) => t.takeover || t.adopted?.expiredPicker || this.#expired(t, now));
  }

  #expired(t: Topic, now: number) {
    return t.state === 'choosing' && now - t.createdAt >= pickerLifetime;
  }

  // A takeover can be on another topic when the choice restores a conversation. Its picker still belongs to that takeover.
  #inUse(t: Topic) {
    return Boolean(t.takeover) || this.#store.data.topics.some((x) => x.takeover?.picker?.topic === t.id);
  }

  // In the same queue as the click. Close before contacting Feishu, which can still be offline at startup.
  async #expire(t: Topic) {
    if (t.going) return;
    if (this.#expired(t, this.#topics.now()) && !this.#inUse(t)) {
      this.#topics.update(t, {
        state: 'closed',
        endedAt: this.#topics.now(),
        adopted: { expiredPicker: t.adopted?.picker },
      });
    }
    const id = t.adopted?.expiredPicker;
    if (!id) return;
    try {
      await this.#deps.updateCard(this.#deps.app(t.appId), id, expiredPicker());
    } catch (e) {
      if (passesLater(e)) return;
      this.#store.log('话题接管', `${agentNameOf(t)}：接管卡片未能更新，${brief(e)}`, 'error');
    }
    this.#topics.update(t, { adopted: {} });
  }

  // Goes on with the takeover of topic t in its queue, behind the one that may be under way there. Never rejects: what fails is tried again.
  async #resume(t: Topic) {
    if (this.#resuming.has(t.id)) return;
    this.#resuming.add(t.id);
    try {
      await this.#topics.queue(t, async () => {
        await this.#goOn(t);
        await this.#expire(t);
      });
    } catch (e) {
      this.#store.log('话题接管', `${agentNameOf(t)}：接管没有做完，${brief(e)}，稍后再试`, 'error');
    } finally {
      this.#resuming.delete(t.id);
    }
  }

  // In the queue of topic t: goes on with its takeover, if there is one on record that something cut short. Once the topic has the agent, what
  // is left is done (see finish). Before that, the topic takes over the session that was opened for it (see take), and the picker says so when
  // it does not; no session leaves things as they were before, and the owner chooses again.
  async #goOn(t: Topic) {
    if (!t.takeover) return;
    if (t.takeover.taken) return this.#finish(t);
    const asked = this.#askedBy(t);
    const session = await this.#topics.lifecycle.leftOpen(t);
    if (!session) return this.#drop(t);
    try {
      await this.#take(t, session);
    } catch (e) {
      if (!(e instanceof TakeoverRefused)) throw e;
      this.#store.log('话题接管', `${agentNameOf(t)}：${e.message}`, 'error');
      if (asked?.state === 'choosing') await this.#redraw(this.#deps.app(asked.appId), asked, e.message);
    }
  }

  // The topic of the /adopt whose picker offered the agent that topic t takes over; none for norn task bind, and none once it goes.
  #askedBy(t: Topic) {
    const { picker } = t.takeover!;
    return picker && visibleTopics(this.#store.data).find((x) => x.id === picker.topic);
  }

  // /adopt as the root message msg of binding b: a topic that waits for the owner's choice, with the picker of the agents that can be taken
  // over in its thread. A picker that Feishu refused closes the topic. Never rejects.
  offer(a: App, b: Binding, msg: Inbound) {
    const t = this.#unlinked(a, b, msg.messageId);
    this.#store.data.topics.push(t);
    this.#store.save();
    return this.#topics
      .queue(t, async () => {
        const card = picker(await this.candidates(), ++this.#renders);
        try {
          this.#topics.update(t, { adopted: { picker: await this.#deps.reply(a, t.chatId, t.rootId, { card }) } });
          this.#store.log('话题接管', `${b.name}：已发送可接管的 Agent 列表`);
        } catch (e) {
          this.#topics.update(t, { state: 'closed' });
          this.#store.log('话题接管', `${b.name}：可接管的 Agent 列表未发出，${brief(e)}`, 'error');
        }
      })
      .catch((e) => this.#store.log('话题接管', `${b.name}：${brief(e)}`, 'error'));
  }

  // A topic of binding b whose root is message rootId that waits for an agent to adopt.
  #unlinked(a: App, b: Binding, rootId: string): Topic {
    return {
      id: uuid(),
      bindingId: b.id,
      appId: a.id,
      chatId: b.chatId,
      rootId,
      title: '接管 Agent',
      state: 'choosing',
      error: '',
      messageIds: [rootId],
      reactions: [],
      cards: [],
      adopted: {},
      createdAt: this.#topics.now(),
    };
  }

  // Whether the thread of topic t, which is about to take over an agent, gets what the agent said before: only a new topic in a direct chat
  // does. Nothing tells in which chat a reply was said, and one of the direct chat of the owner must not reach the people of a group. The
  // thread of a topic that goes on with its conversation has the replies that belong there.
  #catchesUp(t: Topic) {
    const b = this.#store.data.bindings.find((x) => x.id === t.bindingId);
    return b?.chatType === 'p2p' && !this.#topics.conversations.waits(t);
  }

  // In the queue of topic t: takes over agent x of machine m in an adopted session of the topic, named name, under title. The thread hears
  // where the agent works, and one that catches up (see catchesUp) gets the latest reply of the agent as well. A takeover from a picker
  // names in shown the reference of the agent that the picker showed, which tells how far the owner has seen its replies (see attach in
  // machines/agent-runtime.ts): a thread that catches up gets those that came since, and any other only what the agent says from now on. The
  // session opens as a start of the topic opens one (see Lifecycle.openSession), with the topic as a consumer from its first event, so that
  // the topic reads its close also when the agent goes right after it was taken over. Rejects when the topic does not have the agent (see
  // take).
  async #link(
    a: App,
    t: Topic,
    m: Machine,
    x: Offered,
    { name, title, asked, shown }: { name: string; title: string; asked?: Asked; shown?: string },
  ) {
    const goesOn = this.#topics.conversations.waits(t);
    const catchesUp = this.#catchesUp(t);
    const ref = catchesUp && shown ? shown : x.ref;
    const notices: string[] = [];
    let lastReply: AgentReply | null = null;
    if (catchesUp) {
      try {
        lastReply = await this.#deps.agents.latestReply(m, { ref });
      } catch (e) {
        notices.push(repliesMissing);
        this.#store.log('话题接管', `${a.name}：未能读取最近一条回复，${brief(e)}`, 'error');
      }
    }
    notices.unshift(intro(m, x, name, lastReply));
    this.#topics.update(t, {
      takeover: {
        becomes: { machineId: m.id, title, ...(x.cwd && { cwd: x.cwd }), conversation: x.resume, kind: x.kind },
        ...(asked && { picker: { topic: asked.topic, card: await asked.card(goesOn ? t : undefined) } }),
        notices,
        ...(lastReply && { reply: { text: lastReply.text } }),
      },
    });
    let session: string;
    try {
      session = await this.#topics.lifecycle.openSession(t, {
        title,
        labels: topicLabels(t.id),
        agent: { machine: m.id, adopt: ref },
      });
    } catch (e) {
      this.#drop(t);
      throw e;
    }
    await this.#take(t, session);
  }

  // In the queue of topic t, for whose takeover session was opened: the topic has the agent and is open, and the rest follows (see finish). A
  // new topic may go on with the task of an earlier one (see continued). Opening the session took a while, so what the topic is for is
  // looked at once more: when its chat was disabled or unbound, or its root message was withdrawn, the agent is let go, the topic is left as
  // it was, and this rejects with TakeoverRefused. Any other failure leaves the takeover to be gone on with at the next tick.
  async #take(t: Topic, session: string) {
    const conversations = this.#topics.conversations;
    const goesOn = conversations.waits(t);
    const servesTopic = () => !t.going && this.#store.data.bindings.some((b) => b.id === t.bindingId && b.enabled);
    const withdrawn = servesTopic() && (await conversations.rootGone(this.#deps.app(t.appId), t));
    const { repliesIncomplete } = await this.#deps.sessions.get(session);
    // Nothing is waited for from here until the topic is recorded as open, so that what is found here holds then.
    if (!servesTopic() || withdrawn) {
      await this.#deps.sessions.close(session, 'release');
      if (withdrawn && goesOn) this.#topics.update(t, { rootWithdrawn: true });
      this.#drop(t);
      throw new TakeoverRefused(withdrawn ? (goesOn ? earlierRootGone : rootGone) : bindingGone);
    }
    const takeover = t.takeover!;
    const { kind, ...becomes } = takeover.becomes;
    const notices = [...takeover.notices];
    if (this.#catchesUp(t) && repliesIncomplete && !notices.includes(repliesMissing)) notices.push(repliesMissing);
    const earlier = goesOn ? undefined : this.#continued(t, takeover.becomes);
    if (earlier) this.#store.links.link(t.id, earlier);
    const { released: _, ...adopted } = t.adopted!;
    delete t.endedAt;
    delete t.held;
    this.#topics.update(t, {
      ...becomes,
      adopted: { ...adopted, kind },
      state: 'open',
      session,
      error: '',
      takeover: { ...takeover, notices, taken: true },
    });
    const how = goesOn ? '，接回原来的话题' : earlier ? '，延续此前话题的任务' : '';
    this.#store.log('话题接管', `${agentNameOf(t)}：已接管 Agent${how}`);
    await this.#finish(t);
  }

  // In the queue of topic t, whose takeover comes to nothing: the topic is what it was before. That of a norn task bind ends, since it has no
  // picker to choose from again. The cleanup of a topic whose binding was removed waited for this (see Lifecycle.cleanUp).
  #drop(t: Topic) {
    delete t.takeover;
    if (t.state === 'choosing' && !t.adopted!.picker) this.#topics.update(t, { state: 'closed' });
    else this.#store.save();
    if (t.going) void this.#topics.track(this.#topics.lifecycle.cleanUp(t));
  }

  // In the queue of topic t, which has the agent: does what is left of its takeover. The picker shows it, the thread hears it, and the topic
  // reads the session, which gets what waited. The agent does not wait for Feishu, nor Feishu for the session layer. The next tick tries what
  // could not be done now again (see tick). Never rejects.
  async #finish(t: Topic) {
    if (t.going) return;
    const shown = await this.#showTaken(t);
    const heard = await this.#sayTaken(t);
    const given = await this.#give(t);
    if (!shown || !heard || !given) return;
    delete t.takeover;
    this.#store.save();
  }

  // Notes that fields of the takeover of topic t are what is left of it.
  #leave(t: Topic, fields: Partial<Takeover>) {
    this.#topics.update(t, { takeover: { ...t.takeover!, ...fields } });
  }

  // The picker that offered the agent of topic t shows who took it over, and with which topic. The topic of the /adopt ends when the
  // conversation goes on in another one, since its thread is about nothing else. When Feishu refuses to draw that picker again, a card in the
  // thread says it. Resolves to whether nothing is left of this. Never rejects.
  async #showTaken(t: Topic) {
    const asked = this.#askedBy(t);
    if (!asked) return true;
    if (asked !== t && asked.state === 'choosing')
      this.#topics.update(asked, { state: 'closed', endedAt: this.#topics.now() });
    const { card } = t.takeover!.picker!;
    try {
      await this.#deps.updateCard(this.#deps.app(asked.appId), asked.adopted!.picker!, card);
    } catch (e) {
      if (passesLater(e)) return false;
      this.#store.log('话题接管', `${agentNameOf(t)}：接管卡片未能更新，${brief(e)}`, 'error');
      if (asked !== t) await this.#postTaken(asked, card, messageUuid('taken over', t.session!, 'picker'));
    }
    this.#leave(t, { picker: undefined });
    return true;
  }

  // Posts card, which says where a conversation goes on, in the thread of the /adopt of topic asked, once for key. Never rejects.
  async #postTaken(asked: Topic, card: object, key: string) {
    try {
      await this.#topics.post(asked, { card }, { uuid: key });
    } catch (e) {
      this.#store.log('话题接管', `${agentNameOf(asked)}：没能说明已接回原来的话题，${brief(e)}`, 'error');
    }
  }

  // The thread of topic t hears that the topic took the agent over, and gets the latest reply of the agent. A notice that went out as the
  // control plane stopped goes out under the same uuid again, which Feishu posts once. The thread of a topic that ended before Feishu could be
  // reached has said that the agent is gone, and hears nothing of this any more. Resolves to whether nothing is left of this. Never rejects.
  async #sayTaken(t: Topic) {
    while (t.state === 'open' && t.takeover!.notices.length) {
      const [text, ...rest] = t.takeover!.notices;
      try {
        const key = messageUuid('taken over', t.session!, rest.length);
        await this.#topics.post(t, { card: notice(text) }, { uuid: key });
      } catch (e) {
        if (passesLater(e)) return false;
        this.#store.log('话题通知', `${agentNameOf(t)}：${brief(e)}`, 'error');
      }
      this.#leave(t, { notices: rest });
    }
    const { reply } = t.takeover!;
    if (t.state === 'open' && reply) {
      await this.#relay(t, reply);
      this.#leave(t, { reply: undefined });
    }
    return true;
  }

  // Topic t reads its session, and what waits for the session goes to it, while the topic is open. Resolves to whether nothing is left of
  // this. Never rejects.
  async #give(t: Topic) {
    if (t.state !== 'open') return true;
    try {
      await this.#topics.readSession(t, t.session!);
      await this.#topics.lifecycle.handOn(t, t.session!);
      return true;
    } catch (e) {
      this.#store.log('话题接管', `${agentNameOf(t)}：等着的内容还没有交给 Agent，${brief(e)}，稍后再试`, 'error');
      return false;
    }
  }

  // Posts the latest reply of the agent of topic t in its thread, as a reply of the agent (see TopicEvents). It becomes an output of the task
  // once, also when the control plane stops before it went out. Never rejects.
  async #relay(t: Topic, { text, output }: NonNullable<Takeover['reply']>) {
    try {
      const tasks = this.#topics.tasks;
      const task = this.#topics.task(t);
      if (tasks.state(task) !== 'open') tasks.reopen(task, 'the agent replied again');
      if (!output) {
        output = tasks.addOutput(task, { text }).id;
        this.#leave(t, { reply: { text, output } });
      }
      const d = await tasks.deliver(output, { sink: threadSinkName, to: task });
      if (d.state === 'failed') this.#store.log('话题通知', `${agentNameOf(t)}：${d.error}`, 'error');
    } catch (e) {
      this.#store.log('话题通知', `${agentNameOf(t)}：${brief(e)}`, 'error');
    }
  }

  // In the chat of binding b: takes over agent x of machine m, called name, in the topic that had its conversation there, which goes on under
  // its title (see AdoptedConversations.restorable). Resolves to that topic, or to nothing when there is none and a new topic takes the
  // agent over.
  async #restored(
    a: App,
    b: Binding,
    m: Machine,
    x: Offered,
    { name, asked }: { name: string; asked?: Asked },
  ): Promise<Topic | undefined> {
    const conversations = this.#topics.conversations;
    const t = await conversations.restorable(a, b, { machineId: m.id, kind: x.kind, conversation: x.resume });
    if (!t) return undefined;
    const linked = await this.#topics.queue(t, async () => {
      // Another process of the conversation may have been taken over in this topic meanwhile.
      await this.#goOn(t);
      if (!conversations.waits(t)) return false;
      await this.#link(a, t, m, x, { name, title: t.title, asked });
      return true;
    });
    return linked ? t : undefined;
  }

  // norn task bind from agent, an agent on machine m that no session held as the command began: the topic of binding b that had its
  // conversation takes it over (see restored), or a new topic, titled title, whose root post makes (see link). The plugins refuse the agents
  // of their sessions before (see Commands.guard). Another bind or an adoption from a card may take the agent while this one waits for the
  // list of agents, so once the list is there this refuses an agent that is being taken over now or that a session holds by then, as the
  // adoption from a card does; and an agent that cannot be taken over, saying why. The root is posted only once the agent can be taken over
  // and no topic had its conversation. Resolves to the topic.
  async bind(a: App, b: Binding, m: Machine, agent: string, { title, post }: Bind): Promise<Topic> {
    const agents = await this.#deps.agents.list(m);
    if (this.#held(m.id, agent)) throw Error(inTopicAlready);
    const x = agents.find((y) => (y.attached ? y.displayRef : y.ref) === agent);
    if (x?.attached) throw Error(inTopicAlready);
    if (!x || !isCandidate(x)) throw Error(`${agent} 不是能绑定的 Agent：只支持 Claude、Codex 和 Antigravity`);
    if (!isOffered(x)) throw Error(unreportedBind);
    const called = nameOf(this.#shown(m, agents), x);
    const hold = m.id + ' ' + agent;
    this.#claims.add(hold);
    try {
      let restored;
      try {
        restored = await this.#restored(a, b, m, x, { name: called });
      } catch (e) {
        throw bindFailure(e);
      }
      if (restored) return restored;
      const root = await post();
      const t = this.#unlinked(a, b, root);
      this.#store.data.topics.push(t);
      this.#store.save();
      try {
        await this.#topics.queue(t, () => this.#link(a, t, m, x, { name: called, title }));
      } catch (e) {
        throw bindFailure(e);
      }
      return t;
    } finally {
      this.#claims.delete(hold);
    }
  }

  // The agents of each enabled machine that the picker shows, with a machine whose agents could not be read marked as failed.
  candidates(): Promise<Group[]> {
    return Promise.all(
      this.#store.data.machines
        .filter((m) => m.enabled)
        .map(async (machine) => {
          let agents;
          try {
            agents = await this.#deps.agents.list(machine);
          } catch (e) {
            this.#store.log('话题接管', `${machine.name}：${brief(e)}`, 'error');
            return { machine, failed: true, agents: [] };
          }
          const shown = this.#shown(machine, agents);
          return { machine, failed: false, agents: shown.map((x) => ({ agent: x, name: nameOf(shown, x) })) };
        }),
    );
  }

  // The agents among agents of machine m that the picker shows: of a known kind, not hidden, and held by nothing. It offers those of them
  // that can be taken over (see isOffered) and says why the others cannot be.
  #shown(m: Machine, agents: ProcessInfo[]) {
    return agents.filter((x): x is Candidate => isCandidate(x) && !x.hidden && !this.#held(m.id, x.ref));
  }

  // Whether the agent ref of machine m is being taken over now or a session holds it.
  #held(m: string, ref: string) {
    return this.#claims.has(m + ' ' + ref);
  }

  // The directory that the agent of adopted topic t works in: the one that the runtime reported for the agent as the topic took it over
  // (see link). A topic that took its agent over before norn-ebdfd59e95ee has none: those releases read the directory from the agent at
  // every message, and the update to norn-ebdfd59e95ee took their agents over again without recording one. Such a topic reads it from the
  // list of its machine, as the agent that its session holds, and records it. Resolves to nothing when the list shows no directory for that
  // agent; rejects when the machine cannot be read.
  async directoryOf(t: Topic) {
    if (t.cwd || !t.session) return t.cwd;
    const m = this.#topics.machineOf(t);
    const agents = await this.#deps.agents.list(m);
    const agent = agents.find((x) => {
      if (!x.attached) return false;
      try {
        return this.#deps.sessions.caller(m.id, x.process).session === t.session;
      } catch (e) {
        if (e.code === 'process_not_found') return false;
        throw e;
      }
    });
    if (agent?.cwd) this.#topics.update(t, { cwd: agent.cwd });
    return agent?.cwd;
  }

  // A click on the picker of a topic that waits for the owner's choice: the agent chosen is taken over in the topic's queue.
  choose(a: App, evt: Click) {
    const t = visibleTopics(this.#store.data).find((x) => x.appId === a.id && x.adopted?.picker === evt.messageId);
    if (!t) return toast('info', `这张卡片已失效，请重新发送 ${slash.adopt}`);
    if (t.state !== 'choosing') return toast('info', '这个话题已接管 Agent，不能再选择');
    const key = t.id + ' adopt';
    if (this.answering.has(key) || this.#inUse(t)) return toast('info', '正在接管，请稍候');
    if (this.#expired(t, this.#topics.now())) {
      void this.#topics.track(this.#resume(t));
      return toast('info', expiredPickerNotice);
    }
    const v = chosen(evt.action.formValue);
    this.answering.set(
      key,
      this.#topics.queue(t, () => this.#adopt(a, t, v, evt.operator)).finally(() => this.answering.delete(key)),
    );
    return v ? toast('info', '正在接管') : toast('warning', unchosen);
  }

  // In the queue of topic t, which waits for the owner's choice: takes over the agent of choice v, which must still run as the picker showed
  // it and be held by nothing, in an earlier topic that had its conversation (see restored) or in t, and the picker shows who chose it. Anything
  // else draws the picker again with what went wrong.
  async #adopt(a: App, t: Topic, v: Choice | null, operator: Click['operator']) {
    const b = this.#store.data.bindings.find((x) => x.id === t.bindingId);
    const name = b?.name || a.name;
    try {
      await this.#goOn(t);
      if (t.going || t.state !== 'choosing') return;
      if (!v) return await this.#redraw(a, t, unchosen);
      const m = this.#store.data.machines.find((x) => x.id === v.machine);
      if (!m?.enabled) return await this.#redraw(a, t, '所选的机器已断开，请重新选择');
      const agents = await this.#deps.agents.list(m);
      if (t.going) return;
      const x = agents.find((y) =>
        !y.attached && v.instance ? y.instance === v.instance : (y.attached ? y.displayRef : y.ref) === v.agent,
      );
      if (x?.attached) return await this.#redraw(a, t, '所选的 Agent 已被其他话题接管，请重新选择');
      if (!x || !stillChosen(v, x)) return await this.#redraw(a, t, replaced);
      if (this.#held(m.id, x.ref)) return await this.#redraw(a, t, '所选的 Agent 已被其他话题接管，请重新选择');
      if (!isOffered(x)) return await this.#redraw(a, t, unreportedNotice);
      const called = nameOf(this.#shown(m, agents), x);
      const asked: Asked = {
        topic: t.id,
        card: async (earlier) =>
          earlier
            ? restoredPicker(m, x, called, operator.openId, await this.#deps.topicLink(earlier))
            : adoptedPicker(m, x, called, operator.openId),
      };
      const hold = m.id + ' ' + x.ref;
      this.#claims.add(hold);
      try {
        const restored = b && (await this.#restored(a, b, m, x, { name: called, asked }));
        if (!restored) await this.#link(a, t, m, x, { name: called, title: '接管 · ' + called, asked, shown: v.agent });
      } finally {
        // Before the picker is drawn again, so that an agent that could not be taken over is on it.
        this.#claims.delete(hold);
      }
    } catch (e) {
      this.#store.log('话题接管', `${name}：接管失败，${brief(e)}`, 'error');
      if (t.state === 'choosing') await this.#redraw(a, t, failureNotice(e));
    }
  }

  // The task with which new topic t goes on, whose agent has conversation: that of the latest other topic of the same chat that took over the
  // same conversation, while the task is open and only ended topics of that chat hold it. The replies to a task go to one thread, so
  // a topic whose agent still runs keeps its task for itself, and a task never spans two chats.
  #continued(t: Topic, conversation: Conversation): string | undefined {
    const topics = visibleTopics(this.#store.data);
    const last = latest(topics.filter((o) => o !== t && o.bindingId === t.bindingId && recorded(o, conversation)));
    const task = last && this.#store.links.idFor(last.id);
    if (!task || this.#topics.tasks.state(task) !== 'open') return undefined;
    const holders = this.#store.links.holders(task);
    const held = topics.filter((o) => holders.has(o.id));
    return held.every((o) => o.bindingId === t.bindingId && o.state === 'closed') ? task : undefined;
  }

  async #redraw(a: App, t: Topic, notice: string) {
    try {
      await this.#deps.updateCard(a, t.adopted!.picker!, picker(await this.candidates(), ++this.#renders, notice));
    } catch (e) {
      this.#store.log('话题接管', `${a.name}：接管卡片未能更新，${brief(e)}`, 'error');
    }
  }

  // /release in open adopted topic t, in its queue: its session lets the agent go on in its terminal (see Sessions.close), and the topic
  // ends saying so. A release that failed is told, and the topic stays.
  async release(a: App, b: Binding, t: Topic) {
    if (t.state !== 'open') return;
    try {
      // A disconnected machine may already have durable replies that have not
      // crossed the link yet. Keep the subscription and its process until retry.
      if (!this.#deps.online(this.#topics.machineOf(t))) throw Error('机器的 norn 客户端没有连上控制面或 herdr');
      await this.#deps.sessions.close(t.session!, 'release');
    } catch (e) {
      this.#store.log('话题接管', `${b.name}：未能结束接管，${brief(e)}`, 'error');
      await this.#topics.notify(t, '未能结束接管，请稍后重试');
      return;
    }
    this.#store.log('话题接管', `${b.name}：已结束接管 ${agentNameOf(t)}`);
    this.#topics.update(t, { adopted: { ...t.adopted, released: true } });
    await this.#topics.lifecycle.end(t, '已结束接管。Agent 仍在终端里运行，话题里的消息不再发给它', '已结束接管');
  }
}
