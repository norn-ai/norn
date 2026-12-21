// Loaded only by the isolated server process in link23-server-test.ts.
// Observe production wiring without replacing any operations or touching a real machine.
import fs from 'node:fs';
import { Clients } from '../machines/clients.ts';
import { Network } from '../machines/network.ts';
import { Sessions } from '../sessions/sessions.ts';
const trace = (name) => fs.appendFileSync(process.env.LINK_TRACE, name + '\n');
function observe(target, key, describe) {
  const original = target[key];
  target[key] = function (...args) {
    trace(describe(...args));
    return original.apply(this, args);
  };
}
observe(Clients.prototype, 'call', (_, name) => name);
observe(Sessions.prototype, 'unavailable', (_, reason) => reason);
let current;
const reconnect = Sessions.prototype.reconnect;
Sessions.prototype.reconnect = function (machine, head, ready) {
  current = this;
  trace('recover');
  return reconnect.call(this, machine, head, () => setTimeout(ready, 300));
};
observe(Network.prototype, 'flush', () => 'flush');
const upgrade = Clients.prototype.upgrade;
Clients.prototype.upgrade = function (...args) {
  if (!this.observed) {
    this.observed = true;
    observe(this.methods, 'runtimeStatus', (_, p) => (p.error ? 'fault' : 'snapshot'));
  }
  return upgrade.apply(this, args);
};
// Run the control plane's periodic work for a minute, leaving the live transport clock alone.
const jobs = new Set();
let now = 0;
for (const name of ['Timeout', 'Interval']) {
  const set = globalThis['set' + name],
    clear = globalThis['clear' + name];
  globalThis['set' + name] = (fn, ms, ...args) => {
    if (!new Error().stack.split('\n')[2].includes('/server/server.ts:')) return set(fn, ms, ...args);
    const job = {
      fn,
      args,
      next: now + ms,
      repeat: name === 'Interval' ? ms : 0,
      unref() {
        return this;
      },
    };
    jobs.add(job);
    return job;
  };
  globalThis['clear' + name] = (job) => {
    if (!jobs.delete(job)) clear(job);
  };
}
async function advance(ms) {
  const end = now + ms;
  for (;;) {
    const job = [...jobs].sort((a, b) => a.next - b.next)[0];
    if (!job || job.next > end) break;
    now = job.next;
    if (job.repeat) job.next += job.repeat;
    else jobs.delete(job);
    job.fn(...job.args);
    await new Promise((resolve) => setImmediate(resolve));
  }
  now = end;
}
process.on('SIGUSR2', async () => {
  await advance(60000);
  trace('minute');
});
process.on('SIGHUP', async () => {
  current.unavailable('m', 'runtime_unreachable', 'reader failed');
  await advance(9999);
  trace('almost');
});
process.on('SIGCONT', () => void advance(1));
