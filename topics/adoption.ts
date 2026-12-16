import { uuid } from '../store/core.ts';
import { picker, adoptedPicker, intro, nameOf, stillChosen, chosen, isOffered } from '../feishu/adoption.ts';
import { latest } from '../tasks/task-topic.ts';
import { slash } from './commands.ts';
import { threadSinkName } from './thread-sink.ts';
import { agentNameOf } from './agent-name.ts';
import { adoptedGone } from './lifecycle.ts';
import { topicLabels } from './topics.ts';
import { brief, toast } from './notices.ts';
import type { Store } from '../store/core.ts';
import type { App, Binding, Machine, Topic } from '../store/state.ts';
import type { AgentReply, ListedAgent } from '../machines/runtime.ts';
import type { Click } from '../feishu/request-cards.ts';
import type { Choice, Offered, Group } from '../feishu/adoption.ts';
import type { Inbound } from './inbound.ts';
import type { Topics } from './topics.ts';

const unchosen = '请选择要接管的 Agent';

// What norn task bind links its agent to: the title of the topic, and post, which posts the root message of the topic in its chat and
// resolves to its id.
export type Bind = { title: string; post: () => Promise<string> };

// /adopt and norn task bind from an agent outside any session: a topic takes over an agent that runs in a terminal, which the topics plugin
// did not start, as an adopted session (see Sessions.open). The picker offers the agents of the machines that nothing holds; the owner's
// choice opens the session, and /release lets the agent go again. The topic has no workspace: the agent's directory is not the plugin's to
// remove. It is kept separate from Topics because its picker cards and its claims in flight have their own lifecycle.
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
  // where the agent works and gets its latest reply; a topic that took over the same agent session of the same machine before, whose task
  // is still open, lends the new topic its task. The session opens as a start of the topic opens one (see Lifecycle.openSession), with the
  // topic as a consumer from its first event, so that the topic reads its close also when the agent goes right after it was taken over.
  // Rejects when the session layer cannot take the agent over.
  async #link(
    a: App,
    t: Topic,
    m: Machine,
    x: Offered,
    { name, title, picker }: { name: string; title: string; picker?: string },
  ) {
    const binding = this.#store.data.bindings.find((y) => y.id === t.bindingId)?.name || a.name;
    let lastReply: AgentReply | null = null;
    try {
      lastReply = await this.#deps.agents.latestReply(m, x);
    } catch (e) {
      this.#store.log('话题接管', `${binding}：未能读取最近一条回复，${brief(e)}`, 'error');
    }
    const session = await this.#topics.lifecycle.openSession(t, {
      title,
      labels: topicLabels(t.id),
      agent: { machine: m.id, adopt: x.ref },
    });
    const earlier = this.#continued(t, m.id, x);
    this.#topics.update(t, {
      ...(earlier && { taskId: earlier }),
      machineId: m.id,
      title,
      state: 'open',
      session,
      ...(x.cwd && { cwd: x.cwd }),
      ...(x.session && { conversation: x.session }),
      adopted: { ...(picker && { picker }), kind: x.kind },
    });
    delete t.adoptRef;
    this.#store.save();
    await this.#topics.readSession(t, session);
    this.#store.log('话题接管', `${binding}：已接管 ${m.name} 上的 ${name}${earlier ? '，延续此前话题的任务' : ''}`);
    await this.#topics.notify(t, intro(m, x, name, lastReply));
    if (lastReply) await this.#relay(t, lastReply.text);
  }

  // Posts reply text of the agent of topic t in its thread, as a reply of the agent (see TopicEvents). Never rejects.
  async #relay(t: Topic, text: string) {
    try {
      const tasks = this.#topics.tasks;
      const task = this.#topics.task(t);
      const output = tasks.addOutput(task, { text });
      const d = await tasks.deliver(output.id, { sink: threadSinkName, to: task });
      if (d.state === 'failed') this.#store.log('话题通知', `${agentNameOf(t)}：${d.error}`, 'error');
    } catch (e) {
      this.#store.log('话题通知', `${agentNameOf(t)}：${brief(e)}`, 'error');
    }
  }

  // norn task bind from agent, an agent on machine m that no session holds: a new topic of binding b, titled title, whose root post makes,
  // takes it over (see link). Refuses an agent that a session holds already, or that is no agent that can be taken over; the root is posted
  // only once the agent can be taken over. Resolves to the topic.
  async bind(a: App, b: Binding, m: Machine, agent: string, { title, post }: Bind): Promise<Topic> {
    const agents = await this.#deps.agents.list(m);
    const owner = this.#deps.ownerOf(m.id, agent);
    if (this.#claims.has(m.id + ' ' + agent) || owner?.kind === 'topic')
      throw Error('这个 Agent 已经属于一个飞书话题，不用再绑定');
    if (owner?.kind === 'api-run')
      throw Error('这个 Agent 属于服务经接口发起的一次运行，会随这次运行一起结束，不能绑定到话题');
    if (owner?.kind === 'ask')
      throw Error('这个 Agent 是另一个 Agent 在后台请来的，会随这个后台会话结束，不能绑定到话题');
    const x = agents.find((y) => y.ref === agent);
    if (!x || !isOffered(x)) throw Error(`${agent} 不是能绑定的 Agent：只支持 Claude、Codex 和 Antigravity`);
    const called = nameOf(this.#adoptable(m, agents), x);
    const hold = m.id + ' ' + agent;
    this.#claims.add(hold);
    try {
      const root = await post();
      const t = this.#unlinked(a, b, root);
      this.#store.data.topics.push(t);
      this.#store.save();
      try {
        await this.#topics.queue(t, () => this.#link(a, t, m, x, { name: called, title }));
      } catch (e) {
        this.#topics.update(t, { state: 'closed' });
        throw e;
      }
      return t;
    } finally {
      this.#claims.delete(hold);
    }
  }

  // The agents of each enabled machine that can be adopted, with a machine whose agents could not be read marked as failed.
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
          const offered = this.#adoptable(machine, agents);
          return { machine, failed: false, agents: offered.map((x) => ({ agent: x, name: nameOf(offered, x) })) };
        }),
    );
  }

  // The agents among agents of machine m that can be taken over: of a known kind, shown, and held by nothing.
  #adoptable(m: Machine, agents: ListedAgent[]) {
    return agents.filter((x): x is Offered => isOffered(x) && !x.hidden && !this.#held(m.id, x.ref));
  }

  // Whether the agent ref of machine m is being taken over now or a session holds it.
  #held(m: string, ref: string) {
    return this.#claims.has(m + ' ' + ref) || Boolean(this.#deps.ownerOf(m, ref));
  }

  // A click on the picker of a topic that waits for the owner's choice: the agent chosen is taken over in the topic's queue.
  choose(a: App, evt: Click) {
    const t = this.#store.data.topics.find((x) => x.appId === a.id && x.adopted?.picker === evt.messageId);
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
  // it and be held by nothing, and shows on the picker who chose it. Anything else draws the picker again with what went wrong.
  async #adopt(a: App, t: Topic, v: Choice | null, operator: Click['operator']) {
    const b = this.#store.data.bindings.find((x) => x.id === t.bindingId);
    const name = b?.name || a.name;
    let hold;
    try {
      if (t.state !== 'choosing') return;
      if (!v) return await this.#redraw(a, t, unchosen);
      const m = this.#store.data.machines.find((x) => x.id === v.machine);
      if (!m?.enabled) return await this.#redraw(a, t, '所选的机器已断开，请重新选择');
      const agents = await this.#deps.agents.list(m);
      const x = agents.find((y) => y.ref === v.agent);
      if (!x || !stillChosen(v, x)) return await this.#redraw(a, t, '所选的 Agent 已退出或已被替换，请重新选择');
      if (this.#held(m.id, x.ref)) return await this.#redraw(a, t, '所选的 Agent 已被其他话题接管，请重新选择');
      const called = nameOf(this.#adoptable(m, agents), x);
      hold = m.id + ' ' + x.ref;
      this.#claims.add(hold);
      await this.#link(a, t, m, x, { name: called, title: '接管 · ' + called, picker: t.adopted!.picker });
      try {
        await this.#deps.updateCard(a, t.adopted!.picker!, adoptedPicker(m, x, called, operator.openId));
      } catch (e) {
        this.#store.log('话题接管', `${name}：接管卡片未能更新，${brief(e)}`, 'error');
      }
    } catch (e) {
      this.#store.log('话题接管', `${name}：接管失败，${brief(e)}`, 'error');
      if (t.state === 'choosing') await this.#redraw(a, t, '接管失败，请稍后重试');
    } finally {
      if (hold) this.#claims.delete(hold);
    }
  }

  // The task of the latest other topic that took over the same agent session x of machine machineId, while that task is still open.
  #continued(t: Topic, machineId: string, x: Offered): string | undefined {
    if (!x.session) return;
    const same = this.#store.data.topics.filter(
      (o) => o !== t && o.machineId === machineId && o.adopted?.kind === x.kind && o.conversation === x.session,
    );
    const last = latest(same);
    if (last?.taskId && this.#topics.tasks.get(last.taskId).state === 'open') return last.taskId;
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
      await this.#deps.sessions.close(t.session!, 'release');
    } catch (e) {
      this.#store.log('话题接管', `${b.name}：未能结束接管，${brief(e)}`, 'error');
      await this.#topics.notify(t, '未能结束接管，请稍后重试');
      return;
    }
    this.#store.log('话题接管', `${b.name}：已结束接管 ${agentNameOf(t)}`);
    await this.#topics.lifecycle.end(t, '已结束接管。Agent 仍在终端里运行，话题里的消息不再发给它', '已结束接管');
  }

  // Takes over again the agent that adopted topic t had before the session layer (see Topic.adoptRef), at the start of the topics and on
  // each tick while its machine is offline; the topic is then open, and what waited for the agent goes to the session (see
  // Lifecycle.settleOpen). The session opens as a start of the topic opens one (see Lifecycle.openSession), with the topic as a consumer
  // from its first event, so that the topic reads its close also when the agent goes right after it was taken over. An agent that is gone
  // ends the topic as any adopted topic whose agent went.
  async reattach(t: Topic) {
    if (!t.adoptRef || !t.machineId) return;
    const m = this.#store.data.machines.find((x) => x.id === t.machineId);
    if (!m?.enabled || !this.#deps.online(m)) return;
    const taken = await this.#topics.queue(t, async () => {
      if (!t.adoptRef) return false;
      try {
        const session = await this.#topics.lifecycle.openSession(t, {
          title: t.title,
          labels: topicLabels(t.id),
          agent: { machine: m.id, adopt: t.adoptRef },
        });
        this.#topics.update(t, { state: 'open', session });
        delete t.adoptRef;
        this.#store.save();
        return true;
      } catch (e) {
        if (e.code === 'machine_offline') return false;
        this.#store.log('话题接管', `${agentNameOf(t)}：没能重新接管 Agent，${brief(e)}`, 'error');
        delete t.adoptRef;
        delete t.pending;
        this.#topics.update(t, { state: 'open' });
        await this.#topics.lifecycle.end(t, adoptedGone, 'Agent 会话已退出');
        return false;
      }
    });
    if (taken) await this.#topics.lifecycle.settleOpen(t);
  }
}
