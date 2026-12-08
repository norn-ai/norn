import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gitRunner } from './machine-tools.ts';
import type { Machine } from '../state/state.ts';
import type { Operations } from '../state/core.ts';
import { assert, git, machineFixture, type Thrown } from '../testing/fixtures.ts';
const mode = (p: string) => fs.statSync(p).mode & 0o777;
// Sets the modification time of directory p to n days ago.
const age = (p: string, n: number) => {
  const t = (Date.now() - n * 86400000) / 1000;
  fs.utimesSync(p, t, t);
};
// What storeFile and removeDirectory of the operations ops do on machine m, given the home directory that ~/ stands for there: files 0600 in
// directories 0700, a .gitignore of * that a person may change, and the clean-up of the other directories of the root.
async function storeFileBehaves(
  { storeFile, removeDirectory }: Pick<Operations, 'storeFile' | 'removeDirectory'>,
  m: Machine,
  home: string,
) {
  const body = Buffer.concat([Buffer.from('secret-marker \' " $(id) `id`\n'), Buffer.from([0, 255, 10])]),
    root = path.join(home, 'work', '.herdr-bridge');
  const file = await storeFile(m, '~/work/.herdr-bridge', 't1', 'om_1-1.png', body);
  assert.equal(file, path.join(root, 't1', 'om_1-1.png'));
  assert.deepEqual(fs.readFileSync(file), body);
  assert.deepEqual(
    [mode(root), mode(path.join(root, 't1')), mode(file), mode(path.join(root, '.gitignore'))],
    [0o700, 0o700, 0o600, 0o600],
  );
  assert.equal(fs.readFileSync(path.join(root, '.gitignore'), 'utf8'), '*\n');
  fs.writeFileSync(path.join(root, '.gitignore'), '*\n!keep\n');
  // Directories of other topics unchanged for more than 7 days go, with what they hold; the topic written to stays however old.
  for (const [dir, days] of [
    ['stale', 8],
    ['recent', 6],
    ['t1', 30],
  ] satisfies [string, number][]) {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
    fs.writeFileSync(path.join(root, dir, 'x'), '');
    age(path.join(root, dir), days);
  }
  const absolute = path.join(home, 'abs dir', '.herdr-bridge');
  assert.equal(
    await storeFile(m, '~/work/.herdr-bridge', 't1', 'om_2-1.pdf', Buffer.from('pdf')),
    path.join(root, 't1', 'om_2-1.pdf'),
  );
  assert.deepEqual(fs.readdirSync(root).sort(), ['.gitignore', 'recent', 't1']);
  assert.deepEqual(fs.readdirSync(path.join(root, 't1')).sort(), ['om_1-1.png', 'om_2-1.pdf', 'x']);
  assert.equal(fs.readFileSync(path.join(root, '.gitignore'), 'utf8'), '*\n!keep\n');
  // An absolute root, here with a space, works the same.
  assert.equal(
    await storeFile(m, absolute, 't2', 'om_3-1.jpg', Buffer.from('jpg')),
    path.join(absolute, 't2', 'om_3-1.jpg'),
  );
  assert.equal(fs.readFileSync(path.join(absolute, 't2', 'om_3-1.jpg'), 'utf8'), 'jpg');
  // A root that cannot be created fails.
  fs.writeFileSync(path.join(home, 'file'), '');
  await assert.rejects(storeFile(m, path.join(home, 'file', '.herdr-bridge'), 't3', 'om_4-1.png', Buffer.from('x')));
  // removeDirectory removes a directory with what it holds; one that is gone already is fine.
  await removeDirectory(m, path.join(root, 't1'));
  assert.deepEqual(fs.readdirSync(root).sort(), ['.gitignore', 'recent']);
  await removeDirectory(m, path.join(root, 't1'));
  await removeDirectory(m, '~/work/.herdr-bridge/recent');
  assert.deepEqual(fs.readdirSync(root), ['.gitignore']);
  return body;
}
// What the control plane does on a machine through its client (core.ts operations, Clients.call, machine.ts).
// A shell word that is s as it is.
const quoted = (s: unknown) => "'" + String(s).replaceAll("'", "'\\''") + "'";
test('the client does only what its fixed set of methods names, none of which runs a command the control plane names, and refuses params of another shape', async () => {
  const f = await machineFixture();
  // The test asks for methods and sends params that the client refuses.
  const call = f.call as (m: Machine, method: string, params: object) => Promise<unknown>;
  try {
    for (const method of ['exec', 'run', 'spawn', 'shell', 'askCheapModel', 'constructor', '__proto__'])
      await assert.rejects(call(f.m, method, { argv: ['id'] }), (e: Thrown) => e.code === 'unknown_method', method);
    const skill = { name: 'a', digest: 'd', files: { 'SKILL.md': '' } },
      skills = { store: '~/s', skills: [skill], dir: '.claude/skills', as: 'link', cwd: '~/w' };
    for (const [method, params] of [
      ['agentPrompt', { agent: 'w1:p1' }],
      ['agentPrompt', { text: 'hi' }],
      ['agentAnswer', { agent: 'w1:p1', request: 1 }],
      ['inspectDirectory', {}],
      ['inspectDirectory', { path: 'relative' }],
      ['storeFile', { root: '~/w/.herdr-bridge', dir: '..', name: 'a', body: '' }],
      ['storeFile', { root: '~/w/.herdr-bridge', dir: 't', name: 'a/b', body: '' }],
      ['storeFile', { root: '~/w/.herdr-bridge', dir: 't', name: 'a', body: 1 }],
      ['placeSkills', { ...skills, as: 'move' }],
      ['placeSkills', { ...skills, dir: '/abs' }],
      ['placeSkills', { ...skills, skills: { a: skill } }],
      ['placeSkills', { ...skills, skills: [{ ...skill, name: '../a' }] }],
      ['placeSkills', { ...skills, skills: [{ ...skill, name: 'a/b' }] }],
      ['placeSkills', { ...skills, skills: [{ ...skill, digest: '' }] }],
      ['placeSkills', { ...skills, skills: [{ ...skill, files: null }] }],
      ['placeSkills', { ...skills, skills: [{ ...skill, files: { '../x': '' } }] }],
      ['placeSkills', { ...skills, skills: [{ ...skill, files: { '/x': '' } }] }],
      ['placeSkills', { ...skills, skills: [{ ...skill, files: { x: 1 } }] }],
      ['stockSkill', { store: '~/s' }],
      ['stockSkill', { store: 'relative', skill }],
      ['stockSkill', { store: '~/s', skill: { ...skill, name: 'a/b' } }],
      ['stockSkill', { store: '~/s', skill: { ...skill, files: { '../x': '' } } }],
      ['compareSkills', { store: '~/s' }],
      ['compareSkills', { store: '~/s', skills: 'a' }],
      ['compareSkills', { store: '~/s', skills: [{ name: '../a', digest: 'd' }] }],
      ['compareSkills', { store: '~/s', skills: [{ name: 'a' }] }],
      ['compareSkills', { store: 'relative', skills: [] }],
      ['pruneSkills', { store: '~/s' }],
      ['pruneSkills', { store: '~/s', names: 'a' }],
      ['pruneSkills', { store: '~/s', names: ['a/b'] }],
      ['pruneSkills', { store: 'relative', names: [] }],
    ] satisfies [string, object][])
      await assert.rejects(
        call(f.m, method, params),
        (e: Thrown) => e.code === 'invalid_params',
        method + ' ' + JSON.stringify(params),
      );
  } finally {
    await f.close();
  }
});
test('the client stores attachments only under a .herdr-bridge directory and removes only a directory directly under one, as the control plane asks: files 0600 in directories 0700, a .gitignore of * and the clean-up of directories of other topics unchanged for 7 days', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-files-'))),
    home = path.join(dir, 'home');
  fs.mkdirSync(home);
  const f = await machineFixture({ env: { HOME: home } }),
    { storeFile, removeDirectory } = f.ops,
    m = f.m;
  try {
    await storeFileBehaves(f.ops, m, home);
    // A root that is not a .herdr-bridge directory, also once its links are resolved, gets nothing, and nothing of its own is cleaned up.
    const keep = ['work/.herdr-bridge/t2/sub', 'victim/t3', 'work/.herdr-bridge/file'];
    for (const p of keep.slice(0, 2)) fs.mkdirSync(path.join(home, p), { recursive: true });
    fs.writeFileSync(path.join(home, keep[2]), '');
    fs.symlinkSync(path.join(home, 'victim'), path.join(home, 'link'));
    fs.mkdirSync(path.join(home, 'outer'));
    fs.symlinkSync(path.join(home, 'victim'), path.join(home, 'outer', '.herdr-bridge'));
    age(path.join(home, 'victim', 't3'), 30);
    for (const root of [
      '~/',
      '~/work',
      '~/work/.herdr-bridge/t1',
      '~/.herdr-bridge/../victim',
      '~/outer/.herdr-bridge',
    ])
      await assert.rejects(
        storeFile(m, root, 't', 'x.png', Buffer.from('x')),
        (e: Thrown) => e.code === 'refused',
        root,
      );
    assert.deepEqual(fs.readdirSync(path.join(home, 'victim')), ['t3']);
    assert.equal(fs.existsSync(path.join(home, 't')), false);
    // Only a directory directly under a .herdr-bridge directory, which is one also when its path is resolved, is removed.
    for (const p of [
      '~/work',
      '~/work/.herdr-bridge',
      '~/work/.herdr-bridge/t2/sub',
      '~/work/.herdr-bridge/../victim',
      '~/work/.herdr-bridge/file',
      '~/victim/t3',
      '~/outer/.herdr-bridge/t3',
      '~/link/t3',
      '/',
      '~/gone/x',
    ])
      await assert.rejects(removeDirectory(m, p), (e: Thrown) => e.code === 'refused', p);
    for (const p of [...keep, 'victim', 'work/.herdr-bridge']) assert.ok(fs.existsSync(path.join(home, p)), p);
    // A topic directory under a .herdr-bridge directory that is gone, or not there yet, is removed already.
    await removeDirectory(m, '~/gone/.herdr-bridge/t1');
    await removeDirectory(m, '~/work/.herdr-bridge/t9');
  } finally {
    await f.close();
    fs.rmSync(dir, { recursive: true });
  }
});
test('the client says whether a directory is the root of a Git repository and what its origin is: nothing for a directory that is not a root, one that is missing or a repository without origin', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-inspect-'))),
    home = path.join(dir, 'home'),
    code = path.join(home, 'code');
  fs.mkdirSync(code, { recursive: true });
  const f = await machineFixture({ env: { HOME: home } }),
    inspect = (p: string) => f.ops.inspectDirectory(f.m, p);
  try {
    const repo = (name: string, origin?: string) => {
      const p = path.join(code, name);
      fs.mkdirSync(p);
      git(p, 'init', '-q');
      if (origin) git(p, 'remote', 'add', 'origin', origin);
      return p;
    };
    repo('app', 'git@example.com:team/app.git');
    repo('bare');
    repo('web', 'https://example.com/team/web.git');
    assert.deepEqual(await inspect('~/code/app'), { origin: 'git@example.com:team/app.git' });
    assert.deepEqual(await inspect(path.join(code, 'web')), { origin: 'https://example.com/team/web.git' });
    assert.deepEqual(await inspect('~/code/bare'), { origin: null });
    // A directory inside a repository, one that holds clones without being a repository, and one that is not there are no repository roots.
    fs.mkdirSync(path.join(code, 'app', 'src'));
    fs.mkdirSync(path.join(code, 'projects'));
    fs.cpSync(path.join(code, 'app'), path.join(code, 'projects', 'app'), { recursive: true });
    for (const p of ['~/code/app/src', '~/code/projects', '~/code/none', '~/none/at/all'])
      assert.deepEqual(await inspect(p), { origin: null }, p);
    // A link to a root is that root, and the root of a linked worktree is the root of its checkout.
    fs.symlinkSync(path.join(code, 'app'), path.join(code, 'alias'));
    assert.deepEqual(await inspect('~/code/alias'), { origin: 'git@example.com:team/app.git' });
    git(path.join(code, 'app'), 'commit', '-q', '--allow-empty', '-m', 'x');
    git(path.join(code, 'app'), 'worktree', 'add', '-q', '-b', 'topic', path.join(code, 'topic'));
    assert.deepEqual(await inspect('~/code/topic'), { origin: 'git@example.com:team/app.git' });
  } finally {
    await f.close();
    fs.rmSync(dir, { recursive: true });
  }
});
test("the client runs commands with the environment that the user's shell sets up as a login shell without a terminal, captured once at its start and without the HERDR_* variables: they find programs on the PATH of the shell's startup files, which the client's own PATH lacks, whatever those files print; git never prompts and speaks English, and Herdr is ~/.local/bin/herdr unless the config says otherwise; a shell that fails leaves the client its own environment", async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-env-'))),
    home = path.join(dir, 'home'),
    bin = path.join(dir, 'bin'),
    shell = path.join(dir, 'shell'),
    repo = path.join(home, 'repo');
  for (const d of [repo, bin, path.join(home, '.local', 'bin')]) fs.mkdirSync(d, { recursive: true });
  // The user's shell: as a login shell, like bash with a ~/.profile, it prints a greeting and puts bin first on the PATH.
  fs.writeFileSync(
    shell,
    [
      '#!/bin/sh',
      '[ "$1" = -l ] && { echo welcome; PATH=' +
        quoted(bin) +
        ':$PATH; export PATH; FROM_SHELL=1; export FROM_SHELL; shift; }',
      'exec /bin/sh "$@"',
      '',
    ].join('\n'),
    { mode: 0o700 },
  );
  // The herdr of the machine records how it ran and answers an empty session.
  const ran = path.join(dir, 'ran');
  fs.writeFileSync(
    path.join(home, '.local', 'bin', 'herdr'),
    [
      '#!/bin/sh',
      `printf '%s|%s|%s|%s' "$*" "$FROM_SHELL" "$HERDR_PANE_ID" "$PATH" > ${quoted(ran)}`,
      'printf \'{"result":{"type":"session_snapshot","snapshot":{"agents":[],"panes":[],"tabs":[],"workspaces":[]}}}\'',
      '',
    ].join('\n'),
    { mode: 0o700 },
  );
  fs.writeFileSync(
    path.join(bin, 'git'),
    ['#!/bin/sh', 'printf \'%s|%s|%s|%s\' "$*" "$GIT_TERMINAL_PROMPT" "$LC_ALL" "$HERDR_PANE_ID"', ''].join('\n'),
    { mode: 0o700 },
  );
  const env = { HOME: home, SHELL: shell, PATH: '/usr/bin:/bin', HERDR_PANE_ID: 'w1:p1', HERDR_SESSION: 'other' };
  const f = await machineFixture({ env });
  try {
    assert.deepEqual(await f.runtime.list(f.m), []);
    assert.equal(fs.readFileSync(ran, 'utf8'), `--session default api snapshot|1||${bin}:/usr/bin:/bin`);
    // The git of the client never asks for credentials and speaks English, whatever the environment it runs with.
    assert.deepEqual(await gitRunner({ PATH: `${bin}:/usr/bin:/bin` })(repo, ['status', '--porcelain']), {
      code: 0,
      stdout: `-C ${repo} status --porcelain|0|C|`,
      stderr: '',
    });
  } finally {
    await f.close();
  }
  // A shell that fails: the client logs why and runs herdr with its own environment, still without the HERDR_* variables.
  fs.writeFileSync(shell, '#!/bin/sh\necho broken >&2\nexit 3\n', { mode: 0o700 });
  const g = await machineFixture({ env });
  try {
    assert.deepEqual(await g.runtime.list(g.m), []);
    assert.equal(fs.readFileSync(ran, 'utf8'), '--session default api snapshot|||/usr/bin:/bin');
    assert.match(g.client.log, /没能取得登录 shell 的环境，命令按客户端自己的环境运行：.*退出码 3：broken/);
  } finally {
    await g.close();
    fs.rmSync(dir, { recursive: true });
  }
});
