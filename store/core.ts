import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
export function text(v: unknown, max = 200) {
  if (typeof v !== 'string' || !v.trim() || v.length > max) throw Error('字段为空或过长');
  return v.trim();
}
// Value as one line of at most max characters, without the space around it; label names it in the refusal.
export function line(value: unknown, label: string, max = 200) {
  if (typeof value !== 'string' || !value.trim() || /[\r\n]/.test(value.trim()) || [...value.trim()].length > max)
    throw Error(label + '要写成一行，1 到 ' + max + ' 个字');
  return value.trim();
}
export const uuid = () => crypto.randomUUID();
// Whether v is one of list, for a value that came from outside.
export const oneOf = <const T>(list: readonly T[], v: unknown): v is T => list.includes(v);
// Whether v is an object other than an array, such as the JSON of a request.
export const isRecord = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);
// Keyed queues: tasks with the same key run one after another; a failed task does not block the next one.
export function enqueue<T>(queues: Map<string, Promise<unknown>>, key: string, task: () => T | Promise<T>) {
  const run = (queues.get(key) || Promise.resolve()).then(task),
    tail = run.catch(() => {});
  queues.set(key, tail);
  tail.then(() => {
    if (queues.get(key) === tail) queues.delete(key);
  });
  return run;
}
// The text without what must not reach a log or the console: the value of a setting that names a secret, and the password in the address of a
// repository (https://user:password@host/...).
export function publicText(s: unknown) {
  return String(s || '')
    .replace(/((?:api[_-]?key|token|secret|password|authorization)\s*[:=]\s*)[^\s,;]+/gi, '$1[已隐藏]')
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/[^\s/@:]+:)[^\s/@]+@/gi, '$1[已隐藏]@');
}
export type Log = { at: number; kind: string; message: string; level: 'info' | 'error' };

// A view follows replacements on the backing snapshot. Only the owner gets a setter.
export type View<Owned, Queries = {}> = {
  readonly dir: string;
  readonly data: Owned & Readonly<Queries>;
  save(): void;
  log(kind: string, message: string, level?: Log['level']): void;
};
export class JsonStore<T extends { logs: Log[] }> {
  readonly dir: string;
  readonly file: string;
  readonly data: T;
  constructor(dir: string, initialize: (saved: Record<string, unknown>) => T) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.file = path.join(dir, 'state.json');
    this.data = initialize(fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file, 'utf8')) : {});
  }
  save(snapshot: T = this.data) {
    fs.writeFileSync(this.file + '.tmp', JSON.stringify(snapshot), { mode: 0o600 });
    fs.renameSync(this.file + '.tmp', this.file);
  }
  log(kind: string, message: string, level: Log['level'] = 'info') {
    this.data.logs.push({ at: Date.now(), kind, message: publicText(message), level });
    this.data.logs = this.data.logs.slice(-200);
    this.save();
  }
  protected view<W extends keyof T, R extends keyof T>(owned: W[], queries: R[]): View<Pick<T, W>, Pick<T, R>> {
    const data = {} as Pick<T, W | R>;
    for (const key of owned)
      Object.defineProperty(data, key, {
        enumerable: true,
        get: () => this.data[key],
        set: (value: T[W]) => {
          if (value === undefined) delete this.data[key];
          else this.data[key] = value;
        },
      });
    for (const key of queries) Object.defineProperty(data, key, { enumerable: true, get: () => this.data[key] });
    return { dir: this.dir, data, save: () => this.save(), log: (...args) => this.log(...args) };
  }
}
