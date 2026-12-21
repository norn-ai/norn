// Tests of message-command.ts (see package.json); run with node --test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { serve } from '../machines/client.ts';
import { fakeRuntimeConfig, fakeCaller } from '../testing/fake-runtime.ts';
import { main, usage } from './message-command.ts';
import { sourceLine } from '../feishu/outbound-cards.ts';
import type { ControlApi, Peer } from '../machines/link.ts';
import type { Delivery, Input } from '../tasks/task-types.ts';
import type { OwnerMessage } from '../machines/owner-channel.ts';

// An input that is a message and a delivery of a draft, as the control plane answers norn message with them.
const body: OwnerMessage = {
  messageId: 'm1',
  chatId: 'c1',
  chatName: '示例小组',
  chatType: 'group',
  sender: { id: 'u1', name: '赵六' },
  at: Date.parse('2026-11-11T10:49:00+08:00'),
  text: '原消息',
};
const input: Input & { body: OwnerMessage } = {
  id: 'i1',
  task: 'k1',
  body,
  ref: 'fake-chat:m1',
  delivery: null,
  at: body.at,
};
const delivery: Delivery = {
  id: 'd1e2f3a4-0000-4000-8000-000000000000',
  task: 'k1',
  output: 'o1',
  target: { sink: 'as-owner', to: { chatId: 'c1', chatName: '示例小组', chatType: 'group' } },
  body: { text: '请看一下', mentions: [] },
  key: 'key-1',
  state: 'awaiting',
  receipt: null,
  error: null,
  createdAt: body.at,
};
const answers = {
  attach: { input },
  reply: { delivery },
  send: { delivery },
  withdraw: { delivery: { ...delivery, state: 'rejected' } },
};
// What reply and send print: the card went out, with the short id of the draft for withdraw.
const drafted = '已发出确认卡片，草稿 ID d1e2f3a4，所有者点「发送」后才会发出\n';
type Request = { op: string; body: unknown };
type Call = [string, Request, { timeoutMs: number } | undefined];
// A Bridge client on its real Unix-socket server, with a fake control-plane peer; calls records what the command forwards.
async function fakeClient(
  answer: (op: string, body: unknown) => unknown = (op) => answers[op as keyof typeof answers],
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-message-')),
    socket = path.join(dir, 'client.sock'),
    calls: Call[] = [];
  let connected = true;
  const peer = {
    call: async (method: string, params: Request, options: { timeoutMs: number } | undefined) => {
      calls.push([method, params, options]);
      return answer(params.op, params.body);
    },
  } as unknown as Peer<ControlApi>;
  const server = await serve(socket, () => (connected ? peer : null), fakeCaller);
  return {
    dir,
    socket,
    calls,
    disconnect() {
      connected = false;
    },
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(dir, { recursive: true });
    },
  };
}
// Runs norn message against socket and captures its two output streams and exit status.
async function run(socket: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  let out = '',
    err = '';
  const code = await main(args, {
    env: { BRIDGE_CLIENT_SOCKET: socket, BRIDGE_CLIENT_CONFIG: fakeRuntimeConfig(), FAKE_AGENT: 'w1:p1', ...env },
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

test('norn message sends attach, reply, send and withdraw to /messages/<op> with their ids, text, repeated mentions and the agent', async () => {
  const client = await fakeClient();
  try {
    const before = Date.now(),
      attached = await run(client.socket, ['attach', 'm1'], {}),
      after = Date.now();
    assert.equal(attached.code, 0);
    assert.equal(attached.err, '');
    assert.ok(
      [before, after].some((now) => attached.out === `已放进话题：${sourceLine(body, now)}\n`),
      attached.out,
    );
    assert.deepEqual(
      await run(client.socket, [
        'reply',
        'm1',
        '--text',
        '第一行\n第二行 @赵六 @孙七',
        '--mention',
        'u1=赵六',
        '--mention=u2=孙七',
      ]),
      { code: 0, out: drafted, err: '' },
    );
    assert.deepEqual(
      await run(client.socket, [
        '--json',
        'send',
        'c2',
        '--mention',
        'u3=名字=含等号',
        '--text=--以选项开头的正文',
        '--agent',
        'w2:p3',
      ]),
      { code: 0, out: JSON.stringify(answers.send, null, 2) + '\n', err: '' },
    );
    assert.deepEqual(await run(client.socket, ['withdraw', 'd1e2f3a4']), {
      code: 0,
      out: '已撤回草稿 d1e2f3a4，卡片上写着「Agent 已撤回」\n',
      err: '',
    });
    assert.deepEqual(client.calls, [
      ['messages', { op: 'attach', caller: { agent: 'w1:p1' }, body: { messageId: 'm1' } }, { timeoutMs: 60000 }],
      [
        'messages',
        {
          op: 'reply',
          body: {
            messageId: 'm1',
            text: '第一行\n第二行 @赵六 @孙七',
            mentions: [
              { id: 'u1', name: '赵六' },
              { id: 'u2', name: '孙七' },
            ],
          },
          caller: { agent: 'w1:p1' },
        },
        { timeoutMs: 60000 },
      ],
      [
        'messages',
        {
          op: 'send',
          body: {
            chatId: 'c2',
            text: '--以选项开头的正文',
            mentions: [{ id: 'u3', name: '名字=含等号' }],
          },
          caller: { agent: 'w2:p3' },
        },
        { timeoutMs: 60000 },
      ],
      ['messages', { op: 'withdraw', caller: { agent: 'w1:p1' }, body: { draftId: 'd1e2f3a4' } }, { timeoutMs: 60000 }],
    ]);
  } finally {
    await client.close();
  }
});

test('norn message prints the source or confirmation text and the untouched JSON answer for every operation', async () => {
  const client = await fakeClient();
  try {
    for (const op of ['reply', 'send'] as const) {
      const id = op === 'reply' ? 'm1' : 'c1',
        result = await run(client.socket, [op, id, '--text', '正文']);
      assert.deepEqual(result, { code: 0, out: drafted, err: '' }, op);
      assert.deepEqual(
        await run(client.socket, [op, id, '--text', '正文', '--json']),
        { code: 0, out: JSON.stringify(answers[op], null, 2) + '\n', err: '' },
        op,
      );
    }
    const result = await run(client.socket, ['attach', 'm1', '--json']);
    assert.deepEqual(result, { code: 0, out: JSON.stringify(answers.attach, null, 2) + '\n', err: '' });
    assert.deepEqual(await run(client.socket, ['withdraw', 'd1e2f3a4', '--json']), {
      code: 0,
      out: JSON.stringify(answers.withdraw, null, 2) + '\n',
      err: '',
    });
  } finally {
    await client.close();
  }
});

test('norn message reports malformed command lines with the complete usage and status 2 without calling Bridge', async () => {
  const client = await fakeClient();
  try {
    const cases: [string[], RegExp][] = [
      [[], /缺少操作/],
      [['read', 'm1'], /未知的操作：read/],
      [['attach'], /缺少消息 ID/],
      [['reply'], /缺少消息 ID/],
      [['send'], /缺少聊天 ID/],
      [['withdraw'], /缺少草稿 ID/],
      [['withdraw', 'd1', '--text', '正文'], /--text 只用于 reply 和 send/],
      [['withdraw', 'd1', '--mention', 'u1=赵六'], /--mention 只用于 reply 和 send/],
      [['reply', 'm1'], /reply 需要 --text/],
      [['send', 'c1'], /send 需要 --text/],
      [['attach', 'm1', 'extra'], /多余的参数：extra/],
      [['attach', 'm1', '--text', '正文'], /--text 只用于 reply 和 send/],
      [['attach', 'm1', '--mention', 'u1=赵六'], /--mention 只用于 reply 和 send/],
      [['send', 'c1', '--text'], /--text 缺少值/],
      [['send', 'c1', '--text', '正文', '--unknown'], /未知的参数：--unknown/],
      [['send', 'c1', '--text', '正文', '--mention', '赵六'], /--mention 要写成 <用户 ID>=<名字>/],
      [['send', 'c1', '--text', '正文', '--mention', '=赵六'], /--mention 要写成 <用户 ID>=<名字>/],
      [['send', 'c1', '--text', '正文', '--mention', 'u1='], /--mention 要写成 <用户 ID>=<名字>/],
      [['attach', 'm1', '--image', 'a.png'], /--image 只用于 reply 和 send/],
      [['withdraw', 'd1', '--file', 'a.pdf'], /--file 只用于 reply 和 send/],
      [['attach', 'm1', '--doc-access', 'view'], /--doc-access 只用于 reply 和 send/],
      [['send', 'c1', '--text', '正文', '--doc-access', 'read'], /--doc-access 只能是 view 或 edit/],
      [['send', 'c1', '--text', '正文', '--image'], /--image 缺少值/],
    ];
    for (const [args, error] of cases) {
      const result = await run(client.socket, args);
      assert.equal(result.code, 2, args.join(' '));
      assert.equal(result.out, '');
      assert.match(result.err, error, args.join(' '));
      assert.ok(result.err.endsWith(usage), args.join(' '));
    }
    assert.deepEqual(client.calls, []);
  } finally {
    await client.close();
  }
});

test('reply and send read each --image and --file on this machine and send them in the order given, with --doc-access', async () => {
  const client = await fakeClient(),
    files = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-message-files-'));
  try {
    const write = (name: string, bytes: Buffer) => {
      const file = path.join(files, name);
      fs.writeFileSync(file, bytes);
      return file;
    };
    const png = write('截图.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])),
      pdf = write('季度报告.pdf', Buffer.from('%PDF-1.7')),
      gif = write('动图.gif', Buffer.from('GIF89a'));
    assert.deepEqual(
      await run(client.socket, [
        'reply',
        'm1',
        '--text',
        '见附件 https://example.feishu.cn/docx/abc',
        '--image',
        png,
        '--file',
        pdf,
        '--image=' + gif,
        '--doc-access',
        'edit',
      ]),
      { code: 0, out: drafted, err: '' },
    );
    assert.deepEqual(client.calls.at(-1)![1], {
      op: 'reply',
      body: {
        messageId: 'm1',
        text: '见附件 https://example.feishu.cn/docx/abc',
        mentions: [],
        attachments: [
          { kind: 'image', name: '截图.png', data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]).toString('base64') },
          { kind: 'file', name: '季度报告.pdf', data: Buffer.from('%PDF-1.7').toString('base64') },
          { kind: 'image', name: '动图.gif', data: Buffer.from('GIF89a').toString('base64') },
        ],
        docAccess: 'edit',
      },
      caller: { agent: 'w1:p1' },
    });
    assert.deepEqual(await run(client.socket, ['send', 'c1', '--text', '正文', '--doc-access=view']), {
      code: 0,
      out: drafted,
      err: '',
    });
    assert.deepEqual(client.calls.at(-1)![1], {
      op: 'send',
      caller: { agent: 'w1:p1' },
      body: { chatId: 'c1', text: '正文', mentions: [], docAccess: 'view' },
    });
  } finally {
    await client.close();
    fs.rmSync(files, { recursive: true });
  }
});

test('a file that cannot be read, is no file or is over the limits is refused with status 1 before anything goes to Bridge', async () => {
  const client = await fakeClient(),
    files = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-message-files-'));
  try {
    // Sparse files of the sizes the limits need, which take no disk space and are refused before they are read.
    const sized = (name: string, size: number) => {
      const file = path.join(files, name);
      fs.writeFileSync(file, '');
      fs.truncateSync(file, size);
      return file;
    };
    const missing = path.join(files, '没有.pdf'),
      big = sized('大文件.zip', 20 * 1024 * 1024 + 1),
      parts = [1, 2, 3].map((n) => sized(`part${n}.bin`, 18 * 1024 * 1024));
    const refused = async (args: string[], message: string) =>
      assert.deepEqual(await run(client.socket, ['send', 'c1', '--text', '正文', ...args]), {
        code: 1,
        out: '',
        err: `norn message: ${message}
`,
      });
    await refused(['--file', missing], `读不到 ${missing}：ENOENT`);
    await refused(['--file', files], `${files} 不是文件`);
    await refused(['--file', big], '大文件.zip 超过每个附件 20 MB 的上限');
    await refused(
      parts.flatMap((p) => ['--file', p]),
      '附件加起来超过每份草稿 50 MB 的上限',
    );
    assert.deepEqual(client.calls, []);
  } finally {
    await client.close();
    fs.rmSync(files, { recursive: true });
  }
});

test('norn message prints why Bridge refused and exits 1, and explains a client that is disconnected or absent', async () => {
  const reason = '这条消息不在本话题的来源里，先用 attach 放进来',
    client = await fakeClient(() => {
      throw Error(reason);
    });
  try {
    assert.deepEqual(await run(client.socket, ['reply', 'm9', '--text', '正文']), {
      code: 1,
      out: '',
      err: `norn message: ${reason}\n`,
    });
    client.disconnect();
    assert.deepEqual(await run(client.socket, ['attach', 'm1']), {
      code: 1,
      out: '',
      err: 'norn message: 本机的 Bridge 客户端没有连上控制面：请稍后重试，一直这样时请所有者查看这台机器上客户端的日志\n',
    });
    const absent = path.join(client.dir, 'absent.sock');
    assert.deepEqual(await run(absent, ['attach', 'm1']), {
      code: 1,
      out: '',
      err: `norn message: 连不上本机的 Bridge 客户端（${absent}）：客户端没有运行，或者没有打开这个 socket\n`,
    });
  } finally {
    await client.close();
  }
});

test('norn message reports the reason of the runtime when no agent runs it, and sends nothing', async () => {
  const client = await fakeClient();
  try {
    assert.deepEqual(await run(client.socket, ['withdraw', 'd1e2f3a4'], { FAKE_AGENT: '' }), {
      code: 1,
      out: '',
      err: 'norn message: no agent runs this command\n',
    });
    assert.deepEqual(client.calls, []);
  } finally {
    await client.close();
  }
});
test('norn message --help is complete on its own and does not call Bridge', async () => {
  const client = await fakeClient();
  try {
    for (const flag of ['--help', '-h'])
      assert.deepEqual(await run(client.socket, [flag]), { code: 0, out: usage, err: '' });
    for (const op of ['attach', 'reply', 'send', 'withdraw']) assert.ok(usage.includes(`  norn message ${op} `), op);
    for (const fact of [
      '--text',
      '--mention',
      '--json',
      '--agent',
      '多行',
      '退出码',
      '确认卡片',
      '所有者点「发送」后才会发出',
      '连不上本机的 Bridge 客户端',
      '本机的 Bridge 客户端没有连上控制面',
      '没有权限连接本机的 Bridge 客户端',
      '不属于任何进行中的飞书话题',
      '不属于 Bridge 的任何会话',
      '这条消息不在本话题的来源里',
      '正文里没有 @',
      '没有在线的机器提供所有者通道',
      'ownerChannel',
      '没有配置所有者通道',
      '所有者通道没有响应',
      '草稿 ID',
      'Agent 已撤回',
      '不要请所有者点「不发」',
      '--image',
      '--file',
      '--doc-access',
      '20 MB',
      '50 MB',
      '发在话题里',
      '本话题没有 ID 以',
      '正在发送，不能撤回',
      '已经发出，不能撤回',
      '所有者正在修改这份草稿',
    ])
      assert.ok(usage.includes(fact), fact);
    assert.doesNotMatch(
      usage,
      /open-l|helper|BRIDGE_\w+_MACHINE/i,
      'the help names no implementation of the owner channel, no tool of the caller, and no variable of the control plane',
    );
    assert.deepEqual(client.calls, []);
  } finally {
    await client.close();
  }
});

test('reply and send say that the helper judges the draft when Bridge held it for a judgment', async () => {
  const client = await fakeClient((op) => ({ ...answers[op as keyof typeof answers], judging: true }));
  try {
    assert.deepEqual(await run(client.socket, ['send', 'c2', '--text', '正文']), {
      code: 0,
      out: '已提交。助手会判断直接发出还是交给所有者确认，结果会通知你。\n',
      err: '',
    });
  } finally {
    await client.close();
  }
});
