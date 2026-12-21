// The test runner already isolates each file in its own process. A worker keeps
// its own clock even if a test blocks the main event loop or mocks timers.
import { Worker, isMainThread, workerData } from 'node:worker_threads';
import { writeSync } from 'node:fs';
if (!isMainThread && workerData?.watchdog) {
  const { timeout, file } = workerData;
  setTimeout(() => {
    writeSync(2, file + ' test file exceeded ' + timeout + ' ms\n');
    process.kill(process.pid, 'SIGKILL');
  }, timeout);
} else if (isMainThread && process.env.NODE_TEST_CONTEXT === 'child-v8') {
  new Worker(new URL(import.meta.url), {
    execArgv: [],
    workerData: {
      watchdog: true,
      timeout: Number(process.env.NORN_TEST_FILE_TIMEOUT_MS || 180000),
      file: process.argv[1],
    },
  }).unref();
}
