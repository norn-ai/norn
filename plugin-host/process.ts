import { createInterface } from 'node:readline';
import { fork } from 'node:child_process';
import { link } from '../machines/link.ts';
import type { Plugin, PluginActions, PluginManifest } from './api.ts';
import { channel, type Actions, type Handlers } from './link.ts';

export class PluginProcess {
  readonly child = fork(new URL('./runner.ts', import.meta.url), [], {
    execArgv: [],
    // The link already serializes each frame as JSON. Send the string without a second round of escaping.
    serialization: 'advanced',
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  readonly closed = new Promise<void>((resolve) => this.child.once('close', () => resolve()));
  readonly peer;
  handlers: (keyof Plugin)[] = [];
  #heartbeat?: NodeJS.Timeout;
  #heartbeatMs: number;
  #stopping = false;
  #failure?: string;

  constructor(
    actions: PluginActions,
    exit: (reason: string) => void,
    log: (line: string, level: 'info' | 'error') => void,
    heartbeatMs = 10000,
  ) {
    this.#heartbeatMs = heartbeatMs;
    for (const [input, level] of [
      [this.child.stdout!, 'info'],
      [this.child.stderr!, 'error'],
    ] as const) {
      const lines = createInterface({ input });
      lines.on('line', (line) => log(line.slice(0, 2000), level));
      lines.on('error', (e) => log(e.message, 'error'));
    }
    this.peer = link<Actions, Handlers>(channel(this.child), actions);
    this.child.on('error', () => this.child.kill('SIGKILL'));
    this.child.once('close', (code, signal) => {
      clearTimeout(this.#heartbeat);
      exit(this.#failure ?? '进程意外退出，' + (signal ?? '退出码 ' + code));
    });
  }

  // Only one probe can be outstanding. A slow request does not imply that the process is stuck.
  #probe() {
    if (this.#stopping || !this.child.connected) return;
    this.#heartbeat = setTimeout(async () => {
      try {
        await this.peer.call('ping', {}, { timeoutMs: this.#heartbeatMs });
        this.#probe();
      } catch (e) {
        if (!this.#stopping && e.timedOut) this.#kill('进程未响应存活检查');
      }
    }, this.#heartbeatMs);
  }

  #kill(reason: string) {
    this.#failure = reason;
    this.child.kill('SIGKILL');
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
    this.#probe();
  }

  async call<M extends 'note' | 'event' | 'command' | 'http'>(
    method: M,
    input: Handlers[M]['params'],
    ms: number,
  ): Promise<Handlers[M]['result']> {
    try {
      return await this.peer.call(method, input, { timeoutMs: ms });
    } catch (e) {
      if (e.timedOut && method === 'event') this.#kill('事件处理超时');
      throw e;
    }
  }

  async stop() {
    this.#stopping = true;
    clearTimeout(this.#heartbeat);
    if (this.child.connected && this.handlers.includes('stop')) {
      try {
        await this.peer.call('stop', {}, { timeoutMs: 5000 });
      } catch {}
    }
    this.child.kill('SIGKILL');
    await this.closed;
  }
}
