import test from 'node:test';
import path from 'node:path';
import { main as runSkill, parse as parseSkill, usage as skillUsage } from './skill-command.ts';
import { assert, fakeClient, freePort, type Thrown } from '../testing/fixtures.ts';
// Runs bridge-skill with args in env (the socket that of client) and resolves to {code, out, err}.
async function skill(client: { socket: string }, args: string[], { env = {} }: { env?: NodeJS.ProcessEnv } = {}) {
  let out = '',
    err = '';
  const code = await runSkill(args, {
    env: { BRIDGE_CLIENT_SOCKET: client.socket, ...env },
    stdout: {
      write: (s) => {
        out += s;
      },
    },
    stderr: {
      write: (s) => {
        err += s;
      },
    },
  });
  return { code, out, err };
}
test('bridge-skill reads its operation and the arguments that each takes, the words of a search, and --json for the reads; anything else is a usage error', () => {
  assert.deepEqual(parseSkill(['list', '--json']), { op: 'list', args: [], json: true });
  assert.deepEqual(parseSkill(['search', '部署', 'CI']), { op: 'search', args: ['部署', 'CI'], json: false });
  assert.deepEqual(parseSkill(['read', 'alpha']), { op: 'read', args: ['alpha'], json: false });
  assert.deepEqual(parseSkill(['import', './alpha']), { op: 'import', args: ['./alpha'], json: false });
  assert.deepEqual(parseSkill(['export', 'alpha']), { op: 'export', args: ['alpha'], json: false });
  assert.deepEqual(parseSkill(['export', 'alpha', '/tmp/x']), { op: 'export', args: ['alpha', '/tmp/x'], json: false });
  assert.deepEqual(parseSkill(['preload', 'alpha', 'off']), { op: 'preload', args: ['alpha', 'off'], json: false });
  assert.deepEqual(parseSkill(['remove', 'alpha']), { op: 'remove', args: ['alpha'], json: false });
  assert.deepEqual(parseSkill(['-h']), { args: [], json: false, help: true });
  for (const [args, error] of [
    [[], /^缺少操作$/],
    [['make'], /^未知的操作：make$/],
    [['list', 'x'], /^多余的参数：x$/],
    [['search'], /^缺少要搜索的词$/],
    [['read'], /^缺少 skill 的名称$/],
    [['read', 'a', 'b'], /^多余的参数：b$/],
    [['import'], /^缺少 skill 的目录$/],
    [['export', 'a', 'b', 'c'], /^多余的参数：c$/],
    [['preload', 'a'], /^preload 要写 on 或 off$/],
    [['preload', 'a', 'yes'], /^preload 要写 on 或 off$/],
    [['remove'], /^缺少 skill 的名称$/],
    [['remove', 'a', '--json'], /^--json 只用于 list、search 和 read$/],
    [['list', '--all'], /^未知的参数：--all$/],
  ] satisfies [string[], RegExp][])
    assert.throws(
      () => parseSkill(args),
      (e: Thrown) => e.usage === true && error.test(e.message),
      args.join(' '),
    );
});
test('bridge-skill lists, searches and reads skills through the Bridge client of its machine and prints them for the agent to read, or the answer itself with --json; a skill with other files comes with the directory of this machine that holds them', async () => {
  const index = [
    { name: 'bridge-schedule', description: '定时任务\n第二行', preload: true, digest: 'a'.repeat(64) },
    { name: 'deploy-notes', description: '部署前后要检查的事项。', preload: false, digest: 'b'.repeat(64) },
  ];
  const text = '---\nname: deploy-notes\ndescription: 部署前后要检查的事项。\n---\n先看 CI。\n',
    kept = '/home/u/.local/share/herdr-bridge/skills/deploy-notes';
  const answers: Record<string, unknown> = {
    list: { skills: index },
    search: { skills: [index[1]] },
    read: {
      name: 'deploy-notes',
      description: '部署前后要检查的事项。',
      preload: false,
      text,
      files: ['references/a.md', 'scripts/check.sh'],
      path: kept,
    },
  };
  const client = await fakeClient((op) => [200, answers[op]]);
  try {
    assert.deepEqual(await skill(client, ['list']), {
      code: 0,
      out: '平台上有 2 个 skill：\nbridge-schedule · 默认加载\n  定时任务 第二行\ndeploy-notes · 按需读取\n  部署前后要检查的事项。\n',
      err: '',
    });
    assert.deepEqual(await skill(client, ['search', '部署', 'CI']), {
      code: 0,
      out: '匹配「部署 CI」的 skill 有 1 个：\ndeploy-notes · 按需读取\n  部署前后要检查的事项。\n',
      err: '',
    });
    assert.deepEqual(await skill(client, ['read', 'deploy-notes']), {
      code: 0,
      out: `deploy-notes 带有其他文件，在这台机器的 ${kept} 里：\n  references/a.md\n  scripts/check.sh\nSKILL.md 里提到的相对路径都相对这个目录。\n\n${text}`,
      err: '',
    });
    for (const [op, ...args] of [['list'], ['search', 'x'], ['read', 'x']])
      assert.deepEqual(
        await skill(client, [op, ...args, '--json']),
        { code: 0, out: JSON.stringify(answers[op], null, 2) + '\n', err: '' },
        op,
      );
    assert.deepEqual(client.requests.slice(0, 3), [
      ['POST', '/skills/list', 'application/json', {}],
      ['POST', '/skills/search', 'application/json', { query: '部署 CI' }],
      ['POST', '/skills/read', 'application/json', { name: 'deploy-notes' }],
    ]);
  } finally {
    await client.close();
  }
  // No skill at all, none that matches, and a skill of SKILL.md alone, which is all there is to read.
  const empty = await fakeClient((op) => [
    200,
    op === 'read'
      ? { name: 'a', description: 'd', preload: false, text: '---\nname: a\n---', files: [] }
      : { skills: [] },
  ]);
  try {
    assert.deepEqual(await skill(empty, ['list']), { code: 0, out: '平台上还没有 skill。\n', err: '' });
    assert.deepEqual(await skill(empty, ['search', 'x']), { code: 0, out: '没有匹配「x」的 skill。\n', err: '' });
    assert.deepEqual(await skill(empty, ['read', 'a']), { code: 0, out: '---\nname: a\n---\n', err: '' });
  } finally {
    await empty.close();
  }
});
test('bridge-skill prints what was refused and exits 1, a usage error with the usage and exits 2, names the Bridge client of its machine when it cannot reach it, and does not manage skills without the address and the access key of the console', async () => {
  const client = await fakeClient(() => [400, { error: 'skill 不存在：x' }]);
  try {
    assert.deepEqual(await skill(client, ['read', 'x']), { code: 1, out: '', err: 'bridge-skill: skill 不存在：x\n' });
    for (const args of [[], ['make'], ['read']]) {
      const r = await skill(client, args);
      assert.equal(r.code, 2, args.join(' '));
      assert.match(r.err, /用法：\n  bridge-skill list/);
    }
    const help = await skill(client, ['--help']);
    assert.equal(help.code, 0);
    assert.equal(help.out, skillUsage);
    const gone = { socket: path.join(client.dir, 'none.sock') };
    assert.deepEqual(await skill(gone, ['list']), {
      code: 1,
      out: '',
      err: `bridge-skill: 连不上本机的 Bridge 客户端（${gone.socket}）：客户端没有运行，或者没有打开这个 socket\n`,
    });
    const needed =
      'bridge-skill: 管理 skill 要设置 BRIDGE_URL（管理台的地址，例如 http://<控制面>:8080）和 BRIDGE_ACCESS_KEY（管理台的访问密钥）\n';
    for (const [args, env] of [
      [['import', '.'], {}],
      [['export', 'x'], { BRIDGE_URL: 'http://127.0.0.1:9' }],
      [['preload', 'x', 'on'], { BRIDGE_ACCESS_KEY: 'k' }],
      [['remove', 'x'], {}],
    ] satisfies [string[], NodeJS.ProcessEnv][])
      assert.deepEqual(await skill(client, args, { env }), { code: 1, out: '', err: needed }, args.join(' '));
    const closed = `http://127.0.0.1:${await freePort()}`;
    assert.deepEqual(await skill(client, ['remove', 'x'], { env: { BRIDGE_URL: closed, BRIDGE_ACCESS_KEY: 'k' } }), {
      code: 1,
      out: '',
      err: `bridge-skill: 连不上控制面 ${closed}：ECONNREFUSED\n`,
    });
    assert.deepEqual(
      client.requests.map((r) => r[1]),
      ['/skills/read'],
    );
  } finally {
    await client.close();
  }
});
test('bridge-skill --help is complete on its own, since the entry skill that tells agents about the platform leaves the details to it: every operation with what it does and what it takes, where the files of a skill go, what the management commands need, the exit codes and what to do on each error that the agent has to handle', async () => {
  const { code, out, err } = await skill({ socket: '/nonexistent' }, ['--help']);
  assert.deepEqual([code, err], [0, '']);
  assert.equal(out, skillUsage);
  for (const op of ['list', 'search', 'read', 'import', 'export', 'preload', 'remove']) {
    assert.ok(out.includes('  bridge-skill ' + op), op);
    assert.match(out, new RegExp(`^  ${op} +\\S`, 'm'), op);
  }
  for (const fact of [
    '--json',
    '-h, --help',
    'BRIDGE_URL',
    'BRIDGE_ACCESS_KEY',
    'access-key',
    '默认加载',
    '按需读取',
    '~/.local/share/herdr-bridge/skills/<名称>',
    '相对路径',
    'frontmatter',
    '软链接',
    '退出码',
    '连不上本机的 Bridge 客户端',
    '本机的 Bridge 客户端没有连上控制面',
    '没有权限连接本机的 Bridge 客户端',
    'skill 不存在',
    '~/.claude/skills',
    '~/.agents/skills',
    '~/.gemini/config/skills',
  ])
    assert.ok(out.includes(fact), fact);
  // The two kinds of skill are 默认加载, in the global skill directories of every machine and so in every agent session, and 按需读取; the
  // skills of projects are the console's business, and no skill of either kind is placed in the working directory of a topic.
  assert.doesNotMatch(out, /项目|工作目录|everywhere/);
});
