import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { skillLimit } from './skills.ts';
import { protocol } from '../machines/link.ts';
import type { Skill } from './contracts.ts';
import type { Log } from '../store/core.ts';
import {
  assert,
  bridgeClient,
  bridgeDir,
  bridgeServer,
  clientEnv,
  type ClientProcess,
  configFile,
  encoded,
  freePort,
  type Json,
  later,
  skillText,
  spawned,
  tree,
  until,
  removeDir,
} from '../testing/fixtures.ts';
test('norn skill with a real Bridge and the real client of a machine: the access key imports a skill directory, sets it to load by default, exports it as it was imported and removes it; agents on the machine list, search and read it through the client, which puts its other files into the store of the machine; the socket of the client takes no write whatever it sends, and the management commands need the right key', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-skill-cli-'))),
    state = path.join(dir, 'state'),
    home = path.join(dir, 'home'),
    socket = path.join(dir, 'client.sock'),
    port = await freePort(),
    origin = `http://127.0.0.1:${port}`;
  fs.mkdirSync(home);
  const server = await bridgeServer(state, port, { BRIDGE_URL: '' });
  let client: ClientProcess | undefined;
  try {
    const key = fs.readFileSync(path.join(state, 'access-key'), 'utf8').trim(),
      admin = { BRIDGE_URL: origin + '/', BRIDGE_ACCESS_KEY: key };
    const api = async (p: string, body?: object): Promise<Json> =>
      (
        await fetch(`${origin}/api/${p}`, {
          method: body ? 'POST' : 'GET',
          headers: { authorization: 'Bearer ' + key },
          body: body && JSON.stringify(body),
        })
      ).json();
    const { id } = await api('machines/save', { name: 'machine-b', enabled: true }),
      { config } = await api('machines/token', { id });
    // A link into the store that Bridge made in ~/.codex/skills goes when the client joins, since Codex reads ~/.agents/skills too.
    const codex = path.join(home, '.codex/skills/stale');
    fs.mkdirSync(path.dirname(codex), { recursive: true });
    fs.symlinkSync(path.join(home, '.local/share/herdr-bridge/skills/stale'), codex);
    client = bridgeClient(configFile(dir, 'client.json', config), { HOME: home, BRIDGE_CLIENT_SOCKET: socket });
    await until(
      async () => fs.existsSync(socket) && (await api('state')).machines[0].client.state === 'online',
      'the client is online',
    );
    await until(
      () => !fs.existsSync(path.dirname(codex)) || !fs.readdirSync(path.dirname(codex)).length,
      'the link in ~/.codex/skills is gone',
    );
    const cli = (env: Record<string, string>, ...args: string[]) =>
      spawned(
        process.execPath,
        [path.join(bridgeDir, 'bin', 'norn.ts'), 'skill', ...args],
        clientEnv({ BRIDGE_CLIENT_SOCKET: socket, ...env }),
      );
    // A skill directory with a file in a subdirectory.
    const src = path.join(dir, 'src', 'deploy-notes'),
      text = skillText('deploy-notes', '部署前后要检查的事项。', '先运行 scripts/check.sh。\n');
    fs.mkdirSync(path.join(src, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(src, 'SKILL.md'), text);
    fs.writeFileSync(path.join(src, 'scripts', 'check.sh'), 'echo ok\n');
    assert.deepEqual(await cli(admin, 'import', src), { status: 0, stdout: '已导入 deploy-notes\n', stderr: '' });
    assert.deepEqual(await cli(admin, 'preload', 'deploy-notes', 'on'), {
      status: 0,
      stdout: '已把 skill deploy-notes 设为默认加载，每台机器上之后启动的 Agent 会话都会加载它。\n',
      stderr: '',
    });
    // Every agent session of the machine has it from the global skill directories, as a link to the store or, for Antigravity, a copy.
    const global = (p: string) => path.join(home, p, 'deploy-notes'),
      store = path.join(home, '.local/share/herdr-bridge/skills/deploy-notes');
    await until(
      () => fs.existsSync(path.join(global('.gemini/config/skills'), 'SKILL.md')),
      'the copy for Antigravity is there',
    );
    for (const p of ['.claude/skills', '.agents/skills']) assert.equal(fs.readlinkSync(global(p)), store, p);
    assert.equal(
      fs.readFileSync(path.join(global('.gemini/config/skills'), 'scripts', 'check.sh'), 'utf8'),
      'echo ok\n',
    );
    // An agent of the machine reads it through the client, without the key.
    const listed = 'deploy-notes · 默认加载\n  部署前后要检查的事项。\n';
    assert.deepEqual(await cli({}, 'list'), { status: 0, stdout: '平台上有 1 个 skill：\n' + listed, stderr: '' });
    assert.deepEqual(await cli({}, 'search', 'CHECK.SH'), {
      status: 0,
      stdout: '匹配「CHECK.SH」的 skill 有 1 个：\n' + listed,
      stderr: '',
    });
    const kept = path.join(home, '.local/share/herdr-bridge/skills/deploy-notes');
    assert.deepEqual(await cli({}, 'read', 'deploy-notes'), {
      status: 0,
      stdout: `deploy-notes 带有其他文件，在这台机器的 ${kept} 里：\n  scripts/check.sh\nSKILL.md 里提到的相对路径都相对这个目录。\n\n${text}`,
      stderr: '',
    });
    assert.equal(fs.readFileSync(path.join(kept, 'scripts', 'check.sh'), 'utf8'), 'echo ok\n');
    // The socket of the client takes reads only: the control plane answers no write that comes that way, whatever it carries.
    const raw = (p: string, body: object) =>
      new Promise((resolve, reject) => {
        const req = http.request({ socketPath: socket, method: 'POST', path: p, agent: false }, (res) => {
          let b = '';
          res.on('data', (d) => {
            b += d;
          });
          res.on('end', () => resolve([res.statusCode, JSON.parse(b)]));
        });
        req.on('error', reject);
        req.end(JSON.stringify(body));
      });
    for (const op of ['import', 'save', 'preload', 'remove'])
      assert.deepEqual(
        await raw('/skills/' + op, { name: 'deploy-notes', files: {}, text: 'x', preload: false, key }),
        [400, { error: '未知的操作：' + op }],
        op,
      );
    assert.deepEqual(
      (await api('state')).skills.map((s: Skill) => [s.name, s.preload]),
      [['deploy-notes', true]],
    );
    // Export writes the skill as it was imported, into a directory of its name, and refuses a place that exists.
    const out = path.join(dir, 'out');
    fs.mkdirSync(out);
    assert.deepEqual(await cli(admin, 'export', 'deploy-notes', out), {
      status: 0,
      stdout: `已导出到 ${path.join(out, 'deploy-notes')}。\n`,
      stderr: '',
    });
    assert.deepEqual(tree(path.join(out, 'deploy-notes')), tree(src));
    assert.deepEqual(await cli(admin, 'export', 'deploy-notes', out), {
      status: 1,
      stdout: '',
      stderr: `norn skill: ${path.join(out, 'deploy-notes')} 已经存在\n`,
    });
    // A wrong key, a directory with a link, a path that is no directory, and a skill that the platform refuses.
    assert.deepEqual(await cli({ ...admin, BRIDGE_ACCESS_KEY: 'wrong' }, 'remove', 'deploy-notes'), {
      status: 1,
      stdout: '',
      stderr: 'norn skill: 请先登录\n',
    });
    fs.symlinkSync(path.join(src, 'SKILL.md'), path.join(src, 'scripts', 'link'));
    assert.deepEqual(await cli(admin, 'import', src), {
      status: 1,
      stdout: '',
      stderr: 'norn skill: 只能导入普通文件和目录：scripts/link\n',
    });
    fs.rmSync(path.join(src, 'scripts', 'link'));
    assert.deepEqual(await cli(admin, 'import', path.join(dir, 'none')), {
      status: 1,
      stdout: '',
      stderr: `norn skill: 不是目录：${path.join(dir, 'none')}\n`,
    });
    const bad = path.join(dir, 'src', 'Bad');
    fs.mkdirSync(bad);
    fs.writeFileSync(path.join(bad, 'SKILL.md'), skillText('Bad', 'x'));
    assert.match((await cli(admin, 'import', bad)).stderr, /^norn skill: skill 名称无效：Bad，/);
    assert.deepEqual(await cli(admin, 'preload', 'deploy-notes', 'off'), {
      status: 0,
      stdout: '已把 skill deploy-notes 设为按需读取，Agent 需要时用 norn skill 读取。\n',
      stderr: '',
    });
    await until(
      () => ['.claude/skills', '.agents/skills', '.gemini/config/skills'].every((p) => !fs.existsSync(global(p))),
      'the skill is gone from the global skill directories',
    );
    assert.deepEqual(await cli(admin, 'remove', 'deploy-notes'), {
      status: 0,
      stdout: '已删除 skill deploy-notes。\n',
      stderr: '',
    });
    assert.deepEqual(await cli({}, 'read', 'deploy-notes'), {
      status: 1,
      stdout: '',
      stderr: 'norn skill: skill 不存在：deploy-notes\n',
    });
  } finally {
    client?.kill();
    await server.stop();
    removeDir(dir);
  }
});
test('norn skill import leaves out the environments and caches of the machine it reads from, at any depth, and names those it left out; nothing is named when there were none', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-skill-skip-'))),
    state = path.join(dir, 'state'),
    port = await freePort(),
    origin = `http://127.0.0.1:${port}`;
  const server = await bridgeServer(state, port, { BRIDGE_URL: '' });
  try {
    const key = fs.readFileSync(path.join(state, 'access-key'), 'utf8').trim(),
      env = { BRIDGE_URL: origin, BRIDGE_ACCESS_KEY: key };
    const cli = (...args: string[]) =>
      spawned(process.execPath, [path.join(bridgeDir, 'bin', 'norn.ts'), 'skill', ...args], clientEnv(env));
    const files = async (name: string) =>
      Object.keys(
        (
          (await (
            await fetch(`${origin}/api/skills/read?name=${name}`, { headers: { authorization: 'Bearer ' + key } })
          ).json()) as Json
        ).files,
      );
    const src = path.join(dir, 'src', 'tool'),
      put = (p: string, text = 'x') => {
        fs.mkdirSync(path.dirname(path.join(src, p)), { recursive: true });
        fs.writeFileSync(path.join(src, p), text);
      };
    put('SKILL.md', skillText('tool', 't'));
    put('scripts/run.py');
    put('scripts/__pycache__/run.pyc');
    put('scripts/node_modules/b/index.js');
    put('node_modules/a/index.js');
    put('ref/.pytest_cache/v');
    put('.mypy_cache/m');
    put('.ruff_cache/r');
    put('.DS_Store');
    put('ref/._notes.md');
    put('.venv/lib/x.py');
    fs.symlinkSync('/usr/bin/env', path.join(src, '.venv', 'python'));
    // A file that only starts or ends like one of the names stays.
    put('ref/node_modules.md');
    put('ref/venv/y');
    put('ref/.DS_Store.txt');
    put('ref/_x');
    assert.deepEqual(await cli('import', src), {
      status: 0,
      stdout:
        '已导入 tool（略过本机的运行环境和缓存：.venv、node_modules、__pycache__、.pytest_cache、.mypy_cache、.ruff_cache、.DS_Store、._*）\n',
      stderr: '',
    });
    assert.deepEqual(await files('tool'), [
      'SKILL.md',
      'ref/.DS_Store.txt',
      'ref/_x',
      'ref/node_modules.md',
      'ref/venv/y',
      'scripts/run.py',
    ]);
    // Only the names that were left out this time are named, and a link outside them is still refused.
    const light = path.join(dir, 'src', 'light');
    fs.mkdirSync(path.join(light, '.venv'), { recursive: true });
    fs.writeFileSync(path.join(light, 'SKILL.md'), skillText('light', 'l'));
    fs.writeFileSync(path.join(light, '.venv', 'x'), '');
    assert.deepEqual(await cli('import', light), {
      status: 0,
      stdout: '已导入 light（略过本机的运行环境和缓存：.venv）\n',
      stderr: '',
    });
    const clean = path.join(dir, 'src', 'clean');
    fs.mkdirSync(clean);
    fs.writeFileSync(path.join(clean, 'SKILL.md'), skillText('clean', 'c'));
    assert.deepEqual(await cli('import', clean), { status: 0, stdout: '已导入 clean\n', stderr: '' });
    fs.symlinkSync('/usr/bin/env', path.join(clean, 'link'));
    assert.deepEqual(await cli('import', clean), {
      status: 1,
      stdout: '',
      stderr: 'norn skill: 只能导入普通文件和目录：link\n',
    });
    assert.match(
      (await cli('--help')).stdout,
      /目录里的 \.venv、node_modules 和缓存目录不会导入，依赖由使用的机器自己安装。/,
    );
  } finally {
    await server.stop();
    removeDir(dir);
  }
});
test('a skill of almost 32 MiB goes into the platform over HTTP and is read on the real client of a machine, whose store gets all of it; one byte over the limit is refused', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-skill-big-'))),
    state = path.join(dir, 'state'),
    home = path.join(dir, 'home'),
    socket = path.join(dir, 'client.sock'),
    port = await freePort(),
    origin = `http://127.0.0.1:${port}`;
  fs.mkdirSync(home);
  const server = await bridgeServer(state, port, { BRIDGE_URL: '' });
  let client: ClientProcess | undefined;
  try {
    const key = fs.readFileSync(path.join(state, 'access-key'), 'utf8').trim(),
      admin = { BRIDGE_URL: origin, BRIDGE_ACCESS_KEY: key };
    const api = async (p: string, body?: object): Promise<Json> =>
      (
        await fetch(`${origin}/api/${p}`, {
          method: body ? 'POST' : 'GET',
          headers: { authorization: 'Bearer ' + key },
          body: body && JSON.stringify(body),
        })
      ).json();
    const { id } = await api('machines/save', { name: 'machine-b', enabled: true }),
      { config } = await api('machines/token', { id });
    client = bridgeClient(configFile(dir, 'client.json', config), { HOME: home, BRIDGE_CLIENT_SOCKET: socket });
    await until(
      async () => fs.existsSync(socket) && (await api('state')).machines[0].client.state === 'online',
      'the client is online',
    );
    const cli = (env: Record<string, string>, ...args: string[]) =>
      spawned(
        process.execPath,
        [path.join(bridgeDir, 'bin', 'norn.ts'), 'skill', ...args],
        clientEnv({ BRIDGE_CLIENT_SOCKET: socket, ...env }),
      );
    // Two files that together are as big as a skill may be, with the SKILL.md.
    assert.equal(skillLimit, 32 * 1024 * 1024);
    const src = path.join(dir, 'src', 'big-docs'),
      text = skillText('big-docs', '很大的参考文档。'),
      data = Buffer.alloc(skillLimit - Buffer.byteLength(text), 7);
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(path.join(src, 'SKILL.md'), text);
    fs.writeFileSync(path.join(src, 'data.bin'), data);
    assert.deepEqual(await cli(admin, 'import', src), { status: 0, stdout: '已导入 big-docs\n', stderr: '' });
    const kept = path.join(home, '.local/share/herdr-bridge/skills/big-docs'),
      read = await cli({}, 'read', 'big-docs');
    assert.equal(read.status, 0, read.stderr);
    assert.ok(read.stdout.startsWith(`big-docs 带有其他文件，在这台机器的 ${kept} 里：\n  data.bin\n`));
    assert.ok(fs.readFileSync(path.join(kept, 'data.bin')).equals(data));
    fs.writeFileSync(path.join(src, 'data.bin'), Buffer.alloc(data.length + 1, 7));
    assert.deepEqual(await cli(admin, 'import', src), {
      status: 1,
      stdout: '',
      stderr: `norn skill: skill 的文件合计 ${skillLimit + 1} 字节，超过上限 ${skillLimit} 字节\n`,
    });
  } finally {
    client?.kill();
    await server.stop();
    removeDir(dir);
  }
});
test('with a real Bridge and the real client of a machine, its store of skills follows the platform: it is aligned when the client joins, a new, changed or removed skill reaches it at once and keeps what the machine built in it, and a client that was away gets what it missed when it is back', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-skill-sync-'))),
    state = path.join(dir, 'state'),
    home = path.join(dir, 'home'),
    socket = path.join(dir, 'client.sock'),
    port = await freePort(),
    origin = `http://127.0.0.1:${port}`;
  fs.mkdirSync(home);
  const kept = path.join(home, '.local/share/herdr-bridge/skills'),
    server = await bridgeServer(state, port, { BRIDGE_URL: '' });
  // The text of file p, or null while there is none: the client replaces the directory of a skill in the store as a whole (see stock in
  // machine.ts), so for a moment between the old version and the new the directory is not there.
  const textOf = (p: string) => {
    try {
      return fs.readFileSync(p, 'utf8');
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw e;
    }
  };
  let client: ClientProcess | undefined;
  try {
    assert.equal(protocol, 23);
    const key = fs.readFileSync(path.join(state, 'access-key'), 'utf8').trim(),
      api = async (p: string, body?: object): Promise<Json> =>
        (
          await fetch(`${origin}/api/${p}`, {
            method: body ? 'POST' : 'GET',
            headers: { authorization: 'Bearer ' + key },
            body: body && JSON.stringify(body),
          })
        ).json();
    const logs = async () =>
      ((await api('state')).logs as Log[]).filter((l) => l.kind === 'skill').map((l) => l.message);
    const { id } = await api('machines/save', { name: 'machine-b', enabled: true }),
      { config } = await api('machines/token', { id });
    const start = () => {
      client = bridgeClient(configFile(dir, 'client.json', config), { HOME: home, BRIDGE_CLIENT_SOCKET: socket });
    };
    // The platform has two skills before the client joins; the store has a leftover of Bridge's, one of someone else's and one skill that differs.
    await api('skills/import', {
      name: 'alpha',
      files: encoded({ 'SKILL.md': skillText('alpha', 'a'), 'ref/a.md': 'a\n' }),
    });
    await api('skills/import', { name: 'beta', files: encoded({ 'SKILL.md': skillText('beta', 'b') }) });
    for (const [n, text, marked] of [
      ['gone', 'x\n', 'd0'],
      ['mine', 'theirs\n', ''],
      ['beta', 'stale\n', 'd0'],
    ]) {
      fs.mkdirSync(path.join(kept, n), { recursive: true });
      fs.writeFileSync(path.join(kept, n, 'SKILL.md'), text);
      if (marked) fs.writeFileSync(path.join(kept, n, '.herdr-bridge-skill'), marked + '\n');
    }
    start();
    await until(
      async () => (await logs()).includes('machine-b：skill 副本已和平台一致，更新 2 个，删除 1 个'),
      'the store is aligned',
    );
    assert.deepEqual(fs.readdirSync(kept).sort(), ['alpha', 'beta', 'mine']);
    assert.equal(fs.readFileSync(path.join(kept, 'alpha', 'ref', 'a.md'), 'utf8'), 'a\n');
    assert.equal(fs.readFileSync(path.join(kept, 'beta', 'SKILL.md'), 'utf8'), skillText('beta', 'b'));
    assert.equal(fs.readFileSync(path.join(kept, 'mine', 'SKILL.md'), 'utf8'), 'theirs\n');
    // A change reaches the store at once, and the environment that the machine built in the skill stays.
    fs.mkdirSync(path.join(kept, 'alpha', '.venv'));
    fs.writeFileSync(path.join(kept, 'alpha', '.venv', 'pyvenv.cfg'), 'cfg');
    await api('skills/save', { name: 'alpha', text: skillText('alpha', '改过') });
    await until(
      () => textOf(path.join(kept, 'alpha', 'SKILL.md')) === skillText('alpha', '改过'),
      'the change arrives',
    );
    assert.equal(fs.readFileSync(path.join(kept, 'alpha', '.venv', 'pyvenv.cfg'), 'utf8'), 'cfg');
    await api('skills/import', { name: 'gamma', files: encoded({ 'SKILL.md': skillText('gamma', 'g') }) });
    await until(() => fs.existsSync(path.join(kept, 'gamma', 'SKILL.md')), 'the new skill arrives');
    await api('skills/remove', { name: 'beta' });
    await until(() => !fs.existsSync(path.join(kept, 'beta')), 'the removed skill goes');
    assert.ok(fs.existsSync(path.join(kept, 'mine')));
    // The alignment of the removal goes on after the store, with the global skill directories. The client goes away only once it is done:
    // an alignment that the client leaves half way is logged as failed (see Skills.align), which is not what this test is about.
    await until(
      async () => (await logs()).includes('machine-b：skill 副本已和平台一致，更新 0 个，删除 1 个'),
      'the alignment of the removal is done',
    );
    // A client that is away misses changes, and gets them when it joins again.
    client!.kill();
    await client!.exited;
    await until(async () => (await api('state')).machines[0].client.state === 'offline', 'the client is away');
    await api('skills/import', { name: 'delta', files: encoded({ 'SKILL.md': skillText('delta', 'd') }) });
    await api('skills/remove', { name: 'gamma' });
    await later(300);
    assert.ok(!fs.existsSync(path.join(kept, 'delta')));
    assert.ok(!(await logs()).some((l) => l.includes('未能更新')));
    start();
    await until(
      () => fs.existsSync(path.join(kept, 'delta', 'SKILL.md')) && !fs.existsSync(path.join(kept, 'gamma')),
      'the client catches up',
    );
    assert.deepEqual(fs.readdirSync(kept).sort(), ['alpha', 'delta', 'mine']);
  } finally {
    client?.kill();
    await server.stop();
    removeDir(dir);
  }
});
