// The server sends the next read over the socket after each 25 second long poll.
// Waiting for it before advancing again also keeps the heartbeat watchdog active.
import { mock } from 'node:test';
import fs from 'node:fs';
mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
let step = 0;
process.on('SIGUSR2', () => {
  mock.timers.tick(++step === 3 ? 10000 : 25000);
  fs.appendFileSync(process.env.LINK_TRACE, 'tick\n');
});
