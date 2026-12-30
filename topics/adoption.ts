import { visibleTopics } from './storage.ts';
import { uuid } from '../store/core.ts';
import {
  picker,
  adoptedPicker,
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
import { slash } from './commands.ts';
import { threadSinkName } from './thread-sink.ts';
import { agentNameOf } from './agent-name.ts';
import { pluginLabel, topicLabels } from './topics.ts';
import { brief, toast } from './notices.ts';
import type { Store } from './storage.ts';
import type { App, Binding } from '../feishu/contracts.ts';
import type { Machine } from '../capabilities/contracts.ts';
import type { Topic } from './contracts.ts';
import type { AgentReply, ProcessInfo } from '../capabilities/machine-agents.ts';
import type { Click } from '../feishu/request-cards.ts';
import type { Choice, Candidate, Offered, Group } from '../feishu/adoption.ts';
import type { Inbound } from './inbound.ts';
import type { Topics } from './topics.ts';

const unchosen = '请选择要接管的 Agent';
const replaced = '所选的 Agent 已退出或已被替换，请重新选择';
// Why a takeover of the chosen agent failed with e, as the picker says it.
function failureNotice(e: Error & { code?: unknown }) {
  if (lacksConversation(e)) return unreportedNotice;
  if (isUnreadable(e)) return unreadableNotice;
  return e.message.includes('已更换') ? replaced : '接管失败，请稍后重试';
}

// What norn task bind links its agent to: the title of the topic, and post, which posts the root message of the topic in its chat and
// resolves to its id.
export type Bind = { title: string; post: () => Promise<string> };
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
// keeps its id, its thread, its title and its task, and with them all that others hold of it. It is kept separate from Topics because its picker
// cards and its claims in flight have their own lifecycle.
export class Adoption {
  // In memory: the picker clicks being handled, by '<topic id> adopt'; the agents being taken over now, as '<machine id> <ref>', which a
  // second adoption must not take while the first is under way; and a counter that numbers picker drawings.
  readonly answering = new Map<string, Promise<unknown>>();
  #claims = new Set<string>();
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

  // At the start of the topics: a topic that went on with a conversation again, but whose record a stop of the control plane cut off from the
  // session that took the agent over, is open with that session.
  async start() {
    const conversations = this.#topics.conversations;
    const cutOff = visibleTopics(this.#store.data).filter((t) => conversations.waits(t) && !t.rootWithdrawn);
    if (!cutOff.length) return;
    const open = await this.#deps.sessions.list({ labels: { plugin: pluginLabel }, open: true });
    for (const t of cutOff) {
      const left = open.find((s) => s.session !== t.session && s.spec.labels?.topic === t.id);
      if (!left) continue;
      await this.#topics.queue(t, async () => {
        this.#goesOn(t, left.session, {});
        await this.#topics.notify(t, '已重新接管 Agent，话题里的消息会发给它');
        await this.#readAndGive(t, left.session);
      });
    }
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

  // In the queue of topic t: takes over agent x of machine m in an adopted session of the topic, named name, under title. The thread hears
  // where the agent works and gets its latest reply, unless it is the last one that the topic showed before it ended. A topic that took over
  // the same agent session of the same machine before, in another thread, lends a new topic its task while that task is open. The session
  // opens as a start of the topic opens one (see Lifecycle.openSession), with the topic as a consumer from its first event, so that the
  // topic reads its close also when the agent goes right after it was taken over. Rejects when the session layer cannot take the agent over.
  async #link(a: App, t: Topic, m: Machine, x: Offered, { name, title }: { name: string; title: string }) {
    const binding = this.#store.data.bindings.find((y) => y.id === t.bindingId)?.name || a.name;
    const goesOn = this.#topics.conversations.waits(t);
    let previewMissing = false;
    let lastReply: AgentReply | null = null;
    try {
      lastReply = await this.#deps.agents.latestReply(m, x);
    } catch (e) {
      previewMissing = true;
      this.#store.log('话题接管', `${binding}：未能读取最近一条回复，${brief(e)}`, 'error');
    }
    if (goesOn && lastReply?.text === this.#lastShown(t)) lastReply = null;
    const session = await this.#topics.lifecycle.openSession(t, {
      title,
      labels: topicLabels(t.id),
      agent: { machine: m.id, adopt: x.ref },
    });
    const earlier = goesOn ? undefined : this.#continued(t, m.id, x);
    if (earlier) this.#store.links.link(t.id, earlier);
    this.#goesOn(t, session, {
      machineId: m.id,
      title,
      ...(x.cwd && { cwd: x.cwd }),
      conversation: x.resume,
      adopted: { ...t.adopted, kind: x.kind },
    });
    const how = goesOn ? '，接回原来的话题' : earlier ? '，延续此前话题的任务' : '';
    this.#store.log('话题接管', `${binding}：已接管 ${m.name} 上的 ${name}${how}`);
    await this.#topics.notify(t, intro(m, x, name, lastReply));
    if (previewMissing || (await this.#deps.sessions.get(session)).repliesIncomplete)
      await this.#topics.notify(t, '接管之前的部分回复可能没有补上');
    if (lastReply) await this.#relay(t, lastReply.text);
    await this.#readAndGive(t, session);
  }

  // In the queue of topic t, whose adopted session is session: the topic is open with it, and fields are what the takeover found. A topic
  // that had ended is the one in which its conversation, and the task of its topics, goes on from now (see Topic.restoredAt).
  #goesOn(t: Topic, session: string, fields: Partial<Topic>) {
    const { released: _, ...adopted } = fields.adopted ?? t.adopted!;
    if (t.state === 'closed') t.restoredAt = this.#topics.now();
    delete t.endedAt;
    delete t.held;
    this.#topics.update(t, { ...fields, adopted, state: 'open', session, error: '' });
  }

  // In the queue of open topic t, whose session is session: the topic reads the session, what waits for it goes to the session, and so does
  // what waits in other topics that had its conversation, when it may take that (see AdoptedConversations.passOn).
  async #readAndGive(t: Topic, session: string) {
    await this.#topics.readSession(t, session);
    await this.#topics.lifecycle.handOn(t, session);
    this.#topics.conversations.passAllOn();
  }

  // The text of the last reply that topic t recorded, or nothing.
  #lastShown(t: Topic) {
    const task = this.#store.links.idFor(t.id);
    const output = task && this.#topics.tasks.latestEntries([task]).get(task)?.output;
    return (output as { text?: string } | null | undefined)?.text;
  }

  // Posts reply text of the agent of topic t in its thread, as a reply of the agent (see TopicEvents). Never rejects.
  async #relay(t: Topic, text: string) {
    try {
      const tasks = this.#topics.tasks;
      const task = this.#topics.task(t);
      if (tasks.state(task) !== 'open') tasks.reopen(task, 'the agent replied again');
      const output = tasks.addOutput(task, { text });
      const d = await tasks.deliver(output.id, { sink: threadSinkName, to: task });
      if (d.state === 'failed') this.#store.log('话题通知', `${agentNameOf(t)}：${d.error}`, 'error');
    } catch (e) {
      this.#store.log('话题通知', `${agentNameOf(t)}：${brief(e)}`, 'error');
    }
  }

  // In the chat of binding b: takes over agent x of machine m, called name, in the topic that had its conversation there, which goes on under
  // its title (see AdoptedConversations.restorable). Resolves to that topic, or to nothing when there is none and a new topic takes the
  // agent over.
  async #restored(a: App, b: Binding, m: Machine, x: Offered, name: string): Promise<Topic | undefined> {
    const conversations = this.#topics.conversations;
    const t = await conversations.restorable(a, b, { machineId: m.id, kind: x.kind, conversation: x.resume });
    if (!t) return undefined;
    const linked = await this.#topics.queue(t, async () => {
      // Another process of the conversation may have been taken over in this topic meanwhile.
      if (!conversations.waits(t)) return false;
      await this.#link(a, t, m, x, { name, title: t.title });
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
        restored = await this.#restored(a, b, m, x, called);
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
        this.#topics.update(t, { state: 'closed' });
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
    if (this.answering.has(key)) return toast('info', '正在接管，请稍候');
    const v = chosen(evt.action.formValue);
    this.answering.set(
      key,
      this.#topics.queue(t, () => this.#adopt(a, t, v, evt.operator)).finally(() => this.answering.delete(key)),
    );
    return v ? toast('info', '正在接管') : toast('warning', unchosen);
  }

  // In the queue of topic t, which waits for the owner's choice: takes over the agent of choice v, which must still run as the picker showed
  // it and be held by nothing, and shows on the picker who chose it. When its conversation goes on in an earlier topic (see restored), t ends,
  // and the picker says so with the link to that topic. Anything else draws the picker again with what went wrong.
  async #adopt(a: App, t: Topic, v: Choice | null, operator: Click['operator']) {
    const b = this.#store.data.bindings.find((x) => x.id === t.bindingId);
    const name = b?.name || a.name;
    try {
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
      const hold = m.id + ' ' + x.ref;
      const agent = { ...x, ref: v.agent };
      let restored: Topic | undefined;
      this.#claims.add(hold);
      try {
        restored = b && (await this.#restored(a, b, m, agent, called));
        if (!restored) await this.#link(a, t, m, agent, { name: called, title: '接管 · ' + called });
      } finally {
        // Before the picker is drawn again, so that an agent that could not be taken over is on it.
        this.#claims.delete(hold);
      }
      if (restored) return await this.#sayRestored(a, t, restored, { m, x, called, operator });
      try {
        await this.#deps.updateCard(a, t.adopted!.picker!, adoptedPicker(m, x, called, operator.openId));
      } catch (e) {
        this.#store.log('话题接管', `${name}：接管卡片未能更新，${brief(e)}`, 'error');
      }
    } catch (e) {
      this.#store.log('话题接管', `${name}：接管失败，${brief(e)}`, 'error');
      if (t.state === 'choosing') await this.#redraw(a, t, failureNotice(e));
    }
  }

  // In the queue of topic t of an /adopt, whose choice went on in topic restored: t ends, since its thread is about nothing else, and its
  // picker says where the conversation goes on. When the picker cannot be drawn again, a card in the thread says it.
  async #sayRestored(
    a: App,
    t: Topic,
    restored: Topic,
    { m, x, called, operator }: { m: Machine; x: Offered; called: string; operator: Click['operator'] },
  ) {
    this.#topics.update(t, { state: 'closed', endedAt: this.#topics.now() });
    const card = restoredPicker(m, x, called, operator.openId, await this.#deps.topicLink(restored));
    try {
      await this.#deps.updateCard(a, t.adopted!.picker!, card);
    } catch (e) {
      this.#store.log('话题接管', `${agentNameOf(restored)}：接管卡片未能更新，${brief(e)}`, 'error');
      await this.#topics
        .post(t, { card })
        .catch((e) =>
          this.#store.log('话题接管', `${agentNameOf(restored)}：没能说明已接回原来的话题，${brief(e)}`, 'error'),
        );
    }
  }

  // The task of the latest other topic that took over the same agent session x of machine machineId, while that task is still open and that
  // topic has ended: a topic whose agent still runs goes on with its task alone, since the replies to a task go to one thread.
  #continued(t: Topic, machineId: string, x: Offered): string | undefined {
    const same = visibleTopics(this.#store.data).filter(
      (o) => o !== t && o.machineId === machineId && o.adopted?.kind === x.kind && o.conversation === x.resume,
    );
    const last = latest(same);
    if (last?.state === 'open') return undefined;
    const task = last && this.#store.links.idFor(last.id);
    if (task && this.#topics.tasks.state(task) === 'open') return task;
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
