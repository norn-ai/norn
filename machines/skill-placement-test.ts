import { skillFiles } from '../capabilities/machine-files.ts';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../server/storage.ts';
import { Skills } from '../skill-platform/skills.ts';
import type { Machine, Kind } from './contracts.ts';
import type { Call } from './operations.ts';
import { assert, encoded, git, machineFixture, skillSource, skillText, tree, removeDir } from '../testing/fixtures.ts';
// What placing the skills of a project, named in project, from a platform with its state in dir/state through call (see Skills.place) does
// on machine m, whose home directory is dir/home.
async function placeSkillsBehaves(call: Call, m: Machine, dir: string) {
  const home = path.join(dir, 'home'),
    kept = path.join(home, '.local/share/herdr-bridge/skills'),
    plain = path.join(home, 'plain'),
    skills = new Skills(new Store(path.join(dir, 'state')).skills, skillFiles(call)),
    project = ['alpha', 'beta'];
  const place = (...args: [string, Kind]) => skills.place(m, ...args, project),
    files = (name: string) =>
      Object.fromEntries(
        Object.entries(skills.read(name).files).map(([p, b]) => [p, Buffer.from(b, 'base64').toString()]),
      );
  // The store and a copy hold a skill with Bridge's marker, which holds the digest of that skill.
  const marked = (p: string, name: string) => {
    const { '.herdr-bridge-skill': mark, ...rest } = tree(p);
    assert.equal(mark, skills.entry(name).digest + '\n', p);
    return rest;
  };
  skillSource(skills, { preload: false });
  fs.mkdirSync(plain);
  // Claude reads .claude/skills and Codex .agents/skills, here through links to the store of the machine, which holds each skill as the platform has it.
  assert.deepEqual(await place('~/plain', 'claude'), []);
  assert.deepEqual(await place(plain, 'codex'), []);
  for (const at of ['.claude/skills', '.agents/skills'])
    for (const name of ['alpha', 'beta'])
      assert.equal(fs.readlinkSync(path.join(plain, at, name)), path.join(kept, name));
  for (const name of ['alpha', 'beta']) assert.deepEqual(marked(path.join(kept, name), name), files(name));
  // Antigravity follows no link: Bridge's links become real directories with the same content, which Codex then keeps, as both read them.
  assert.deepEqual(await place(plain, 'agy'), []);
  assert.deepEqual(await place(plain, 'codex'), []);
  for (const name of ['alpha', 'beta']) {
    const p = path.join(plain, '.agents/skills', name);
    assert.ok(fs.lstatSync(p).isDirectory(), p);
    assert.deepEqual(marked(p, name), files(name));
  }
  // Unchanged content is not written again: what the store and a copy hold stays, each a file of its own, since a copy comes from the store.
  const copy = path.join(plain, '.agents/skills/alpha'),
    extra = [path.join(kept, 'alpha', 'store-extra'), path.join(copy, 'copy-extra')];
  for (const p of extra) fs.writeFileSync(p, '');
  await place(plain, 'claude');
  await place(plain, 'agy');
  for (const p of extra) assert.ok(fs.existsSync(p), p);
  // Changed content replaces the skill in the store, which every link sees at once, and a copy at its next placement; nothing else is left behind.
  skills.put('alpha', encoded({ 'SKILL.md': skillText('alpha', 'changed') }));
  await place(plain, 'claude');
  assert.deepEqual(marked(path.join(plain, '.claude/skills/alpha'), 'alpha'), {
    'SKILL.md': skillText('alpha', 'changed'),
  });
  assert.deepEqual(fs.readdirSync(kept).sort(), ['alpha', 'beta']);
  await place(plain, 'agy');
  assert.deepEqual(marked(copy, 'alpha'), { 'SKILL.md': skillText('alpha', 'changed') });
  // Same-name skills that are not Bridge's stay as they are and are reported: a link elsewhere, a directory without Bridge's marker.
  const other = path.join(home, 'other'),
    theirs = path.join(dir, 'theirs');
  fs.mkdirSync(theirs);
  fs.mkdirSync(path.join(other, '.claude/skills'), { recursive: true });
  fs.symlinkSync(theirs, path.join(other, '.claude/skills/alpha'));
  fs.mkdirSync(path.join(other, '.agents/skills/beta'), { recursive: true });
  fs.writeFileSync(path.join(other, '.agents/skills/beta/SKILL.md'), 'theirs\n');
  assert.deepEqual(await place(other, 'claude'), [path.join(other, '.claude/skills/alpha')]);
  assert.deepEqual(await place(other, 'agy'), [path.join(other, '.agents/skills/beta')]);
  assert.equal(fs.readlinkSync(path.join(other, '.claude/skills/alpha')), theirs);
  assert.deepEqual(fs.readdirSync(theirs), []);
  assert.deepEqual(tree(path.join(other, '.agents/skills/beta')), { 'SKILL.md': 'theirs\n' });
  assert.ok(fs.lstatSync(path.join(other, '.agents/skills/alpha')).isDirectory());
  // In a Git repository each placed path goes into info/exclude once, as git sees it, and git status stays clean. Here .claude/skills is a
  // link to ../.agents/skills, which holds a skill of the repository's own, beta: Claude's alpha is .agents/skills/alpha to git.
  const repo = path.join(home, 'repo'),
    worktree = path.join(home, 'repo-wt'),
    exclude = path.join(repo, '.git', 'info', 'exclude');
  fs.mkdirSync(path.join(repo, '.agents/skills/beta'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.agents/skills/beta/SKILL.md'), 'theirs\n');
  fs.mkdirSync(path.join(repo, '.claude'));
  fs.symlinkSync('../.agents/skills', path.join(repo, '.claude/skills'));
  fs.mkdirSync(path.join(repo, 'sub'));
  fs.writeFileSync(path.join(repo, 'sub', 'x'), '');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');
  fs.writeFileSync(exclude, '# mine');
  assert.deepEqual(await place(repo, 'claude'), [path.join(repo, '.claude/skills/beta')]);
  assert.equal(fs.readlinkSync(path.join(repo, '.agents/skills/alpha')), path.join(kept, 'alpha'));
  assert.equal(fs.readFileSync(exclude, 'utf8'), '# mine\n/.agents/skills/alpha\n');
  assert.equal(git(repo, 'status', '--porcelain'), '');
  // Again, for Codex, and in a linked worktree, which shares info/exclude, nothing is added; a subdirectory adds its own paths.
  git(repo, 'worktree', 'add', '-q', worktree, '-b', 'wt');
  await place(repo, 'claude');
  await place(repo, 'codex');
  await place(worktree, 'agy');
  assert.ok(fs.lstatSync(path.join(worktree, '.agents/skills/alpha')).isDirectory());
  assert.equal(fs.readFileSync(exclude, 'utf8'), '# mine\n/.agents/skills/alpha\n');
  assert.equal(git(worktree, 'status', '--porcelain'), '');
  await place(path.join(repo, 'sub'), 'claude');
  assert.equal(
    fs.readFileSync(exclude, 'utf8'),
    '# mine\n/.agents/skills/alpha\n/sub/.claude/skills/alpha\n/sub/.claude/skills/beta\n',
  );
  assert.equal(git(repo, 'status', '--porcelain'), '');
  // A directory where the skills directory cannot be created fails the placement with what failed.
  fs.writeFileSync(path.join(home, 'file'), '');
  await assert.rejects(place(path.join(home, 'file'), 'claude'), /file/);
  // A skill that is loaded by default now, which every session has from the global skill directories, or that is gone, goes from where
  // Bridge placed it, as a link or a copy, at the next placement there; same-name skills of others stay, and the lines of info/exclude too,
  // which the linked worktrees of the repository share.
  skills.flag('beta', true);
  assert.deepEqual(await place(plain, 'claude'), []);
  await place(plain, 'agy');
  await place(other, 'agy');
  await place(path.join(repo, 'sub'), 'claude');
  assert.deepEqual(fs.readdirSync(path.join(repo, 'sub', '.claude/skills')), ['alpha']);
  assert.deepEqual(fs.readdirSync(path.join(plain, '.claude/skills')), ['alpha']);
  assert.deepEqual(fs.readdirSync(path.join(plain, '.agents/skills')), ['alpha']);
  assert.deepEqual(fs.readdirSync(path.join(other, '.agents/skills')).sort(), ['alpha', 'beta']);
  assert.deepEqual(tree(path.join(other, '.agents/skills/beta')), { 'SKILL.md': 'theirs\n' });
  await place(repo, 'claude');
  assert.deepEqual(fs.readdirSync(path.join(repo, '.agents/skills')).sort(), ['alpha', 'beta']);
  assert.deepEqual(tree(path.join(repo, '.agents/skills/beta')), { 'SKILL.md': 'theirs\n' });
  assert.equal(
    fs.readFileSync(exclude, 'utf8'),
    '# mine\n/.agents/skills/alpha\n/sub/.claude/skills/alpha\n/sub/.claude/skills/beta\n',
  );
  assert.equal(git(repo, 'status', '--porcelain'), '');
  skills.remove('alpha');
  assert.deepEqual(await place(plain, 'claude'), []);
  await place(plain, 'agy');
  assert.deepEqual(fs.readdirSync(path.join(plain, '.claude/skills')), []);
  assert.deepEqual(fs.readdirSync(path.join(plain, '.agents/skills')), []);
  assert.equal(fs.readlinkSync(path.join(other, '.claude/skills/alpha')), theirs);
  await place(other, 'claude');
  assert.equal(fs.readlinkSync(path.join(other, '.claude/skills/alpha')), theirs);
  // Without skills to place, a directory without a skills directory does not get one.
  const fresh = path.join(home, 'fresh');
  fs.mkdirSync(fresh);
  assert.deepEqual(await place(fresh, 'claude'), []);
  assert.deepEqual(fs.readdirSync(fresh), []);
  // What the skill that came with earlier versions of Bridge left behind is Bridge's too: a store with the digest of the whole bundle at its
  // top and the skill without a marker, a link to it for Claude, and for Antigravity a copy marked with that digest. The skill of that name
  // on the platform takes their place, and they go once it is loaded by default.
  const old = path.join(home, 'old'),
    link = path.join(old, '.claude/skills/bridge-schedule'),
    copied = path.join(old, '.agents/skills/bridge-schedule');
  fs.writeFileSync(path.join(kept, '.digest'), 'f'.repeat(64) + '\n');
  fs.mkdirSync(path.join(kept, 'bridge-schedule'));
  fs.writeFileSync(path.join(kept, 'bridge-schedule', 'SKILL.md'), 'old\n');
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.symlinkSync(path.join(kept, 'bridge-schedule'), link);
  fs.mkdirSync(copied, { recursive: true });
  fs.writeFileSync(path.join(copied, 'SKILL.md'), 'old\n');
  fs.writeFileSync(path.join(copied, '.herdr-bridge-skill'), 'f'.repeat(64) + '\n');
  skills.put('bridge-schedule', encoded({ 'SKILL.md': skillText('bridge-schedule', '新的') }));
  project.push('bridge-schedule');
  assert.deepEqual(await place(old, 'claude'), []);
  assert.deepEqual(await place(old, 'agy'), []);
  assert.equal(fs.readlinkSync(link), path.join(kept, 'bridge-schedule'));
  assert.deepEqual(marked(link, 'bridge-schedule'), { 'SKILL.md': skillText('bridge-schedule', '新的') });
  assert.deepEqual(marked(copied, 'bridge-schedule'), { 'SKILL.md': skillText('bridge-schedule', '新的') });
  skills.flag('bridge-schedule', true);
  await place(old, 'claude');
  await place(old, 'agy');
  assert.deepEqual(fs.readdirSync(path.dirname(link)), []);
  assert.deepEqual(fs.readdirSync(path.dirname(copied)), []);
}
test("placing skills through the client links Claude's and Codex's skills to the store of the machine and copies them for Antigravity, writes only changed content, leaves skills that are not Bridge's alone and records the placed paths once in the info/exclude of a Git repository", async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-skills-'))),
    home = path.join(dir, 'home');
  fs.mkdirSync(home);
  const f = await machineFixture({ env: { HOME: home } });
  try {
    await placeSkillsBehaves(f.call, f.m, dir);
  } finally {
    await f.close();
    removeDir(dir);
  }
});
test("aligning a machine through its client puts the skills loaded by default into the global skill directories under its home: links to the store in ~/.claude/skills and ~/.agents/skills, copies in ~/.gemini/config/skills; ~/.codex/skills loses what is Bridge's; a link into the store made by hand is Bridge's, same-name skills of others stay, and a skill set to read on demand or removed goes from all of them", async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-global-skills-'))),
    home = path.join(dir, 'home');
  fs.mkdirSync(home);
  const f = await machineFixture({ env: { HOME: home } });
  try {
    const store = new Store(path.join(dir, 'state')),
      skills = new Skills(store.skills, skillFiles(f.call)),
      kept = path.join(home, '.local/share/herdr-bridge/skills'),
      at = (p: string) => path.join(home, p);
    const ls = (p: string) => fs.readdirSync(at(p)).sort(),
      link = (p: string) => fs.readlinkSync(at(p));
    const marked = (p: string, name: string) => {
      const { '.herdr-bridge-skill': mark, ...rest } = tree(at(p));
      assert.equal(mark, skills.entry(name).digest + '\n', p);
      return rest;
    };
    skillSource(skills);
    skills.put('gamma', encoded({ 'SKILL.md': skillText('gamma', 'g') }));
    // Before Bridge: Codex's own skills and a link elsewhere in ~/.codex/skills, links into the store made by hand, one of them for a skill that
    // is gone from the platform, and a skill of someone else under a name of the platform.
    for (const p of ['.codex/skills/.system/x', '.claude/skills/beta', '.agents/skills'])
      fs.mkdirSync(at(p), { recursive: true });
    fs.writeFileSync(at('.claude/skills/beta/SKILL.md'), 'theirs\n');
    fs.symlinkSync(path.join(dir, 'elsewhere'), at('.codex/skills/mine'));
    for (const p of ['.codex/skills/alpha', '.claude/skills/alpha', '.agents/skills/old'])
      fs.symlinkSync(path.join(kept, path.basename(p)), at(p));
    await skills.align(f.m);
    assert.deepEqual(
      [ls('.claude/skills'), ls('.agents/skills'), ls('.gemini/config/skills'), ls('.codex/skills')],
      [
        ['alpha', 'beta'],
        ['alpha', 'beta'],
        ['alpha', 'beta'],
        ['.system', 'mine'],
      ],
    );
    for (const p of ['.claude/skills/alpha', '.agents/skills/alpha', '.agents/skills/beta'])
      assert.equal(link(p), path.join(kept, path.basename(p)), p);
    assert.deepEqual(tree(at('.claude/skills/beta')), { 'SKILL.md': 'theirs\n' });
    assert.deepEqual(fs.readdirSync(at('.codex/skills/.system')), ['x']);
    assert.equal(link('.codex/skills/mine'), path.join(dir, 'elsewhere'));
    assert.deepEqual(marked('.gemini/config/skills/alpha', 'alpha'), {
      'SKILL.md': skillText('alpha', 'a', 'secret-marker \' " $(id) `id`\n'),
      'ref/notes.md': 'notes\n',
    });
    assert.deepEqual(marked('.gemini/config/skills/beta', 'beta'), { 'SKILL.md': skillText('beta', 'b') });
    assert.ok(fs.lstatSync(at('.gemini/config/skills/alpha')).isDirectory());
    assert.deepEqual(fs.readdirSync(kept).sort(), ['alpha', 'beta', 'gamma']);
    assert.deepEqual(
      store.data.logs.filter((l) => l.message.includes('同名')).map((l) => l.message),
      [`machine-b：${at('.claude/skills/beta')} 已存在同名 skill，不是 Bridge 写入的，未改动`],
    );
    // New content reaches the links through the store and the copies at once.
    skills.put('alpha', encoded({ 'SKILL.md': skillText('alpha', 'changed') }));
    await skills.align(f.m);
    assert.deepEqual(marked('.gemini/config/skills/alpha', 'alpha'), { 'SKILL.md': skillText('alpha', 'changed') });
    assert.equal(fs.readFileSync(at('.claude/skills/alpha/SKILL.md'), 'utf8'), skillText('alpha', 'changed'));
    // A skill set to read on demand goes from every global skill directory, and stays in the store; one that is removed goes from the store too.
    skills.flag('beta', false);
    await skills.align(f.m);
    assert.deepEqual(
      [ls('.claude/skills'), ls('.agents/skills'), ls('.gemini/config/skills')],
      [['alpha', 'beta'], ['alpha'], ['alpha']],
    );
    assert.deepEqual(tree(at('.claude/skills/beta')), { 'SKILL.md': 'theirs\n' });
    skills.remove('alpha');
    await skills.align(f.m);
    assert.deepEqual(
      [ls('.claude/skills'), ls('.agents/skills'), ls('.gemini/config/skills'), ls('.codex/skills')],
      [['beta'], [], [], ['.system', 'mine']],
    );
    assert.deepEqual(fs.readdirSync(kept).sort(), ['beta', 'gamma']);
    assert.ok(
      store.data.logs.every((l) => l.level !== 'error'),
      JSON.stringify(store.data.logs),
    );
  } finally {
    await f.close();
    removeDir(dir);
  }
});
test('a home without global skill directories and without skills loaded by default gets none of those directories when its machine is aligned', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-global-none-'))),
    home = path.join(dir, 'home');
  fs.mkdirSync(home);
  const f = await machineFixture({ env: { HOME: home } });
  try {
    const store = new Store(path.join(dir, 'state')),
      skills = new Skills(store.skills, skillFiles(f.call));
    skills.put('gamma', encoded({ 'SKILL.md': skillText('gamma', 'g') }));
    await skills.align(f.m);
    assert.deepEqual(fs.readdirSync(home), ['.local']);
    assert.ok(store.data.logs.every((l) => l.level !== 'error'));
  } finally {
    await f.close();
    removeDir(dir);
  }
});
test("the client puts a skill that an agent reads into the store of its machine, with Bridge's marker holding its digest, and leaves it as it is while the digest stays", async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-stock-'))),
    home = path.join(dir, 'home');
  fs.mkdirSync(home);
  const f = await machineFixture({ env: { HOME: home } }),
    kept = path.join(home, '.local/share/herdr-bridge/skills'),
    store = '~/.local/share/herdr-bridge/skills';
  try {
    const skill = { name: 'alpha', digest: 'd1', files: encoded({ 'SKILL.md': 'x\n', 'ref/a.md': 'a\n' }) };
    assert.equal(await f.call(f.m, 'stockSkill', { store, skill }), path.join(kept, 'alpha'));
    assert.deepEqual(tree(path.join(kept, 'alpha')), {
      '.herdr-bridge-skill': 'd1\n',
      'SKILL.md': 'x\n',
      'ref/a.md': 'a\n',
    });
    fs.writeFileSync(path.join(kept, 'alpha', 'extra'), '');
    await f.call(f.m, 'stockSkill', { store, skill });
    assert.ok(fs.existsSync(path.join(kept, 'alpha', 'extra')));
    await f.call(f.m, 'stockSkill', {
      store,
      skill: { ...skill, digest: 'd2', files: encoded({ 'SKILL.md': 'y\n' }) },
    });
    assert.deepEqual(tree(path.join(kept, 'alpha')), { '.herdr-bridge-skill': 'd2\n', 'SKILL.md': 'y\n' });
    assert.deepEqual(fs.readdirSync(kept), ['alpha']);
  } finally {
    await f.close();
    removeDir(dir);
  }
});
test('the client keeps the .venv and node_modules of a skill when it puts a new version in its place, at any depth and only what the new version does not bring itself; it compares digests with the store and takes away the skills of Bridge that are no longer wanted, and nothing else', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-stock-env-'))),
    home = path.join(dir, 'home');
  fs.mkdirSync(home);
  const f = await machineFixture({ env: { HOME: home } }),
    kept = path.join(home, '.local/share/herdr-bridge/skills'),
    store = '~/.local/share/herdr-bridge/skills';
  try {
    const stock = (name: string, digest: string, files: Record<string, string>) =>
      f.call(f.m, 'stockSkill', { store, skill: { name, digest, files: encoded(files) } });
    await stock('alpha', 'd1', { 'SKILL.md': 'x\n', 'old.md': 'o\n', 'scripts/run.py': '1\n' });
    const alpha = path.join(kept, 'alpha'),
      put = (p: string, text: string) => {
        fs.mkdirSync(path.dirname(path.join(alpha, p)), { recursive: true });
        fs.writeFileSync(path.join(alpha, p), text);
      };
    put('.venv/bin/python', 'py');
    put('node_modules/left-pad/index.js', 'lp');
    put('scripts/node_modules/z/index.js', 'z');
    put('scripts/__pycache__/run.pyc', 'cache');
    fs.symlinkSync('python', path.join(alpha, '.venv/bin/python3'));
    await stock('alpha', 'd2', { 'SKILL.md': 'y\n', 'scripts/run.py': '2\n', 'ref/a.md': 'a\n' });
    assert.deepEqual(tree(alpha), {
      '.herdr-bridge-skill': 'd2\n',
      'SKILL.md': 'y\n',
      'scripts/run.py': '2\n',
      'ref/a.md': 'a\n',
      '.venv/bin/python': 'py',
      'node_modules/left-pad/index.js': 'lp',
      'scripts/node_modules/z/index.js': 'z',
    });
    assert.equal(fs.readlinkSync(path.join(alpha, '.venv/bin/python3')), 'python');
    // A directory that the new version brings itself is the new version's; the old one goes. The same digest touches nothing.
    await stock('alpha', 'd3', { 'SKILL.md': 'z\n', 'node_modules/own.js': 'own' });
    assert.deepEqual(tree(alpha), {
      '.herdr-bridge-skill': 'd3\n',
      'SKILL.md': 'z\n',
      'node_modules/own.js': 'own',
      '.venv/bin/python': 'py',
      'scripts/node_modules/z/index.js': 'z',
    });
    // What the store holds against the list of the control plane: the skills that lack or differ from it are named; unknown skills are no problem.
    await stock('beta', 'b1', { 'SKILL.md': 'b\n' });
    fs.mkdirSync(path.join(kept, 'mine'));
    fs.writeFileSync(path.join(kept, 'mine', 'SKILL.md'), 'theirs\n');
    fs.writeFileSync(path.join(kept, '.digest'), 'f\n');
    fs.symlinkSync(alpha, path.join(kept, 'link'));
    assert.deepEqual(
      await f.call(f.m, 'compareSkills', {
        store,
        skills: [
          { name: 'alpha', digest: 'd3' },
          { name: 'beta', digest: 'b2' },
          { name: 'gamma', digest: 'g1' },
          { name: 'mine', digest: 'm' },
        ],
      }),
      { stale: ['beta', 'gamma', 'mine'] },
    );
    // Only the directories with Bridge's marker go: not those of others, files, links or the leftovers of earlier versions.
    fs.mkdirSync(path.join(kept, '.tmp-x'));
    assert.deepEqual(await f.call(f.m, 'pruneSkills', { store, names: ['alpha'] }), { removed: ['beta'] });
    assert.deepEqual(fs.readdirSync(kept).sort(), ['.digest', '.tmp-x', 'alpha', 'link', 'mine']);
    assert.deepEqual(await f.call(f.m, 'pruneSkills', { store, names: [] }), { removed: ['alpha'] });
    assert.deepEqual(fs.readdirSync(kept).sort(), ['.digest', '.tmp-x', 'link', 'mine']);
    // A store that is not there yet has nothing to take away, and everything to get.
    assert.deepEqual(await f.call(f.m, 'pruneSkills', { store: '~/none/skills', names: [] }), { removed: [] });
    assert.deepEqual(
      await f.call(f.m, 'compareSkills', { store: '~/none/skills', skills: [{ name: 'a', digest: 'd' }] }),
      { stale: ['a'] },
    );
  } finally {
    await f.close();
    removeDir(dir);
  }
});
