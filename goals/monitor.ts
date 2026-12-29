import { isSilentReply } from '../sessions/silent-reply.ts';
import { holderOf, type TaskRefs, type TaskRef } from '../tasks/task-refs.ts';
import type { Topics } from '../topics/topics.ts';
import type { Topic } from '../topics/contracts.ts';
import type { Asks } from '../asks/asks.ts';
import { privateOutput } from '../tasks/upstream.ts';
import type { GoalStore } from './store.ts';

type Deps = {
  topics: Topics;
  asks: Pick<Asks, 'find' | 'askOf' | 'originTopic'>;
  refs: TaskRefs;
  log: (message: string) => void;
};

// Hooks collect facts even while a lead is busy. Only the periodic check can
// deliver a digest. It shares the topic queue with closures and human messages.
export class LeadMonitor {
  #db: GoalStore;
  #deps: Deps;
  #running = false;
  constructor(db: GoalStore, deps: Deps) {
    this.#db = db;
    this.#deps = deps;
    deps.topics.onActivity = (topicId, activity) => {
      if (activity.kind === 'closed') return db.retire(topicId);
      if (activity.kind === 'owner') return db.activity(topicId, activity);
      const { event } = activity;
      if (db.watchedByOthers(topicId)) {
        const reply = deps.topics.sessions.finalReply(event);
        if (reply && isSilentReply(reply)) return;
        db.activity(topicId, {
          kind: 'turn',
          at: event.at,
          key: event.session + ':' + event.cursor,
          text: reply?.text.slice(0, 300),
        });
      }
      if (!event.error) return;
      // More than one goal can wake the same session in one turn.
      let retrying = false;
      for (const input of event.inputs) if (input.startsWith('goal:') && db.failWake(input)) retrying = true;
      if (retrying) return { retrying: true };
    };
    deps.refs.onDelivered = (ref) => this.#delivered(ref);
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
      const leads = this.#db.leads();
      const due = this.#db.wakesDue(leads);
      await Promise.all(leads.map(({ id, topicId }) => this.#visit(id, topicId, due.has(id))));
    } catch (e) {
      this.#deps.log(String(e));
    } finally {
      this.#running = false;
    }
  }

  async #visit(id: string, topicId: string, due: boolean) {
    try {
      const { topics } = this.#deps;
      const topic = topics.find(topicId);
      if (!topic || topic.state === 'closed') return this.#db.retire(topicId);
      if (topic.state === 'open' && due) await topics.queue(topic, () => this.#check(id, topic));
    } catch (e) {
      this.#deps.log(id + ' ' + String(e));
    }
  }

  async #check(id: string, topic: Topic) {
    const { topics } = this.#deps;
    const session = await topics.sessionOf(topic);
    if (!session || (session.status !== 'idle' && session.status !== 'suspended')) return;
    if (session.current.length || session.queued.length || session.requests.length || session.answering?.length) return;
    if (topic.going || topic.state !== 'open' || topic.awaitingReply?.length || !privateOutput(this.#deps, { topic }))
      return;
    if (topics.store.links.ended(topic.id, topics.tasks)) return;
    const { agent } = session.spec;
    const kind = 'start' in agent ? agent.start.kind : undefined;
    if (!topics.deps.online(topics.machineOf(topic), kind)) return;
    const input = this.#db.prepareWake(
      id,
      topic.id,
      (key) => {
        const other = topics.find(key);
        return other ? other.title + '（' + key + '）' : key;
      },
      session.session,
    );
    if (!input) return;
    // Already inside the topic queue, with a live session. Avoid a second
    // durable copy in the topic carry that could outlive this assignment.
    await topics.sessions.send(session.session, input);
    this.#db.ackWake(id, input.id);
  }
}
