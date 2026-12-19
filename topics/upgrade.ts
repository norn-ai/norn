import { isDeepStrictEqual } from 'node:util';
import type { Topic } from './contracts.ts';

// Only startup reads fields embedded by earlier releases. Verify the reverse projection before removing any key.
export function moveTopicFields<T extends { topicId: string }, F extends object>(
  topics: Topic[],
  rows: T[],
  fields: (keyof F & string)[],
  encode: (topicId: string, fields: F) => T,
  decode: (row: T) => F,
) {
  const seen = new Set<string>();
  for (const row of rows) {
    if (typeof row.topicId !== 'string' || !row.topicId || seen.has(row.topicId))
      throw Error('话题记录的 ID 缺失或重复：' + row.topicId);
    seen.add(row.topicId);
  }
  let changed = false;
  for (const topic of topics) {
    const record: Record<string, unknown> = topic;
    const keys = fields.filter((key) => Object.hasOwn(record, key));
    if (!keys.length) continue;
    if (seen.has(topic.id)) throw Error('话题存在两份记录：' + topic.id + ' ' + keys.join(', '));
    const source = Object.fromEntries(keys.map((key) => [key, record[key]])) as F;
    const row = encode(topic.id, source);
    if (!isDeepStrictEqual(source, decode(row))) throw Error('话题记录迁移前后不一致：' + topic.id);
    rows.push(row);
    for (const key of keys) delete record[key];
    changed = true;
  }
  return changed;
}
