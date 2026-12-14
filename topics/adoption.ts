import { uuid } from '../store/core.ts';
import { picker, adoptedPicker, intro, nameOf, stillChosen, chosen, isOffered } from '../feishu/adoption.ts';
import { latest } from '../tasks/task-topic.ts';
import { slash } from './commands.ts';
import { brief, toast } from './notices.ts';
import type { Store } from '../store/core.ts';
import type { App, Binding, Machine, Topic } from '../store/state.ts';
import type { MachineRuntime } from '../machines/machine-runtime.ts';
import type { AgentReply, AgentState, ListedAgent } from '../machines/runtime.ts';
import type { Platforms } from '../feishu/platform.ts';
import type { Click } from '../feishu/request-cards.ts';
import type { Choice, Offered, Group } from '../feishu/adoption.ts';
import type { Tasks } from '../tasks/task-core.ts';
import type { Delivery } from '../tasks/task-types.ts';
import type { Inbound } from './inbound.ts';
import type { OwnerLookup } from '../sessions/owners.ts';

const unchosen = '请选择要接管的 Agent';

// What bind needs besides the agent: the topic's title, and how to post its root message.
export type Bind = { title: string; post: () => Promise<string> };

// How a topic is linked to the agent that it adopts or that binds itself to it.
export type Link = { name: string; title: string; picker?: string };

export type AdoptionDeps = {
  store: Store;
  list: MachineRuntime['list'];
  replies: MachineRuntime['replies'];
  claim: MachineRuntime['claim'];
  release: MachineRuntime['release'];
  tasks: Tasks;
  machine: (id: string) => Machine;
  target: (t: Topic) => Machine;
  reply: Platforms['reply'];
  updateCard: Platforms['updateCard'];
  ownerOf: OwnerLookup;
  queue: <T>(t: Topic, task: () => T | Promise<T>) => Promise<T>;
  update: (t: Topic, fields: Partial<Topic>) => void;
  notify: (a: App, t: Topic, text: string) => Promise<void>;
  relay: (t: Topic, r: Pick<AgentReply, 'text' | 'truncated'>) => Promise<Delivery | undefined>;
  alive: (a: App, t: Topic) => Promise<AgentState | undefined>;
  end: (a: App, t: Topic, text: string | undefined, reason: string) => Promise<void>;
  now: () => number;
};

// Handles adopting an already-running agent (/adopt), self-binding an agent (norn task bind), tracking claimed/held agents, and
// releasing an adopted agent (/release). It is separate from Topics so picker click handling, claim deduplication, and linking rules stay
// isolated from regular topic delivery.
export class Adoption {
  declare private deps: AdoptionDeps;
  // In memory: the picker submissions being handled as '<topic id> adopt' → the promise of their handling; the agents being adopted or bound
  // as '<machine id> <reference>' (see claiming); and a counter that numbers picker drawings (separate from RequestCards's counter, which is
  // safe because Feishu dedupes clicks by card message, operator and button value, and adopt pickers and request cards are different
  // messages).
  declare readonly answering: Map<string, Promise<unknown>>;
  declare private claims: Set<string>;
  declare private renders: number;

  constructor(deps: AdoptionDeps) {
    this.deps = deps;
    this.answering = new Map();
    this.claims = new Set();
    this.renders = 0;
  }

  // /adopt: the command message opens a topic that waits for an agent to adopt (state choosing), and the bot answers in its thread with the
  // picker of the agents on every connected machine that no topic holds. adopted marks such a topic: it holds the picker's message id, and
  // once an agent is adopted also the agent's kind and its session where the agent reports one. Never rejects.
  offer(a: App, b: Binding, msg: Inbound) {
    const t = this.unlinked(a, b, msg.messageId);
    this.deps.store.data.topics.push(t);
    this.deps.store.save();
    return this.deps
      .queue(t, async () => {
        const card = picker(await this.candidates(), ++this.renders);
        try {
          this.deps.update(t, { adopted: { picker: await this.deps.reply(a, t.chatId, t.rootId, { card }) } });
          this.deps.store.log('话题接管', `${b.name}：已发送可接管的 Agent 列表`);
        } catch (e) {
          // Without a picker nothing can be adopted: the topic ends, and later messages in its thread are dropped like in any closed topic.
          this.deps.update(t, { state: 'closed' });
          this.deps.store.log('话题接管', `${b.name}：可接管的 Agent 列表未发出，${brief(e)}`, 'error');
        }
      })
      .catch((e) => this.deps.store.log('话题接管', `${b.name}：${brief(e)}`, 'error'));
  }

  // A topic of binding b under root message rootId that holds no agent yet: it waits for one to adopt (see offer), or a bind has posted its
  // root (see bind) and is about to link it.
  unlinked(a: App, b: Binding, rootId: string): Topic {
    return {
      id: uuid(),
      bindingId: b.id,
      appId: a.id,
      chatId: b.chatId,
      rootId,
      machineId: '',
      agent: '',
      agentName: '',
      title: '接管 Agent',
      state: 'choosing',
      error: '',
      messageIds: [rootId],
      replySeq: 0,
      reactions: [],
      cards: [],
      adopted: {},
      createdAt: this.deps.now(),
    };
  }

  // Links topic t, which holds no agent, to agent x of machine m, which Bridge has claimed: the topic is ready under the agent's reference,
  // named name and titled title, it continues the open task of the same agent session (see continued), and the intro with the agent's latest
  // reply goes into the thread. picker is the message of the picker that chose the agent, for a topic of /adopt. The agent stays where it
  // runs. Never rejects.
  async link(a: App, t: Topic, m: Machine, x: Offered, { name, title, picker }: Link) {
    const binding = this.deps.store.data.bindings.find((y) => y.id === t.bindingId)?.name || a.name;
    let lastReply = null;
    try {
      lastReply = await this.latestReply(m, x);
    } catch (e) {
      this.deps.store.log('话题接管', `${binding}：未能读取最近一条回复，${brief(e)}`, 'error');
    }
    const earlier = this.continued(t, m.id, x);
    // The reply shown in the intro is not forwarded again.
    this.deps.update(t, {
      ...(earlier && { taskId: earlier }),
      machineId: m.id,
      agent: x.ref,
      agentName: name,
      title,
      state: 'ready',
      replySeq: lastReply?.seq ?? x.replySeq ?? 0,
      adopted: { ...(picker && { picker }), kind: x.kind, ...(x.session && { session: x.session }) },
    });
    this.deps.store.log(
      '话题接管',
      `${binding}：已接管 ${m.name} 上的 ${t.agentName}${earlier ? '，延续此前话题的任务' : ''}`,
    );
    await this.deps.notify(a, t, intro(m, x, name, lastReply));
    if (!lastReply) return;
    try {
      const d = await this.deps.relay(t, lastReply);
      if (d?.state === 'failed') this.deps.store.log('话题通知', `${a.name}：${d.error}`, 'error');
    } catch (e) {
      this.deps.store.log('话题通知', `${a.name}：${brief(e)}`, 'error');
    }
  }

  // norn task bind: agent agent of machine m, which no topic holds, gets a topic of binding b: Bridge claims it, post() posts the root
  // message of the topic and resolves to its id, and the topic is linked to the agent under title like one that adopts it from a picker
  // (see link), which is done when this resolves to it. The agent is held from the check that no topic holds it until the ready topic does,
  // so that of two binds, or a bind and a picker, for one agent only one gets it. Rejects with what to tell the agent, and leaves nothing
  // behind: when post() rejects, the agent is released again.
  async bind(a: App, b: Binding, m: Machine, agent: string, { title, post }: Bind): Promise<Topic> {
    const agents = await this.deps.list(m);
    // Nothing is awaited between these checks and the hold. The agent of a run of an automation task may bind itself: the run hands it over
    // to the topic (see Schedules.handOver). The agent of a run through the interface may not: that run closes its agent once the turn
    // ends, which would leave the topic without one.
    const owner = this.deps.ownerOf(m.id, agent);
    if (this.claiming(m.id, agent) || owner?.kind === 'topic')
      throw Error('这个 Agent 已经属于一个飞书话题，不用再绑定');
    if (owner?.kind === 'api-run')
      throw Error('这个 Agent 属于服务经接口发起的一次运行，会随这次运行一起结束，不能绑定到话题');
    if (owner?.kind === 'ask')
      throw Error('这个 Agent 是另一个 Agent 在后台请来的，会随这个后台会话结束，不能绑定到话题');
    const x = agents.find((y) => y.ref === agent);
    if (!x || !isOffered(x)) throw Error(`${agent} 不是能绑定的 Agent：只支持 Claude、Codex 和 Antigravity`);
    const called = nameOf(this.adoptable(m, agents), x);
    const hold = m.id + ' ' + agent;
    this.claims.add(hold);
    try {
      await this.deps.claim(m, agent);
      let root: string;
      try {
        root = await post();
      } catch (e) {
        await this.deps
          .release(m, agent)
          .catch((off) => this.deps.store.log('话题接管', `${b.name}：未能释放 Agent，${brief(off)}`, 'error'));
        throw e;
      }
      const t = this.unlinked(a, b, root);
      this.deps.store.data.topics.push(t);
      this.deps.store.save();
      await this.deps.queue(t, () => this.link(a, t, m, x, { name: called, title }));
      return t;
    } finally {
      this.claims.delete(hold);
    }
  }

  // The agents a topic can adopt, per connected machine in store order: {machine, failed, agents:[{agent, name}]}, where name is what
  // the person calls the agent (see nameOf). The list of each machine carries the labels that name its agents. A machine whose list fails
  // is failed. Never rejects.
  candidates(): Promise<Group[]> {
    return Promise.all(
      this.deps.store.data.machines
        .filter((m) => m.enabled)
        .map(async (machine) => {
          let agents;
          try {
            agents = await this.deps.list(machine);
          } catch (e) {
            this.deps.store.log('话题接管', `${machine.name}：${brief(e)}`, 'error');
            return { machine, failed: true, agents: [] };
          }
          const offered = this.adoptable(machine, agents);
          return { machine, failed: false, agents: offered.map((x) => ({ agent: x, name: nameOf(offered, x) })) };
        }),
    );
  }

  // The agents of list agents of machine m that a topic can adopt: those with an agent kind that nothing holds (see held) and that the
  // runtime does not hide, since nobody needs to watch a scheduled run or a helper. bind does not use this to find its agent: an agent may
  // bind itself whether or not it is hidden.
  adoptable(m: Machine, agents: ListedAgent[]) {
    return agents.filter((x): x is Offered => isOffered(x) && !x.hidden && !this.held(m.id, x.ref));
  }

  // The latest reply of agent x from the list of machine m, or null.
  async latestReply(m: Machine, x: AgentState) {
    if (x.replySeq == null) return null;
    const replies = await this.deps.replies(m, x.ref, x.replySeq - 1);
    return replies.at(-1) || null;
  }

  // Whether an adopt or a bind is taking agent ref of machine m now, before a topic holds it.
  claiming(m: string, ref: string) {
    return this.claims.has(m + ' ' + ref);
  }

  // Whether agent ref of machine m is taken: an adopt or a bind is taking it, or a topic or a run holds it (see sessions/owners.ts).
  held(m: string, ref: string) {
    return this.claiming(m, ref) || Boolean(this.deps.ownerOf(m, ref));
  }

  // A submission of a picker by someone on the app's allowlist (see Topics.click). The chosen agent is adopted afterwards in the topic's
  // queue; a submission without a choice draws the picker again, so that the next one is not dropped as a repeat.
  choose(a: App, evt: Click) {
    const t = this.deps.store.data.topics.find((x) => x.appId === a.id && x.adopted?.picker === evt.messageId);
    if (!t) return toast('info', `这张卡片已失效，请重新发送 ${slash.adopt}`);
    if (t.state !== 'choosing') return toast('info', '这个话题已接管 Agent，不能再选择');
    const key = t.id + ' adopt';
    if (this.answering.has(key)) return toast('info', '正在接管，请稍候');
    const v = chosen(evt.action.formValue);
    this.answering.set(
      key,
      this.deps.queue(t, () => this.adopt(a, t, v, evt.operator)).finally(() => this.answering.delete(key)),
    );
    return v ? toast('info', '正在接管') : toast('warning', unchosen);
  }

  // Adopts agent v that the person operator chose on a picker when its reference still names that agent and no topic holds it: Bridge
  // claims it, then the topic is linked and ready under the agent's name, and the intro with the agent's latest reply goes into the
  // thread. The agent stays where it runs. Otherwise, also without a choice, the picker is drawn again with the reason. Never rejects.
  async adopt(a: App, t: Topic, v: Choice | null, operator: Click['operator']) {
    const b = this.deps.store.data.bindings.find((x) => x.id === t.bindingId),
      name = b?.name || a.name;
    let hold;
    try {
      if (t.state !== 'choosing') return;
      if (!v) return await this.redraw(a, t, unchosen);
      const m = this.deps.store.data.machines.find((x) => x.id === v.machine);
      if (!m?.enabled) return await this.redraw(a, t, '所选的机器已断开，请重新选择');
      const agents = await this.deps.list(m);
      const x = agents.find((y) => y.ref === v.agent);
      if (!x || !stillChosen(v, x)) return await this.redraw(a, t, '所选的 Agent 已退出或已被替换，请重新选择');
      if (this.held(m.id, x.ref)) return await this.redraw(a, t, '所选的 Agent 已被其他话题接管，请重新选择');
      const called = nameOf(this.adoptable(m, agents), x);
      // Held from here until the ready topic holds it, so that another selection cannot take it while the runtime is called.
      hold = m.id + ' ' + x.ref;
      this.claims.add(hold);
      await this.deps.claim(m, x.ref);
      await this.link(a, t, m, x, { name: called, title: '接管 · ' + called, picker: t.adopted!.picker });
      try {
        await this.deps.updateCard(a, t.adopted!.picker!, adoptedPicker(m, x, called, operator.openId));
      } catch (e) {
        this.deps.store.log('话题接管', `${name}：接管卡片未能更新，${brief(e)}`, 'error');
      }
    } catch (e) {
      this.deps.store.log('话题接管', `${name}：接管失败，${brief(e)}`, 'error');
      if (t.state === 'choosing') await this.redraw(a, t, '接管失败，请稍后重试');
    } finally {
      if (hold) this.claims.delete(hold);
    }
  }

  // The task that topic t continues when it adopts agent x of machine machineId: the task of the latest earlier topic that adopted the same
  // agent session (same machine, kind and session), if that task is still open. Nothing for an agent that reports no session, for a session
  // no topic adopted before, and for a task that has ended, which leave topic t its own task.
  continued(t: Topic, machineId: string, x: AgentState): string | undefined {
    if (!x.session) return;
    const same = this.deps.store.data.topics.filter(
      (o) => o !== t && o.machineId === machineId && o.adopted?.kind === x.kind && o.adopted?.session === x.session,
    );
    const last = latest(same);
    if (last?.taskId && this.deps.tasks.get(last.taskId).state === 'open') return last.taskId;
  }

  // Draws the picker of topic t again, led by notice. Never rejects.
  async redraw(a: App, t: Topic, notice: string) {
    // The picker was posted: a click on it got here.
    try {
      await this.deps.updateCard(a, t.adopted!.picker!, picker(await this.candidates(), ++this.renders, notice));
    } catch (e) {
      this.deps.store.log('话题接管', `${a.name}：接管卡片未能更新，${brief(e)}`, 'error');
    }
  }

  // /release in an adopted topic: Bridge releases the agent and the topic ends; the agent keeps running where it runs. When it cannot be
  // released, the topic stays linked unless its agent turns out to be gone already.
  async release(a: App, b: Binding, t: Topic) {
    if (t.state !== 'ready') return;
    try {
      await this.deps.release(this.deps.target(t), t.agent);
    } catch (e) {
      this.deps.store.log('话题接管', `${b.name}：未能结束接管，${brief(e)}`, 'error');
      if (await this.deps.alive(a, t).catch(() => true)) await this.deps.notify(a, t, '未能结束接管，请稍后重试');
      return;
    }
    this.deps.store.log('话题接管', `${b.name}：已结束接管 ${this.deps.machine(t.machineId).name} 上的 ${t.agentName}`);
    await this.deps.end(a, t, '已结束接管。Agent 仍在终端里运行，话题里的消息不再发给它', '已结束接管');
  }
}
