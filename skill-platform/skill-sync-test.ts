import test from 'node:test';
import { Skills } from './skills.ts';
import { Commands } from '../capabilities/commands.ts';
import type { Machine } from '../machines/contracts.ts';
import type { Call } from '../machines/operations.ts';
import type { ClientApi } from '../machines/link.ts';
import {
  assert,
  coded,
  encoded,
  later,
  type Sent,
  skillsFixture,
  skillSource,
  skillText,
  until,
} from '../testing/fixtures.ts';
// A fake of Clients.call (see Call in machines/operations.ts), which answers each method with what a test makes up.
const fakeCall = (
  call: (m: Machine, method: keyof ClientApi, params: Sent, options?: { timeoutMs?: number }) => Promise<unknown>,
) => call as unknown as Call;
// A fake client for the sync tests: the store of each machine as {name: digest}, which answers compareSkills, stockSkill and pruneSkills the
// way the real client does, and the skills that placeSkills put into each directory under its home as {dir: names}; down names the machines
// that are offline, broken the method that fails for all, and theirs the paths that placeSkills reports for a directory as not Bridge's.
function syncFixture() {
  const stores: Record<string, Record<string, string>> = { m1: {}, m2: {}, m3: {} },
    homes: Record<string, Record<string, string[]>> = { m1: {}, m2: {}, m3: {} },
    calls: [string, string, Sent, number | undefined][] = [],
    running: Record<string, number> = {},
    down = new Set<string>(),
    state = { broken: '', theirs: {} as Record<string, string[]> };
  let most = 0;
  const call = fakeCall(async (m, method, params, options) => {
    calls.push([m.id, method, params, options?.timeoutMs]);
    running[m.id] = (running[m.id] || 0) + 1;
    most = Math.max(most, running[m.id]);
    try {
      await later(5);
      if (down.has(m.id)) throw coded('client_offline', '机器 ' + m.name + ' 离线');
      if (method === state.broken) throw Error('磁盘已满');
      const kept = stores[m.id];
      if (method === 'compareSkills')
        return { stale: params.skills.filter((x: Sent) => kept[x.name] !== x.digest).map((x: Sent) => x.name) };
      if (method === 'stockSkill') {
        kept[params.skill.name] = params.skill.digest;
        return '/kept/' + params.skill.name;
      }
      if (method === 'pruneSkills') {
        const removed = Object.keys(kept).filter((n) => !params.names.includes(n));
        for (const n of removed) delete kept[n];
        return { removed };
      }
      if (method === 'placeSkills' && params.cwd === '~/') {
        homes[m.id][params.dir] = params.skills.map((s: Sent) => s.name);
        return state.theirs[params.dir] ?? [];
      }
      return [];
    } finally {
      running[m.id]--;
    }
  });
  const f = skillsFixture(call);
  // The machines are in the state once join says so, since a change of the platform pushes to those that are.
  const join = () =>
    f.store.data.machines.push(
      { id: 'm1', name: 'machine-a', enabled: true },
      { id: 'm2', name: 'machine-b', enabled: true },
      { id: 'm3', name: 'cpu3', enabled: false },
    );
  const logs = () =>
    f.store.data.logs
      .filter((l) => l.kind === 'skill' && l.message.includes('skill 副本'))
      .map((l) => (l.level === 'error' ? 'error: ' : '') + l.message);
  const methods = (id: string) =>
    calls
      .filter((c) => c[0] === id)
      .map(
        (c) => c[1] + (c[1] === 'stockSkill' ? ' ' + c[2].skill.name : c[1] === 'placeSkills' ? ' ' + c[2].dir : ''),
      );
  // Waits until no alignment or placement is queued or running on any machine. A change of the platform starts the alignments of the
  // machines and does not wait for them (see Skills.push), and how long they take depends on how busy the machine that runs the tests is, so
  // a test waits for them to finish rather than for a fixed time.
  const settled = () => until(() => !f.skills.queues.size, 'the alignments of the machines are done');
  return { ...f, stores, homes, calls, down, state, logs, methods, join, settled, most: () => most };
}
// The placements of an alignment as the sync fixture names them: one into each global skill directory of the machine, in this order.
const globalPlacements = [
  'placeSkills .claude/skills',
  'placeSkills .agents/skills',
  'placeSkills .gemini/config/skills',
  'placeSkills .codex/skills',
];
// The global skill directories of a machine as the sync fixture holds them, when each has the skills loaded by default, names.
const globalDirs = (...names: string[]) => ({
  '.claude/skills': names,
  '.agents/skills': names,
  '.gemini/config/skills': names,
  '.codex/skills': [],
});
test("skill placements run one after another on a machine and at once on different machines; each asks the client of its machine to place the skills of the topic's project that are not loaded by default, as they are when it runs, sent with their files and digests, and resolves or rejects with what the client answers", async () => {
  const calls: [string, string, Sent][] = [],
    running: Record<string, number> = {};
  let most = 0,
    both = false;
  const fake = fakeCall(async (m, method, params) => {
    calls.push([m.id, method, params]);
    running[m.id] = (running[m.id] || 0) + 1;
    most = Math.max(most, running[m.id]);
    both ||= Object.values(running).filter(Boolean).length > 1;
    await later(20);
    running[m.id]--;
    if (params.cwd === '/broken') throw Error("ENOTDIR: not a directory, mkdir '/broken/.agents/skills'");
    return ['/w/.claude/skills/beta'];
  });
  const f = skillsFixture(fake);
  try {
    skillSource(f.skills);
    f.skills.put('gamma', encoded({ 'SKILL.md': skillText('gamma', 'g') }));
    const place = (...args: Parameters<Skills['place']>) => f.skills.place(...args),
      one = { id: 'm1' } as Machine,
      two = { id: 'm2' } as Machine;
    const results = await Promise.allSettled([
      place(one, '~/w', 'claude', ['gamma']),
      place(one, '/broken', 'codex', ['gamma']),
      place(one, '~/w', 'agy', ['gamma']),
      place(two, '/w', 'claude', ['gamma']),
    ]);
    assert.deepEqual([most, both], [1, true]);
    assert.deepEqual(
      results.map((r) => (r.status === 'fulfilled' ? r.value : r.reason.message)),
      [
        ['/w/.claude/skills/beta'],
        "ENOTDIR: not a directory, mkdir '/broken/.agents/skills'",
        ['/w/.claude/skills/beta'],
        ['/w/.claude/skills/beta'],
      ],
    );
    const on = (id: string) => calls.filter((c) => c[0] === id).map((c) => c[2]),
      [first, second, third] = on('m1');
    assert.ok(calls.every((c) => c[1] === 'placeSkills'));
    const sent = (...names: string[]) =>
      names.map((name) => {
        const { digest, files } = f.skills.read(name);
        return { name, digest, files };
      });
    assert.deepEqual(first, {
      store: '~/.local/share/herdr-bridge/skills',
      skills: sent('gamma'),
      dir: '.claude/skills',
      as: 'link',
      cwd: '~/w',
    });
    assert.deepEqual([second.dir, second.as, second.cwd], ['.agents/skills', 'link', '/broken']);
    assert.deepEqual([third.dir, third.as], ['.agents/skills', 'copy']);
    // A skill of the project that is loaded by default is not placed: every session of the machine has it from the global skill directories.
    // Which skills those are, and their content, are those of when the placement runs.
    f.skills.flag('beta', false);
    f.skills.put('alpha', encoded({ 'SKILL.md': skillText('alpha', 'changed') }));
    await place(two, '/w', 'claude', ['alpha', 'beta']);
    assert.deepEqual(on('m2')[1].skills, sent('beta'));
    f.skills.flag('alpha', false);
    await place(two, '/w', 'claude', ['alpha', 'beta']);
    assert.deepEqual(on('m2')[2].skills, sent('alpha', 'beta'));
    // A name that is no skill any more is left out, and a topic without skills of its project still asks, so that those placed before go.
    f.skills.put('delta', encoded({ 'SKILL.md': skillText('delta', 'd') }));
    await place(two, '/w', 'claude', ['delta', 'ghost']);
    assert.deepEqual(on('m2')[3].skills, sent('delta'));
    await place(two, '/w', 'claude');
    assert.deepEqual(on('m2')[4].skills, []);
  } finally {
    f.close();
  }
});
test('an agent reads skills through the client of its machine: the index, a search, and a skill with the text of its SKILL.md, whose other files the client of the machine puts into its store first, after the placements queued there; nothing else, and nothing on a machine that Bridge does not use', async () => {
  const calls: [string, string, Sent][] = [],
    fake = fakeCall(async (m, method, params) => {
      calls.push([m.id, method, params]);
      await later(10);
      return '/home/u/.local/share/herdr-bridge/skills/' + (params.skill?.name ?? '');
    });
  const f = skillsFixture(fake),
    m = { id: 'm', name: 'machine-b', enabled: true } as Machine;
  // The reads as norn skill makes them, through the registry of the commands, which needs no agent for them.
  const commands = new Commands({
    sessions: {
      caller: () => {
        throw Error('unexpected caller');
      },
    },
  });
  f.skills.register(commands);
  const read = (machine: Machine, op: string, body: unknown) => commands.run(machine, 'skills', op, body);
  try {
    skillSource(f.skills);
    f.skills.put('gamma', encoded({ 'SKILL.md': skillText('gamma', 'g', '读我\n') }));
    assert.deepEqual(await read(m, 'list', {}), { skills: f.skills.list() });
    assert.deepEqual(await read(m, 'search', { query: 'GAMMA' }), { skills: [f.skills.entry('gamma')] });
    assert.deepEqual(await read(m, 'read', { name: 'gamma' }), {
      name: 'gamma',
      description: 'g',
      preload: false,
      text: skillText('gamma', 'g', '读我\n'),
      files: [],
    });
    assert.deepEqual(calls, []);
    // A skill with other files waits for the placement queued before on the machine, which shares the store.
    const placed = f.skills.place(m, '~/w', 'claude'),
      alpha = await read(m, 'read', { name: 'alpha' });
    await placed;
    assert.deepEqual(alpha, {
      name: 'alpha',
      description: 'a',
      preload: true,
      text: skillText('alpha', 'a', 'secret-marker \' " $(id) `id`\n'),
      files: ['ref/notes.md'],
      path: '/home/u/.local/share/herdr-bridge/skills/alpha',
    });
    const { digest, files } = f.skills.read('alpha');
    assert.deepEqual(
      calls.map((c) => c[1]),
      ['placeSkills', 'stockSkill'],
    );
    assert.deepEqual(calls[1][2], {
      store: '~/.local/share/herdr-bridge/skills',
      skill: { name: 'alpha', digest, files },
    });
    // Writes and anything else are refused, as are a body that is no object, a skill that does not exist and a machine that Bridge does not use.
    for (const op of ['import', 'save', 'put', 'preload', 'flag', 'remove', 'write', 'export', 'constructor'])
      await assert.rejects(
        read(m, op, { name: 'alpha', files: {} }),
        new RegExp('^Error: 未知的操作：' + op + '$'),
        op,
      );
    for (const body of [null, [], 'x'])
      await assert.rejects(read(m, 'list', body), /^Error: 请求内容无效$/, JSON.stringify(body));
    await assert.rejects(read(m, 'read', { name: 'none' }), /^Error: skill 不存在：none$/);
    await assert.rejects(read(m, 'search', {}), /^Error: 缺少要搜索的词$/);
    await assert.rejects(read({ ...m, enabled: false }, 'list', {}), /^Error: Bridge 已断开机器 machine-b 的桥接$/);
    assert.equal(calls.length, 2);
    assert.deepEqual(
      f.store.data.skills.map((x) => x.name),
      ['alpha', 'beta', 'gamma'],
    );
  } finally {
    f.close();
  }
});
test('a machine is brought in line with the platform by its digests: the client says which skills it lacks or has in another version, only those are sent, one at a time, and the skills of the platform that are gone are taken away; the log says how many, and nothing when nothing changed', async () => {
  const f = syncFixture();
  try {
    skillSource(f.skills);
    f.join();
    const [m1] = f.store.data.machines,
      digests = f.skills.list().map(({ name, digest }) => ({ name, digest }));
    f.stores.m1.old = 'x';
    await f.skills.align(m1);
    assert.deepEqual(f.methods('m1'), [
      'compareSkills',
      'stockSkill alpha',
      'stockSkill beta',
      'pruneSkills',
      ...globalPlacements,
    ]);
    assert.deepEqual(f.calls[0][2], { store: '~/.local/share/herdr-bridge/skills', skills: digests });
    assert.deepEqual(f.calls[3][2].names, ['alpha', 'beta']);
    const { digest, files } = f.skills.read('alpha');
    assert.deepEqual(f.calls[1][2], {
      store: '~/.local/share/herdr-bridge/skills',
      skill: { name: 'alpha', digest, files },
    });
    assert.ok(f.calls.every((c) => c[3] === 120000));
    assert.deepEqual(f.stores.m1, Object.fromEntries(digests.map((d) => [d.name, d.digest])));
    assert.deepEqual(f.logs().slice(-1), ['machine-a：skill 副本已和平台一致，更新 2 个，删除 1 个']);
    // Aligned already: the lists and the placements go, and nothing is logged.
    f.calls.length = 0;
    await f.skills.align(m1);
    assert.deepEqual(f.methods('m1'), ['compareSkills', 'pruneSkills', ...globalPlacements]);
    assert.equal(f.logs().length, 1);
    // One skill in another version: that skill only; a skill that went from the platform meanwhile is not sent.
    f.stores.m1.beta = 'other';
    f.calls.length = 0;
    await f.skills.align(m1);
    assert.deepEqual(f.methods('m1'), ['compareSkills', 'stockSkill beta', 'pruneSkills', ...globalPlacements]);
    assert.deepEqual(f.logs().slice(1), ['machine-a：skill 副本已和平台一致，更新 1 个，删除 0 个']);
  } finally {
    f.close();
  }
});
test("an alignment puts the skills loaded by default, as they are when it runs and sent with their files, into the global skill directories under the home of the machine, which every agent session there reads however it started: links for Claude and Codex, copies for Antigravity, and none in ~/.codex/skills, which Codex reads as well; same-name skills there that are not Bridge's are logged", async () => {
  const f = syncFixture();
  try {
    skillSource(f.skills);
    f.skills.put('gamma', encoded({ 'SKILL.md': skillText('gamma', 'g') }));
    f.join();
    const [m1] = f.store.data.machines;
    const store = '~/.local/share/herdr-bridge/skills',
      sent = (...names: string[]) =>
        names.map((name) => {
          const { digest, files } = f.skills.read(name);
          return { name, digest, files };
        });
    const placed = () => f.calls.filter((c) => c[0] === 'm1' && c[1] === 'placeSkills').map((c) => c[2]);
    await f.skills.align(m1);
    assert.deepEqual(placed(), [
      { store, skills: sent('alpha', 'beta'), dir: '.claude/skills', as: 'link', cwd: '~/' },
      { store, skills: sent('alpha', 'beta'), dir: '.agents/skills', as: 'link', cwd: '~/' },
      { store, skills: sent('alpha', 'beta'), dir: '.gemini/config/skills', as: 'copy', cwd: '~/' },
      { store, skills: [], dir: '.codex/skills', as: 'link', cwd: '~/' },
    ]);
    assert.deepEqual(Object.keys(placed()[0].skills[0].files), ['SKILL.md', 'ref/notes.md']);
    // A skill that the client found under a name of the default set and that is not Bridge's stays, and the log says so.
    f.state.theirs = { '.claude/skills': ['/home/u/.claude/skills/beta'] };
    f.calls.length = 0;
    await f.skills.align(m1);
    assert.deepEqual(
      f.store.data.logs
        .filter((l) => l.kind === 'skill')
        .slice(-1)
        .map((l) => [l.message, l.level]),
      [['machine-a：/home/u/.claude/skills/beta 已存在同名 skill，不是 Bridge 写入的，未改动', 'info']],
    );
    // Placements wait for the alignment of the store before them in the queue of the machine, and take the platform as it is then.
    f.state.theirs = {};
    f.calls.length = 0;
    f.skills.put('alpha', encoded({ 'SKILL.md': skillText('alpha', 'changed') }));
    f.skills.flag('gamma', true);
    await f.settled();
    assert.deepEqual(
      placed()
        .slice(-4)
        .map((p) => p.skills),
      [sent('alpha', 'beta', 'gamma'), sent('alpha', 'beta', 'gamma'), sent('alpha', 'beta', 'gamma'), []],
    );
    assert.deepEqual(
      f.methods('m1').filter((m) => m.startsWith('stockSkill')),
      ['stockSkill alpha'],
    );
  } finally {
    f.close();
  }
});
test('a change of the platform goes to every machine that is online and in use: a new or changed skill alone, a removed one by taking it away, the default-load flag by the placements alone; a machine that is offline gets it all when it is aligned', async () => {
  const f = syncFixture();
  try {
    f.join();
    const [, m2] = f.store.data.machines,
      sent = () =>
        Object.fromEntries(
          ['m1', 'm2', 'm3'].map((id) => [
            id,
            f.methods(id).filter((m) => m !== 'compareSkills' && m !== 'pruneSkills' && !m.startsWith('placeSkills')),
          ]),
        );
    f.skills.put('alpha', encoded({ 'SKILL.md': skillText('alpha', 'a') }));
    await f.settled();
    assert.deepEqual(sent(), { m1: ['stockSkill alpha'], m2: ['stockSkill alpha'], m3: [] });
    assert.deepEqual(f.logs(), [
      'machine-a：skill 副本已和平台一致，更新 1 个，删除 0 个',
      'machine-b：skill 副本已和平台一致，更新 1 个，删除 0 个',
    ]);
    f.calls.length = 0;
    f.skills.save('alpha', skillText('alpha', '改过'));
    await f.settled();
    assert.deepEqual(sent(), { m1: ['stockSkill alpha'], m2: ['stockSkill alpha'], m3: [] });
    f.calls.length = 0;
    f.skills.flag('alpha', true);
    await f.settled();
    for (const id of ['m1', 'm2'])
      assert.deepEqual(f.methods(id), ['compareSkills', 'pruneSkills', ...globalPlacements], id);
    assert.deepEqual(f.methods('m3'), []);
    assert.deepEqual(f.homes, { m1: globalDirs('alpha'), m2: globalDirs('alpha'), m3: {} });
    // Offline machines are skipped without a word, and aligned when their client is in again.
    f.down.add('m2');
    f.skills.put('beta', encoded({ 'SKILL.md': skillText('beta', 'b') }));
    f.skills.flag('beta', true);
    await f.settled();
    assert.deepEqual(f.stores, {
      m1: { alpha: f.skills.entry('alpha').digest, beta: f.skills.entry('beta').digest },
      m2: { alpha: f.stores.m2.alpha },
      m3: {},
    });
    assert.ok(f.logs().every((l) => !l.startsWith('error')));
    assert.deepEqual(f.homes.m2, globalDirs('alpha'));
    f.down.delete('m2');
    await f.skills.align(m2);
    assert.deepEqual(f.stores.m2, f.stores.m1);
    assert.deepEqual(f.homes.m2, globalDirs('alpha', 'beta'));
    f.skills.flag('beta', false);
    await f.settled();
    assert.deepEqual(f.homes, { m1: globalDirs('alpha'), m2: globalDirs('alpha'), m3: {} });
    // A skill loaded by default that is removed goes from the store and the global skill directories.
    f.calls.length = 0;
    f.skills.remove('alpha');
    await f.settled();
    assert.deepEqual(f.stores, {
      m1: { beta: f.skills.entry('beta').digest },
      m2: { beta: f.skills.entry('beta').digest },
      m3: {},
    });
    assert.deepEqual(f.homes, { m1: globalDirs(), m2: globalDirs(), m3: {} });
    assert.deepEqual(f.logs().slice(-2), [
      'machine-a：skill 副本已和平台一致，更新 0 个，删除 1 个',
      'machine-b：skill 副本已和平台一致，更新 0 个，删除 1 个',
    ]);
    // A machine that Bridge does not use is left out also when it joins.
    f.calls.length = 0;
    await f.skills.align(f.store.data.machines[2]);
    assert.deepEqual(f.calls, []);
  } finally {
    f.close();
  }
});
test('a push or an alignment that fails is only logged as an error with its reason, never thrown at the change that caused it, and the next one carries on; syncs and placements on one machine never run at once', async () => {
  const f = syncFixture();
  try {
    f.join();
    const [m1] = f.store.data.machines;
    f.state.broken = 'stockSkill';
    const entry = f.skills.put('alpha', encoded({ 'SKILL.md': skillText('alpha', 'a') }));
    assert.equal(entry.name, 'alpha');
    await until(() => f.logs().filter((l) => l.startsWith('error')).length >= 2, 'both pushes failed');
    assert.deepEqual(
      f.logs().filter((l) => l.startsWith('error')),
      ['error: machine-a：未能更新 skill 副本，磁盘已满', 'error: machine-b：未能更新 skill 副本，磁盘已满'],
    );
    assert.equal(f.store.data.logs.find((l) => l.level === 'error')!.kind, 'skill');
    f.state.broken = '';
    await f.skills.align(m1);
    assert.deepEqual(f.stores.m1, { alpha: entry.digest });
    // Syncs and placements share the queue of the machine.
    skillSource(f.skills);
    await Promise.all([
      f.skills.align(m1),
      f.skills.place(m1, '~/w', 'claude'),
      f.skills.align(m1),
      f.skills.place(m1, '~/w', 'agy'),
    ]);
    await later(60);
    assert.equal(f.most(), 1);
  } finally {
    f.close();
  }
});
