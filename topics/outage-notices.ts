import { notice } from '../feishu/message-cards.ts';
import { wallTime } from '../feishu/outbound-cards.ts';
import { brief } from './notices.ts';
import { mayHaveSent } from '../feishu/platform.ts';
import type { View } from '../store/core.ts';
import type { App } from '../feishu/contracts.ts';
import type { Machine } from '../capabilities/contracts.ts';
import type { Platforms } from '../feishu/platform.ts';
import type { MachineWait, MachineWaitReason, PauseReason } from '../sessions/session-types.ts';
import type { Sessions } from '../sessions/sessions.ts';
import type { Topic } from './contracts.ts';

// What the owners hear in person of what a machine does to the work of their agents (see Sessions.machineWaits): one message in the direct
// chat of each owner with the bot of each app whose work waits on the machine, which says from when, that the messages are queued and go to
// the agents once it is back, and which says once the wait ended that it did, and when (see endedText). Before 2026-12-23 every topic
// thread, every asker and the resident heard of each such wait, and that day a disk that a test run saturated made a machine look unreachable
// to all of them at once, while its agents worked on. The owner decided then that what the machine does is told to the owner alone, in the
// direct chat, never in a thread or to an agent; what one agent waits on in its own terminal is still told where it is (see TopicEvents).

// What a message is about: a pause of the whole machine (see PauseReason), one message until it is back, whose cause it says as it changes,
// as from the control plane's own failure to follow the machine to herdr out of reach; and the faults of the journals of single agents and of the
// integrations, one message each.
type Subject = 'machine' | Exclude<MachineWaitReason, PauseReason>;

// A message for a wait of machine on subject: the reason that it says now, since when, the failure of the machine for a delivery, the kinds of agents for an integration, the titles of the agents whose deliveries fail, when the wait ended, the apps whose owners are to hear of it, the messages that went to their direct chats, by app and chat, to say when it ended
// (one without an id may have gone out and cannot be changed, see send), what they say now, and whether Feishu refused to change one of
// them to it, which is tried again.
export type OutageNotice = {
  machine: string;
  // The name of the machine as the message first named it, which the message keeps also once the machine is gone. A record of a release
  // before it has none, and goes by the machine as the state has it.
  name?: string;
  subject: Subject;
  reason: MachineWaitReason;
  since: number;
  detail?: string;
  kinds?: string[];
  agents?: string[];
  endedAt?: number;
  apps: string[];
  messages: { appId: string; chat: string; id?: string }[];
  text: string;
  stale?: true;
};
export function outageNoticesState() {
  return { outageNotices: [] as OutageNotice[] };
}

type Store = View<ReturnType<typeof outageNoticesState>, { machines: readonly Readonly<Machine>[] }> & {
  ownerChats(app: App): string[];
};
type Deps = Pick<Platforms, 'send' | 'updateCard'> & {
  sessions: Pick<Sessions, 'machineWaits' | 'pause'>;
  // The starts of topics that wait on machines and have no session yet, each with the app of its topic (see Topic.startWait).
  starts: () => { appId: string; wait: NonNullable<Topic['startWait']> }[];
  // The app whose owners hear of the work of a session, by its labels; none for a session whose work is nobody's in Feishu, such as a run
  // through the interface.
  appOf: (session: MachineWait['sessions'][number]) => string | undefined;
  app: (id: string) => App;
  now: () => number;
};

// How long the start of a topic waits on a machine before the owner hears of it, as the session layer waits for the sessions (see
// Sessions.machineWaits): a machine that comes back sooner, as one whose client restarts for an update, is nobody's concern.
const graceMs = 30000;
// How long a message for a wait that ended is kept, so that a wait that the session layer lists again with the same start, as after a
// reconnect that did not last (see Sessions.unavailable), goes on in the same message.
const keepEndedMs = 60000;
// How long a message that Feishu refused to change is tried again, as while the apps connect after a restart of the control plane.
const keepStaleMs = 3600000;

// The pauses of a machine, the widest fault first: a client off the control plane says nothing of herdr, and herdr out of reach nothing of
// what the control plane makes of the machine's events.
const pauses: PauseReason[] = ['machine_offline', 'runtime_unreachable', 'sync_failed'];
const subjectOf = (reason: MachineWaitReason): Subject =>
  (pauses as MachineWaitReason[]).includes(reason) ? 'machine' : (reason as Subject);

// A wait as the session layer lists it now, merged by machine and subject: a pause says the widest fault that any session waits on.
type Current = {
  machine: string;
  subject: Subject;
  reason: MachineWaitReason;
  since: number;
  detail?: string;
  apps: Set<string>;
  kinds: Set<string>;
  agents: Set<string>;
};

export class OutageNotices {
  #store: Store;
  #deps: Deps;
  // Whether a tick runs: the next one does nothing while it does, so that what a send that waits for Feishu brings is in the record before
  // another tick reads it, and a message that went out while its wait ended still gets to say so.
  #ticking = false;
  // The chats that Feishu refused a message to, by message and chat, which are logged once and tried again at each tick.
  #refused = new Set<string>();
  // When the control plane started: for 30 seconds from then nothing is told and nothing said to be over, as the clients connect again and
  // the session layer lists none of their waits yet (see Sessions.machineWaits).
  #started: number;
  constructor(store: Store, deps: Deps) {
    this.#store = store;
    this.#deps = deps;
    this.#started = deps.now();
  }

  // Every 10 seconds (see Topics.tick): tells the owners of each app of a wait that came, changes the message when what it says changed,
  // and says in it that a wait that is no longer listed ended. A message that Feishu refused to send goes out at a later tick while the wait
  // goes on, and one that it refused to change is changed later. Never rejects.
  async tick() {
    if (this.#ticking) return;
    this.#ticking = true;
    try {
      await this.#tick();
    } finally {
      this.#ticking = false;
    }
  }

  async #tick() {
    const now = this.#deps.now();
    if (now - this.#started < graceMs) return;
    const before = JSON.stringify(this.#store.data.outageNotices);
    const current = this.#current();
    for (const c of current) await this.#told(c, now);
    for (const n of [...this.#store.data.outageNotices]) {
      if (n.endedAt === undefined) {
        if (!current.some((c) => c.machine === n.machine && c.subject === n.subject)) await this.#ended(n, now);
        else if (n.stale) await this.#update(n);
        continue;
      }
      if (n.stale && now - n.endedAt <= keepStaleMs) await this.#update(n);
      if ((!n.stale && now - n.endedAt > keepEndedMs) || now - n.endedAt > keepStaleMs)
        this.#store.data.outageNotices = this.#store.data.outageNotices.filter((x) => x !== n);
    }
    // The state file is written only when a message changed: the tick runs every 10 seconds, mostly with nothing to tell.
    if (JSON.stringify(this.#store.data.outageNotices) !== before) this.#store.save();
  }

  // The waits as the session layer lists them, and the starts of topics that waited 30 seconds: on a machine that the session layer says is
  // paused for 30 seconds (see Sessions.pause), as a wait of the machine, or else on the integration of the kind of their agent. A start
  // that waits on a machine that is neither is under way again and tells nothing. A pause that was told goes on while the machine is paused,
  // also once nothing waits on it any more, as the sessions of a paused machine that closed stay listed (see Sessions.machineWaits): a topic
  // that stopped waiting on the machine, as one that started on another machine, failed or lost its binding, says nothing of the machine,
  // whose message says that it is back only once its pause ends. Only an enabled machine is waited for by a start, which fails on one that
  // the owner disabled (see Lifecycle.failed), and only its pause is kept; the sessions that already run on a disabled machine wait for it,
  // and are told with what they wait on (see waitingText). Nothing on a machine that the owner removed is told.
  #current(): Current[] {
    const current: Current[] = [];
    const add = (
      wait: Omit<MachineWait, 'sessions'>,
      apps: (string | undefined)[],
      kinds: (string | undefined)[],
      agents: string[] = [],
    ) => {
      if (!this.#machine(wait.machine)) return;
      const subject = subjectOf(wait.reason);
      let c = current.find((x) => x.machine === wait.machine && x.subject === subject);
      if (!c) {
        c = {
          machine: wait.machine,
          subject,
          reason: wait.reason,
          since: wait.since,
          apps: new Set(),
          kinds: new Set(),
          agents: new Set(),
        };
        current.push(c);
      }
      c.since = Math.min(c.since, wait.since);
      const wider =
        (pauses as MachineWaitReason[]).indexOf(wait.reason) < (pauses as MachineWaitReason[]).indexOf(c.reason);
      if (wider) c.reason = wait.reason;
      if (wait.reason === c.reason && wait.detail) c.detail = wait.detail;
      for (const app of apps) if (app) c.apps.add(app);
      for (const kind of kinds) if (kind) c.kinds.add(kind);
      for (const agent of agents) c.agents.add(agent);
    };
    for (const wait of this.#deps.sessions.machineWaits()) {
      add(
        wait,
        wait.sessions.map((session) => this.#deps.appOf(session)),
        wait.sessions.map((session) => session.kind),
        wait.sessions.map((session) => session.title),
      );
    }
    const now = this.#deps.now();
    for (const { appId, wait } of this.#deps.starts()) {
      if (now - wait.since < graceMs) continue;
      for (const machine of wait.machines) {
        if (!this.#machine(machine)?.enabled) continue;
        // A machine that is paused is the cause, told once it was paused for 30 seconds: a pause that is younger is no reason to name the
        // integration instead, which may only fail because the machine is away.
        const pause = this.#deps.sessions.pause(machine);
        if (pause) {
          if (now - Math.max(pause.since, this.#started) >= graceMs) add({ machine, ...pause }, [appId], [wait.kind]);
        } else if (wait.kind) add({ machine, reason: 'kind_unavailable', since: wait.since }, [appId], [wait.kind]);
      }
    }
    for (const n of this.#store.data.outageNotices) {
      if (n.endedAt !== undefined || n.subject !== 'machine' || !this.#machine(n.machine)?.enabled) continue;
      const pause = this.#deps.sessions.pause(n.machine);
      if (pause) add({ machine: n.machine, reason: pause.reason, since: n.since }, [], []);
    }
    return current;
  }

  // The machine with id machine, while the owner has it.
  #machine(machine: string) {
    return this.#store.data.machines.find((m) => m.id === machine);
  }

  // The message of wait c: the one under way, or the one of a wait that ended with the same start, which goes on; else a new one.
  async #told(c: Current, now: number) {
    const notices = this.#store.data.outageNotices;
    const same = (n: OutageNotice) => n.machine === c.machine && n.subject === c.subject;
    let n =
      notices.find((x) => same(x) && x.endedAt === undefined) ?? notices.find((x) => same(x) && x.since === c.since);
    if (!n) {
      n = {
        machine: c.machine,
        name: this.#machine(c.machine)?.name ?? c.machine,
        subject: c.subject,
        reason: c.reason,
        since: c.since,
        apps: [],
        messages: [],
        text: '',
      };
      notices.push(n);
    }
    delete n.endedAt;
    n.reason = c.reason;
    n.since = Math.min(n.since, c.since);
    if (c.detail) n.detail = c.detail;
    else delete n.detail;
    if (c.subject === 'kind_unavailable') n.kinds = [...new Set([...(n.kinds ?? []), ...c.kinds])].sort();
    if (c.subject === 'delivery_failed') n.agents = [...new Set([...(n.agents ?? []), ...c.agents])];
    const text = waitingText(this.#name(n), n, now, Boolean(this.#machine(n.machine)?.enabled));
    if (text !== n.text) {
      n.text = text;
      await this.#update(n);
    }
    for (const appId of c.apps) if (!n.apps.includes(appId)) n.apps.push(appId);
    await this.#send(n);
  }

  // The wait of n ended at now: as the machine came back, or as the owner disabled or removed it, which is no coming back.
  async #ended(n: OutageNotice, now: number) {
    n.endedAt = now;
    n.text = endedText(this.#name(n), n, now, Boolean(this.#machine(n.machine)?.enabled));
    await this.#update(n);
  }

  // Sends the message of n to the direct chat of each owner of its apps (see ownerChats) that has none yet, never to a group. A send that
  // Feishu refused is tried again at the next tick; one that may have gone out, as after a timeout, is not, as no send of Bridge is (see
  // mayHaveSent), and its message cannot be changed.
  async #send(n: OutageNotice) {
    for (const appId of n.apps) {
      const key = (chat: string) => [n.machine, n.subject, n.since, appId, chat].join('/');
      let a: App;
      try {
        a = this.#deps.app(appId);
      } catch (e) {
        this.#refusedOnce(key(''), `${this.#name(n)}：没能告诉所有者，${brief(e)}`);
        continue;
      }
      const chats = this.#store.ownerChats(a);
      if (!chats.length) this.#refusedOnce(key(''), `${a.name}：应用没有所有者，没能告诉 ${this.#name(n)} 的情况`);
      for (const chat of chats) {
        if (n.messages.some((m) => m.appId === appId && m.chat === chat)) continue;
        try {
          const id = await this.#deps.send(a, chat, { card: notice(n.text) });
          n.messages.push({ appId, chat, id });
          this.#refused.delete(key(chat));
        } catch (e) {
          const text = `${a.name}：没能告诉一位所有者 ${this.#name(n)} 的情况，${brief(e)}`;
          if (!mayHaveSent(e)) this.#refusedOnce(key(chat), text + '，之后再发');
          else {
            n.messages.push({ appId, chat });
            this.#store.log('机器通知', text + '，可能已经发出，不再发', 'error');
          }
        }
      }
    }
  }

  #refusedOnce(key: string, text: string) {
    if (this.#refused.has(key)) return;
    this.#refused.add(key);
    this.#store.log('机器通知', text, 'error');
  }

  // Changes every message of n to what it says now; when Feishu refuses one, n is stale and the next tick tries again.
  async #update(n: OutageNotice) {
    const retried = n.stale;
    delete n.stale;
    for (const { appId, id } of n.messages) {
      if (!id) continue;
      try {
        await this.#deps.updateCard(this.#deps.app(appId), id, notice(n.text));
      } catch (e) {
        n.stale = true;
        // A message is logged once, not at every try again.
        if (!retried) this.#store.log('机器通知', `${this.#name(n)}：没能更新给所有者的消息，${brief(e)}`, 'error');
      }
    }
  }

  // The name of the machine of n as its message names it (see OutageNotice.name).
  #name(n: Pick<OutageNotice, 'machine' | 'name'>) {
    return n.name ?? this.#machine(n.machine)?.name ?? n.machine;
  }
}

// What the message of n says while the wait goes on: what is disconnected from what, or what stopped, since when, and that the messages
// are queued. The owner reads it, so it states the fact in the terms of the machine and asks for nothing. A machine that the owner disabled
// (enabled false) pauses as one whose client is gone, while it is the owner's doing and lasts until the owner enables it: that is what its
// message says.
function waitingText(name: string, n: OutageNotice, now: number, enabled: boolean) {
  const since = wallTime(n.since, now);
  if (n.subject === 'machine' && !enabled)
    return `${name} 已停用。发往 ${name} 上 Agent 的消息在排队，机器重新启用、连接恢复后投递，不用重发。`;
  switch (n.reason) {
    case 'machine_offline':
      return `${name} 的 norn 客户端 ${since} 起与控制面断开连接。发往 ${name} 上 Agent 的消息在排队，连接恢复后投递，不用重发。`;
    case 'runtime_unreachable':
      return `${name} 的 norn 客户端 ${since} 起与 herdr 断开连接。发往 ${name} 上 Agent 的消息在排队，连接恢复后投递，不用重发。`;
    case 'delivery_failed':
      return `${name} 上 Agent${agentsOf(n)}的输入 ${since} 起投递失败（${n.detail ?? 'runtime_unreachable'}），控制面在重试。输入在排队，投递成功后不用重发。`;
    case 'sync_failed':
      return `控制面 ${since} 起没能同步 ${name} 上 Agent 的事件，在重试。发往 ${name} 上 Agent 的消息在排队，同步恢复后投递，不用重发。`;
    case 'journal_paused':
      return `${name} 上 herdr 的事件流 ${since} 起暂停。发往受影响 Agent 的消息在排队，事件流恢复后投递，不用重发。`;
    case 'journal_gap':
      return `${name} 上 herdr 的事件流 ${since} 起有缺口。发往受影响 Agent 的消息在排队，事件流恢复后投递，不用重发。`;
    case 'kind_unavailable':
      return `${name} 上 ${kindsOf(n)} 的 Agent 集成 ${since} 起不可用。发往 ${name} 上 ${kindsOf(n)} Agent 的消息在排队，集成恢复后投递，不用重发。`;
  }
}

// What the message of n says once the wait ended at now. A pause of the whole machine ends once its pause ends (see #current), so its
// message says from when to when and that the queued messages go to the agents, unless the machine is no longer enabled (back false): then
// it says only from when to when it was told. A wait of single agents also ends when no input waits any more, as when the inputs failed or
// were taken back or the session closed, while its cause may still be there: a failed delivery, a journal and an integration say only from
// when to when the wait went on, not that the cause recovered or that the inputs go.
function endedText(name: string, n: OutageNotice, now: number, back: boolean) {
  const span = (what: string) =>
    `${wallTime(n.since, now)} ${what}、${wallTime(now, now)} 恢复，排队的消息已开始投递。`;
  const lasted = `${wallTime(n.since, now)} 开始、${wallTime(now, now)} 结束。`;
  switch (n.reason) {
    case 'machine_offline':
      if (!back) return `${name} 的 norn 客户端与控制面断开连接 ${lasted}`;
      return `${name} 的 norn 客户端与控制面的连接 ${span('断开')}`;
    case 'runtime_unreachable':
      if (!back) return `${name} 的 norn 客户端与 herdr 断开连接 ${lasted}`;
      return `${name} 的 norn 客户端与 herdr 的连接 ${span('断开')}`;
    case 'sync_failed':
      if (!back) return `控制面没能同步 ${name} 上 Agent 的事件 ${lasted}`;
      return `控制面同步 ${name} 上 Agent 的事件 ${span('失败')}`;
    case 'delivery_failed':
      return `${name} 上 Agent${agentsOf(n)}的输入投递失败 ${lasted}`;
    case 'journal_paused':
      return `${name} 上 herdr 的事件流暂停 ${lasted}`;
    case 'journal_gap':
      return `${name} 上 herdr 的事件流有缺口 ${lasted}`;
    case 'kind_unavailable':
      return `${name} 上 ${kindsOf(n)} 的 Agent 集成不可用 ${lasted}`;
  }
}

const agentsOf = (n: OutageNotice) => (n.agents ?? []).map((title) => `「${title}」`).join('');
const kindsOf = (n: OutageNotice) => (n.kinds?.length ? n.kinds.join('、') : 'Agent');
