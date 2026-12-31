import type { ChildProcess } from 'node:child_process';
import type { Plugin, PluginActions } from './api.ts';

// The same request and error frames as the machine link travel over the private parent-child IPC channel.
export function channel(endpoint: ChildProcess | NodeJS.Process) {
  return {
    get readyState() {
      return endpoint.connected ? 1 : 0;
    },
    send(data: string) {
      endpoint.send!(data);
    },
    addEventListener(type: 'message' | 'close', listener: (event: { data: unknown }) => void) {
      if (type === 'message') endpoint.on('message', (data: unknown) => listener({ data }));
      else endpoint.once('disconnect', () => listener({ data: null }));
    },
  };
}

type Methods<T> = {
  [K in keyof T]-?: NonNullable<T[K]> extends (...args: infer P) => Promise<infer R>
    ? { params: P[0]; result: R }
    : never;
};
export type Actions = Methods<PluginActions>;
export type Handlers = Methods<Omit<Plugin, 'stop'>> & {
  start: { params: { entry: string; dataDir: string }; result: (keyof Plugin)[] };
  ping: { params: {}; result: void };
  stop: { params: {}; result: void };
};
