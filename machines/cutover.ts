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
  title?: string;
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
export type ImportKey = { batch: string; digest: string; plan?: Plan };
export type Issue = { process: string; message: string };
export type Receipt = {
  batch: string;
  digest: string;
  issues: Issue[];
  cursor: string;
  processes: number;
  deliveries: number;
};
export function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
