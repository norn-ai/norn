import type { View } from '../store/core.ts';
import type { Skill } from './contracts.ts';
import type { Machine } from '../capabilities/contracts.ts';
export function skillsState() {
  return { skills: [] as Skill[] };
}
export type Store = View<ReturnType<typeof skillsState>, { machines: readonly Readonly<Machine>[] }>;
