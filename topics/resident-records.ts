import type { View } from '../store/core.ts';
import type { Resident } from './resident-types.ts';
import type { Topic } from './contracts.ts';
import { moveTopicFields } from './upgrade.ts';

type Row = { topicId: string; resident: Resident };
export function residentsState() {
  return { residentSessions: [] as Row[] };
}
export function importResidents(topics: Topic[], rows: Row[]) {
  const changed = moveTopicFields<Row, { resident: Resident }>(
    topics,
    rows,
    ['resident'],
    (topicId, { resident }) => ({ topicId, resident }),
    ({ resident }) => ({ resident }),
  );
  for (const { topicId, resident } of rows)
    if (!Array.isArray(resident?.posted)) throw Error('常驻会话记录无效：' + topicId);
  return changed;
}
type Store = View<ReturnType<typeof residentsState>>;
export class Residents {
  #store: Store;
  constructor(store: Store) {
    this.#store = store;
  }
  get(topicId: string) {
    return this.#store.data.residentSessions.find((row) => row.topicId === topicId)?.resident;
  }
  has(topicId: string | undefined) {
    return topicId !== undefined && this.get(topicId) !== undefined;
  }
  replyTo(topicId: string) {
    return this.get(topicId)?.replyTo;
  }
  keepPosted(topicId: string, id: string) {
    const record = this.get(topicId);
    if (!record) return;
    record.posted = [...record.posted, id].slice(-500);
    this.#store.save();
  }
  // Creation, updates and removal are saved together with the corresponding topic changes.
  create(topicId: string) {
    this.#store.data.residentSessions.push({ topicId, resident: { posted: [] } });
  }
  replace(topicId: string, resident: Resident) {
    const row = this.#store.data.residentSessions.find((row) => row.topicId === topicId);
    if (!row) throw Error('常驻会话不存在');
    row.resident = resident;
  }
  forgetTopic(topicId: string) {
    this.#store.data.residentSessions = this.#store.data.residentSessions.filter((row) => row.topicId !== topicId);
  }
}
