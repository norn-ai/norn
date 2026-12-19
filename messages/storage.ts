import type { View } from '../store/core.ts';
import type { Binding } from '../feishu/contracts.ts';
import type { Topic } from '../topics/contracts.ts';
export type Store = View<{}, { bindings: readonly Readonly<Binding>[]; topics: readonly Readonly<Topic>[] }> & {
  recordDelivery(t: Topic, id: string, posted: string[]): void;
  recordClick(t: Topic, id: string, messageId: string): void;
};
