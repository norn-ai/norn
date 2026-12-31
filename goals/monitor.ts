import { isSilentReply } from '../sessions/silent-reply.ts';
import { holderOf, type TaskRefs, type TaskRef } from '../tasks/task-refs.ts';
import type { Topics } from '../topics/topics.ts';
import type { Topic } from '../topics/contracts.ts';
import type { Asks } from '../asks/asks.ts';
import { privateOutput } from '../tasks/upstream.ts';
import { residentTargets } from './goal-chats.ts';
import type { GoalStore } from './store.ts';
import { residentId, type WakeTarget } from './wakes.ts';

type Deps = {
  topics: Topics;
  asks: Pick<Asks, 'find' | 'askOf' | 'originTopic'>;
  refs: TaskRefs;
  // Whether the residents of the direct chats are responsible for the goals without a lead now.
  residents: () => boolean;
  log: (message: string) => void;
};
// target is woken in its topic; the one of a resident that has none yet is started for it.
type Candidate = { target: WakeTarget; topic: () => Topic | undefined };

// Wakes whoever is responsible for goals: the leads, and the residents for the goals without one. The hooks collect facts even while a
// session is busy. Only the periodic check can deliver a wake. It shares the topic queue with closures and human messages.
export class GoalMonitor {
  #db: GoalStore;
  #deps: Deps;
  #running = false;
  constructor(db: GoalStore, deps: Deps) {
    this.#db = db;
    this.#deps = deps;
    deps.topics.onActivity = (topicId, activity) => {
      if (activity.kind === 'closed') return db.retire(topicId);
      if (activity.kind === 'owner') return db.activity(topicId, activity);
      if (activity.kind === 'failed') {
        this.#failed(activity.inputs);
        return;
      }
      const { event } = activity;
      if (db.watched(topicId)) {
        const reply = deps.topics.sessions.finalReply(event);
        if (reply && isSilentReply(reply)) return;
        db.activity(topicId, {
          kind: 'turn',
          at: event.at,
          key: event.session + ':' + event.cursor,
          text: reply?.text.slice(0, 300),
        });
      }
      if (event.error && this.#failed(event.inputs)) return { retrying: true };
    };
    deps.refs.onDelivered = (ref) => this.#delivered(ref);
  }

  // Whether a wake was among inputs, whose turn did not get through. More than one goal can wake the same session in one turn.
  #failed(inputs: string[]) {
    return inputs.filter((input) => input.startsWith('goal:') && this.#db.failWake(input)).length > 0;
  }

  #delivered(ref: TaskRef) {
    try {
      const holder = holderOf(ref.holder);
      if (!holder || ref.deliveredAt === undefined) return;
      let topicId: string | undefined;
      if ('topic' in holder) topicId = holder.topic;
      else {
        const ask = this.#deps.asks.find(holder.ask);
        if (ask) topicId = this.#deps.asks.originTopic(ask)?.id;
      }
      const key = JSON.stringify([ref.holder, ref.key, ref.deliveredAt]);
      if (topicId) this.#db.activity(topicId, { kind: 'link', key, at: ref.deliveredAt, text: ref.url });
    } catch (e) {
      this.#deps.log(String(e));
    }
  }

  async tick() {
    if (this.#running) return;
    this.#running = true;
    try {
      if (!this.#deps.residents()) await this.#endResidents();
      for (const { topicId } of this.#db.leads()) {
        const topic = this.#deps.topics.find(topicId);
        if (!topic || topic.state === 'closed') this.#db.retire(topicId);
      }
      const candidates = this.#candidates();
      const due = new Set(this.#db.wakesDue(candidates.map(({ target }) => target)));
      await Promise.all(candidates.filter(({ target }) => due.has(target)).map((candidate) => this.#visit(candidate)));
    } catch (e) {
      this.#deps.log(String(e));
    } finally {
      this.#running = false;
    }
  }

  #candidates(): Candidate[] {
    const { topics, residents } = this.#deps;
    const leads = this.#db.leadTargets().map((target) => ({ target, topic: () => topics.find(target.own[0]) }));
    if (!residents()) return leads;
    return [
      ...leads,
      ...residentTargets(topics, this.#db.open()).map(({ binding, target }) => ({
        target,
        topic: () => topics.residentSessions.ready(binding),
      })),
    ];
  }

  // The setting was turned off: what a session has of the last wake and its agent does not have yet is taken back.
  async #endResidents() {
    for (const { target, input } of this.#db.endResidents()) {
      const { topics } = this.#deps;
      const binding = topics.store.data.bindings.find((b) => residentId(b.id) === target);
      const topic = binding && topics.residentSessions.current(binding);
      if (topic) await topics.queue(topic, () => topics.withdraw(topic, [input]));
    }
  }

  async #visit({ target, topic: topicOf }: Candidate) {
    try {
      const topic = topicOf();
      if (topic?.state === 'open') await this.#deps.topics.queue(topic, () => this.#wake(target.id, topic));
    } catch (e) {
      this.#deps.log(target.id + ' ' + String(e));
    }
  }

  // In the queue of topic. Who is responsible for what may have changed while this waited, so it is looked up again.
  async #wake(id: string, topic: Topic) {
    const { topics } = this.#deps;
    const session = await this.#freeSession(topic);
    const target = this.#candidates().find((x) => x.target.id === id)?.target;
    if (!session || !target?.own.includes(topic.id)) return;
    const title = (key: string) => {
      const other = topics.find(key);
      return other ? other.title + '（' + key + '）' : key;
    };
    const input = this.#db.prepareWake(target, title, session);
    if (!input) return;
    // Already inside the topic queue, with a live session. Avoid a second
    // durable copy in the topic carry that could outlive this assignment.
    await topics.sessions.send(session, input);
    this.#db.ackWake(input.id);
  }

  // The session of topic when it can take a wake now: nothing is under way or waits in it, which a handoff of its context does too, its agent
  // can be reached, and nobody but the owner reads what it replies.
  async #freeSession(topic: Topic) {
    const { topics } = this.#deps;
    const session = await topics.sessionOf(topic);
    if (!session || (session.status !== 'idle' && session.status !== 'suspended')) return;
    if (session.current.length || session.queued.length || session.requests.length || session.answering?.length) return;
    if (topic.going || topic.state !== 'open' || topic.awaitingReply?.length || !privateOutput(this.#deps, { topic }))
      return;
    if (topics.store.links.ended(topic.id, topics.tasks)) return;
    const { agent } = session.spec;
    if (this.#reachable(topic, 'start' in agent ? agent.start.kind : undefined)) return session.session;
  }
  // A machine that the owner disabled is no error here: the wake waits as for one that is offline.
  #reachable(topic: Topic, kind: string | undefined) {
    const { topics } = this.#deps;
    try {
      return topics.deps.online(topics.machineOf(topic), kind);
    } catch {
      return false;
    }
  }
}
