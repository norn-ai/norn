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
const reconnect = Sessions.prototype.reconnect;
Sessions.prototype.reconnect = function (machine, head, ready) {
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
const intervals = [];
const interval = globalThis.setInterval;
globalThis.setInterval = (fn, ms, ...args) => {
  if (ms !== 5000 && ms !== 10000) return interval(fn, ms, ...args);
  intervals.push({ fn, ms, args });
  return { unref() {} };
};
process.on('SIGUSR2', async () => {
  for (let elapsed = 5000; elapsed <= 60000; elapsed += 5000) {
    for (const { fn, ms, args } of intervals) if (elapsed % ms === 0) fn(...args);
    await new Promise((resolve) => setImmediate(resolve));
  }
  trace('minute');
});
