import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import herdr, { herdrSettings } from './herdr.ts';
import { herdrUpdater } from './update.ts';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const target = {
  commit: 'a'.repeat(40),
  metadata: { protocol: 22 },
  assets: {
    'x86_64-unknown-linux-gnu': { size: 3, sha256: hash('new') },
    'aarch64-apple-darwin': { size: 3, sha256: hash('mac') },
  },
};

// The only programs that could start here are fakes. The fake manager can disappear without writing a final status.
function fixture(t: TestContext, platform = 'linux', arch = 'x64', xdg = true) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'norn & herdr-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const bin = path.join(home, 'herdr');
  fs.writeFileSync(bin, 'old', { mode: 0o700 });
  const env = {
    HOME: home,
    PATH: home,
    XDG_CONFIG_HOME: xdg ? home + '/config' : undefined,
    HERDR_SOCKET_PATH: '/wrong',
  };
  const calls: string[][] = [];
  const manager = { active: true, quarantine: false };
  const run = async (command: string, args: string[]) => {
    calls.push([command, ...args]);
    const stdout = command === 'xattr' && manager.quarantine ? 'com.apple.quarantine\n' : 'state = running\n';
    return { code: manager.active ? 0 : 1, stdout, stderr: '' };
  };
  const options = { env, bin: '~/herdr', session: 'work', update: true, log: () => {} };
  const open = () => herdrUpdater(options, { platform, arch, run });
  const start = { action: 'start', target, id: randomUUID() } as const;
  const status = { ...start, action: 'status' } as const;
  const dir = path.join(home, '.local/state/herdr-bridge/herdr-updates', start.id);
  const read = (file: string) => fs.readFileSync(path.join(dir, file), 'utf8');
  const downloads: string[] = [];
  const download = async (digest: string, file: string) => {
    downloads.push(digest);
    fs.writeFileSync(file, digest === hash('mac') ? 'mac' : 'new');
  };
  const update = open();
  const result = () => update(status, download);
  return { env, bin, calls, manager, open, update, dir, read, start, status, result, downloads, download };
}

test('only an explicit boolean enables updates and a probe never stages files', async (t) => {
  const f = fixture(t);
  const context = { env: f.env, log: () => {} };
  for (const update of [false, undefined]) {
    const runtime = herdr({ update }, context);
    assert.equal(runtime.updateEnabled, false);
    assert.equal((await runtime.updater!({ action: 'probe' }, f.download)).state, 'skipped');
  }
  assert.equal(herdr({ update: true }, context).updateEnabled, true);
  for (const update of ['true', null, 1]) assert.throws(() => herdrSettings({ update }), /settings.update/);
  assert.equal((await f.update({ action: 'probe' }, f.download)).state, 'ready');
  const unsupported = fixture(t, 'linux', 'arm64');
  assert.equal((await unsupported.update({ action: 'probe' }, f.download)).state, 'skipped');
  fs.unlinkSync(f.bin);
  assert.equal((await f.update(f.start, f.download)).state, 'skipped');
  assert.deepEqual(f.downloads, []);
  assert.equal(fs.existsSync(f.dir), false);
});

test('the current binary is skipped and a bad digest never reaches the manager', async (t) => {
  for (const match of [true, false]) {
    const f = fixture(t);
    if (match) fs.writeFileSync(f.bin, 'new');
    await f.update(f.start, async (_, file) => {
      f.downloads.push(file);
      fs.writeFileSync(file, 'bad');
    });
    await t.waitFor(async () => assert.equal((await f.result()).state, match ? 'skipped' : 'failed'));
    assert.equal(f.downloads.length, match ? 0 : 1);
    assert.deepEqual(f.calls, []);
    assert.equal(fs.readFileSync(f.bin, 'utf8'), match ? 'new' : 'old');
  }
});

test('Linux prepares both images before starting a separate service once, and a new client can only observe it', async (t) => {
  const f = fixture(t);
  assert.equal((await f.result()).state, 'unknown');
  assert.equal((await f.update(f.start, f.download)).state, 'running');
  assert.equal((await f.update(f.start, f.download)).state, 'running');
  await t.waitFor(() => assert.ok(f.calls.some(([name]) => name === 'systemd-run')));
  const call = f.calls.find(([name]) => name === 'systemd-run')!;
  assert.ok(call.includes('--user') && call.includes('--collect') && !call.includes('--scope'));
  assert.deepEqual(call.slice(-3), ['python3', f.dir + '/handoff.py', f.dir]);
  assert.ok(!call.join(' ').includes('HERDR_SOCKET_PATH'));
  assert.equal(fs.statSync(f.dir).mode & 0o777, 0o700);
  assert.equal(f.read('old'), 'old');
  assert.equal(f.read('new'), 'new');
  assert.deepEqual(JSON.parse(f.read('request.json')), {
    bin: f.bin,
    session: 'work',
    previous: hash('old'),
    sha256: hash('new'),
    protocol: 22,
  });
  assert.equal((await f.open()(f.status, f.download)).state, 'running');
  f.manager.active = false;
  assert.equal((await f.open()(f.start, f.download)).state, 'unknown');
  assert.equal((await f.open()({ ...f.start, id: randomUUID() }, f.download)).state, 'unknown');
  fs.writeFileSync(path.join(f.dir, 'status.json'), JSON.stringify({ state: 'done', message: 'ok' }));
  assert.deepEqual(await f.open()(f.status, f.download), { state: 'done', message: 'ok' });
  assert.deepEqual(f.downloads, [hash('new')]);
  assert.equal(f.calls.filter(([name]) => name === 'systemd-run').length, 1);
});

test('Mac checks the downloaded signature and quarantine and creates a one-shot launchd job only for an executable image', async (t) => {
  for (const quarantine of [true, false]) {
    const f = fixture(t, 'darwin', 'arm64', false);
    f.manager.quarantine = quarantine;
    await f.update(f.start, f.download);
    if (quarantine) await t.waitFor(async () => assert.equal((await f.result()).state, 'failed'));
    else await t.waitFor(() => assert.ok(f.calls.some((c) => c.includes('bootstrap'))));
    assert.deepEqual(f.downloads, [hash('mac')]);
    assert.equal(
      f.calls.some(([name]) => name === 'launchctl'),
      !quarantine,
    );
    if (!quarantine) {
      assert.ok(f.calls.some((c) => c[0] === 'codesign' && c.includes('--verify')));
      const plist = f.read('handoff.plist');
      assert.match(plist, /<key>RunAtLoad<\/key><true\/>/);
      assert.match(plist, /&amp;/);
      assert.match(plist, /<key>XDG_CONFIG_HOME<\/key><string>[^<]*\/\.config<\/string>/);
      assert.ok(!plist.includes('HERDR_SOCKET_PATH'));
    }
  }
});

test('untrusted operation names, mismatched protocols and a binary changed mid-download cannot start a job', async (t) => {
  const f = fixture(t);
  const wrong = { ...target, metadata: { protocol: 23 } };
  assert.equal((await f.update({ ...f.start, id: '../wrong' }, f.download)).state, 'failed');
  assert.equal((await f.update({ ...f.start, target: wrong }, f.download)).state, 'failed');
  assert.deepEqual(f.downloads, []);
  await f.update(f.start, async (sha256, file) => {
    await f.download(sha256, file);
    fs.writeFileSync(f.bin, 'changed');
  });
  await t.waitFor(async () => assert.equal((await f.result()).state, 'failed'));
  assert.equal(fs.readFileSync(f.bin, 'utf8'), 'changed');
  assert.deepEqual(f.calls, []);
});

test('a lost reply from the manager cannot overwrite a worker result or trigger a retry', async (t) => {
  const f = fixture(t);
  f.manager.active = false;
  await f.update(f.start, f.download);
  await t.waitFor(async () => assert.equal((await f.result()).state, 'unknown'));
  const done = { state: 'done', message: 'ok' };
  fs.writeFileSync(path.join(f.dir, 'status.json'), JSON.stringify(done));
  assert.deepEqual(await f.update(f.start, f.download), done);
  assert.equal(f.calls.filter(([name]) => name === 'systemd-run').length, 1);
});
