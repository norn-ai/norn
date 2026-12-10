import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { keepNornWrapper } from './norn-wrapper.ts';
import { layout, pointCurrent } from './launcher.mts';
import type { Installation } from './release.ts';
import { assert, bridgeDir, spawned, removeDir } from '../testing/fixtures.ts';
import { fakeRoot } from '../testing/releases.ts';

// The marker line, written out here instead of imported: the scripts that earlier clients wrote, and those that the owner marked by hand
// as docs/setup.md says, carry exactly this line, so a client that changed it would stop keeping them.
const marker = '# 由 norn 客户端生成和维护，改动会被覆盖；要自己维护这个文件，删掉这一行。';
// The script that docs/setup.md had the owner write by hand on each machine, before the client kept it.
const handWritten =
  '#!/bin/sh\nexec "$HOME/.local/share/fnm/node-versions/v24.13.0/installation/bin/node" "$HOME/apps/norn/current/bin/norn.ts" "$@"\n';

// A machine for the script: an installation whose current is this checkout, so that the script runs the norn of this code, and a home
// without ~/.local. keep() is what the client of that installation does at its start; what it logs goes to logged.
function machine() {
  const root = fakeRoot(),
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'norn-home-')),
    logged: string[] = [];
  fs.symlinkSync(bridgeDir, layout(root).current);
  const installed: Installation = { root, release: '000000000001', commit: '0'.repeat(40) };
  return {
    root,
    home,
    logged,
    file: path.join(home, '.local', 'bin', 'norn'),
    keep: (from: Installation | null = installed) =>
      keepNornWrapper(from, { home, node: process.execPath, log: (s) => logged.push(s) }),
    // Runs the script itself, as a shell on the PATH does, which needs it to be executable.
    run: (file: string, args: string[]) => spawned(file, args, { ...process.env, HOME: home }),
    remove() {
      removeDir(root);
      removeDir(home);
    },
  };
}
// What norn --help prints when run straight from this checkout.
const help = () => spawned(process.execPath, [path.join(bridgeDir, 'bin', 'norn.ts'), '--help'], process.env);

test('on a machine without ~/.local/bin/norn, the client of an installation writes it: an executable script that runs norn with its arguments, from the release that current names whenever it runs', async () => {
  const m = machine();
  try {
    m.keep();
    const ran = await m.run(m.file, ['--help']);
    assert.equal(ran.status, 0, ran.stderr);
    assert.deepEqual(ran, await help());
    // After a switch of release the script runs the norn of the new one without being written again, and passes its arguments as they are.
    const other = path.join(layout(m.root).versions, 'other');
    fs.mkdirSync(path.join(other, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(other, 'bin', 'norn.ts'), 'console.log(JSON.stringify(process.argv.slice(2)));\n');
    pointCurrent(m.root, 'other');
    assert.deepEqual(await m.run(m.file, ['call', 'a b', '$HOME', '']), {
      status: 0,
      stdout: JSON.stringify(['call', 'a b', '$HOME', '']) + '\n',
      stderr: '',
    });
  } finally {
    m.remove();
  }
});
test('a script with the marker line and other content, as an earlier client or the owner marking a hand-written one left it, is written again, and keeps the marker for the next start', async () => {
  const m = machine();
  try {
    fs.mkdirSync(path.dirname(m.file), { recursive: true });
    const [shebang, exec] = handWritten.split('\n');
    fs.writeFileSync(m.file, `${shebang}\n${marker}\n${exec}\n`, { mode: 0o755 });
    m.keep();
    const ran = await m.run(m.file, ['--help']);
    assert.equal(ran.status, 0, ran.stderr);
    assert.deepEqual(ran, await help());
    assert.ok(fs.readFileSync(m.file, 'utf8').split('\n').includes(marker));
  } finally {
    m.remove();
  }
});
test('a file named norn without the marker line is not the client’s: it stays byte for byte with its mode, and the client logs one line', () => {
  const m = machine();
  try {
    fs.mkdirSync(path.dirname(m.file), { recursive: true });
    fs.writeFileSync(m.file, handWritten, { mode: 0o700 });
    fs.chmodSync(m.file, 0o700);
    m.keep();
    assert.deepEqual(fs.readFileSync(m.file), Buffer.from(handWritten));
    assert.equal(fs.statSync(m.file).mode & 0o777, 0o700);
    assert.equal(m.logged.length, 1);
  } finally {
    m.remove();
  }
});
test('a client that runs from a checkout, not from an installation, writes no script', () => {
  const m = machine();
  try {
    m.keep(null);
    assert.equal(fs.existsSync(path.join(m.home, '.local')), false);
  } finally {
    m.remove();
  }
});
