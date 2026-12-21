import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { refuseOlderState } from './migration.ts';
function temporary(t: test.TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'link23-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'tasks.db');
}
test('release check loads the entire durable runtime before accepting a release', (t) => {
  const dir = path.dirname(temporary(t));
  for (const name of ['durable-runtime.ts', 'runtime-store.ts', 'journal.ts', 'launch.ts', 'node:sqlite']) {
    const hook =
      "import {registerHooks} from 'node:module';registerHooks({load(url,c,next){if(url.endsWith(" +
      JSON.stringify(name) +
      "))throw Error('broken dependency');return next(url,c)}})";
    const result = spawnSync(
      process.execPath,
      ['--import', 'data:text/javascript,' + encodeURIComponent(hook), 'bin/bridge-client.ts', '--check'],
      { env: { HOME: dir }, encoding: 'utf8' },
    );
    assert.notEqual(result.status, 0, name);
    assert.match(result.stderr, /broken dependency/);
  }
});
test('old numeric cursors require migration even without runtime rows', (t) => {
  const file = temporary(t);
  const db = new DatabaseSync(file);
  db.exec(
    "create table session_runtime_cursors(machine text,cursor text);insert into session_runtime_cursors values('m','12')",
  );
  assert.throws(() => refuseOlderState(path.dirname(file), true), /6B-4/);
  db.exec("update session_runtime_cursors set cursor='stream:12'");
  db.close();
  refuseOlderState(path.dirname(file), true);
});
