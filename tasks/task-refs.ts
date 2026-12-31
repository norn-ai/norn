import type { View } from '../store/core.ts';
import type { SessionRef } from '../topics/contracts.ts';

// The links that tasks hold (see AgentRefs): the links of the outside things that the agent of a task looks after, such as a merge request
// that it opened, a pipeline that it started or an alert that it took on, so that what happens to them reaches that agent. Each link has a
// holder: a topic, whose task it follows across the sessions of the topic, or a background ask. Who holds a link is a string that names
// the kind of holder and its id (see holderOf); the plugins that hand events over keep it as it is.
//
// A record: the link as the agent gave it (url) and its normalised form (key, see ref-links.ts), the label that the agent gave it, when it
// was attached (at) and when an event on it was last handed to its holder (deliveredAt).
export type TaskRef = { holder: string; url: string; key: string; label?: string; at: number; deliveredAt?: number };

// The holder that a topic is, or a background ask, as the records keep it; and the topic or the ask that a holder is.
const topicPrefix = 'topic:';
const askPrefix = 'ask:';
export const topicHolder = (topicId: string) => topicPrefix + topicId;
export const askHolder = (askId: string) => askPrefix + askId;
export function holderOf(holder: string): SessionRef | undefined {
  if (holder.startsWith(topicPrefix)) return { topic: holder.slice(topicPrefix.length) };
  if (holder.startsWith(askPrefix)) return { ask: holder.slice(askPrefix.length) };
  return undefined;
}

// The most links that one holder holds.
export const refsPerHolder = 20;

export function taskRefsState() {
  return { taskRefs: [] as TaskRef[] };
}
type Store = View<ReturnType<typeof taskRefsState>>;

// The records of the links. Each change is saved, apart from forgetTopic, which the composition root saves with the removal of the topic.
export class TaskRefs {
  onDelivering?: (ref: TaskRef & { deliveredAt: number }) => void;
  onDelivered?: (ref: TaskRef) => void;
  #store: Store;

  constructor(store: Store) {
    this.#store = store;
  }

  // Every link, in the order attached.
  all(): readonly TaskRef[] {
    return this.#store.data.taskRefs;
  }

  // The links of holder, in the order attached.
  of(holder: string) {
    return this.#store.data.taskRefs.filter((ref) => ref.holder === holder);
  }

  // Attaches the link url, whose normalised form is key, to holder with label, at time at. A link that holder holds under key already keeps
  // what it has and only takes label, when label is given. Throws with the code too_many when holder holds refsPerHolder links already.
  attach(holder: string, { url, key, label }: Pick<TaskRef, 'url' | 'key' | 'label'>, at: number) {
    const held = this.of(holder);
    const present = held.find((ref) => ref.key === key);
    if (present) {
      if (label !== undefined) present.label = label;
    } else {
      if (held.length >= refsPerHolder)
        throw Object.assign(Error(`a holder holds at most ${refsPerHolder} links`), { code: 'too_many' });
      this.#store.data.taskRefs.push({ holder, url, key, ...(label !== undefined && { label }), at });
    }
    this.#store.save();
  }

  // Removes the link of holder whose normalised form is key, or every link of holder when key is not given; returns how many went.
  detach(holder: string, key?: string) {
    const kept = this.#store.data.taskRefs.filter(
      (ref) => ref.holder !== holder || (key !== undefined && ref.key !== key),
    );
    const removed = this.#store.data.taskRefs.length - kept.length;
    if (removed) {
      this.#store.data.taskRefs = kept;
      this.#store.save();
    }
    return removed;
  }

  // Records that an event on the links of holder whose normalised forms are keys was handed to holder at time at.
  delivered(holder: string, keys: readonly string[], at: number) {
    const refs = this.of(holder).filter((ref) => keys.includes(ref.key));
    if (!refs.length) return;
    for (const ref of refs) {
      ref.deliveredAt = at;
      this.onDelivering?.({ ...ref, deliveredAt: at });
    }
    this.#store.save();
    for (const ref of refs) this.onDelivered?.(ref);
  }

  // Removes every link of the holders in gone, which no longer hold anything, such as background asks that ended.
  forgetHolders(gone: ReadonlySet<string>) {
    if (!this.#store.data.taskRefs.some((ref) => gone.has(ref.holder))) return;
    this.#store.data.taskRefs = this.#store.data.taskRefs.filter((ref) => !gone.has(ref.holder));
    this.#store.save();
  }

  // Removes the links of the topic with id topicId, whose record is deleted; the composition root saves the state once for every owner.
  forgetTopic(topicId: string) {
    const holder = topicHolder(topicId);
    this.#store.data.taskRefs = this.#store.data.taskRefs.filter((ref) => ref.holder !== holder);
  }
}
