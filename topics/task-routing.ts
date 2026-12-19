import type { Topic } from './contracts.ts';
import type { TopicTasks } from '../tasks/task-topic.ts';

// File order breaks ties, so intersect the holder IDs with the ordered topics before comparing creation times.
export function latest<T extends Pick<Topic, 'createdAt'>>(topics: readonly T[]): T | undefined {
  let last: T | undefined;
  for (const t of topics) if (!last || t.createdAt >= last.createdAt) last = t;
  return last;
}
export type TopicRoute = Readonly<
  Pick<Topic, 'id' | 'title' | 'appId' | 'bindingId' | 'createdAt' | 'going' | 'state' | 'opener'>
> & { readonly resident: boolean };
export function routes(
  topics: readonly Topic[],
  residents: Pick<import('./resident-records.ts').Residents, 'has'>,
): TopicRoute[] {
  return topics.map(({ id, title, appId, bindingId, createdAt, going, state, opener }) => ({
    resident: residents.has(id),
    id,
    title,
    appId,
    bindingId,
    createdAt,
    going,
    state,
    ...(opener && { opener: { ...opener } }),
  }));
}
export function latestForTask<T extends Pick<Topic, 'id' | 'createdAt'>>(
  topics: readonly T[],
  links: Pick<TopicTasks, 'holders'>,
  taskId: string,
) {
  const holders = links.holders(taskId);
  return latest(topics.filter((t) => holders.has(t.id)));
}
