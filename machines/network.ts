import { enqueue, isRecord } from '../store/core.ts';
import { forwardLimitMs, callNoticeOf } from './link.ts';
import type { Call } from './operations.ts';
import type { Store } from './storage.ts';
import type { CallNotice } from './link.ts';
import type { Machine } from './contracts.ts';
import type { KeptNotice } from './storage.ts';
// The control plane's side of the agent network. Each machine's Herdr server hands what it cannot do itself to its relay, the Bridge client
// of that machine (see runtimes/herdr/relay.ts), which asks the control plane here: a request for an agent on another machine (forward), the agents of
// every machine (listAgents), and a notice of a call for an agent on another machine (notice). The control plane routes them by machine
// name and never touches a machine itself: what is to happen on a machine goes to that machine's client (runRequest, deliverNotice).
//
// The network is the machines that Bridge uses (enabled) and whose client is in; a machine outside it can neither be reached nor reach
// others. Requests are never queued: one for a machine outside the network is refused at once. Notices are kept: one that cannot be
// delivered now waits in the state file, also across a restart of the control plane, until the machine reconnects or a scheduled retry succeeds (see
// flush), and is dropped after a day. Delivery is at least once: a notice whose delivery was cut off after Herdr took it goes again, and
// the calling agent may get it twice.

// How long a notice that could not be delivered is kept.
export const noticeKeepMs = 24 * 3600000;
// How long one delivery of a notice may take on the machine of the calling agent.
const deliverMs = 10000;
// How long the runtime of one machine may take to list its agents: with the time that the control plane waits beyond it (see
// Clients.call), within the 15 s that the relay of the asking machine waits for the listing.
const listMs = 8000;
// What the Network needs of the control plane: call reaches the client of a machine (see Clients.call), online tells whether it is in,
// and now is the clock.
type Deps = {
  call: Call;
  online: (m: Machine) => boolean;
  now: () => number;
};
// The refusals that the relay passes on to its Herdr as they are (see Relay): unknown_machine and offline are the reasons of Herdr's relay
// protocol, and invalid_params, which no Herdr should cause, becomes offline there.
type Code = 'unknown_machine' | 'offline' | 'invalid_params';
const refused = (code: Code, message: string) => Object.assign(Error(message), { code });
const logKind = '跨机器调用';

export class Network {
  declare store: Store;
  declare deps: Deps;
  declare queues: Map<string, Promise<unknown>>;
  declare flushes: Map<string, Promise<void>>;
  #retry = new Map<string, NodeJS.Timeout>();
  #stopped = false;
  stop() {
    this.#stopped = true;
    for (const timer of this.#retry.values()) clearTimeout(timer);
  }
  #schedule(m: Machine, delay = 1000) {
    const first = this.keptFor(m)[0];
    if (!first || this.#retry.has(m.id) || this.#stopped) return;
    const remaining = Math.max(0, first.keptAt + noticeKeepMs - this.deps.now());
    this.#retry.set(
      m.id,
      setTimeout(
        () => {
          this.#retry.delete(m.id);
          void this.flush(m, Math.min(delay * 2, 60000));
        },
        this.isMember(m) ? Math.min(delay, remaining) : remaining,
      ).unref(),
    );
  }
  constructor(store: Store, deps: Deps) {
    this.store = store;
    this.deps = deps;
    // The notices of one machine are kept, delivered and flushed one at a time, in order (see enqueue).
    this.queues = new Map();
    this.flushes = new Map();
  }
  start() {
    for (const m of this.store.data.machines) this.#schedule(m);
  }

  // Runs request on the Herdr of machine for the Herdr of machine from, and resolves to its response, success or error. It may take as long
  // as forwardLimitMs allows. Refused as unknown_machine or offline (see why).
  async forward(from: Machine, params: unknown) {
    if (!isRecord(params) || typeof params.machine !== 'string' || !isRecord(params.request))
      throw refused('invalid_params', '转发的请求无效');
    const request = params.request;
    this.checkMember(from);
    const target = this.named(params.machine);
    this.checkMember(target);
    const limitMs = forwardLimitMs(request);
    try {
      return await this.deps.call(target, 'runRequest', { request }, { timeoutMs: limitMs });
    } catch (e) {
      throw refused('offline', why(target, e, limitMs));
    }
  }

  // The agents of every machine in the network, each with its machine, as the runtime of each lists them now (see AgentNetwork.agents in
  // runtime.ts). A machine whose runtime does not answer in time, or has no network, is left out like a machine outside the network.
  async listAgents(from: Machine) {
    this.checkMember(from);
    const members = this.store.data.machines.filter((m) => this.isMember(m));
    const lists = await Promise.all(members.map((m) => this.agentsOf(m)));
    return { agents: lists.flat() };
  }

  async agentsOf(m: Machine) {
    try {
      const { agents } = await this.deps.call(m, 'networkAgents', {}, { timeoutMs: listMs });
      return agents.filter(isRecord).map((agent) => ({ ...agent, machine: m.name }));
    } catch {
      return [];
    }
  }

  // Delivers notice to the calling agent on machine, or keeps it (see keep): it goes to the machine's client at once only when nothing is kept
  // for the machine, so that its notices stay in order, and the first notice kept for a machine logs why. Resolves once the machine's Herdr
  // answered, with success or an error, which ends the notice either way, or once the notice is kept. Refused as unknown_machine for a
  // machine that Bridge does not know, and as offline when from is outside the network.
  async notice(from: Machine, params: unknown) {
    if (!isRecord(params) || typeof params.machine !== 'string') throw refused('invalid_params', '调用通知无效');
    const notice = callNotice(params.notice);
    this.checkMember(from);
    const target = this.named(params.machine);
    await enqueue(this.queues, target.id, async () => {
      if (this.keptFor(target).length) {
        this.keep(target, notice);
        return;
      }
      const failure = this.isMember(target) ? await this.deliver(target, notice) : this.outside(target);
      if (failure === null) return;
      this.keep(target, notice);
      this.store.log(logKind, `${failure}；发给它的调用通知先留在 Bridge，它的 Herdr 能收时再送，最多留一天`);
    });
    return {};
  }

  // Delivers the notices kept for machine m, oldest first, while m stays in the network and its Herdr answers; the first that fails stays,
  // with those after it. A reconnect, a ready runtime or re-enabling the machine triggers a flush. While a flush
  // of m has not finished, that flush is the answer, so that retries do not pile up behind a slow delivery. Every notice kept for a day,
  // of any machine, is dropped first. It never rejects.
  flush(m: Machine, delay = 1000) {
    clearTimeout(this.#retry.get(m.id));
    this.#retry.delete(m.id);
    const pending = this.flushes.get(m.id);
    if (pending) return pending;
    const flushing = enqueue(this.queues, m.id, () => this.deliverKept(m))
      .catch((e) => this.store.log(logKind, `没能送出留给 ${m.name} 的调用通知：${e.message}`, 'error'))
      .finally(() => {
        this.flushes.delete(m.id);
        this.#schedule(m, delay);
      });
    this.flushes.set(m.id, flushing);
    return flushing;
  }

  async deliverKept(m: Machine) {
    this.dropExpired();
    for (const kept of this.keptFor(m)) {
      if (!this.isMember(m)) return;
      if ((await this.deliver(m, kept.notice)) !== null) return;
      this.store.data.notices = this.store.data.notices.filter((k) => k !== kept);
      this.store.save();
    }
  }

  // Hands notice to the client of machine m, which gives it to its Herdr. Resolves to null once that Herdr answered: an error means that it
  // can never take the notice, which is logged and dropped. Resolves to why otherwise, and the notice is still to be delivered.
  async deliver(m: Machine, notice: CallNotice) {
    let answer;
    try {
      answer = await this.deps.call(m, 'deliverNotice', { notice }, { timeoutMs: deliverMs });
    } catch (e) {
      return why(m, e, deliverMs);
    }
    const error = isRecord(answer.response) && isRecord(answer.response.error) ? answer.response.error : null;
    if (error)
      this.store.log(
        logKind,
        `${m.name} 的 Herdr 不收 pane ${notice.pane_id} 的调用通知（${error.code}：${error.message}），通知已丢弃`,
        'error',
      );
    return null;
  }

  // Keeps notice for machine m, which could not take it now, in the state file.
  keep(m: Machine, notice: CallNotice) {
    this.store.data.notices.push({ machineId: m.id, notice, keptAt: this.deps.now() });
    this.#schedule(m);
    this.store.save();
  }

  dropExpired() {
    const now = this.deps.now();
    const expired = this.store.data.notices.filter((k) => now - k.keptAt >= noticeKeepMs);
    if (!expired.length) return;
    this.store.data.notices = this.store.data.notices.filter((k) => !expired.includes(k));
    this.store.save();
    for (const machineId of new Set(expired.map((k) => k.machineId))) {
      const count = expired.filter((k) => k.machineId === machineId).length;
      const name = this.store.data.machines.find((m) => m.id === machineId)?.name ?? '已移除的机器';
      this.store.log(logKind, `${name} 一天内没有收下 ${count} 条调用通知，已丢弃`);
    }
  }

  keptFor(m: Machine): KeptNotice[] {
    return this.store.data.notices.filter((k) => k.machineId === m.id);
  }

  named(name: string) {
    const m = this.store.data.machines.find((x) => x.name === name);
    if (!m) throw refused('unknown_machine', `Bridge 里没有叫 ${name} 的机器`);
    return m;
  }

  isMember(m: Machine) {
    return m.enabled && this.deps.online(m);
  }

  // Why machine m is outside the network.
  outside(m: Machine) {
    if (!m.enabled) return `Bridge 已断开机器 ${m.name} 的桥接`;
    return `机器 ${m.name} 离线：它的 Bridge 客户端没有连上`;
  }

  checkMember(m: Machine) {
    if (!this.isMember(m)) throw refused('offline', this.outside(m));
  }
}

function callNotice(v: unknown): CallNotice {
  const notice = callNoticeOf(v);
  if (!notice) throw refused('invalid_params', '调用通知无效');
  return notice;
}

// Why a request to the client of machine m failed (see Clients.call and ClientApi), which may wait limitMs for its Herdr.
function why(m: Machine, e: { code?: string; timedOut?: boolean; message?: string }, limitMs: number) {
  if (e.code === 'client_offline') return `机器 ${m.name} 离线：它的 Bridge 客户端没有连上`;
  if (e.code === 'disconnected') return `${m.name} 的 Bridge 客户端在回答之前断开了`;
  if (e.code === 'runtime_unreachable') return `${m.name} 的 Herdr 没有运行或者连不上：${e.message}`;
  if (e.timedOut || e.code === 'timed_out') return `${m.name} 的 Herdr ${limitMs / 1000} 秒内没有回答`;
  return `${m.name}：${e.message}`;
}
