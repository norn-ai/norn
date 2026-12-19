import type { Topic } from './contracts.ts';
import type { TopicTasks } from '../tasks/task-topic.ts';

// File order breaks ties, so intersect the holder IDs with the ordered topics before comparing creation times.
export function latest(topics: readonly Topic[]): Topic | undefined {
  let last: Topic | undefined;
  for (const t of topics) if (!last || t.createdAt >= last.createdAt) last = t;
  return last;
}
export function latestForTask(topics: readonly Topic[], links: Pick<TopicTasks, 'holders'>, taskId: string) {
  const holders = links.holders(taskId);
  return latest(topics.filter((t) => holders.has(t.id)));
}
