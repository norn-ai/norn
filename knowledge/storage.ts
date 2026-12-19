import type { View } from '../store/core.ts';
import type { Project } from '../capabilities/contracts.ts';
export type Store = View<{}, { projects: readonly Readonly<Project>[] }> & {
  renameKnowledgeBase(prev: string, next: string): void;
};
