import type { View } from '../store/core.ts';
import type { CallNotice } from './link.ts';
import type { Machine } from './contracts.ts';
export type KeptNotice = { machineId: string; notice: CallNotice; keptAt: number };
export function machinesState() {
  return { machines: [] as Machine[], notices: [] as KeptNotice[] };
}
export type Store = View<ReturnType<typeof machinesState>, {}>;
