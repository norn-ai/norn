import type { SessionReport } from '../sessions/session-types.ts';
import type { Tasks } from './task-core.ts';
import type { Store } from './storage.ts';

export type TopicTask = { topicId: string; taskId?: string; endReport?: SessionReport };

// These associations outlive a session. Several Feishu threads can continue the same task.
export class TopicTasks {
  #store: Store;
  #exists: (id: string) => boolean;
  constructor(store: Store, exists: (id: string) => boolean) {
    this.#store = store;
    this.#exists = exists;
  }
  #find(topicId: string) {
    return this.#store.data.topicTasks.find((row) => row.topicId === topicId);
  }
  #row(topicId: string) {
    if (!this.#exists(topicId)) throw Error('话题不存在');
    const present = this.#find(topicId);
    if (present) return present;
    const row: TopicTask = { topicId };
    this.#store.data.topicTasks.push(row);
    return row;
  }
  idFor(topicId: string) {
    return this.#find(topicId)?.taskId;
  }
  // The task of each topic that has one, by the id of the topic, for a view of many topics.
  taskIds(): Map<string, string> {
    return new Map(this.#store.data.topicTasks.flatMap((row) => (row.taskId ? [[row.topicId, row.taskId]] : [])));
  }
  holders(taskId: string) {
    return new Set(this.#store.data.topicTasks.filter((row) => row.taskId === taskId).map((row) => row.topicId));
  }
  viewFor(topicId: string, tasks: Pick<Tasks, 'get'>) {
    const id = this.idFor(topicId);
    return id ? tasks.get(id) : undefined;
  }
  ensureFor(topicId: string, goal: string, tasks: Tasks) {
    const id = this.idFor(topicId);
    if (id) return id;
    if (!this.#exists(topicId)) throw Error('话题不存在');
    const created = tasks.create(goal).id;
    this.link(topicId, created);
    this.#store.save();
    return created;
  }
  // Adoption commits the association with its change to the topic.
  link(topicId: string, taskId: string) {
    this.#row(topicId).taskId = taskId;
  }
  reportFor(topicId: string, report: SessionReport) {
    if (!this.#exists(topicId)) return;
    this.#row(topicId).endReport = report;
    this.#store.save();
  }
  hasReport(topicId: string) {
    return this.#find(topicId)?.endReport !== undefined;
  }
  // Whether the task of topic topicId has ended, achieved or dropped, or its agent reported that it ends with the turn under way (see
  // hasReport), which ends it as surely: what comes for the topic from then on is for work that is done. False for a topic without a task.
  ended(topicId: string, tasks: Pick<Tasks, 'get'>) {
    const id = this.idFor(topicId);
    if (!id) return false;
    return this.hasReport(topicId) || tasks.get(id).state !== 'open';
  }
  takeReport(topicId: string) {
    const row = this.#find(topicId);
    if (!row?.endReport) return;
    const report = row.endReport;
    delete row.endReport;
    if (!row.taskId) this.forgetTopic(topicId);
    this.#store.save();
    return report;
  }
  forgetTopic(topicId: string) {
    this.#store.data.topicTasks = this.#store.data.topicTasks.filter((row) => row.topicId !== topicId);
  }
}
