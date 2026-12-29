// Tests of task-command.ts (see package.json); run with node --test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { serve } from '../machines/client.ts';
import { fakeRuntimeConfig, fakeCaller } from '../testing/fake-runtime.ts';
import { main, usage } from './task-command.ts';
import type { ControlApi, Peer } from '../machines/link.ts';

// The answer of the control plane: the task, and the outcome and reason that it was asked for.
const echo = (_op: string, body: unknown) => ({
  task: 'k1',
  outcome: (body as { outcome: string }).outcome,
  reason: (body as { reason: string }).reason,
});
type Request = { op: string; body: unknown };
type Call = [string, Request, { timeoutMs: number } | undefined];
// A Bridge client on its real Unix-socket server, with a fake control-plane peer; calls records what the command forwards.
async function fakeClient(reply: (op: string, body: unknown) => unknown = echo) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-task-')),
    socket = path.join(dir, 'client.sock'),
    calls: Call[] = [];
  let connected = true;
  const peer = {
    call: async (method: string, params: Request, options: { timeoutMs: number } | undefined) => {
      calls.push([method, params, options]);
      return reply(params.op, params.body);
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
// Runs norn task against socket and captures its two output streams and exit status.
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

test('norn task end sends the outcome, the reason and the agent to /tasks/end', async () => {
  const client = await fakeClient();
  try {
    assert.deepEqual(await run(client.socket, ['end', '--achieved', '--reason', '周报已整理'], {}), {
      code: 0,
      out: '任务会在当前这一轮结束时结束（已完成）：周报已整理\n',
      err: '',
    });
    assert.deepEqual(
      await run(client.socket, ['end', '--dropped', '--reason=所有者说不用了', '--agent', 'w2:p3', '--json']),
      {
        code: 0,
        out: JSON.stringify({ task: 'k1', outcome: 'dropped', reason: '所有者说不用了' }, null, 2) + '\n',
        err: '',
      },
    );
    assert.deepEqual(await run(client.socket, ['end', '--reason', '--dropped', '--dropped']), {
      code: 0,
      out: '任务会在当前这一轮结束时结束（已放弃）：--dropped\n',
      err: '',
    });
    assert.deepEqual(client.calls, [
      [
        'tasks',
        { op: 'end', caller: { agent: 'w1:p1' }, body: { outcome: 'achieved', reason: '周报已整理' } },
        { timeoutMs: 60000 },
      ],
      [
        'tasks',
        { op: 'end', caller: { agent: 'w2:p3' }, body: { outcome: 'dropped', reason: '所有者说不用了' } },
        { timeoutMs: 60000 },
      ],
      [
        'tasks',
        { op: 'end', caller: { agent: 'w1:p1' }, body: { outcome: 'dropped', reason: '--dropped' } },
        { timeoutMs: 60000 },
      ],
    ]);
  } finally {
    await client.close();
  }
});

test('norn task prints the dropped wording for a dropped task', async () => {
  const client = await fakeClient();
  try {
    assert.deepEqual(await run(client.socket, ['end', '--dropped', '--reason', '不用了']), {
      code: 0,
      out: '任务会在当前这一轮结束时结束（已放弃）：不用了\n',
      err: '',
    });
  } finally {
    await client.close();
  }
});

test('norn task end from the agent of an automation run prints how the run will be recorded when its turn ends', async () => {
  const client = await fakeClient((_op, body) => ({
    schedule: 's1',
    run: 3,
    outcome: (body as { outcome: string }).outcome,
    reason: (body as { reason: string }).reason,
  }));
  try {
    assert.deepEqual(await run(client.socket, ['end', '--achieved', '--reason', '检查过了，没有要处理的告警']), {
      code: 0,
      out: '这次运行会在当前这一轮结束时记为完成：检查过了，没有要处理的告警\n',
      err: '',
    });
    assert.deepEqual(await run(client.socket, ['end', '--dropped', '--reason', '没有权限读告警列表']), {
      code: 0,
      out: '这次运行会在当前这一轮结束时记为失败，并通知所有者：没有权限读告警列表\n',
      err: '',
    });
  } finally {
    await client.close();
  }
});

test('norn task end from the agent of a background ask prints that the conclusion is kept on its background session, where the owner sees it, and that nothing ends', async () => {
  const client = await fakeClient((_op, body) => ({
    ask: 'k1',
    outcome: (body as { outcome: string }).outcome,
    reason: (body as { reason: string }).reason,
  }));
  try {
    assert.deepEqual(await run(client.socket, ['end', '--achieved', '--reason', '评审完了，没有问题']), {
      code: 0,
      out: '已把结论记在这个后台会话上（已完成）：评审完了，没有问题。所有者在管理台的「会话」里看得到；提请求的 Agent 收到的是你的回复。\n',
      err: '',
    });
    const dropped = await run(client.socket, ['end', '--dropped', '--reason', '没有权限读代码']);
    assert.match(dropped.out, /^已把结论记在这个后台会话上（没做成）：没有权限读代码。/);
    assert.doesNotMatch(dropped.out, /结束/);
  } finally {
    await client.close();
  }
});

test('norn task reports malformed command lines with the complete usage and status 2 without calling Bridge', async () => {
  const client = await fakeClient();
  try {
    const cases: [string[], RegExp][] = [
      [[], /缺少操作/],
      [['stop', '--achieved', '--reason', 'x'], /未知的操作：stop/],
      [['end', '--reason', 'x'], /要给出 --achieved 或 --dropped/],
      [['end', '--achieved', '--dropped', '--reason', 'x'], /--achieved 和 --dropped 只能给一个/],
      [['end', '--achieved'], /end 需要 --reason/],
      [['end', '--achieved', '--reason', '   '], /--reason 不能为空/],
      [['end', '--achieved', '--reason'], /--reason 缺少值/],
      [['end', '--achieved', '--reason', 'x', 'extra'], /多余的参数：extra/],
      [['end', '--achieved', '--reason', 'x', '--unknown'], /未知的参数：--unknown/],
      [['end', '--achieved=1', '--reason', 'x'], /未知的参数：--achieved=1/],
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

test('norn task prints why Bridge refused and exits 1, and explains a client that is disconnected or absent', async () => {
  const reason = '还有草稿在等所有者确认',
    client = await fakeClient(() => {
      throw Error(reason);
    });
  try {
    assert.deepEqual(await run(client.socket, ['end', '--achieved', '--reason', 'x']), {
      code: 1,
      out: '',
      err: `norn task: ${reason}\n`,
    });
    client.disconnect();
    assert.deepEqual(await run(client.socket, ['end', '--achieved', '--reason', 'x']), {
      code: 1,
      out: '',
      err: 'norn task: 本机的 Bridge 客户端没有连上控制面：请稍后重试，一直这样时请所有者查看这台机器上客户端的日志\n',
    });
    const absent = path.join(client.dir, 'absent.sock');
    assert.deepEqual(await run(absent, ['end', '--achieved', '--reason', 'x']), {
      code: 1,
      out: '',
      err: `norn task: 连不上本机的 Bridge 客户端（${absent}）：客户端没有运行，或者没有打开这个 socket\n`,
    });
  } finally {
    await client.close();
  }
});

test('norn task reports the reason of the runtime when no agent runs it, and sends nothing; --agent names the agent without the runtime', async () => {
  const client = await fakeClient();
  try {
    const none = { FAKE_AGENT: '' };
    assert.deepEqual(await run(client.socket, ['end', '--achieved', '--reason', '好了'], none), {
      code: 1,
      out: '',
      err: 'norn task: no agent runs this command\n',
    });
    assert.equal((await run(client.socket, ['chats'], none)).code, 1);
    assert.deepEqual(client.calls, []);
    const missing = await run(client.socket, ['chats'], { ...none, BRIDGE_CLIENT_CONFIG: '/nonexistent/client.json' });
    assert.equal(missing.code, 1);
    assert.match(missing.err, /^norn task: 读不到配置文件 \/nonexistent\/client\.json/);
    const named = await run(client.socket, ['end', '--dropped', '--reason', 'x', '--agent', 'w5:p5'], {
      ...none,
      BRIDGE_CLIENT_CONFIG: '/nonexistent/client.json',
    });
    assert.equal(named.code, 0, named.err);
    assert.deepEqual(client.calls, [
      [
        'tasks',
        { op: 'end', caller: { agent: 'w5:p5' }, body: { outcome: 'dropped', reason: 'x' } },
        { timeoutMs: 60000 },
      ],
    ]);
  } finally {
    await client.close();
  }
});
test('norn task --help is complete on its own and does not call Bridge', async () => {
  const client = await fakeClient();
  try {
    for (const flag of ['--help', '-h'])
      assert.deepEqual(await run(client.socket, [flag]), { code: 0, out: usage, err: '' });
    assert.ok(usage.includes('  norn task end '));
    for (const fact of [
      '--achieved',
      '--dropped',
      '--reason',
      '--json',
      '--agent',
      '退出码',
      '当前这一轮结束',
      '所有者再写一条消息',
      '还有草稿在等所有者确认',
      '任务已经结束',
      '不属于任何进行中的飞书话题',
      '不属于 Bridge 的任何会话',
      '自动化任务的独立运行',
      'Agent 没有说明结果就结束了',
    ])
      assert.ok(usage.includes(fact), fact);
    assert.deepEqual(client.calls, []);
  } finally {
    await client.close();
  }
});

const chatList = {
  chats: [
    { name: '私聊', chatType: 'p2p', enabled: true },
    { name: '测试 codex', chatType: 'group', enabled: true },
    { name: '停用群', chatType: 'group', enabled: false },
  ],
};
test("norn task chats prints each bound chat with its kind in words an agent cannot misread, the owner's direct chat apart from groups, and marks disabled ones; --json prints Bridge's answer", async () => {
  const client = await fakeClient(() => chatList);
  try {
    const text = await run(client.socket, ['chats'], {});
    assert.equal(text.code, 0);
    assert.equal(text.err, '');
    assert.equal(
      text.out,
      [
        '可以绑定或开话题的聊天（bind 和 open 的 --chat 要写完整的名称）：',
        '  「私聊」  所有者自己和机器人的单聊，只有所有者看得到',
        '  「测试 codex」  群聊，群里的人都能看到发在里面的内容',
        '  「停用群」  群聊，已停用，不能绑定',
        '',
      ].join('\n'),
    );
    assert.deepEqual(await run(client.socket, ['chats', '--json', '--agent', 'w2:p3']), {
      code: 0,
      out: JSON.stringify(chatList, null, 2) + '\n',
      err: '',
    });
    assert.deepEqual(client.calls, [
      ['tasks', { op: 'chats', caller: { agent: 'w1:p1' }, body: {} }, { timeoutMs: 60000 }],
      ['tasks', { op: 'chats', caller: { agent: 'w2:p3' }, body: {} }, { timeoutMs: 60000 }],
    ]);
  } finally {
    await client.close();
  }
});
test('norn task bind sends the chat, the title and the agent to /tasks/bind and prints what became of it', async () => {
  const answer = { topicId: 't1', chat: '私聊', title: '回复同事', rootMessageId: 'om_root' },
    client = await fakeClient(() => answer);
  try {
    const text = await run(client.socket, ['bind', '--chat', '私聊', '--title=回复同事'], {});
    assert.equal(text.code, 0);
    assert.match(text.out, /已绑定：话题「回复同事」在「私聊」里/);
    assert.match(text.out, /norn message attach/);
    assert.equal(text.err, '');
    assert.deepEqual(await run(client.socket, ['bind', '--chat', '私聊', '--title', '--chat', '--json']), {
      code: 0,
      out: JSON.stringify(answer, null, 2) + '\n',
      err: '',
    });
    assert.deepEqual(client.calls, [
      [
        'tasks',
        { op: 'bind', caller: { agent: 'w1:p1' }, body: { chat: '私聊', title: '回复同事' } },
        { timeoutMs: 60000 },
      ],
      [
        'tasks',
        { op: 'bind', caller: { agent: 'w1:p1' }, body: { chat: '私聊', title: '--chat' } },
        { timeoutMs: 60000 },
      ],
    ]);
  } finally {
    await client.close();
  }
});
test('norn task open sends the chat, the title, the prompt and the agent to /tasks/open, leaves the chat out when none is given, and prints where the work went', async () => {
  const answer = { topicId: 't2', chat: '私聊', title: '修登录问题', rootMessageId: 'om_root' },
    client = await fakeClient(() => answer);
  try {
    const text = await run(client.socket, ['open', '--title=修登录问题', '--prompt', '把登录页的报错修掉'], {});
    assert.equal(text.code, 0);
    assert.match(text.out, /已开话题「修登录问题」，在「私聊」里，话题 ID t2/);
    assert.match(text.out, /告诉所有者/);
    assert.equal(text.err, '');
    assert.deepEqual(
      await run(client.socket, ['open', '--chat', '个人助手', '--title', 'x', '--prompt', '--title', '--json']),
      { code: 0, out: JSON.stringify(answer, null, 2) + '\n', err: '' },
    );
    assert.deepEqual(client.calls, [
      [
        'tasks',
        { op: 'open', caller: { agent: 'w1:p1' }, body: { title: '修登录问题', prompt: '把登录页的报错修掉' } },
        { timeoutMs: 60000 },
      ],
      [
        'tasks',
        { op: 'open', caller: { agent: 'w1:p1' }, body: { chat: '个人助手', title: 'x', prompt: '--title' } },
        { timeoutMs: 60000 },
      ],
    ]);
  } finally {
    await client.close();
  }
});
test('norn task open reports a missing or blank title or prompt and options of other operations with the usage and status 2 without calling Bridge', async () => {
  const client = await fakeClient(() => ({}));
  try {
    const cases: [string[], RegExp][] = [
      [['open', '--prompt', 'x'], /open 需要 --title/],
      [['open', '--title', 'x'], /open 需要 --prompt/],
      [['open', '--title', ' ', '--prompt', 'x'], /--title 不能为空/],
      [['open', '--title', 'x', '--prompt', ' \n'], /--prompt 不能为空/],
      [['open', '--title', 'x', '--prompt', 'y', '--chat', ' '], /--chat 不能为空/],
      [['open', '--title', 'x', '--prompt', 'y', '--reason', 'z'], /open 不接受 --reason/],
      [['bind', '--chat', 'x', '--title', 'y', '--prompt', 'z'], /bind 不接受 --prompt/],
      [['chats', '--prompt', 'x'], /chats 不接受 --prompt/],
    ];
    for (const [args, error] of cases) {
      const result = await run(client.socket, args);
      assert.equal(result.code, 2, args.join(' '));
      assert.match(result.err, error, args.join(' '));
      assert.ok(result.err.endsWith(usage), args.join(' '));
    }
    assert.deepEqual(client.calls, []);
  } finally {
    await client.close();
  }
});
test('norn task --help describes open: its options, that the work goes to a new agent in a new topic, and what to do on each refusal', () => {
  for (const fact of [
    '  norn task open [--chat <聊天名称>] [--project <项目名称>] [--agent-config <配置名称>] --title <标题> --prompt <交接>',
    '--prompt',
    '所有者自己和机器人的单聊',
    '不要再运行 open',
    '有 N 个单聊',
    '没有可用的单聊',
    'prompt 超过',
    '告诉所有者新话题在哪个聊天里',
  ])
    assert.ok(usage.includes(fact), fact);
});
test('norn task chats and bind report options that do not belong to them with the usage and status 2 without calling Bridge, and a refusal of Bridge with status 1', async () => {
  const client = await fakeClient(() => {
    throw Error('没有名为「x」的聊天。现有的聊天：「私聊」');
  });
  try {
    const cases: [string[], RegExp][] = [
      [['bind', '--title', 'x'], /bind 需要 --chat/],
      [['bind', '--chat', 'x'], /bind 需要 --title/],
      [['bind', '--chat', ' ', '--title', 'x'], /--chat 不能为空/],
      [['bind', '--chat', 'x', '--title', ' '], /--title 不能为空/],
      [['bind', '--chat'], /--chat 缺少值/],
      [['bind', '--chat', 'x', '--title', 'y', '--reason', 'z'], /bind 不接受 --reason/],
      [['chats', '--chat', 'x'], /chats 不接受 --chat/],
      [['chats', 'extra'], /多余的参数：extra/],
      [['end', '--achieved', '--reason', 'x', '--chat', 'y'], /end 不接受 --chat/],
      [['end', '--achieved', '--reason', 'x', '--title', 'y'], /end 不接受 --title/],
    ];
    for (const [args, error] of cases) {
      const result = await run(client.socket, args);
      assert.equal(result.code, 2, args.join(' '));
      assert.equal(result.out, '');
      assert.match(result.err, error, args.join(' '));
      assert.ok(result.err.endsWith(usage), args.join(' '));
    }
    assert.deepEqual(client.calls, []);
    assert.deepEqual(await run(client.socket, ['bind', '--chat', 'x', '--title', 'y']), {
      code: 1,
      out: '',
      err: 'norn task: 没有名为「x」的聊天。现有的聊天：「私聊」\n',
    });
  } finally {
    await client.close();
  }
});
test('norn task --help describes chats and bind: their options, what to do on each refusal, and that they work in a pane that no topic holds', () => {
  for (const fact of [
    '  norn task chats',
    '  norn task bind --chat <聊天名称> --title <标题>',
    '--chat',
    '--title',
    '没有名为',
    '有 N 个聊天叫',
    '已停用，不能绑定',
    '已经属于一个飞书话题',
    '不是能绑定的 Agent',
    '机器人未能在这个聊天里发消息',
    'norn message attach',
    '所有者自己和机器人的单聊',
  ])
    assert.ok(usage.includes(fact), fact);
});
test('norn task ask --chat sends the chat, the title, the text and the agent to /tasks/ask and prints where the request went and that the replies come by themselves', async () => {
  const answer = { topicId: 't3', chat: '评审群', title: '评审 MR', rootMessageId: 'om_root' },
    client = await fakeClient(() => answer);
  try {
    const text = await run(
      client.socket,
      ['ask', '--chat', '评审群', '--title=评审 MR', '--text', '请评审 MR !12\n重点看登录'],
      {},
    );
    assert.deepEqual(text, {
      code: 0,
      out:
        '已在「评审群」发出请求，话题「评审 MR」，话题 ID t3。对方 Agent 的每次回复都会自动交给你，不要用读所有者飞书的 skill 去读；' +
        '要接着说，用 norn task ask --topic t3 --text <消息>。\n',
      err: '',
    });
    assert.deepEqual(await run(client.socket, ['ask', '--chat', 'c', '--title', 't', '--text', '--chat', '--json']), {
      code: 0,
      out: JSON.stringify(answer, null, 2) + '\n',
      err: '',
    });
    assert.deepEqual(client.calls, [
      [
        'tasks',
        {
          op: 'ask',
          caller: { agent: 'w1:p1' },
          body: { chat: '评审群', title: '评审 MR', text: '请评审 MR !12\n重点看登录' },
        },
        { timeoutMs: 60000 },
      ],
      [
        'tasks',
        { op: 'ask', caller: { agent: 'w1:p1' }, body: { chat: 'c', title: 't', text: '--chat' } },
        { timeoutMs: 60000 },
      ],
    ]);
  } finally {
    await client.close();
  }
});
test('norn task ask without --chat leaves the chat out, sends --project and --agent-config as project and agentConfig, and prints that the request went to a background session, with its id, naming its agent configuration when the request did', async () => {
  let answer: object = { topicId: 't4', title: '评审 MR', background: true, agentConfig: '评审用' };
  const client = await fakeClient(() => answer);
  try {
    const args = ['ask', '--project', 'webapp', '--agent-config=评审用', '--title', '评审 MR', '--text', '请评审'];
    assert.deepEqual(await run(client.socket, args), {
      code: 0,
      out:
        '已在后台把请求交给 Agent 配置「评审用」：会话「评审 MR」，ID t4。飞书里不会出现它，所有者在管理台的「会话」里看得到。' +
        '对方回应这条请求的每次回复，包括它请别的 Agent 帮忙、等结果回来以后接着写的，都会自动交给你，不要用读所有者飞书的 skill 去读；要接着说，用 norn task ask --topic t4 --text <消息>。\n',
      err: '',
    });
    answer = { topicId: 't5', title: 't', background: true };
    assert.deepEqual(await run(client.socket, ['ask', '--title', 't', '--text', 'x']), {
      code: 0,
      out:
        '已在后台提出请求，Bridge 会按请求选一套 Agent 配置：会话「t」，ID t5。飞书里不会出现它，所有者在管理台的「会话」里看得到。' +
        '对方回应这条请求的每次回复，包括它请别的 Agent 帮忙、等结果回来以后接着写的，都会自动交给你，不要用读所有者飞书的 skill 去读；要接着说，用 norn task ask --topic t5 --text <消息>。\n',
      err: '',
    });
    assert.deepEqual(client.calls, [
      [
        'tasks',
        {
          op: 'ask',
          caller: { agent: 'w1:p1' },
          body: { title: '评审 MR', text: '请评审', project: 'webapp', agentConfig: '评审用' },
        },
        { timeoutMs: 60000 },
      ],
      ['tasks', { op: 'ask', caller: { agent: 'w1:p1' }, body: { title: 't', text: 'x' } }, { timeoutMs: 60000 }],
    ]);
  } finally {
    await client.close();
  }
});
test('norn task ask --topic sends the topic and the text to /tasks/continue and prints where the message went and that the replies come by themselves', async () => {
  let answer: object = { topicId: 't3', chat: '评审群', title: '评审 MR', messageId: 'om_1' };
  const client = await fakeClient(() => answer);
  try {
    assert.deepEqual(await run(client.socket, ['ask', '--topic', 't3', '--text', '继续']), {
      code: 0,
      out: '已发到「评审群」的话题「评审 MR」。回复会自动交给你。\n',
      err: '',
    });
    answer = { topicId: 't4', title: '评审 MR', background: true };
    assert.deepEqual(await run(client.socket, ['ask', '--topic', 't4', '--text', '继续']), {
      code: 0,
      out: '已交给后台会话「评审 MR」。回复会自动交给你。\n',
      err: '',
    });
    assert.deepEqual(client.calls, [
      [
        'tasks',
        { op: 'continue', caller: { agent: 'w1:p1' }, body: { topic: 't3', text: '继续' } },
        { timeoutMs: 60000 },
      ],
      [
        'tasks',
        { op: 'continue', caller: { agent: 'w1:p1' }, body: { topic: 't4', text: '继续' } },
        { timeoutMs: 60000 },
      ],
    ]);
  } finally {
    await client.close();
  }
});
test('norn task ask reports a form that is neither of its two, a missing or blank option and options of other operations with the usage and status 2 without calling Bridge', async () => {
  const client = await fakeClient(() => ({}));
  try {
    const cases: [string[], RegExp][] = [
      [['ask', '--text', 'x'], /ask 提请求要给出 --title，接着问要给出 --topic/],
      [['ask', '--chat', 'c', '--text', 'x'], /ask 需要 --title/],
      [['ask', '--agent-config', 'c', '--text', 'x'], /ask 需要 --title/],
      [['ask', '--chat', 'c', '--title', 't'], /ask 需要 --text/],
      [['ask', '--chat', 'c', '--title', 't', '--text', ' '], /--text 不能为空/],
      [['ask', '--title', 't', '--text', 'x', '--chat', ' '], /--chat 不能为空/],
      [['ask', '--title', 't', '--text', 'x', '--project', ' '], /--project 不能为空/],
      [['ask', '--title', 't', '--text', 'x', '--agent-config', ' '], /--agent-config 不能为空/],
      [['ask', '--topic', ' ', '--text', 'x'], /--topic 不能为空/],
      ...['--chat', '--title', '--project', '--agent-config'].map((flag): [string[], RegExp] => [
        ['ask', '--topic', 't', '--text', 'x', flag, 'c'],
        /--topic 不能和 --chat、--title、--project、--agent-config 一起用/,
      ]),
      [['ask', '--topic', 't'], /ask 需要 --text/],
      [['ask', '--chat', 'c', '--title', 't', '--text', 'x', '--prompt', 'y'], /ask 不接受 --prompt/],
      [['open', '--title', 't', '--prompt', 'x', '--text', 'y'], /open 不接受 --text/],
      [['end', '--achieved', '--reason', 'x', '--topic', 't'], /end 不接受 --topic/],
    ];
    for (const [args, error] of cases) {
      const result = await run(client.socket, args);
      assert.equal(result.code, 2, args.join(' '));
      assert.match(result.err, error, args.join(' '));
      assert.ok(result.err.endsWith(usage), args.join(' '));
    }
    assert.deepEqual(client.calls, []);
  } finally {
    await client.close();
  }
});
test('norn task --help describes ask: both forms, that without a chat it asks a background session where Feishu shows nothing, that it takes the chat, the project and the configuration as open does, that the text is public to a chat, that the outcomes arrive by themselves, that --topic takes the id of a background session too, and what to do on each refusal', () => {
  for (const fact of [
    '  norn task ask [--chat <聊天名称>] [--project <项目名称>] [--agent-config <配置名称>] --title <标题> --text <请求>',
    '  norn task ask --topic <话题 ID | 会话 ID> --text <消息>',
    '--chat <聊天名称> open：选填',
    '--chat <聊天名称> ask：选填',
    '不写 --chat：请求在后台交给一个新的 Agent',
    '飞书里不出现它',
    '后台会话',
    '「[Bridge] 会话「<标题>」（ID <会话 ID>）」',
    '管理台的「会话」',
    '话题 ID，或者后台会话的 ID',
    // What the agent of a background ask may not do, and the refusals of continuing one.
    '是另一个 Agent 在后台请来的',
    '还在启动（ask --topic）',
    // An input that may not have reached the agent failed: even if it did, the reply of that turn never comes back, so it is sent again.
    '不确定 Agent 有没有收到，用 ask --topic 再说一次，说明这可能是重复的',
    '已经结束，不能接着说（ask --topic）',
    '--project <项目名称>       open、ask、delegate：选填',
    '--agent-config <配置名称>  open、ask、delegate：选填',
    'targets 列出 open 和 ask 的 --project',
    '有 N 个单聊、没有可用的单聊（open、ask）',
    '没有名为「…」的项目、没有名为「…」的 Agent 配置（open、ask）',
    '聊天里的人都能看到',
    '不要带所有者私下单聊里的内容',
    '不要用读所有者飞书的 skill 去读',
    '3000',
    '还没有飞书话题',
    '群成员开的话题、或者这一轮里有群成员的消息时，不能向别的聊天提请求（ask）',
    '群「…」只有所有者能开新话题，这次是替群成员开的（群成员开的话题、或者这一轮里有群成员的消息），所以不能开（open）',
    '不能接着问',
    // The widened --topic: it can reach a topic the caller never asked, taking its id from agents or list; who may send follows the
    // same line as agents and history; the sender's own tag names its topic instead of claiming it opened the target; only the one
    // reply that answers this message comes back, once; a group thread shows it to everyone; and it must not stand in for norn message.
    '--topic --text 的形式：给一个话题或后台会话的 Agent 发一条消息，ID 用 ask 输出的、norn task agents 和 list 列出的，或者交给你的消息开头写的',
    '会话 ID 和话题 ID 不同，两个都能用',
    '[来自话题「<你的话题标题>」的 Agent]',
    '只有回应这条消息的那一条回复（或者没能处理的原因）交给你一次',
    '不能把消息发给自己所在的话题或后台会话',
    '也不能发给常驻 Agent 的会话',
    '给你没问过的话题或后台会话发消息时，谁能发和 norn task agents、history 是同一条线',
    '不要用 norn message：那是以所有者的身份发消息，给另一个 Agent 下指示不该冒充所有者',
    '没有这个话题（ask --topic）',
    '不能把消息发给自己所在的话题（ask --topic）',
    '常驻 Agent 的会话不能作为目标（ask --topic）',
    '不能用 ask --topic 向没问过的话题发消息',
  ])
    assert.ok(usage.includes(fact), fact);
  // The old blanket refusal (only the asking topic may continue) no longer applies: the widened form may send to a topic it never asked.
  assert.ok(!usage.includes('只有提这个请求的话题能接着问'), '只有提这个请求的话题能接着问');
  // Background agents may open topics and ask in chats since topics run on sessions, so that refusal is gone.
  assert.ok(!usage.includes('后台会话里的 Agent 现在不能开飞书话题'), '后台会话里的 Agent 现在不能开飞书话题');
  // A request that cannot be continued is asked again in whichever chat fits, not necessarily one named with --chat.
  assert.ok(!usage.includes('ask --chat'), 'ask --chat');
});
test('norn task open sends --project and --agent-config as project and agentConfig, and says whether Bridge tells the caller how the new topic goes', async () => {
  let notifies = true;
  const answer = () => ({ topicId: 't2', chat: '私聊', title: '修登录问题', rootMessageId: 'om_root', notifies });
  const client = await fakeClient(answer);
  try {
    const args = ['open', '--title', '修登录问题', '--prompt', 'x', '--project', 'webapp', '--agent-config=评审用'];
    const told = await run(client.socket, args);
    assert.deepEqual(told, {
      code: 0,
      out:
        '已开话题「修登录问题」，在「私聊」里，话题 ID t2。新的 Agent 正在按你写的交接开始做。' +
        '它的任务结束、它在终端里等待操作、意外退出、没能启动或者结束了一轮却没有回复时，Bridge 会把通知交给你，不用去查看。' +
        '告诉所有者新话题在哪个聊天里、标题是什么；不要再运行 open。\n',
      err: '',
    });
    notifies = false;
    const untold = await run(client.socket, args);
    assert.match(untold.out, /你不在飞书话题里，不会收到它的任何消息/);
    assert.deepEqual(client.calls[0][1], {
      op: 'open',
      caller: { agent: 'w1:p1' },
      body: { title: '修登录问题', prompt: 'x', project: 'webapp', agentConfig: '评审用' },
    });
    for (const [flag, error] of [
      ['--project', /--project 不能为空/],
      ['--agent-config', /--agent-config 不能为空/],
    ] as const) {
      const result = await run(client.socket, ['open', '--title', 't', '--prompt', 'x', flag, ' ']);
      assert.equal(result.code, 2);
      assert.match(result.err, error);
    }
    assert.equal(client.calls.length, 2);
  } finally {
    await client.close();
  }
});
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
test('norn task list, agents and history print the link of a topic when the answer has one', async () => {
  const url = 'https://applink.feishu.cn/client/thread/open?open_chat_id=oc_1&open_thread_id=omt_1';
  const listed = { title: '修登录', topicId: 't1', chat: '私聊', status: '运行中', task: '进行中', url };
  const topic = { title: '修登录', chat: '私聊', topicId: 't1', task: '进行中', url };
  const answers = {
    list: { topics: [listed], earlier: 0 },
    agents: { agents: [{ id: 't1', machine: 'machine-b', kind: 'Claude', status: '空闲', topic }] },
    history: {
      id: 't1',
      machine: 'machine-b',
      kind: 'Claude',
      url,
      entries: [{ from: 'owner', text: '在吗', truncated: false }],
      incomplete: false,
    },
  };
  const client = await fakeClient((call) => answers[call as keyof typeof answers]);
  try {
    assert.match((await run(client.socket, ['list'])).out, new RegExp(`任务进行中，话题链接 ${escaped(url)}\n`));
    assert.match((await run(client.socket, ['agents'])).out, new RegExp(`任务进行中，话题链接 ${escaped(url)}\n`));
    assert.match((await run(client.socket, ['history', 't1'])).out, new RegExp(`\n话题链接：${escaped(url)}\n`));
  } finally {
    await client.close();
  }
});
test('norn task list asks /tasks/list and prints each topic that the caller opened with its chat, id, state and task, or that there is none', async () => {
  let topics = [
    { title: '修登录', topicId: 't1', chat: '私聊', status: '运行中', task: '进行中' },
    { title: '写周报', topicId: 't2', chat: '产品群', status: 'Agent 已退出', task: '已完成' },
  ];
  let earlier = 0;
  const client = await fakeClient(() => ({ topics, earlier }));
  try {
    assert.deepEqual(await run(client.socket, ['list']), {
      code: 0,
      out: [
        '你开过的话题：',
        '  「修登录」  在「私聊」，话题 ID t1，运行中，任务进行中',
        '  「写周报」  在「产品群」，话题 ID t2，Agent 已退出，任务已完成',
        '',
      ].join('\n'),
      err: '',
    });
    assert.equal(
      (await run(client.socket, ['list', '--json'])).out,
      JSON.stringify({ topics, earlier }, null, 2) + '\n',
    );
    earlier = 3;
    assert.match((await run(client.socket, ['list'])).out, /任务已完成\n另有 3 个更早结束的话题没有列出。\n$/);
    topics = [];
    assert.equal(
      (await run(client.socket, ['list'])).out,
      '你开过的话题都已经结束超过 7 天。\n另有 3 个更早结束的话题没有列出。\n',
    );
    earlier = 0;
    assert.equal((await run(client.socket, ['list'])).out, '你还没有开过话题。\n');
    assert.deepEqual(client.calls[0], [
      'tasks',
      { op: 'list', caller: { agent: 'w1:p1' }, body: {} },
      { timeoutMs: 60000 },
    ]);
    const wrong = await run(client.socket, ['list', '--title', 'x']);
    assert.equal(wrong.code, 2);
    assert.match(wrong.err, /list 不接受 --title/);
  } finally {
    await client.close();
  }
});
test('norn task targets asks /tasks/targets and prints the projects and the agent configurations that open and ask can name, or that none can start', async () => {
  let configs = [
    { name: 'machine-b · Claude', machine: 'machine-b', kind: 'Claude', description: '' },
    { name: '评审用', machine: 'machine-b', kind: 'Codex', description: '评审合并请求' },
  ];
  const projects = [
    { name: 'work', description: '' },
    { name: 'webapp', description: '示例应用' },
  ];
  const client = await fakeClient(() => ({ projects, configs }));
  try {
    assert.deepEqual(await run(client.socket, ['targets']), {
      code: 0,
      out: [
        'open 和 ask 的 --project 可以用的项目（写完整的名称）：',
        '  「work」',
        '  「webapp」  示例应用',
        'open 和 ask 的 --agent-config 现在能启动的 Agent 配置（写完整的名称）：',
        '  「machine-b · Claude」  machine-b 上的 Claude',
        '  「评审用」  machine-b 上的 Codex：评审合并请求',
        '',
      ].join('\n'),
      err: '',
    });
    configs = [];
    assert.match(
      (await run(client.socket, ['targets'])).out,
      /现在没有能启动的 Agent 配置：.*open 和 ask 开的话题也启动不了，告诉所有者/,
    );
    assert.deepEqual(client.calls[0], [
      'tasks',
      { op: 'targets', caller: { agent: 'w1:p1' }, body: {} },
      { timeoutMs: 60000 },
    ]);
  } finally {
    await client.close();
  }
});
test('norn task --help describes --project, --agent-config, list and targets, the hand-offs that an opening agent gets in full and in brief, that background agents may open and ask in a chat, and what to do on each refusal', () => {
  for (const fact of [
    '  norn task list [--json]',
    '  norn task targets [--json]',
    '--project <项目名称>',
    '--agent-config <配置名称>',
    '「[Bridge] 会话「<标题>」（ID <会话 ID>）报告了结果：已完成。<原因>」',
    '「[Bridge] 会话（ID <会话 ID>）」',
    '你自己是后台会话里的 Agent 时，open、写不写 --chat 的 ask 和 list 都能用',
    '没有名为「…」的项目',
    '没有名为「…」的 Agent 配置',
    '所在的机器不在线',
    '没有对群成员开放',
    '固定用 Agent 配置',
    '的话题都在项目',
    '最近 7 天',
    '常驻 Agent 的会话不用结束任务',
  ])
    assert.ok(usage.includes(fact), fact);
  // The texts of topics before they ran on sessions are gone, and so is the rule that kept background agents from opening topics.
  for (const gone of ['[Bridge] 你开的话题', '[Bridge] 你在「…」问的话题', '现在还不能用 open'])
    assert.ok(!usage.includes(gone), gone);
});
test('norn task waiting asks /tasks/waiting and prints what waits on the owner and what the owner waits on, each item with its topic and its time, or that there is nothing', async () => {
  // A day long past, so that each time is printed with its date, whatever day the test runs on.
  const at = new Date(2020, 0, 2, 9, 30).getTime();
  const alarms = { topicId: 't1', title: '排查告警', chat: '个人助手' },
    review = { topicId: 't2', title: '评审改动', chat: '' };
  let view = {
    onOwner: {
      items: [
        { kind: 'blocked', topic: alarms },
        { kind: 'request', topic: alarms, request: '权限确认 · Bash' },
        {
          kind: 'draft',
          topic: alarms,
          draftId: 'd1',
          to: '王五',
          direct: true,
          text: '周报今天发',
          failure: '发送失败：所有者通道拒绝了这次发送',
          since: at,
        },
        {
          kind: 'draft',
          topic: alarms,
          draftId: 'd2',
          to: 'GEO 小分队',
          direct: false,
          text: '告警已经恢复',
          since: at,
        },
        {
          kind: 'proposal',
          topic: alarms,
          change: 's1234567',
          name: '日报整理',
          schedule: '每天 09:00',
          task: '整理日报',
          since: at,
          expiresAt: at + 30 * 60000,
        },
      ],
      more: 2,
    },
    ownerOn: {
      items: [
        { kind: 'ask', topic: review, askers: [alarms], status: '运行中', since: at },
        { kind: 'topic', topic: { topicId: 't3', title: '整理周报', chat: '私聊' }, status: '空闲', activeAt: at },
      ],
      more: 0,
    },
  };
  const client = await fakeClient(() => view);
  try {
    assert.deepEqual(await run(client.socket, ['waiting']), {
      code: 0,
      out: [
        '在等所有者处理的事：',
        '- 话题「排查告警」（在「个人助手」，话题 ID t1）的 Agent 正在终端里等待操作，要所有者到终端里处理。',
        '- 话题「排查告警」（在「个人助手」，话题 ID t1）有一张「权限确认 · Bash」卡片在等所有者点。',
        '- 话题「排查告警」（在「个人助手」，话题 ID t1）起草的消息在等所有者确认：发给王五的私聊，「周报今天发」，1月2日 09:30 起草。发送失败：所有者通道拒绝了这次发送。',
        '- 话题「排查告警」（在「个人助手」，话题 ID t1）起草的消息在等所有者确认：发到「GEO 小分队」，「告警已经恢复」，1月2日 09:30 起草。',
        '- 话题「排查告警」（在「个人助手」，话题 ID t1）提交的定时任务在等所有者点确认：修改定时任务「日报整理」（s1234567），每天 09:00，「整理日报」，1月2日 09:30 发出卡片，1月2日 10:00 过期。',
        '另外还有 2 项没有列出。',
        '',
        '所有者在等的事：',
        '- 话题「排查告警」（在「个人助手」，话题 ID t1）的 Agent 请后台会话「评审改动」（ID t2）做的事还没有回复：运行中，最近一次交给它消息是 1月2日 09:30。',
        '- 话题「整理周报」（在「私聊」，话题 ID t3）：空闲，最近活动 1月2日 09:30。',
        '',
      ].join('\n'),
      err: '',
    });
    assert.deepEqual(client.calls[0], [
      'tasks',
      { op: 'waiting', caller: { agent: 'w1:p1' }, body: {} },
      { timeoutMs: 60000 },
    ]);
    assert.equal((await run(client.socket, ['waiting', '--json'])).out, JSON.stringify(view, null, 2) + '\n');
    view = { onOwner: { items: [], more: 0 }, ownerOn: { items: [], more: 0 } };
    assert.equal((await run(client.socket, ['waiting'])).out, '在等所有者处理的事：没有。\n\n所有者在等的事：没有。\n');
    const wrong = await run(client.socket, ['waiting', '--title', 'x']);
    assert.equal(wrong.code, 2);
    assert.match(wrong.err, /waiting 不接受 --title/);
  } finally {
    await client.close();
  }
});
test('norn task --help describes waiting: what it lists, when to use it, that it is a snapshot, who may use it and what to do on each refusal', () => {
  for (const fact of [
    '  norn task waiting [--json]',
    '卡在终端里等待操作的 Agent',
    '还没有回复的请求',
    '提醒',
    '不要为了等结果反复运行',
    '群成员都能 @机器人 的群的话题里的 Agent 不能用 norn task waiting',
    '这个话题的回复会转到群成员都能 @机器人 的群里的话题',
    '后台会话里的 Agent 不能用 norn task waiting',
    '自动化任务运行里的 Agent 不能用 norn task waiting',
    '接口运行里的 Agent 不能用 norn task waiting',
  ])
    assert.ok(usage.includes(fact), fact);
});
const entry = (from: 'owner' | 'agent', at: string, text: string, truncated: false | 'end' = false) => ({
  from,
  at,
  text,
  truncated,
});
test('norn task agents asks /tasks/agents and prints one line per agent with its id, machine, kind and status, and the topic or the name and directory', async () => {
  let agents: object[] = [
    {
      id: 'k7',
      machine: 'machine-b',
      kind: 'Claude',
      status: '工作中',
      topic: { title: '修登录', chat: '个人助手', topicId: 'k7', task: '进行中' },
    },
    { id: 'machine-b/w2:p3', machine: 'machine-b', kind: 'Codex', status: '空闲', name: 'review', cwd: '/srv/tools' },
    { id: 'machine-c/w1:p1', machine: 'machine-c', kind: '未知类型', status: '状态未知' },
  ];
  const client = await fakeClient(() => ({ agents }));
  try {
    assert.deepEqual(await run(client.socket, ['agents']), {
      code: 0,
      out:
        'Bridge 现在看到的 Agent（history 要写最前面的 ID）：\n' +
        '  k7  machine-b 上的 Claude，工作中；话题「修登录」，在「个人助手」，任务进行中\n' +
        '  machine-b/w2:p3  machine-b 上的 Codex，空闲；名称 review，目录 /srv/tools\n' +
        '  machine-c/w1:p1  machine-c 上的 未知类型，状态未知\n',
      err: '',
    });
    assert.deepEqual(client.calls[0], [
      'tasks',
      { op: 'agents', caller: { agent: 'w1:p1' }, body: {} },
      { timeoutMs: 60000 },
    ]);
    assert.equal((await run(client.socket, ['agents', '--json'])).out, JSON.stringify({ agents }, null, 2) + '\n');
    agents = [];
    assert.match((await run(client.socket, ['agents'])).out, /现在没有看到在线机器上的 Agent/);
  } finally {
    await client.close();
  }
});
test('norn task history asks /tasks/history with the id and the limit and prints the entries oldest first with their time, who said them and that a text was cut', async () => {
  const entries = [
    entry('owner', '2026-12-09T10:00:00.000Z', '修一下登录页'),
    entry('agent', '2026-12-09T10:05:00.000Z', '已经修好了', 'end'),
  ];
  const client = await fakeClient(() => ({
    id: 'k7',
    machine: 'machine-b',
    kind: 'Claude',
    entries,
    incomplete: false,
  }));
  try {
    assert.deepEqual(await run(client.socket, ['history', 'k7', '--limit', '5']), {
      code: 0,
      out:
        'k7（machine-b 上的 Claude）最近 2 条对话，从旧到新：\n\n' +
        '[2026-12-09T10:00:00.000Z] 所有者：\n修一下登录页\n\n' +
        '[2026-12-09T10:05:00.000Z] Agent：\n已经修好了\n（这条太长，只显示了开头）\n',
      err: '',
    });
    assert.deepEqual(client.calls[0], [
      'tasks',
      { op: 'history', caller: { agent: 'w1:p1' }, body: { target: 'k7', limit: 5 } },
      { timeoutMs: 60000 },
    ]);
    await run(client.socket, ['history', 'machine-b/w2:p3']);
    assert.deepEqual(client.calls[1][1], {
      op: 'history',
      caller: { agent: 'w1:p1' },
      body: { target: 'machine-b/w2:p3' },
    });
    assert.equal((await run(client.socket, ['history', 'k7', '--json'])).out.includes('"incomplete": false'), true);
  } finally {
    await client.close();
  }
});
test('norn task history says when a session has no conversation yet, and when the client could not read as far back as the limit', async () => {
  let answer = { id: 'k7', machine: 'machine-b', kind: 'Claude', entries: [] as object[], incomplete: false };
  const client = await fakeClient(() => answer);
  try {
    assert.match((await run(client.socket, ['history', 'k7'])).out, /这个会话里还没有对话/);
    answer = { ...answer, entries: [entry('owner', '2026-12-09T10:00:00.000Z', '你好')], incomplete: true };
    assert.match((await run(client.socket, ['history', 'k7'])).out, /没有读满 10 条：.*只读了/);
  } finally {
    await client.close();
  }
});
test('norn task history and agents send the request without an agent when the runtime cannot tell which agent runs the command, which the other operations refuse before they reach Bridge', async () => {
  const client = await fakeClient((op) =>
    op === 'agents'
      ? { agents: [] }
      : { id: 'k7', machine: 'machine-b', kind: 'Claude', entries: [], incomplete: false },
  );
  try {
    const unknown = { FAKE_AGENT: '' };
    assert.equal((await run(client.socket, ['agents'], unknown)).code, 0);
    assert.equal((await run(client.socket, ['history', 'k7'], unknown)).code, 0);
    assert.deepEqual(
      client.calls.map((c) => c[1]),
      [
        { op: 'agents', body: {}, caller: { reason: 'no agent runs this command' } },
        { op: 'history', body: { target: 'k7' }, caller: { reason: 'no agent runs this command' } },
      ],
    );
    for (const op of ['chats', 'targets', 'list']) {
      const refused = await run(client.socket, [op], unknown);
      assert.deepEqual([refused.code, refused.err], [1, 'norn task: no agent runs this command\n']);
    }
    assert.equal(client.calls.length, 2);
  } finally {
    await client.close();
  }
});
test('norn task history reports a missing id, a limit that is not 1 to 100 and options of other operations with the usage and status 2 without calling Bridge', async () => {
  const client = await fakeClient();
  try {
    const cases: [string[], RegExp][] = [
      [['history'], /history 需要 话题 ID 或 Agent ID/],
      [['history', 'k7', 'k8'], /多余的参数：k8/],
      [['history', 'k7', '--limit', '0'], /--limit 要是 1 到 100 的整数/],
      [['history', 'k7', '--limit', '101'], /--limit 要是 1 到 100 的整数/],
      [['history', 'k7', '--limit', '3x'], /--limit 要是 1 到 100 的整数/],
      [['history', 'k7', '--chat', 'x'], /history 不接受 --chat/],
      [['agents', 'k7'], /多余的参数：k7/],
      [['agents', '--limit', '3'], /agents 不接受 --limit/],
      [['end', '--achieved', '--reason', 'x', 'k7'], /多余的参数：k7/],
    ];
    for (const [args, error] of cases) {
      const result = await run(client.socket, args);
      assert.equal(result.code, 2, args.join(' '));
      assert.match(result.err, error, args.join(' '));
      assert.ok(result.err.endsWith(usage), args.join(' '));
    }
    assert.deepEqual(client.calls, []);
  } finally {
    await client.close();
  }
});
test('norn task --help describes agents and history: what they are for, the ids, the limit, who may use them, and what to do on each refusal', () => {
  for (const fact of [
    '  norn task agents [--json]',
    '  norn task history <话题 ID | Agent ID> [--limit <N>] [--json]',
    '--limit <N>',
    '不要为了等结果反复运行',
    '群聊的话题里的 Agent 不能用 agents 和 history',
    '后台会话里的 Agent 不能用 agents 和 history',
    '自动化任务运行里的 Agent 不能用 agents 和 history',
    '没有这个话题或 Agent',
    '客户端不在线',
    '没有找到这个会话的对话记录',
  ])
    assert.ok(usage.includes(fact), fact);
});
test('norn task delegate sends the title, the text, --project and --agent-config to /tasks/delegate and prints that the work went to a background session whose replies do not come back, what does, and how to add to it', async () => {
  let answer: object = { topicId: 't6', title: '修登录', agentConfig: '实现用' };
  const client = await fakeClient(() => answer);
  try {
    const args = [
      'delegate',
      '--project',
      'webapp',
      '--agent-config=实现用',
      '--title',
      '修登录',
      '--text',
      '把登录修好',
    ];
    const told =
      '它的回复不会交给你。它做完或者放弃时用 norn task end 汇报，汇报和那一轮的最终回复会交给你一次；' +
      '它中途退出、没能启动、停在终端里、在等权限或提问的回答、所在的机器连不上或者会话结束时，Bridge 也会告诉你一次。' +
      '这些都会自己来，不用查看，也不要用读所有者飞书的 skill 去读；要追加要求，用 norn task delegate --topic';
    assert.deepEqual(await run(client.socket, args), {
      code: 0,
      out:
        '已在后台把这件事交办给 Agent 配置「实现用」：会话「修登录」，ID t6。飞书里不会出现它，所有者在管理台的「会话」里看得到。' +
        `${told} t6 --text <要求>。\n`,
      err: '',
    });
    answer = { topicId: 't7', title: 't' };
    assert.deepEqual(await run(client.socket, ['delegate', '--title', 't', '--text', 'x']), {
      code: 0,
      out:
        '已在后台把这件事交办出去，Bridge 会按要做的事选一套 Agent 配置：会话「t」，ID t7。飞书里不会出现它，所有者在管理台的「会话」里看得到。' +
        `${told} t7 --text <要求>。\n`,
      err: '',
    });
    answer = { topicId: 't7', title: 't' };
    assert.deepEqual(await run(client.socket, ['delegate', '--topic', 't7', '--text', '再加上注销']), {
      code: 0,
      out: '已把追加的要求交给后台会话「t」。它的回复同样不会交给你，它再用 norn task end 汇报时，汇报会交给你。\n',
      err: '',
    });
    assert.deepEqual(client.calls, [
      [
        'tasks',
        {
          op: 'delegate',
          caller: { agent: 'w1:p1' },
          body: { title: '修登录', text: '把登录修好', project: 'webapp', agentConfig: '实现用' },
        },
        { timeoutMs: 60000 },
      ],
      ['tasks', { op: 'delegate', caller: { agent: 'w1:p1' }, body: { title: 't', text: 'x' } }, { timeoutMs: 60000 }],
      [
        'tasks',
        { op: 'delegate', caller: { agent: 'w1:p1' }, body: { topic: 't7', text: '再加上注销' } },
        { timeoutMs: 60000 },
      ],
    ]);
  } finally {
    await client.close();
  }
});
test('norn task delegate reports a form that is neither of its two, a missing or blank option and options of other operations with the usage and status 2 without calling Bridge', async () => {
  const client = await fakeClient(() => ({}));
  try {
    const cases: [string[], RegExp][] = [
      [['delegate', '--text', 'x'], /delegate 交办要给出 --title，追加要求要给出 --topic/],
      [['delegate', '--title', 't'], /delegate 需要 --text/],
      [['delegate', '--title', 't', '--text', ' '], /--text 不能为空/],
      [['delegate', '--title', 't', '--text', 'x', '--project', ' '], /--project 不能为空/],
      [['delegate', '--topic', ' ', '--text', 'x'], /--topic 不能为空/],
      [['delegate', '--topic', 't'], /delegate 需要 --text/],
      ...['--title', '--project', '--agent-config'].map((flag): [string[], RegExp] => [
        ['delegate', '--topic', 't', '--text', 'x', flag, 'c'],
        /--topic 不能和 --title、--project、--agent-config 一起用/,
      ]),
      [['delegate', '--chat', 'c', '--title', 't', '--text', 'x'], /delegate 不接受 --chat/],
      [['delegate', '--title', 't', '--prompt', 'x'], /delegate 不接受 --prompt/],
    ];
    for (const [args, error] of cases) {
      const result = await run(client.socket, args);
      assert.equal(result.code, 2, args.join(' '));
      assert.match(result.err, error, args.join(' '));
      assert.ok(result.err.endsWith(usage), args.join(' '));
    }
    assert.deepEqual(client.calls, []);
  } finally {
    await client.close();
  }
});
test('norn task end from the agent of a delegation prints that the report reaches the delegating agent with the final reply when the turn ends', async () => {
  const client = await fakeClient((_op, body) => ({
    ask: 'k1',
    delegated: true,
    outcome: (body as { outcome: string }).outcome,
    reason: (body as { reason: string }).reason,
  }));
  try {
    assert.deepEqual(await run(client.socket, ['end', '--achieved', '--reason', '登录修好了']), {
      code: 0,
      out: '已记下汇报（已完成）：登录修好了。它会在这一轮结束时，连同这一轮的最终回复，交给交办给你的 Agent；之后照常写最终回复。\n',
      err: '',
    });
    const dropped = await run(client.socket, ['end', '--dropped', '--reason', '没有权限']);
    assert.match(dropped.out, /^已记下汇报（已放弃）：没有权限。/);
  } finally {
    await client.close();
  }
});
test('norn task --help describes delegate: both forms, that it is for work that takes its own time while ask is for an answer, that the replies do not come back and what does, the contract of the delegated agent, and what to do on each refusal', () => {
  for (const fact of [
    '  norn task delegate [--project <项目名称>] [--agent-config <配置名称>] --title <标题> --text <要做的事>',
    '  norn task delegate --topic <会话 ID> --text <追加的要求>',
    // When to choose it over ask.
    '要拿一个回答（评审、诊断、回答问题）用 ask',
    '交给别的 Agent 自己做完、可能要很久（实现、带着别的 Agent 做、等部署和测试）的事用 delegate',
    // What comes back, and what does not.
    '它的回复和过程都不会交给你',
    '汇报和那一轮的最终回复交给你一次',
    '报告了结果：已完成。<原因>',
    '这一轮的最终回复：',
    '中途退出、没能启动、停在终端里、在等权限或提问的回答、所在的机器连不上、会话结束',
    // What the delegated agent is told and may do.
    '在后台会话里被交办了一件事',
    '[你交办的会话「<标题>」（ID <会话 ID>）的 Agent]',
    '空闲了 10 分钟',
    // Options and refusals.
    '--text <文字>    ask、delegate：必填',
    '--topic <ID>     ask、delegate',
    '--project <项目名称>       open、ask、delegate：选填',
    '--agent-config <配置名称>  open、ask、delegate：选填',
    '没有这个交办出去的后台会话（delegate --topic）',
    '是用 norn task ask 提的请求，不是交办（delegate --topic）',
    '不是你交办的（delegate --topic）',
    '群成员开的话题、或者这一轮里有群成员的消息时，不能交办（delegate）',
  ])
    assert.ok(usage.includes(fact), fact);
});
test('norn task ref sends the link and the label to /tasks/ref and prints the links that the task holds, saying when other tasks hold the same link and when the events come without their content; refs and unref list what is left', async () => {
  // A day long past, so that each time is printed with its date, whatever day the test runs on.
  const at = new Date(2020, 0, 2, 9, 30).getTime();
  const mr = 'https://code.example.com/team/app/merge_requests/12';
  const pipeline = 'https://ci.example.com/pipelines/7';
  let shared = 0;
  let withoutContent = false;
  const refs = [
    { url: mr, label: '登录修复', at },
    { url: pipeline, at, deliveredAt: at + 3600000 },
  ];
  const client = await fakeClient((op) =>
    op === 'ref'
      ? { url: mr, shared, ...(withoutContent && { withoutContent }), refs }
      : op === 'unref'
        ? { removed: 1, refs: refs.slice(1) }
        : { refs },
  );
  try {
    const held = [
      '这个任务挂着的链接：',
      `  ${mr}（登录修复）  1月2日 09:30 挂上，还没有收到过事件`,
      `  ${pipeline}  1月2日 09:30 挂上，最近一次收到事件是 1月2日 10:30`,
    ];
    const attached = await run(client.socket, ['ref', '--url', mr, '--label', '登录修复']);
    assert.deepEqual(attached, {
      code: 0,
      out: [`已挂上 ${mr}。外部系统关于它的变化会作为以「[Bridge] 外部事件」开头的消息交给你。`, ...held, ''].join(
        '\n',
      ),
      err: '',
    });
    shared = 2;
    assert.match(
      (await run(client.socket, ['ref', '--url', mr])).out,
      /交给你。\n另有 2 个任务挂了同一个链接，同一个事件会交给你们每一个。\n这个任务挂着的链接：/,
    );
    // A task whose replies the members of a group read is told that its events come without their content.
    withoutContent = true;
    assert.match(
      (await run(client.socket, ['ref', '--url', mr])).out,
      /^已挂上 .*。外部系统关于它的变化会作为以「\[Bridge\] 外部事件」开头的消息交给你。\n群成员看得到这个任务的回复，所以消息里不带事件的内容，只说你挂的哪些链接有变化，收到后自己到来源去看。\n另有 2 个任务/,
    );
    assert.equal((await run(client.socket, ['refs'])).out, [...held, ''].join('\n'));
    assert.equal(
      (await run(client.socket, ['unref', '--url', mr])).out,
      ['已去掉 1 个链接。', '这个任务挂着的链接：', held[2], ''].join('\n'),
    );
    assert.equal((await run(client.socket, ['unref', '--all'])).code, 0);
    assert.equal((await run(client.socket, ['refs', '--json'])).out, JSON.stringify({ refs }, null, 2) + '\n');
    assert.deepEqual(
      client.calls.map((call) => [call[1].op, call[1].body]),
      [
        ['ref', { url: mr, label: '登录修复' }],
        ['ref', { url: mr }],
        ['ref', { url: mr }],
        ['refs', {}],
        ['unref', { url: mr }],
        ['unref', { all: true }],
        ['refs', {}],
      ],
    );
  } finally {
    await client.close();
  }
});
test('norn task refs prints that the task holds no link when it holds none', async () => {
  const client = await fakeClient(() => ({ refs: [] }));
  try {
    assert.equal((await run(client.socket, ['refs'])).out, '这个任务没有挂链接。\n');
  } finally {
    await client.close();
  }
});
test('norn task ref, unref and refs report a missing or blank link or label, unref without exactly one of --url and --all, and options of other operations with the usage and status 2 without calling Bridge', async () => {
  const client = await fakeClient();
  try {
    for (const [args, error] of [
      [['ref'], /ref 需要 --url/],
      [['ref', '--url', ' '], /--url 不能为空/],
      [['ref', '--url', 'https://code.example.com/x', '--label', ''], /--label 不能为空/],
      [['ref', '--url', 'https://code.example.com/x', '--all'], /ref 不接受 --all/],
      [['unref'], /unref 要给出 --url 或 --all，只能给一个/],
      [['unref', '--url', 'https://code.example.com/x', '--all'], /unref 要给出 --url 或 --all，只能给一个/],
      [['unref', '--label', 'x', '--all'], /unref 不接受 --label/],
      [['refs', '--url', 'https://code.example.com/x'], /refs 不接受 --url/],
      [['end', '--achieved', '--reason', 'x', '--all'], /end 不接受 --all/],
    ] as const) {
      const r = await run(client.socket, [...args]);
      assert.equal(r.code, 2, args.join(' '));
      assert.match(r.err, error);
      assert.ok(r.err.includes(usage));
    }
    assert.deepEqual(client.calls, []);
  } finally {
    await client.close();
  }
});
test('norn task --help describes ref, unref and refs: what to attach, how links match, who gets an event, who may hold links, and what to do on each refusal', () => {
  for (const fact of [
    '  norn task ref --url <链接> [--label <说明>] [--json]',
    '  norn task unref (--url <链接> | --all) [--json]',
    '  norn task refs [--json]',
    '「[Bridge] 外部事件」',
    '不挂仓库或服务的首页',
    '子页面',
    '只交给挂得最具体的任务',
    '同样具体的几个任务都会收到',
    '一个任务最多挂 20 个',
    '常驻 Agent 不能挂链接',
    '独立运行里的 Agent 不能挂链接',
    '接口运行里的 Agent 不能挂链接',
    '任务已经结束，或者已经用 norn task end 报告了结束',
    '你的话题在群里所有人都能 @ 机器人的群里，或者你的结论一路往上会转到这种群里',
    '事件的内容，只说你挂的哪些链接有变化，收到后自己到来源去看',
    '这个后台会话的结论要交给的一方已经不在或者已经结束',
    'url 只有站点的地址，没有路径和查询参数',
    '#/ 或 #!/ 开头的部分是页面的路由',
    '这个任务没有挂这个链接',
  ])
    assert.ok(usage.includes(fact), fact);
});
