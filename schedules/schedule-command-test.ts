import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import { parse as parseCommand, usage } from './schedule-command.ts';
import { assert, at, fakeClient, schedule } from '../testing/fixtures.ts';
const sid = (n: number) => `${n}0000000-0000-4000-8000-00000000000${n}`.slice(0, 36);
test('norn schedule reads its operation, the id and options in any order, with a value after the option or after =; anything else is a usage error', () => {
  assert.deepEqual(
    parseCommand([
      'add',
      '--name=每日提交总结',
      '--cron',
      '30 9 * * 1-5',
      '--mode=run',
      '--task',
      '--看起来像选项',
      '--tz',
      'UTC',
      '--json',
    ]),
    {
      op: 'add',
      json: true,
      name: '每日提交总结',
      cron: '30 9 * * 1-5',
      mode: 'run',
      task: '--看起来像选项',
      timeZone: 'UTC',
    },
  );
  assert.deepEqual(parseCommand(['send', '--text', '告警：错误率升高']), {
    op: 'send',
    json: false,
    text: '告警：错误率升高',
  });
  assert.deepEqual(parseCommand(['pause', '1a2b3c4d', '--agent', 'w1:p2']), {
    op: 'pause',
    id: '1a2b3c4d',
    json: false,
    agent: 'w1:p2',
  });
  assert.deepEqual(parseCommand(['--help']), { json: false, help: true });
  // The machine is the one it runs on, which its client vouches for: no option names another.
  for (const [args, error] of [
    [['add', '--cron'], /--cron 缺少值/],
    [['list', '--loop'], /未知的参数：--loop/],
    [['pause', 'a', 'b'], /多余的参数：b/],
    [['list', '--machine', 'machine-b'], /未知的参数：--machine/],
    [['--stdin', 'list'], /未知的参数：--stdin/],
  ] satisfies [string[], RegExp][])
    assert.throws(() => parseCommand(args), error, args.join(' '));
});
test('norn schedule sends its request to the Bridge client of its machine with the pane and the Herdr session of its agent and the time zone of its machine, and prints what Bridge answers for the agent to read, or the answer itself with --json', async () => {
  const due = (iso: string) => at(iso);
  const list = {
    binding: { id: 'b', name: '个人助手' },
    topicId: 't1',
    schedules: [
      {
        id: sid(1),
        bindingId: 'b',
        mode: 'run',
        name: '每日提交总结',
        cron: '30 9 * * 1-5',
        timeZone: 'Asia/Shanghai',
        task: '总结昨天的提交\n第二行',
        paused: false,
        next: due('2026-11-09T09:30:00+08:00'),
        phrase: '每周一至周五 09:30',
      },
      {
        id: sid(2),
        bindingId: 'b',
        mode: 'into',
        topicId: 't1',
        here: true,
        topicTitle: '看看',
        cron: '0 18 * * *',
        timeZone: 'Asia/Shanghai',
        task: '看一下',
        paused: true,
        next: null,
        phrase: '每天 18:00',
      },
      {
        id: sid(3),
        bindingId: 'b',
        mode: 'into',
        topicId: 't2',
        here: false,
        topicTitle: '另一个话题',
        cron: '0 8 * * *',
        timeZone: 'UTC',
        task: 'x'.repeat(300),
        paused: false,
        next: null,
        phrase: '每天 08:00',
      },
      {
        id: sid(4),
        bindingId: 'b',
        mode: 'run',
        trigger: 'message',
        name: '告警处理',
        task: '看一下告警',
        paused: false,
        next: null,
        phrase: '群里其他机器人',
      },
    ],
  };
  const [first] = list.schedules,
    runs = {
      schedule: first,
      runs: [
        {
          due: due('2026-11-06T09:30:00+08:00'),
          at: due('2026-11-06T09:30:05+08:00'),
          outcome: 'started',
          n: 1,
          topicId: 't3',
        },
        {
          due: due('2026-11-09T09:30:00+08:00'),
          at: due('2026-11-09T10:15:00+08:00'),
          outcome: 'started',
          n: 2,
          topicId: 't4',
        },
        {
          due: due('2026-11-10T09:30:00+08:00'),
          at: due('2026-11-10T09:30:00+08:00'),
          outcome: 'skipped',
          reason: '上一次运行还没有结束',
        },
        {
          due: due('2026-11-11T09:30:00+08:00'),
          last: due('2026-11-12T09:30:00+08:00'),
          at: due('2026-11-12T12:00:00+08:00'),
          outcome: 'missed',
          reason: 'Bridge 当时没有运行',
        },
        {
          due: due('2026-11-13T09:30:00+08:00'),
          at: due('2026-11-13T09:30:00+08:00'),
          outcome: 'failed',
          n: 3,
          topicId: 't5',
          reason: 'Agent 启动失败',
        },
        {
          due: due('2026-11-14T09:30:00+08:00'),
          at: due('2026-11-14T09:30:00+08:00'),
          outcome: 'done',
          n: 4,
          sentCount: 1,
          conclusion: '巡检完成，发现 1 个异常并已通知',
        },
        {
          due: due('2026-11-15T09:30:00+08:00'),
          at: due('2026-11-15T09:30:00+08:00'),
          outcome: 'failed',
          n: 5,
          reason: 'Agent 没有说明结果就结束了',
          conclusion: '所有命令都被拒绝了，什么也没有写',
        },
        {
          due: due('2026-11-16T09:30:00+08:00'),
          at: due('2026-11-16T09:30:00+08:00'),
          outcome: 'running',
          n: 6,
        },
      ],
    };
  const proposal = (kind: string, more?: object) => ({
    proposal: {
      id: 'p1',
      kind,
      ...more,
      expiresAt: due('2026-11-06T10:30:00+08:00'),
      timeZone: 'Asia/Shanghai',
      phrase: '每周一至周五 09:30',
      next: [due('2026-11-09T09:30:00+08:00'), due('2026-11-10T09:30:00+08:00')],
    },
  });
  const answers: Record<string, unknown> = {
    list: list,
    runs,
    pause: { schedule: { ...first, paused: true, next: null } },
    resume: { schedule: first },
    remove: { schedule: first },
    add: proposal('add', { name: '每日提交总结' }),
    update: proposal('update', { scheduleId: sid(1), name: '工作日提交总结' }),
    send: { chat: '个人助手', messageIds: ['om_1'] },
  };
  const client = await fakeClient((op) => [200, answers[op]]);
  try {
    const text: Record<string, string[]> = {
      // A schedule without a name, made before names or in the console, is named by the start of its task.
      list: [
        '绑定「个人助手」上有 4 个定时任务：',
        `「每日提交总结」（${sid(1).slice(0, 8)}） · 独立运行 · 每周一至周五 09:30（Asia/Shanghai，cron：30 9 * * 1-5）`,
        '  下次运行：2026-11-09 周一 09:30',
        '  任务：总结昨天的提交 第二行',
        `「看一下」（${sid(2).slice(0, 8)}） · 发进这个话题 · 每天 18:00（Asia/Shanghai，cron：0 18 * * *） · 已暂停`,
        '  任务：看一下',
        `「${'x'.repeat(19)}…」（${sid(3).slice(0, 8)}） · 发进话题「另一个话题」 · 每天 08:00（UTC，cron：0 8 * * *）`,
        '  下次运行：不会再运行',
        `  任务：${'x'.repeat(199)}…`,
        `「告警处理」（${sid(4).slice(0, 8)}） · 独立运行 · 收到消息时 · 群里其他机器人`,
        '  任务：看一下告警',
      ],
      runs: [
        `定时任务「每日提交总结」（${sid(1).slice(0, 8)}）最近 8 次运行（每周一至周五 09:30，Asia/Shanghai）：`,
        '2026-11-06 周五 09:30 · 已运行 · 第 1 次',
        '2026-11-09 周一 09:30 · 已运行 · 第 2 次 · 补跑于 2026-11-09 周一 10:15',
        '2026-11-10 周二 09:30 · 跳过：上一次运行还没有结束',
        '2026-11-11 周三 09:30 至 2026-11-12 周四 09:30 · 错过：Bridge 当时没有运行',
        '2026-11-13 周五 09:30 · 失败：Agent 启动失败 · 第 3 次',
        '2026-11-14 周六 09:30 · 已完成 · 第 4 次 · 发了 1 条消息\n  结论：巡检完成，发现 1 个异常并已通知',
        '2026-11-15 周日 09:30 · 失败：Agent 没有说明结果就结束了 · 第 5 次\n  结论：所有命令都被拒绝了，什么也没有写',
        '2026-11-16 周一 09:30 · 运行中 · 第 6 次',
      ],
      pause: [
        `已暂停定时任务「每日提交总结」（${sid(1).slice(0, 8)}）：每周一至周五 09:30。恢复之前不会运行，暂停期间的时间恢复后也不补跑。`,
      ],
      resume: [`已恢复定时任务「每日提交总结」（${sid(1).slice(0, 8)}），下次运行：2026-11-09 周一 09:30。`],
      remove: [`已删除定时任务「每日提交总结」（${sid(1).slice(0, 8)}）：每周一至周五 09:30。`],
      add: [
        '已在这个话题里发了定时任务「每日提交总结」的确认卡片：每周一至周五 09:30（Asia/Shanghai），下次运行 2026-11-09 周一 09:30。所有者在卡片上点「确认」后才生效；到 2026-11-06 周五 10:30 还没有确认就作废。',
      ],
      update: [
        `已在这个话题里发了修改定时任务「工作日提交总结」（${sid(1).slice(0, 8)}）的确认卡片：每周一至周五 09:30（Asia/Shanghai），下次运行 2026-11-09 周一 09:30。所有者在卡片上点「确认」后才生效；到 2026-11-06 周五 10:30 还没有确认就作废。`,
      ],
      send: ['已以机器人身份发到「个人助手」。'],
    };
    const args: Record<string, string[]> = {
      list: ['list'],
      runs: ['runs', '1a2b'],
      pause: ['pause', '1a2b'],
      resume: ['resume', '1a2b'],
      remove: ['remove', '1a2b'],
      add: ['add', '--name', '每日提交总结', '--cron', '30 9 * * 1-5', '--mode', 'run', '--task', '总结'],
      update: ['update', '1a2b', '--task', '新的', '--name', '工作日提交总结'],
      send: ['send', '--text', '有告警'],
    };
    for (const op of Object.keys(text)) {
      assert.deepEqual(await schedule(client, args[op]), { code: 0, out: text[op].join('\n') + '\n', err: '' }, op);
      assert.deepEqual(
        await schedule(client, [...args[op], '--json']),
        { code: 0, out: JSON.stringify(answers[op], null, 2) + '\n', err: '' },
        op,
      );
    }
    // Each request: the operation in the path, JSON, the agent's pane and Herdr session; a new schedule without --tz takes the machine's time zone.
    assert.deepEqual(
      client.requests.filter((r, i) => i % 2 === 0).map((r) => [r[0], r[1], r[2]]),
      Object.keys(text).map((op) => ['POST', '/schedules/' + op, 'application/json']),
    );
    assert.deepEqual(
      client.requests.map((r) => r[3]).filter((r, i) => i % 2 === 0),
      [
        { agent: 'w1:p1' },
        { agent: 'w1:p1', id: '1a2b' },
        { agent: 'w1:p1', id: '1a2b' },
        { agent: 'w1:p1', id: '1a2b' },
        { agent: 'w1:p1', id: '1a2b' },
        {
          agent: 'w1:p1',
          name: '每日提交总结',
          cron: '30 9 * * 1-5',
          mode: 'run',
          task: '总结',
          timeZone: 'Asia/Shanghai',
        },
        { agent: 'w1:p1', id: '1a2b', task: '新的', name: '工作日提交总结' },
        { agent: 'w1:p1', text: '有告警' },
      ],
    );
    client.requests.length = 0;
    await schedule(client, ['list', '--agent', 'w2:p3']);
    await schedule(client, [
      'add',
      '--tz',
      'UTC',
      '--cron',
      '0 9 * * *',
      '--mode',
      'into',
      '--task',
      't',
      '--name',
      '报时',
    ]);
    assert.deepEqual(
      client.requests.map((r) => r[3]),
      [
        { agent: 'w2:p3' },
        { agent: 'w1:p1', timeZone: 'UTC', cron: '0 9 * * *', mode: 'into', task: 't', name: '报时' },
      ],
    );
  } finally {
    await client.close();
  }
});
test('norn schedule reports the reason of the runtime when no agent runs it, and sends nothing', async () => {
  const client = await fakeClient(() => [200, {}]);
  try {
    assert.deepEqual(await schedule(client, ['list'], { env: { FAKE_AGENT: '' } }), {
      code: 1,
      out: '',
      err: 'norn schedule: no agent runs this command\n',
    });
    assert.deepEqual(client.requests, []);
  } finally {
    await client.close();
  }
});
test('norn schedule prints what was refused and exits 1, a usage error with the usage and exits 2, and names the Bridge client of its machine when it cannot reach it: no socket, a socket nothing listens on, or one it may not open', async () => {
  const client = await fakeClient(() => [400, { error: '定时任务不存在' }]);
  try {
    assert.deepEqual(await schedule(client, ['pause', 'x']), {
      code: 1,
      out: '',
      err: 'norn schedule: 定时任务不存在\n',
    });
    // A new schedule needs a name, which the cards and notices call it by.
    const unnamed = ['add', '--cron', '0 9 * * *', '--mode', 'run', '--task', '总结'];
    for (const args of [[], ['loop'], ['list', '--loop'], ['send'], ['send', '--text', '  '], unnamed]) {
      const r = await schedule(client, args);
      assert.equal(r.code, 2, args.join(' '));
      assert.match(r.err, /用法：\n  norn schedule add --name <名称> --cron/);
    }
    assert.match((await schedule(client, unnamed)).err, /^norn schedule: add 需要 --name <名称>/);
    const help = await schedule(client, ['--help']);
    assert.equal(help.code, 0);
    assert.match(help.out, /^用法：/);
    assert.deepEqual(
      client.requests.map((r) => r[1]),
      ['/schedules/pause'],
    );
    // A socket that a client left when it ended.
    const gone = { socket: path.join(client.dir, 'none.sock') },
      stale = { socket: path.join(client.dir, 'stale.sock') };
    execFileSync(process.execPath, [
      '-e',
      `require('node:net').createServer().listen(${JSON.stringify(stale.socket)},()=>process.exit(0))`,
    ]);
    assert.ok(fs.existsSync(stale.socket));
    for (const c of [gone, stale])
      assert.deepEqual(
        await schedule(c, ['list']),
        {
          code: 1,
          out: '',
          err: `norn schedule: 连不上本机的 Bridge 客户端（${c.socket}）：客户端没有运行，或者没有打开这个 socket\n`,
        },
        c.socket,
      );
    // A socket it may not open, as in the sandbox of an agent that forbids connections.
    fs.chmodSync(client.socket, 0);
    if (process.getuid?.() !== 0)
      assert.deepEqual(await schedule(client, ['list']), {
        code: 1,
        out: '',
        err: `norn schedule: 没有权限连接本机的 Bridge 客户端（${client.socket}）：如果命令运行在 Agent 的沙箱里，需要在沙箱外运行这条命令\n`,
      });
  } finally {
    await client.close();
  }
});
test('norn schedule --help is complete on its own, since the skill that tells agents when to use it leaves the details to it: every operation with what it does, every option with its values, the syntax of a cron expression, the exit codes and what to do on each error that the agent has to handle', async () => {
  const client = await fakeClient(() => [200, {}]);
  try {
    const { code, out } = await schedule(client, ['--help']);
    assert.equal(code, 0);
    assert.equal(out, usage);
    assert.deepEqual(client.requests, []);
    for (const op of ['add', 'list', 'runs', 'update', 'pause', 'resume', 'remove']) {
      assert.ok(out.includes('  norn schedule ' + op), op);
      assert.match(out, new RegExp(`^  ${op} +\\S`, 'm'), op);
    }
    for (const option of ['--name', '--cron', '--tz', '--mode', '--task', '--json', '--agent', '--help'])
      assert.ok(out.includes(option), option);
    const agentOption = out.split('\n').find((line) => line.includes('--agent'))!;
    assert.ok(!/herdr|pane|session/i.test(agentOption), agentOption);
    for (const fact of [
      '5 个字段',
      'IANA',
      '0 和 7 都是星期日',
      '@daily',
      '退出码',
      '确认卡片',
      '30 分钟',
      '开头几位',
      '最多 20 个字',
      '连不上本机的 Bridge 客户端',
      '本机的 Bridge 客户端没有连上控制面',
      '没有权限连接本机的 Bridge 客户端',
      '不属于任何进行中的飞书话题',
      '不属于 Bridge 的任何会话',
    ])
      assert.ok(out.includes(fact), fact);
  } finally {
    await client.close();
  }
});
test('norn schedule submits an event schedule with its mode for an event that matches no task, the path of the event id and the cooldown, without a time zone; it lists one with its address, cooldown and last event, and its runs after its recent events', async () => {
  const id = sid(5);
  const event = {
    id,
    bindingId: 'b',
    mode: 'none',
    trigger: 'event',
    name: 'CI 通知',
    task: '',
    cooldown: 5,
    paused: false,
    next: null,
    phrase: '收到外部事件时',
    address: 'http://bridge.example:8080/hooks/' + id,
    lastEventAt: at('2026-11-06T10:01:00+08:00'),
  };
  const answers: Record<string, unknown> = {
    add: {
      proposal: {
        id: 'p1',
        kind: 'add',
        name: 'CI 通知',
        trigger: 'event',
        expiresAt: at('2026-11-06T10:30:00+08:00'),
        timeZone: 'Asia/Shanghai',
        phrase: '收到外部事件时',
        next: [],
      },
    },
    list: {
      binding: { id: 'b', name: '个人助手' },
      topicId: 't1',
      schedules: [event, { ...event, id: sid(6), mode: 'run', task: '看看 CI', cooldown: 0, lastEventAt: null }],
    },
    runs: {
      schedule: { ...event, mode: 'run' },
      events: [
        {
          at: at('2026-11-06T10:00:00+08:00'),
          id: 'evt-1',
          links: ['https://code.example/mr/1'],
          result: 'matched',
          matched: 2,
        },
        { at: at('2026-11-06T10:00:30+08:00'), id: 'evt-1', links: ['https://code.example/mr/1'], result: 'duplicate' },
        { at: at('2026-11-06T10:01:00+08:00'), id: 'evt-2', links: [], result: 'fallback' },
        { at: at('2026-11-06T10:02:00+08:00'), id: 'evt-3', links: [], result: 'rerouted' },
      ],
      runs: [
        {
          due: at('2026-11-06T10:01:00+08:00'),
          at: at('2026-11-06T10:01:00+08:00'),
          outcome: 'done',
          n: 1,
          eventCount: 1,
          reason: '看过了',
          conclusion: '流水线已经恢复',
        },
      ],
    },
  };
  const client = await fakeClient((op) => [200, answers[op]]);
  try {
    assert.deepEqual(
      parseCommand([
        'add',
        '--trigger',
        'event',
        '--name',
        'CI 通知',
        '--mode',
        'none',
        '--id-field',
        'message.id',
        '--cooldown',
        '5',
      ]),
      { op: 'add', json: false, trigger: 'event', name: 'CI 通知', mode: 'none', idField: 'message.id', cooldown: '5' },
    );
    const add = await schedule(client, [
      'add',
      '--trigger',
      'event',
      '--name',
      'CI 通知',
      '--mode',
      'none',
      '--cooldown',
      '5',
    ]);
    assert.deepEqual(add, {
      code: 0,
      out: '已在这个话题里发了自动化任务「CI 通知」的确认卡片：收到外部事件时。所有者在卡片上点「确认」后才生效；到 2026-11-06 周五 10:30 还没有确认就作废。确认之后 Bridge 会把接收地址和密钥作为一条消息交给你，只给这一次。\n',
      err: '',
    });
    assert.deepEqual(client.requests.at(-1)![3], {
      agent: 'w1:p1',
      trigger: 'event',
      name: 'CI 通知',
      mode: 'none',
      cooldown: '5',
    });
    assert.deepEqual(await schedule(client, ['list']), {
      code: 0,
      out: [
        '绑定「个人助手」上有 2 个定时任务：',
        `「CI 通知」（${id.slice(0, 8)}） · 收到外部事件时 · 对不上时：不另外处理 · 冷却 5 分钟`,
        `  接收地址：http://bridge.example:8080/hooks/${id}`,
        '  最近一次收到事件：2026-11-06 周五 10:01',
        `「CI 通知」（${sid(6).slice(0, 8)}） · 收到外部事件时 · 对不上时：独立运行 · 不冷却`,
        `  接收地址：http://bridge.example:8080/hooks/${id}`,
        '  还没有收到事件',
        '  任务：看看 CI',
        '',
      ].join('\n'),
      err: '',
    });
    assert.deepEqual(await schedule(client, ['runs', '5000']), {
      code: 0,
      out: [
        `自动化任务「CI 通知」（${id.slice(0, 8)}）最近收到的 4 个事件（收到外部事件时）：`,
        '2026-11-06 周五 10:00 · 事件 ID evt-1 · 交给了 2 个任务 · 链接：https://code.example/mr/1',
        '2026-11-06 周五 10:00 · 事件 ID evt-1 · 重复，没有再交 · 链接：https://code.example/mr/1',
        '2026-11-06 周五 10:01 · 事件 ID evt-2 · 没有对上的任务，走了兜底',
        '2026-11-06 周五 10:02 · 事件 ID evt-3 · 交给的任务已经不在，转去兜底',
        '最近 1 次兜底运行：',
        '2026-11-06 周五 10:01 · 已完成 · 第 1 次 · 由 1 个事件触发',
        '  结论：流水线已经恢复',
        '',
      ].join('\n'),
      err: '',
    });
  } finally {
    await client.close();
  }
});
test('norn schedule secret gives an event schedule a new secret through the console with the access key, and prints its address and the secret once', async () => {
  const requests: [string, string, string | undefined, unknown][] = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push([req.method!, req.url!, req.headers.authorization, JSON.parse(body)]);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ url: 'http://bridge.example:8080/hooks/' + sid(5), secret: 'f'.repeat(64) }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as import('node:net').AddressInfo;
  try {
    const r = await schedule({ socket: '/nonexistent' }, ['secret', sid(5)], {
      env: { BRIDGE_URL: `http://127.0.0.1:${port}`, BRIDGE_ACCESS_KEY: 'k' },
    });
    assert.deepEqual(r, {
      code: 0,
      out: [
        '已重置密钥，旧的密钥已经失效。',
        `接收地址：http://bridge.example:8080/hooks/${sid(5)}`,
        `密钥：${'f'.repeat(64)}`,
        '这是唯一一次显示这个密钥：把它写进发送方的配置，发送方用请求头 Authorization: Bearer <密钥> 带上它。',
        '',
      ].join('\n'),
      err: '',
    });
    assert.deepEqual(requests, [['POST', '/api/schedules/secret', 'Bearer k', { id: sid(5) }]]);
    const missing = await schedule({ socket: '/nonexistent' }, ['secret', sid(5)]);
    assert.equal(missing.code, 1);
    assert.match(missing.err, /BRIDGE_URL/);
    assert.equal((await schedule({ socket: '/nonexistent' }, ['secret'])).code, 2);
  } finally {
    server.close();
  }
});
