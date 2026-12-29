import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { Workspaces } from './workspaces.ts';

function fixture(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'workspaces-'));
  const file = join(dir, 'tasks.db');
  const store = new Workspaces(file);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true });
  });
  return { store, file };
}

test('a read transaction keeps its snapshot without blocking a workspace write', (t) => {
  const { store, file } = fixture(t);
  const reader = new DatabaseSync(file, { readOnly: true });
  try {
    reader.exec('begin');
    const count = reader.prepare('select count(*) as n from workspaces');
    assert.equal(count.get()?.n, 0);
    store.record({ workspace: 'test', machineId: 'm' });
    assert.equal(count.get()?.n, 0);
    reader.exec('commit');
    assert.equal(count.get()?.n, 1);
  } finally {
    reader.close();
  }
});

test('a workspace write waits for a short write transaction on another connection', async (t) => {
  const { store, file } = fixture(t);
  // A synchronous SQLite call blocks this thread, so only another thread can release the lock while it waits.
  const writer = new Worker(
    `
    const {workerData,parentPort} = require('node:worker_threads');
    const db = new (require('node:sqlite').DatabaseSync)(workerData);
    db.exec('begin immediate');
    parentPort.postMessage('locked');
    setTimeout(()=>{db.exec('commit');db.close()},100);
  `,
    { eval: true, workerData: file },
  );
  const done = once(writer, 'exit');
  try {
    await once(writer, 'message');
    store.record({ workspace: 'test', machineId: 'm' });
    assert.equal(store.entries().length, 1);
  } finally {
    await done;
  }
});
