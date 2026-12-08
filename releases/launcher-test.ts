import test from 'node:test';
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import {
  launch,
  layout,
  currentRelease,
  pointCurrent,
  readTrial,
  startTrial,
  failedReleases,
  failures,
  markFailed,
  forgetFailed,
} from './launcher.mts';
import { assert, bridgeDir, spawned, until } from '../testing/fixtures.ts';
import { fakeRoot, fakeRelease, idOf, startsOf, stopsOf } from '../testing/releases.ts';
const [a, b, c] = [idOf(10), idOf(11), idOf(12)];
// A trial short enough for a test: up within limitMs, then running for settleMs.
const quick = { limitMs: 1500, settleMs: 300, log: () => {} };
test('current names the running release by a relative link that a switch replaces at once; a trial names the release on trial and the one before it, and the failed releases of a role are kept once each, the latest twenty', () => {
  const root = fakeRoot();
  try {
    assert.equal(currentRelease(root), null);
    pointCurrent(root, a);
    assert.equal(fs.readlinkSync(layout(root).current), path.join('versions', a));
    pointCurrent(root, b);
    assert.equal(currentRelease(root), b);
    assert.deepEqual(fs.readdirSync(root), ['current']);
    startTrial(root, 'client', { release: c, previous: b });
    assert.equal(currentRelease(root), c);
    assert.deepEqual(readTrial(root, 'client'), { release: c, previous: b });
    assert.equal(readTrial(root, 'server'), null);
    for (let n = 0; n < 25; n++) markFailed(root, 'client', idOf(n), 1000 + n);
    markFailed(root, 'client', idOf(24), 2000);
    const failed = [
      ...[...Array(19).keys()].map((n) => ({ release: idOf(n + 5), at: 1005 + n })),
      { release: idOf(24), at: 2000 },
    ];
    assert.deepEqual(failures(root, 'client'), failed);
    // The file is read by every later release (see docs/releases.md): an array of {release, at}, the latest failure last.
    assert.deepEqual(JSON.parse(fs.readFileSync(layout(root).failed('client'), 'utf8')), failed);
    assert.deepEqual(
      failedReleases(root, 'client'),
      [...Array(20).keys()].map((n) => idOf(n + 5)),
    );
    forgetFailed(root, 'client', idOf(7));
    assert.equal(failedReleases(root, 'client').includes(idOf(7)), false);
    assert.deepEqual(failedReleases(root, 'server'), []);
  } finally {
    fs.rmSync(root, { recursive: true });
  }
});
test('the launcher copied to the root of an installation runs the entry of its role in the release that current names, gives it NORN_UP_FILE and exits as it exits; without a role it is a usage error', async () => {
  const root = fakeRoot();
  try {
    fs.copyFileSync(path.join(bridgeDir, 'releases', 'launcher.mts'), path.join(root, 'launcher.mts'));
    fakeRelease(root, a, { exit: 3 });
    pointCurrent(root, a);
    const run = await spawned(process.execPath, [path.join(root, 'launcher.mts'), 'server'], process.env);
    assert.equal(run.status, 3);
    assert.deepEqual(startsOf(root, a), ['server']);
    assert.equal(fs.readFileSync(path.join(root, 'versions', a, 'env'), 'utf8'), layout(root).up('server'));
    for (const args of [[], ['agent'], ['client', 'server']]) {
      const wrong = await spawned(process.execPath, [path.join(root, 'launcher.mts'), ...args], process.env);
      assert.equal(wrong.status, 2, args.join(' '));
      assert.match(wrong.stderr, /用法：/);
    }
  } finally {
    fs.rmSync(root, { recursive: true });
  }
});
test('a release on trial that signals up and keeps running for the settling time passes: its trial ends, a failure of it here before is forgotten, and it keeps running until it is stopped', async () => {
  const root = fakeRoot();
  try {
    fakeRelease(root, a, { up: true });
    fakeRelease(root, b);
    markFailed(root, 'client', a, 1);
    startTrial(root, 'client', { release: a, previous: b });
    const run = launch(root, 'client', quick);
    await until(() => !fs.existsSync(layout(root).trial('client')), 'the trial passed');
    assert.equal(currentRelease(root), a);
    assert.deepEqual(failedReleases(root, 'client'), []);
    run.stop('SIGTERM');
    await run.done;
    assert.deepEqual(stopsOf(root, a), ['SIGTERM']);
  } finally {
    fs.rmSync(root, { recursive: true });
  }
});
test('a trial is timed by a monotonic clock: when the time of day jumps ahead, as it does when a Mac wakes from sleep, a release that is still coming up does not fail for it', async (t) => {
  const root = fakeRoot();
  try {
    fakeRelease(root, a);
    fakeRelease(root, b);
    startTrial(root, 'client', { release: a, previous: b });
    // Every reading of the time of day is ten minutes after the one before, far beyond the limit of the trial. until() reads the time of
    // day too, so the test waits with a plain timer.
    const timeOfDay = Date.now;
    let jumps = 0;
    t.mock.method(Date, 'now', () => timeOfDay() + 600000 * ++jumps);
    const run = launch(root, 'client', { ...quick, limitMs: 60000 });
    await new Promise((r) => setTimeout(r, 700));
    assert.deepEqual(failedReleases(root, 'client'), []);
    assert.equal(currentRelease(root), a);
    assert.deepEqual(readTrial(root, 'client'), { release: a, previous: b });
    run.stop('SIGTERM');
    await run.done;
  } finally {
    fs.rmSync(root, { recursive: true });
  }
});
test('a release on trial that exits before it signals up, exits while it settles, or does not signal up within the limit fails: current goes back to the release before it, which the role remembers as failed, and the launcher exits 1 for the service to start the one before', async () => {
  for (const [plan, what] of [
    [{ exit: 1, after: 50 }, 'exits before it is up'],
    [{ up: true, exit: 0, after: 100 }, 'exits while it settles'],
    [{}, 'never signals up'],
  ] as const) {
    const root = fakeRoot();
    try {
      fakeRelease(root, a, plan);
      fakeRelease(root, b);
      startTrial(root, 'server', { release: a, previous: b });
      // An up signal left by an earlier run does not count.
      fs.writeFileSync(layout(root).up('server'), a);
      const before = Date.now();
      assert.equal(await launch(root, 'server', quick).done, 1, what);
      assert.equal(currentRelease(root), b, what);
      const [failure, ...more] = failures(root, 'server');
      assert.deepEqual([failure.release, more], [a, []], what);
      assert.ok(failure.at >= before && failure.at <= Date.now(), `${what}: the failure has its time`);
      assert.equal(readTrial(root, 'server'), null, what);
      if (what === 'never signals up') assert.deepEqual(stopsOf(root, a), ['SIGTERM']);
    } finally {
      fs.rmSync(root, { recursive: true });
    }
  }
});
test('a release on trial that starts a switch of its own exits without failing, and a trial that names another release than current is left over and ignored; a stop during a trial keeps it for the next start', async () => {
  const root = fakeRoot();
  try {
    fakeRelease(root, a, { up: true, switchTo: c, after: 100 });
    fakeRelease(root, b, { exit: 0 });
    fakeRelease(root, c, { up: true });
    startTrial(root, 'client', { release: a, previous: b });
    assert.equal(await launch(root, 'client', quick).done, 0);
    assert.equal(currentRelease(root), c);
    assert.deepEqual(readTrial(root, 'client'), { release: c, previous: a });
    assert.deepEqual(failedReleases(root, 'client'), []);
    // A stop during the trial of c is not a failure of c, whose trial goes on at the next start.
    const run = launch(root, 'client', { ...quick, settleMs: 5000 });
    await until(() => startsOf(root, c).length, 'c started');
    run.stop('SIGTERM');
    await run.done;
    assert.deepEqual(readTrial(root, 'client'), { release: c, previous: a });
    assert.equal(currentRelease(root), c);
    // current names b, so the trial of c is left over.
    pointCurrent(root, b);
    assert.equal(await launch(root, 'client', quick).done, 0);
    assert.equal(readTrial(root, 'client'), null);
    assert.deepEqual(failedReleases(root, 'client'), []);
  } finally {
    fs.rmSync(root, { recursive: true });
  }
});
test('without current the launcher logs why and exits 1', async () => {
  const root = fakeRoot(),
    logged: string[] = [];
  try {
    assert.equal(await launch(root, 'client', { ...quick, log: (s) => logged.push(s) }).done, 1);
    assert.match(logged.join('\n'), /没有 current/);
  } finally {
    fs.rmSync(root, { recursive: true });
  }
});
test('the launcher stays as it is: every installed machine keeps the copy it was installed with, which reads what releases write with their own copy, so a change here comes with installing the new launcher on every machine by hand (see docs/releases.md), and with this digest', () => {
  const launcher = fs.readFileSync(path.join(import.meta.dirname, 'launcher.mts'));
  assert.equal(
    crypto.createHash('sha256').update(launcher).digest('hex'),
    'c977b633ff838b5346ec82648d6f462d19866ad1fa14c7f5ce29045f7a8d2bd2',
  );
});
