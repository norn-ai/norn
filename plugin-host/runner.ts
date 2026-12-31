import { pathToFileURL } from 'node:url';
import { link } from '../machines/link.ts';
import { channel, type Actions, type Handlers } from './link.ts';
import type { Plugin, PluginEntry } from './api.ts';

// No plugin module is imported by the parent. Losing the parent must also stop plugin timers.
process.on('disconnect', () => process.exit(0));
let plugin: Plugin;
const host = link<Handlers, Actions>(channel(process), {
  async start({ entry, dataDir }) {
    const start: PluginEntry = (await import(pathToFileURL(entry).href)).default;
    plugin = await start({
      dataDir,
      actions: {
        api: (request) => host.call('api', request, { timeoutMs: 90000 }),
        send: (input) => host.call('send', input, { timeoutMs: 30000 }),
        withdraw: (request) => host.call('withdraw', request, { timeoutMs: 30000 }),
      },
    });
    const names = ['event', 'note', 'command', 'http', 'stop'] as const;
    return names.filter((name) => typeof plugin[name] === 'function');
  },
  event: (event) => plugin.event!(event),
  command: (command) => plugin.command!(command),
  http: (request) => plugin.http!(request),
  note: (input) => plugin.note!(input),
  // An outstanding handler can be slow while the event loop still answers requests.
  ping: () => {},
  async stop() {
    await plugin.stop?.();
  },
});
