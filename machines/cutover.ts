import { createHash } from 'node:crypto';
import type { Kind } from './contracts.ts';

export type LegacyProcess = {
  process: string;
  state: 'live' | 'exited';
  ref: string | null;
  exitedAt: number | null;
  kind: Kind;
  cwd: string;
  attached?: true;
  resume?: string;
  lastStateSeq: number;
  replySeq: number;
  toolCallSeq?: number;
};
export type Plan = {
  batch: string;
  snapshot: string;
  machine: string;
  processes: LegacyProcess[];
  deliveries: { process: string; input: string; state: 'delivered' | 'unknown' }[];
};
export type ImportKey = { batch: string; digest: string };
export type Receipt = ImportKey & { cursor: string; processes: number; deliveries: number };
export function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
