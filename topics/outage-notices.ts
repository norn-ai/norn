import { notice } from '../feishu/message-cards.ts';
import { wallTime } from '../feishu/outbound-cards.ts';
import { brief } from './notices.ts';
import type { View } from '../store/core.ts';
import type { App } from '../feishu/contracts.ts';
import type { Machine } from '../capabilities/contracts.ts';
import type { Platforms } from '../feishu/platform.ts';
import type { MachineWait, MachineWaitReason } from '../sessions/session-types.ts';
import type { Sessions } from '../sessions/sessions.ts';

// What the owners hear in person of what a machine does to the work of their agents (see Sessions.machineWaits): one message in the direct
// chat of each owner with the bot of each app whose work waits on the machine, which says from when, that the messages are queued and go to
// the agents once it is back, and which says once it is back that it is, and when. Before 2026-12-23 every topic thread, every asker and the
// resident heard of each such wait, and that day a disk that a test run saturated made a machine look unreachable to all of them at once,
// while its agents worked on. The owner decided then that what the machine does is told to the owner alone, in the direct chat, never in a
// thread or to an agent; what one agent waits on in its own terminal is still told where it is (see TopicEvents).

// What a message is about: the connection of a machine, which its client can lose to the control plane (machine_offline) or to herdr
// (runtime_unreachable), one message for both until it is back, and the faults of the journals and of the integrations, one message each.
type Subject = 'connection' | Exclude<MachineWaitReason, 'machine_offline' | 'runtime_unreachable'>;

// A message for a wait of machine on subject: the reason that it says now, since when, the kinds of agents for an integration, when the
// wait ended, the apps whose owners were told or tried, the messages that went out, to say when it ended, what they say now, and whether
// Feishu refused to change one of them to it, which is tried again.
export type OutageNotice = {
  machine: string;
  subject: Subject;
  reason: MachineWaitReason;
  since: number;
  kinds?: string[];
  endedAt?: number;
  apps: string[];
  messages: { appId: string; id: string }[];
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
  sessions: Pick<Sessions, 'machineWaits'>;
  // The app whose owners hear of the work of a session, by its labels; none for a session whose work is nobody's in Feishu, such as a run
  // through the interface.
  appOf: (session: MachineWait['sessions'][number]) => string | undefined;
  app: (id: string) => App;
  now: () => number;
};

// How long a message for a wait that ended is kept, so that a wait that the session layer lists again with the same start, as after a
// reconnect that did not last (see Sessions.unavailable), goes on in the same message.
const keepEndedMs = 60000;
// How long a message that Feishu refused to change is tried again, as while the apps connect after a restart of the control plane.
const keepStaleMs = 3600000;

const subjectOf = (reason: MachineWaitReason): Subject =>
  reason === 'machine_offline' || reason === 'runtime_unreachable' ? 'connection' : reason;

// A wait as the session layer lists it now, merged by machine and subject: the connection says that the client is off the control plane
// when any session waits on that, as that is the wider fault.
type Current = {
  machine: string;
  subject: Subject;
  reason: MachineWaitReason;
  since: number;
  apps: Set<string>;
  kinds: Set<string>;
};

export class OutageNotices {
  #store: Store;
  #deps: Deps;
  constructor(store: Store, deps: Deps) {
    this.#store = store;
    this.#deps = deps;
  }

  // Every 10 seconds (see Topics.tick): tells the owners of a wait that came, once for each app, changes the message when what it says
  // changed, and says in it that a wait that is no longer listed ended. Never rejects: what Feishu refuses is logged and not tried again,
  // so that an owner gets one message for a wait at most.
  async tick() {
    const now = this.#deps.now();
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

  #current(): Current[] {
    const current: Current[] = [];
    for (const wait of this.#deps.sessions.machineWaits()) {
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
        };
        current.push(c);
      }
      c.since = Math.min(c.since, wait.since);
      if (wait.reason === 'machine_offline') c.reason = wait.reason;
      for (const session of wait.sessions) {
        const app = this.#deps.appOf(session);
        if (app) c.apps.add(app);
        if (session.kind) c.kinds.add(session.kind);
      }
    }
    return current;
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
    if (c.subject === 'kind_unavailable') n.kinds = [...new Set([...(n.kinds ?? []), ...c.kinds])].sort();
    const text = waitingText(this.#name(n.machine), n, now);
    if (text !== n.text) {
      n.text = text;
      await this.#update(n);
    }
    for (const appId of c.apps) {
      if (n.apps.includes(appId)) continue;
      n.apps.push(appId);
      await this.#post(n, appId);
    }
  }

  async #ended(n: OutageNotice, now: number) {
    n.endedAt = now;
    n.text = endedText(this.#name(n.machine), n, now);
    await this.#update(n);
  }

  // Posts the message of n in the direct chat of each owner of app appId (see ownerChats), never in a group.
  async #post(n: OutageNotice, appId: string) {
    let a: App;
    try {
      a = this.#deps.app(appId);
    } catch (e) {
      this.#store.log('机器通知', `${this.#name(n.machine)}：没能告诉所有者，${brief(e)}`, 'error');
      return;
    }
    const chats = this.#store.ownerChats(a);
    if (!chats.length)
      this.#store.log('机器通知', `${a.name}：应用没有所有者，没能告诉 ${this.#name(n.machine)} 的情况`, 'error');
    for (const to of chats) {
      try {
        n.messages.push({ appId, id: await this.#deps.send(a, to, { card: notice(n.text) }) });
      } catch (e) {
        this.#store.log(
          '机器通知',
          `${a.name}：没能告诉一位所有者 ${this.#name(n.machine)} 的情况，${brief(e)}`,
          'error',
        );
      }
    }
  }

  // Changes every message of n to what it says now; when Feishu refuses one, n is stale and the next tick tries again.
  async #update(n: OutageNotice) {
    const retried = n.stale;
    delete n.stale;
    for (const { appId, id } of n.messages) {
      try {
        await this.#deps.updateCard(this.#deps.app(appId), id, notice(n.text));
      } catch (e) {
        n.stale = true;
        // A message is logged once, not at every try again.
        if (!retried)
          this.#store.log('机器通知', `${this.#name(n.machine)}：没能更新给所有者的消息，${brief(e)}`, 'error');
      }
    }
  }

  #name(machine: string) {
    return this.#store.data.machines.find((m) => m.id === machine)?.name ?? machine;
  }
}

// What the message of n says while the wait goes on: what is disconnected from what, or what stopped, since when, and that the messages
// are queued. The owner reads it, so it states the fact in the terms of the machine and asks for nothing.
function waitingText(name: string, n: OutageNotice, now: number) {
  const since = wallTime(n.since, now);
  switch (n.reason) {
    case 'machine_offline':
      return `${name} 的 norn 客户端 ${since} 起与控制面断开连接。发往 ${name} 上 Agent 的消息在排队，连接恢复后投递，不用重发。`;
    case 'runtime_unreachable':
      return `${name} 的 norn 客户端 ${since} 起与 herdr 断开连接。发往 ${name} 上 Agent 的消息在排队，连接恢复后投递，不用重发。`;
    case 'journal_paused':
      return `${name} 上 herdr 的事件流 ${since} 起暂停。发往受影响 Agent 的消息在排队，事件流恢复后投递，不用重发。`;
    case 'journal_gap':
      return `${name} 上 herdr 的事件流 ${since} 起有缺口。发往受影响 Agent 的消息在排队，事件流恢复后投递，不用重发。`;
    case 'kind_unavailable':
      return `${name} 上 ${kindsOf(n)} 的 Agent 集成 ${since} 起不可用。发往 ${name} 上 ${kindsOf(n)} Agent 的消息在排队，集成恢复后投递，不用重发。`;
  }
}

// What the message of n says once the wait ended at now: from when to when, and that the queued messages go to the agents.
function endedText(name: string, n: OutageNotice, now: number) {
  const span = (what: string) =>
    `${wallTime(n.since, now)} ${what}、${wallTime(now, now)} 恢复，排队的消息已开始投递。`;
  switch (n.reason) {
    case 'machine_offline':
      return `${name} 的 norn 客户端与控制面的连接 ${span('断开')}`;
    case 'runtime_unreachable':
      return `${name} 的 norn 客户端与 herdr 的连接 ${span('断开')}`;
    case 'journal_paused':
      return `${name} 上 herdr 的事件流 ${span('暂停')}`;
    case 'journal_gap':
      return `${name} 上 herdr 的事件流 ${span('出现缺口')}`;
    case 'kind_unavailable':
      return `${name} 上 ${kindsOf(n)} 的 Agent 集成 ${span('不可用')}`;
  }
}

const kindsOf = (n: OutageNotice) => (n.kinds?.length ? n.kinds.join('、') : 'Agent');
