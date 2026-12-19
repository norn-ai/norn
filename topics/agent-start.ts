import type { Binding } from '../feishu/contracts.ts';

// The group under which the runtime keeps the agents of a binding, such as the workspace of herdr: the agents of its topics, its resident
// and the runs of its automation tasks show under it.
export const groupLabel = (b: Pick<Binding, 'name'>) => '飞书 · ' + b.name;
