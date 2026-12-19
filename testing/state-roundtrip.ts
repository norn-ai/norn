// Run with node --test testing/state-roundtrip.ts in a checkout containing the previous release.
// The release workflow has a shallow checkout, so its regular suite checks the same file shape with a fixture.
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { assert, bridgeDir, bridgeServer, freePort, removeDir, type Json } from './fixtures.ts';

test('the previous release can start and save after restoring its complete backup', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-roundtrip-'));
  t.after(() => removeDir(dir));
  const old = path.join(dir, 'previous'),
    state = path.join(dir, 'state'),
    archive = path.join(dir, 'old.tar');
  fs.mkdirSync(old);
  execFileSync('git', ['archive', '06927625a84329e6d2b7ad2a207d182ecd0bbd4d', '-o', archive], { cwd: bridgeDir });
  execFileSync('tar', ['xf', archive, '-C', old]);
  fs.symlinkSync(path.join(bridgeDir, 'node_modules'), path.join(old, 'node_modules'));
  type Api = (endpoint: string, body?: object) => Promise<Json>;
  async function run(cwd: string, fn: (api: Api) => Promise<void>) {
    const port = await freePort();
    const server = await bridgeServer(state, port, { HOME: dir, BRIDGE_URL: '' }, cwd);
    try {
      const key = fs.readFileSync(path.join(state, 'access-key'), 'utf8').trim();
      await fn(async (endpoint, body) => {
        const r = await fetch('http://127.0.0.1:' + port + '/api/' + endpoint, {
          method: body ? 'POST' : 'GET',
          headers: { authorization: 'Bearer ' + key },
          body: body && JSON.stringify(body),
        });
        const result = await r.json();
        assert.equal(r.status, 200, JSON.stringify(result));
        return result as Json;
      });
    } finally {
      await server.stop();
    }
  }
  let id: string, config: string;
  await run(old, async (api) => {
    id = (await api('machines/save', { name: 'alpha', enabled: false })).id;
    config = (await api('agent-configs/save', { name: 'agent', machineId: id, kind: 'claude' })).id;
  });
  const read = () => JSON.parse(fs.readFileSync(path.join(state, 'state.json'), 'utf8'));
  const backup = path.join(dir, 'backup');
  fs.cpSync(state, backup, { recursive: true });
  const before = read();
  for (const [cwd, name] of [
    [bridgeDir, 'beta'],
    [old, 'gamma'],
  ]) {
    if (cwd === old) {
      removeDir(state);
      fs.cpSync(backup, state, { recursive: true });
    }
    const expected = structuredClone(before);
    await run(cwd, async (api) => {
      const view = await api('state');
      assert.equal(view.defaultAgentConfigId, config);
      assert.equal(view.machines[0].name, expected.machines[0].name);
      await api('machines/save', { id, name, enabled: false });
    });
    expected.machines[0].name = name;
    if (cwd === bridgeDir)
      Object.assign(expected, {
        messageCards: [],
        scheduleProposals: [],
        scheduleNotices: [],
        residentSessions: [],
        topicTasks: [],
      });
    assert.deepEqual(read(), expected);
  }
});
