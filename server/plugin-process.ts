import { fork } from 'node:child_process';
import { link } from '../machines/link.ts';
import type { Plugin, PluginActions, PluginManifest } from './plugin-api.ts';
import { channel, type Actions, type Handlers } from './plugin-link.ts';

export class PluginProcess {
  readonly child = fork(new URL('./plugin-runner.ts', import.meta.url), [], {
    execArgv: [],
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  readonly closed = new Promise<void>((resolve) => this.child.once('close', () => resolve()));
  readonly peer;
  handlers: (keyof Plugin)[] = [];
  constructor(actions: PluginActions, exit: () => void) {
    this.peer = link<Actions, Handlers>(channel(this.child), actions);
    this.child.on('error', () => this.child.kill('SIGKILL'));
    this.child.once('close', exit);
  }

  async start(m: PluginManifest, entry: string, dataDir: string) {
    this.handlers = await this.peer.call('start', { entry, dataDir }, { timeoutMs: 10000 });
    if (
      !Array.isArray(this.handlers) ||
      (m.commands?.length && !this.handlers.includes('command')) ||
      (m.http?.length && !this.handlers.includes('http')) ||
      (m.events?.length && !this.handlers.includes('event'))
    )
      throw Error('插件缺少清单声明的处理函数');
  }

  async call<M extends 'note' | 'event' | 'command' | 'http'>(
    method: M,
    input: Handlers[M]['params'],
    ms: number,
  ): Promise<Handlers[M]['result']> {
    try {
      return await this.peer.call(method, input, { timeoutMs: ms });
    } catch (e) {
      if (e.timedOut) this.child.kill('SIGKILL');
      throw e;
    }
  }

  async stop() {
    if (this.child.connected && this.handlers.includes('stop')) {
      try {
        await this.peer.call('stop', {}, { timeoutMs: 5000 });
      } catch {}
    }
    this.child.kill('SIGKILL');
    await this.closed;
  }
}
