import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { fakeRoot } from '../../testing/releases.ts';
import { herdrRelease } from './release.ts';
import { RuntimeUpdates } from '../../releases/runtime-updates.ts';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const asset = (name: string) => ({ name, size: name.length, sha256: hash(name) });
test('one official release supplies both verified files, cached by digest, and a requested commit is checked in full', async (t) => {
  const dir = fakeRoot();
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const commit = 'a'.repeat(40),
    release = commit.slice(0, 12);
  const linux = asset('herdr-linux-x86_64'),
    mac = asset('herdr-macos-aarch64');
  const manifest = JSON.stringify({
    schema: 1,
    commit,
    release,
    protocol: 22,
    endpoint_generation: 1,
    handoff_versions: [1, 2],
    assets: { 'x86_64-unknown-linux-gnu': linux, 'aarch64-apple-darwin': mac },
  });
  let downloads = 0,
    corrupt = false,
    badManifest = false;
  const root = '/norn-ai/herdrnet/releases/';
  const server = http.createServer((req, res) => {
    if (req.url === root + 'latest') {
      res.writeHead(302, { location: root + 'tag/herdr-' + release });
      return res.end();
    }
    const base = root + 'download/herdr-' + release + '/';
    if (req.url === base + 'release.json') return res.end(manifest);
    if (req.url === base + 'release.json.sha256')
      return res.end(hash(badManifest ? 'broken' : manifest) + '  release.json\n');
    for (const a of [linux, mac])
      if (req.url === base + a.name) {
        downloads++;
        return res.end(corrupt ? 'x'.repeat(a.size) : a.name);
      }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => {
    server.close();
  });
  const source = { site: 'http://127.0.0.1:' + (server.address() as AddressInfo).port, repo: 'unused' };
  const cp = new RuntimeUpdates({
    dir,
    source,
    sources: [herdrRelease],
    machines: () => [{ id: 'm', name: 'm', enabled: true, updateRuntime: 'herdr' }],
    connection: () => undefined,
    call: async () => {
      throw Error('offline');
    },
  });
  cp.start();
  await cp.tick();
  assert.equal(cp.plan?.target?.commit, commit, cp.plan?.error);
  assert.equal(cp.plan?.target?.assets['aarch64-apple-darwin'].sha256, mac.sha256);
  assert.equal(downloads, 2);
  cp.start('herdr', commit);
  await cp.tick();
  assert.equal(downloads, 2);
  cp.start('herdr', release + 'b');
  await cp.tick();
  assert.equal(cp.plan?.state, 'failed');
  badManifest = true;
  cp.start();
  await cp.tick();
  assert.match(cp.plan?.error ?? '', /SHA-256/);
  badManifest = false;
  corrupt = true;
  fs.writeFileSync(dir + '/runtime-assets/' + linux.sha256, 'bad');
  cp.start();
  await cp.tick();
  assert.match(cp.plan?.error ?? '', /SHA-256/);
});
