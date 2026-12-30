import type { Topic } from './contracts.ts';
import type { TopicTasks } from '../tasks/task-topic.ts';

// The topic that opened last, or that went on last with a conversation that had ended in it (see Topic.restoredAt): the task that several
// topics share goes on there. File order breaks ties, so intersect the holder IDs with the ordered topics before comparing the times.
export function latest<T extends Pick<Topic, 'createdAt' | 'restoredAt'>>(topics: readonly T[]): T | undefined {
  const since = (t: T) => t.restoredAt ?? t.createdAt;
  let last: T | undefined;
  for (const t of topics) if (!last || since(t) >= since(last)) last = t;
  return last;
}
export type TopicRoute = Readonly<
  Pick<Topic, 'id' | 'title' | 'appId' | 'bindingId' | 'createdAt' | 'restoredAt' | 'state' | 'opener'>
> & { readonly resident: boolean };
export function routes(
  topics: readonly Topic[],
  residents: Pick<import('./resident-records.ts').Residents, 'has'>,
): TopicRoute[] {
  return topics.map(({ id, title, appId, bindingId, createdAt, restoredAt, state, opener }) => ({
    resident: residents.has(id),
    id,
    title,
    appId,
    bindingId,
    createdAt,
    ...(restoredAt !== undefined && { restoredAt }),
    state,
    ...(opener && { opener: { ...opener } }),
  }));
}
export function latestForTask<T extends Pick<Topic, 'id' | 'createdAt' | 'restoredAt'>>(
  topics: readonly T[],
  links: Pick<TopicTasks, 'holders'>,
  taskId: string,
) {
  const holders = links.holders(taskId);
  return latest(topics.filter((t) => holders.has(t.id)));
}
