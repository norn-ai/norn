import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { serve } from '../machines/client.ts';
import type { ControlApi, Peer } from '../machines/link.ts';
import { Store } from '../server/storage.ts';
import { KnowledgeStore } from './knowledge.ts';
import { AgentKnowledge } from './agent-knowledge.ts';
import { Commands } from '../capabilities/commands.ts';
import { saveProject } from '../capabilities/projects.ts';
import { main, usage } from './command.ts';
import type { App, Binding } from '../feishu/contracts.ts';
import type { Machine } from '../machines/contracts.ts';
import type { Topic } from '../topics/contracts.ts';

function capture() {
  let out = '';
  let err = '';
  return {
    stdout: { write: (s: string) => (out += s) },
    stderr: { write: (s: string) => (err += s) },
    out: () => out,
    err: () => err,
  };
}

// answered makes what the control plane says of an answer.
async function cliFixture({ answered = (answer: unknown) => answer } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'norn-kb-cli-'));
  const sock = path.join(dir, 'client.sock');
  const store = new Store(dir);
  const ks = new KnowledgeStore(path.join(dir, 'tasks.db'));

  const machine: Machine = { id: 'm1', name: 'worker-a', enabled: true };
  const app: App = {
    id: 'a1',
    name: '助手',
    appId: 'cli_a',
    appSecret: 'sec',
    domain: 'feishu',
    allowedUsers: ['ou_owner'],
    enabled: true,
    verifiedAt: 1,
  };
  const project = saveProject(store.capabilities, { name: '研发项目', repos: [], knowledgeBases: ['研发库'] }, [
    '研发库',
  ]);
  const binding: Binding = {
    id: 'b1',
    name: '研发群',
    appId: app.id,
    chatId: 'oc_1',
    chatType: 'group',
    requireMention: true,
    enabled: true,
    defaultProjectId: project.id,
  };
  const topic: Topic = {
    id: 't1',
    bindingId: binding.id,
    appId: app.id,
    chatId: binding.chatId,
    rootId: 'om_root',
    machineId: machine.id,
    session: 't1',
    title: '排查问题',
    state: 'open',
    error: '',
    messageIds: ['om_root'],
    reactions: [],
    cards: [],
    createdAt: 1000,
    projectId: project.id,
    opener: { id: 'ou_owner', name: '所有者', owner: true },
  };
  store.data.machines.push(machine);
  store.data.apps.push(app);
  store.data.bindings.push(binding);
  store.data.topics.push(topic);
  ks.saveBase({ name: '研发库', description: '研发团队事实和约定', shared: false });

  // The session of the topic holds the agent pane-1, made up here as the topics would find it; no session holds any other agent.
  const topicSession = { session: 't1', labels: { madeUp: 'topic' } };
  const handler = new AgentKnowledge(store.knowledge, ks, {
    topics: {
      placeOf: (caller) =>
        caller.labels === topicSession.labels
          ? {
              topic: topic.id,
              title: topic.title,
              project: project.id,
              chatId: binding.chatId,
              chatName: binding.name,
              messageTime: () => undefined,
            }
          : undefined,
    },
    runs: { runPlaceOf: () => undefined },
    asks: { placeOf: () => undefined },
  });
  const commands = new Commands({
    sessions: {
      caller: (machineId, ref) =>
        machineId === machine.id && ref === 'pane-1'
          ? topicSession
          : (() => {
              throw Error('Agent 进程已失效');
            })(),
    },
  });
  handler.register(commands);

  const peer: Peer<ControlApi> = {
    call: (async (method: string, params: import('../machines/link.ts').CommandEnvelope) => {
      assert.equal(method, 'knowledge');
      return answered(await commands.run(machine, 'knowledge', params.op, params.body, params.caller));
    }) as Peer<ControlApi>['call'],
  };

  const server = await serve(
    sock,
    () => peer,
    async ({ ref }) => (ref === 'pane-1' ? { process: ref } : { agent: ref! }),
  );
  const env = { BRIDGE_CLIENT_SOCKET: sock };

  return {
    env,
    ks,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      ks.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('norn knowledge --help prints usage and invalid args exit with code 2', async () => {
  const h = capture();
  assert.equal(await main(['--help'], { stdout: h.stdout, stderr: h.stderr }), 0);
  assert.equal(h.out(), usage);
  assert.equal(h.err(), '');

  const bad = capture();
  assert.equal(await main(['unknown-op'], { stdout: bad.stdout, stderr: bad.stderr }), 2);
  assert.match(bad.err(), /未知的操作/);
});

test('norn knowledge supports bases, add, search, read, update, supersede, history and --json over client socket', async () => {
  const f = await cliFixture();
  try {
    // bases
    const b = capture();
    assert.equal(await main(['bases', '--agent', 'pane-1'], { env: f.env, stdout: b.stdout, stderr: b.stderr }), 0);
    assert.match(b.out(), /研发库/);

    // add with --json and repeatable --message
    const added = capture();
    assert.equal(
      await main(
        [
          'add',
          '--agent',
          'pane-1',
          '--base',
          '研发库',
          '--title',
          '灰度发布比例',
          '--summary',
          '灰度默认先放 5% 流量',
          '--body',
          '灰度观察 30 分钟无异常再放全量。',
          '--kind',
          'convention',
          '--confidence',
          'confirmed',
          '--message',
          'om_m1',
          '--message',
          'om_m2',
          '--json',
        ],
        { env: f.env, stdout: added.stdout, stderr: added.stderr },
      ),
      0,
    );
    const created = JSON.parse(added.out()).entry;
    assert.equal(created.title, '灰度发布比例');
    assert.equal(created.sources.length, 3);

    // search (Chinese 2-char substring)
    const searched = capture();
    assert.equal(
      await main(['search', '灰度', '--agent', 'pane-1'], {
        env: f.env,
        stdout: searched.stdout,
        stderr: searched.stderr,
      }),
      0,
    );
    assert.match(searched.out(), /灰度发布比例/);
    assert.match(searched.out(), new RegExp(created.id));

    // read
    const read = capture();
    assert.equal(
      await main(['read', created.id, '--agent', 'pane-1'], { env: f.env, stdout: read.stdout, stderr: read.stderr }),
      0,
    );
    assert.match(read.out(), /灰度观察 30 分钟无异常再放全量/);

    // update
    const updated = capture();
    assert.equal(
      await main(
        ['update', created.id, '--agent', 'pane-1', '--summary', '灰度默认先放 10% 流量', '--note', '群里改为 10%'],
        { env: f.env, stdout: updated.stdout, stderr: updated.stderr },
      ),
      0,
    );
    assert.match(updated.out(), /已更新/);

    // supersede
    const sup = capture();
    assert.equal(
      await main(['supersede', created.id, '--agent', 'pane-1', '--reason', '改为按机房灰度'], {
        env: f.env,
        stdout: sup.stdout,
        stderr: sup.stderr,
      }),
      0,
    );
    assert.match(sup.out(), /已标记失效/);

    // history
    const hist = capture();
    assert.equal(
      await main(['history', created.id, '--agent', 'pane-1'], {
        env: f.env,
        stdout: hist.stdout,
        stderr: hist.stderr,
      }),
      0,
    );
    assert.match(hist.out(), /标记失效/);
    assert.match(hist.out(), /群里改为 10%/);

    // an agent that no session holds is rejected with exit code 1
    const denied = capture();
    assert.equal(
      await main(['bases', '--agent', 'pane-other'], { env: f.env, stdout: denied.stdout, stderr: denied.stderr }),
      1,
    );
    assert.match(denied.err(), /这个 Agent 不属于 Bridge 的任何会话/);
  } finally {
    await f.close();
  }
});

test('norn knowledge list enumerates entries without a query and reports a total for paging', async () => {
  const f = await cliFixture();
  try {
    const first = capture();
    assert.equal(
      await main(
        [
          'add',
          '--agent',
          'pane-1',
          '--base',
          '研发库',
          '--title',
          '灰度发布比例',
          '--summary',
          '灰度默认先放 5% 流量',
          '--body',
          '灰度观察 30 分钟无异常再放全量。',
          '--kind',
          'convention',
          '--confidence',
          'confirmed',
          '--json',
        ],
        { env: f.env, stdout: first.stdout, stderr: first.stderr },
      ),
      0,
    );
    const created = JSON.parse(first.out()).entry;

    const second = capture();
    assert.equal(
      await main(
        [
          'add',
          '--agent',
          'pane-1',
          '--base',
          '研发库',
          '--title',
          '回滚流程',
          '--summary',
          '回滚先停写流量',
          '--body',
          '回滚前先停写，确认数据一致后再回滚代码。',
          '--kind',
          'convention',
          '--confidence',
          'confirmed',
          '--json',
        ],
        { env: f.env, stdout: second.stdout, stderr: second.stderr },
      ),
      0,
    );
    const createdSecond = JSON.parse(second.out()).entry;

    // --offset pages past the most recently modified entry (回滚流程), landing on the first one added (灰度发布比例).
    const paged = capture();
    assert.equal(
      await main(['list', '--agent', 'pane-1', '--offset', '1', '--json'], {
        env: f.env,
        stdout: paged.stdout,
        stderr: paged.stderr,
      }),
      0,
    );
    const pagedResult = JSON.parse(paged.out());
    assert.equal(pagedResult.total, 2);
    assert.equal(pagedResult.entries.length, 1);
    assert.equal(pagedResult.entries[0].id, created.id);
    assert.notEqual(pagedResult.entries[0].id, createdSecond.id);

    // Default (text) output shows ID, base, title, summary, last modified time and body length, plus a total count.
    const listed = capture();
    assert.equal(
      await main(['list', '--agent', 'pane-1'], { env: f.env, stdout: listed.stdout, stderr: listed.stderr }),
      0,
    );
    assert.match(listed.out(), new RegExp(created.id));
    assert.match(listed.out(), /灰度发布比例/);
    assert.match(listed.out(), /研发库/);
    assert.match(listed.out(), /灰度默认先放 5% 流量/);
    assert.match(listed.out(), /共 2 条/);

    // --json returns the entries and total as-is.
    const listedJson = capture();
    assert.equal(
      await main(['list', '--agent', 'pane-1', '--json'], {
        env: f.env,
        stdout: listedJson.stdout,
        stderr: listedJson.stderr,
      }),
      0,
    );
    const parsed = JSON.parse(listedJson.out());
    assert.equal(parsed.total, 2);
    assert.equal(parsed.entries[0].id, createdSecond.id);
    assert.equal(parsed.entries[0].bodyLength, createdSecond.body.length);

    // --kind filters, same as search; no match means an empty list, not an error.
    const noMatch = capture();
    assert.equal(
      await main(['list', '--agent', 'pane-1', '--kind', 'fact'], {
        env: f.env,
        stdout: noMatch.stdout,
        stderr: noMatch.stderr,
      }),
      0,
    );
    assert.match(noMatch.out(), /没有/);

    // --limit must be a positive integer, same validation as search.
    const badLimit = capture();
    assert.equal(
      await main(['list', '--agent', 'pane-1', '--limit', '0'], {
        env: f.env,
        stdout: badLimit.stdout,
        stderr: badLimit.stderr,
      }),
      2,
    );
    assert.match(badLimit.err(), /--limit/);
  } finally {
    await f.close();
  }
});

test('norn knowledge add requires --confidence and supports --body-file (file path and stdin -)', async () => {
  const f = await cliFixture();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'norn-kb-body-'));
  try {
    // Missing --confidence is a usage error (exit 2).
    const noConf = capture();
    assert.equal(
      await main(
        [
          'add',
          '--agent',
          'pane-1',
          '--base',
          '研发库',
          '--title',
          't',
          '--summary',
          's',
          '--body',
          'b',
          '--kind',
          'fact',
        ],
        { env: f.env, stdout: noConf.stdout, stderr: noConf.stderr },
      ),
      2,
    );
    assert.match(noConf.err(), /--confidence/);

    // Both --body and --body-file is a usage error (exit 2).
    const both = capture();
    assert.equal(
      await main(
        [
          'add',
          '--agent',
          'pane-1',
          '--base',
          '研发库',
          '--title',
          't',
          '--summary',
          's',
          '--body',
          'b',
          '--body-file',
          '-',
          '--kind',
          'fact',
          '--confidence',
          'confirmed',
        ],
        { env: f.env, stdout: both.stdout, stderr: both.stderr },
      ),
      2,
    );
    assert.match(both.err(), /不能同时使用/);

    // --body-file <path> reads file content.
    const bodyFile = path.join(tmpDir, 'long.md');
    fs.writeFileSync(bodyFile, '第一行长正文\n第二行长正文\n', 'utf8');
    const fromFile = capture();
    assert.equal(
      await main(
        [
          'add',
          '--agent',
          'pane-1',
          '--base',
          '研发库',
          '--title',
          '文件正文条目',
          '--summary',
          '从文件读取正文',
          '--body-file',
          bodyFile,
          '--kind',
          'fact',
          '--confidence',
          'confirmed',
          '--json',
        ],
        { env: f.env, stdout: fromFile.stdout, stderr: fromFile.stderr },
      ),
      0,
    );
    const created = JSON.parse(fromFile.out()).entry;
    assert.equal(created.body, '第一行长正文\n第二行长正文');

    // update with --body-file - reads stdin.
    const fromStdin = capture();
    async function* fakeStdin() {
      yield Buffer.from('来自标准输入的新正文');
    }
    assert.equal(
      await main(['update', created.id, '--agent', 'pane-1', '--body-file', '-', '--json'], {
        env: f.env,
        stdout: fromStdin.stdout,
        stderr: fromStdin.stderr,
        stdin: fakeStdin(),
      }),
      0,
    );
    const updated = JSON.parse(fromStdin.out()).entry;
    assert.equal(updated.body, '来自标准输入的新正文');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await f.close();
  }
});

test('norn knowledge bases marks a base that loads by default with the characters it uses of its limit, and a write past the limit is refused with what Bridge says, as it is', async () => {
  const f = await cliFixture();
  try {
    f.ks.saveBase({ oldName: '研发库', name: '研发库', description: '研发团队事实和约定', preload: true });
    f.ks.addEntry(
      {
        base: '研发库',
        title: '关于所有者',
        summary: '偏好',
        body: 'a'.repeat(1995),
        kind: 'fact',
        confidence: 'confirmed',
      },
      { kind: 'owner' },
    );
    const listed = capture();
    assert.equal(
      await main(['bases', '--agent', 'pane-1'], { env: f.env, stdout: listed.stdout, stderr: listed.stderr }),
      0,
    );
    assert.match(listed.out(), /研发库 · 当前项目 · 1 条有效（共 1 条） · 默认加载，已用 2000\/4000 字/);

    const json = capture();
    assert.equal(
      await main(['bases', '--agent', 'pane-1', '--json'], { env: f.env, stdout: json.stdout, stderr: json.stderr }),
      0,
    );
    const answer = JSON.parse(json.out());
    assert.equal(answer.preloadLimit, 4000);
    assert.deepEqual(
      answer.bases.map((b: { name: string; preload: boolean; preloadChars: number }) => [
        b.name,
        b.preload,
        b.preloadChars,
      ]),
      [['研发库', true, 2000]],
    );

    const refused = capture();
    const code = await main(
      [
        'add',
        '--agent',
        'pane-1',
        '--base',
        '研发库',
        '--title',
        '主线',
        '--summary',
        '一句话',
        '--body',
        'b'.repeat(1999),
        '--kind',
        'fact',
        '--confidence',
        'confirmed',
      ],
      { env: f.env, stdout: refused.stdout, stderr: refused.stderr },
    );
    assert.equal(code, 1);
    assert.equal(
      refused.err(),
      'norn knowledge: 知识库「研发库」是默认加载的，有效条目的标题和正文合计最多 4000 字，这次改动后是 4001 字：先精简这一条或别的条目，或把不再需要的标记失效。\n',
    );
    assert.equal(f.ks.getBase('研发库').activeCount, 1);
  } finally {
    await f.close();
  }
});

test('norn knowledge --help names what to do when a write is refused for the limit of a base that loads by default, and how the owner sets a base to load by default', () => {
  for (const fact of [
    '默认加载',
    'norn knowledge preload <名称> on|off',
    'BRIDGE_URL',
    'BRIDGE_ACCESS_KEY',
    '合计最多',
  ])
    assert.ok(usage.includes(fact), fact);
});

test('add and update write the commands before which an entry must be read, and read, search, list and --json show them', async () => {
  const f = await cliFixture();
  const norn = async (...args: string[]) => {
    const h = capture();
    const code = await main([...args, '--agent', 'pane-1'], { env: f.env, stdout: h.stdout, stderr: h.stderr });
    return { code, out: h.out(), err: h.err() };
  };
  const about = ['--base', '研发库', '--title', '发布顺序', '--summary', '一次发完', '--body', '用合并发布。'];
  const add = (...commands: string[]) =>
    norn('add', ...about, '--kind', 'convention', '--confidence', 'confirmed', '--json', ...commands);
  try {
    const added = await add('--command', 'deployctl release', '--command=deployctl rollback');
    assert.equal(added.code, 0, added.err);
    const { id, commands } = JSON.parse(added.out).entry;
    assert.deepEqual(commands, ['deployctl release', 'deployctl rollback']);

    for (const shown of [await norn('read', id), await norn('search', '发布顺序'), await norn('list')]) {
      assert.match(shown.out, /deployctl release/);
      assert.match(shown.out, /deployctl rollback/);
    }
    assert.deepEqual(JSON.parse((await norn('list', '--json')).out).entries[0].commands, commands);

    // An update that names commands gives all of them; one that does not leaves them.
    assert.equal((await norn('update', id, '--summary', '一次发完所有机房')).code, 0);
    assert.deepEqual(JSON.parse((await norn('read', id, '--json')).out).entry.commands, commands);
    assert.equal((await norn('update', id, '--command', 'deployctl ship')).code, 0);
    assert.deepEqual(JSON.parse((await norn('read', id, '--json')).out).entry.commands, ['deployctl ship']);
    assert.equal((await norn('update', id, '--no-command')).code, 0);
    assert.deepEqual(JSON.parse((await norn('read', id, '--json')).out).entry.commands, []);
    const history = JSON.parse((await norn('history', id, '--json')).out).revisions;
    assert.deepEqual(history[0].before.commands, ['deployctl ship']);

    const both = await norn('update', id, '--no-command', '--command', 'deployctl ship');
    assert.equal(both.code, 2);
    assert.match(both.err, /--no-command/);
    const joined = await add('--command', 'deployctl login && deployctl release');
    assert.equal(joined.code, 1);
    assert.match(joined.err, /每条命令分开写/);
  } finally {
    await f.close();
  }
});

test('entries of a control plane that does not know commands yet are shown as entries without any', async () => {
  const f = await cliFixture({
    answered: (answer) => JSON.parse(JSON.stringify(answer, (key, value) => (key === 'commands' ? undefined : value))),
  });
  const { id } = f.ks.addEntry(
    { base: '研发库', title: '发布顺序', summary: '一次发完', body: '。', kind: 'fact', confidence: 'confirmed' },
    { kind: 'owner' },
  );
  try {
    for (const args of [['read', id], ['search', '发布顺序'], ['list']]) {
      const h = capture();
      const code = await main([...args, '--agent', 'pane-1'], { env: f.env, stdout: h.stdout, stderr: h.stderr });
      assert.deepEqual([code, h.err()], [0, ''], args[0]);
      assert.match(h.out(), /发布顺序/);
    }
  } finally {
    await f.close();
  }
});
