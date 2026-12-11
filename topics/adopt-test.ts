import test from 'node:test';
import { Store } from '../store/core.ts';
import { nameOf } from '../feishu/adoption.ts';
import type { FakeRuntimes } from '../testing/fake-runtime.ts';
import type { ListedAgent } from '../machines/runtime.ts';
import type { Topic } from '../store/state.ts';
import {
  adoptFixture,
  assert,
  bash,
  type Card,
  cardOf,
  claudeAgent,
  coded,
  cotLog,
  find,
  imageOf,
  later,
  listed,
  notice,
  plainText,
  replyOf,
  topicFixture,
  webapp,
  withProjects,
} from '../testing/fixtures.ts';
// The runtime operations of fixture f as [machine id, operation, params].
const callsOn = (f: { rt: FakeRuntimes }) => f.rt.calls.map((c, i) => [f.rt.machines[i], ...c]);
const attachmentLogs = (f: { store: Store }) =>
  f.store.data.logs.filter((l) => l.kind === '附件').map((l) => [l.level, l.message]);
const preUpgradeEndedNotice = notice('该话题所在的 Agent 会话已退出，请发起新话题'),
  adoptedGone = notice('被接管的 Agent 已退出、已被替换或所在的终端已关闭，话题已结束接管');
const claudeChoice = { machine: 'm', agent: 'w2:p1', kind: 'claude', name: 'review', session: 's-claude' },
  codexChoice = { machine: 'm', agent: 'w2:p2', kind: 'codex' };
// The picker: a form whose dropdown offers an option per agent and whose 接管 button submits the chosen one; machines that cannot be reached
// follow it. Each option carries what the agent is checked against when it is chosen.
const option = (content: string, choice: object) => ({
  text: { tag: 'plain_text', content },
  value: JSON.stringify(choice),
});
const pickerForm = (render: number, ...options: object[]) => ({
  tag: 'form',
  name: 'picker',
  elements: [
    {
      tag: 'select_static',
      name: 'agent',
      width: 'fill',
      placeholder: { tag: 'plain_text', content: '选择要接管的 Agent' },
      options,
    },
    {
      tag: 'button',
      text: { tag: 'plain_text', content: '接管' },
      type: 'primary',
      form_action_type: 'submit',
      name: 'submit',
      behaviors: [{ type: 'callback', value: { adopt: true, render } }],
    },
  ],
});
const claudeOption = option('machine-b · 示例重构 · Claude · 空闲', claudeChoice),
  codexOption = option('machine-b · 出题 · Codex · 运行中', codexChoice),
  machineADown = plainText('machine-a · 连接失败');
// The picker of the agents above with its render number; a notice comes first.
const pickerCard = (render: number, notice?: string) =>
  cardOf('接管 Agent', 'blue', [
    ...(notice ? [plainText(notice)] : []),
    pickerForm(render, claudeOption, codexOption),
    machineADown,
  ]);
const introLines = [
  '话题里的消息会发给这个 Agent，它的回复会转到这里。发送 /release 结束接管，Agent 会继续在终端里运行。',
];
const adoptLogs = (f: { store: Store }) =>
  f.store.data.logs.filter((l) => l.kind === '话题接管').map((l) => [l.level, l.message]);
// Releases the topic whose thread starts at root and adopts the same agent again in a new topic, whose picker is the next message of the bot.
async function readopt(
  f: Awaited<ReturnType<typeof adoptFixture>>,
  root: string,
  newRoot: string,
  choice: object = claudeChoice,
) {
  await f.send({ messageId: 'om_rel_' + newRoot, rootId: root, content: '/release' });
  return f.adopt(newRoot, choice, f.replies.length + 1);
}
test('an agent is named by its first label, the most specific name that people gave where it runs, else its reference; agents that would share a name are told apart by their references', () => {
  const x = listed('w1:p1', { kind: 'claude', labels: ['示例重构', '客户端'] });
  assert.equal(nameOf([x], x), '示例重构');
  assert.equal(nameOf([{ ...x, labels: ['客户端'] }], { ...x, labels: ['客户端'] }), '客户端');
  assert.equal(nameOf([listed('w1:p1')], listed('w1:p1')), 'w1:p1');
  const long = listed('w1:p1', { labels: ['很'.repeat(50)] });
  assert.equal(nameOf([long], long), '很'.repeat(39) + '…');
  // Two agents under the same name; one with a name of its own keeps it.
  const a = listed('w1:p1', { labels: ['重构', '客户端'] }),
    b = listed('w1:p2', { labels: ['重构', '客户端'] }),
    c = listed('w1:p3', { labels: ['出题', '客户端'] });
  assert.deepEqual(
    [a, b, c].map((v) => nameOf([a, b, c], v)),
    ['重构 (w1:p1)', '重构 (w1:p2)', '出题'],
  );
});
test('/adopt as a root message replies in its thread with a picker whose dropdown names each agent on every connected machine by machine, the name people gave where it runs, kind and status, leaving out agents that topics of any binding hold; an unreachable machine shows 连接失败 outside it; each machine is listed once', async () => {
  const f = await adoptFixture();
  try {
    // A ready topic of another binding holds w2:p4, which is labelled 出题 like the Codex: only the agents offered are told apart by their
    // references. A closed topic no longer holds the Codex.
    f.rt.agents.push(listed('w2:p4', { kind: 'claude', name: 'other', claimed: true, labels: ['出题', '客户端'] }));
    f.store.data.topics.push(
      { ...f.topic('om_1')!, id: 'other', bindingId: 'other', rootId: 'om_other', agent: 'w2:p4' },
      { ...f.topic('om_1')!, id: 'old', rootId: 'om_old', agent: 'w2:p2', state: 'closed' },
    );
    await f.send({ messageId: 'om_cmd', content: ' /adopt ' });
    assert.deepEqual(f.replies, [['a', 'oc_1', 'om_cmd', { card: pickerCard(1) }]]);
    assert.deepEqual(
      callsOn(f)
        .map((c) => JSON.stringify(c))
        .sort(),
      [
        ['m', 'list', {}],
        ['m2', 'list', {}],
        ['m3', 'list', {}],
      ]
        .map((c) => JSON.stringify(c))
        .sort(),
    );
    const { id, createdAt, ...rest } = f.topic('om_cmd')!;
    assert.ok(createdAt > 0);
    assert.deepEqual(rest, {
      bindingId: 'b',
      appId: 'a',
      chatId: 'oc_1',
      rootId: 'om_cmd',
      machineId: '',
      agent: '',
      agentName: '',
      title: '接管 Agent',
      state: 'choosing',
      error: '',
      messageIds: ['om_cmd'],
      replySeq: 0,
      reactions: [],
      cards: [],
      adopted: { picker: 'om_bot_1' },
    });
    assert.deepEqual(new Store(f.dir).data.topics.find((t) => t.id === id)!.adopted, { picker: 'om_bot_1' });
    assert.deepEqual(f.reacted, []);
    assert.equal(
      f.rt.calls.some((c) => c[0] === 'start' || c[0] === 'prompt'),
      false,
    );
    assert.deepEqual(adoptLogs(f), [
      ['error', 'machine-a：ssh: connect to host machine-a port 22: Connection timed out'],
      ['info', '个人助手：已发送可接管的 Agent 列表'],
    ]);
  } finally {
    f.close();
  }
});
test('/adopt leaves out an agent that herdr marks hidden, such as a scheduled run or a helper nobody watches, and still offers the visible ones', async () => {
  const f = await adoptFixture();
  try {
    f.rt.agents.push(listed('w2:p5', { kind: 'claude', name: 'helper', labels: ['后台任务'], hidden: true }));
    await f.send({ messageId: 'om_cmd', content: ' /adopt ' });
    assert.deepEqual(f.replies, [['a', 'oc_1', 'om_cmd', { card: pickerCard(1) }]]);
  } finally {
    f.close();
  }
});
test('/adopt is a command only on a root message: in a thread it is a message to the agent, a mention-only group needs the @, and a repeated delivery sends one picker', async () => {
  const f = await adoptFixture({ requireMention: true });
  try {
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '/adopt', mentionedBot: true });
    assert.deepEqual(f.rt.calls, [
      ['list', {}],
      ['prompt', { agent: 'a1', text: '/adopt' }],
    ]);
    assert.deepEqual(f.replies, []);
    f.rt.calls.length = 0;
    await f.send({ messageId: 'om_cmd', content: '/adopt' });
    assert.deepEqual([f.rt.calls, f.replies, f.topic('om_cmd')], [[], [], undefined]);
    await f.send({ messageId: 'om_cmd2', content: '/adopt', mentionedBot: true });
    await f.send({ messageId: 'om_cmd2', content: '/adopt', mentionedBot: true });
    assert.deepEqual(
      f.replies.map((r) => r[2]),
      ['om_cmd2'],
    );
    assert.equal(f.pickers().length, 1);
  } finally {
    f.close();
  }
});
test('in an adopted topic a message that starts with / is prompted as it is, so that the agent still takes it as one of its commands', async () => {
  const f = await adoptFixture();
  try {
    await f.adopt('om_cmd', claudeChoice, 1);
    f.rt.calls.length = 0;
    await f.send({ messageId: 'om_2', rootId: 'om_cmd', content: '/compact' });
    await f.send({ messageId: 'om_3', rootId: 'om_cmd', content: '看看 /compact 之后还剩多少' });
    assert.deepEqual(
      f.rt.calls.filter((c) => c[0] === 'prompt').map((c) => c[1].text),
      ['/compact', '看看 /compact 之后还剩多少'],
    );
  } finally {
    f.close();
  }
});
test('the Chinese commands of earlier versions are messages like any other: /接管 opens a topic and /结束接管 is prompted to the adopted agent', async () => {
  const f = await adoptFixture();
  try {
    await f.send({ messageId: 'om_old', content: '/接管' });
    assert.equal(f.topic('om_old')!.adopted, undefined);
    assert.deepEqual(
      f.rt.calls.filter((c) => c[0] === 'prompt').map((c) => c[1].text),
      ['/接管'],
    );
    assert.equal(f.pickers().length, 0);
    const t = await f.adopt('om_cmd', claudeChoice, 1);
    f.rt.calls.length = 0;
    await f.send({ messageId: 'om_2', rootId: 'om_cmd', content: '/结束接管' });
    assert.deepEqual(f.rt.calls, [
      ['list', {}],
      ['prompt', { agent: 'w2:p1', text: '/结束接管' }],
    ]);
    assert.equal(t!.state, 'ready');
  } finally {
    f.close();
  }
});
test('a message in the thread of a picker before any selection gets a notice, is not prompted and opens no tab', async () => {
  const f = await adoptFixture();
  try {
    await f.send({ messageId: 'om_cmd', content: '/adopt' });
    f.rt.calls.length = 0;
    f.replies.length = 0;
    await f.send({ messageId: 'om_2', rootId: 'om_cmd', content: '先说一句' });
    assert.deepEqual(f.rt.calls, []);
    assert.deepEqual(f.replies, [['a', 'oc_1', 'om_cmd', notice('请先在上面的卡片中选择要接管的 Agent')]]);
    assert.deepEqual(f.unreacted, [['a', 'om_2', 'r_om_2']]);
    assert.deepEqual([f.topic('om_cmd')!.state, f.topic('om_cmd')!.messageIds], ['choosing', ['om_cmd', 'om_2']]);
  } finally {
    f.close();
  }
});
test('a picker that Feishu refuses is logged and its topic closed', async () => {
  const f = await adoptFixture();
  try {
    f.topics.reply = async () => {
      throw Error('飞书未连接');
    };
    await f.send({ messageId: 'om_cmd', content: '/adopt' });
    assert.equal(f.topic('om_cmd')!.state, 'closed');
    assert.deepEqual(adoptLogs(f).at(-1), ['error', '个人助手：可接管的 Agent 列表未发出，飞书未连接']);
  } finally {
    f.close();
  }
});
test('submitting an agent claims it, links the topic to its machine and reference under its name, posts the intro with its full latest reply and marks the picker adopted', async () => {
  const f = await adoptFixture();
  try {
    await f.send({ messageId: 'om_cmd', content: '/adopt' });
    f.rt.calls.length = 0;
    f.rt.machines.length = 0;
    f.replies.length = 0;
    assert.deepEqual(f.pick('om_bot_1', claudeChoice), { toast: { type: 'info', content: '正在接管' } });
    await f.settled();
    assert.deepEqual(callsOn(f), [
      ['m', 'list', {}],
      ['m', 'claim', { agent: 'w2:p1' }],
      ['m', 'replies', { agent: 'w2:p1', after: 1 }],
    ]);
    const t = f.topic('om_cmd')!,
      { id, createdAt, messageIds, taskId, ...rest } = t;
    assert.equal(f.tasks.get(taskId!).goal, '接管 · 示例重构');
    assert.deepEqual(rest, {
      bindingId: 'b',
      appId: 'a',
      chatId: 'oc_1',
      rootId: 'om_cmd',
      machineId: 'm',
      agent: 'w2:p1',
      agentName: '示例重构',
      title: '接管 · 示例重构',
      state: 'ready',
      error: '',
      replySeq: 2,
      reactions: [],
      cards: [],
      adopted: { picker: 'om_bot_1', kind: 'claude', session: 's-claude' },
    });
    assert.equal(new Store(f.dir).data.topics.find((x) => x.id === id)!.state, 'ready');
    assert.equal(f.rt.agents.find((a) => a.ref === 'w2:p1')!.claimed, true);
    assert.deepEqual(f.replies, [
      [
        'a',
        'oc_1',
        'om_cmd',
        notice(
          ['已接管 machine-b 上的 Claude · 示例重构', '工作目录：~/code/webapp', ...introLines, '最近一条回复：'].join(
            '\n',
          ),
          '已接管 machine-b 上的 Claude · 示例重构 工作目录：~/code/webapp 话题里的消息会发给这个 Agent，它的回复会转到这里。发送 /release 结束接管，Agen…',
        ),
      ],
      ['a', 'oc_1', 'om_cmd', replyOf('\n改好了。\n\n- 修复了登录', '改好了。 - 修复了登录')],
    ]);
    assert.deepEqual(f.updated, [
      [
        'a',
        'om_bot_1',
        cardOf('接管 Agent', 'green', [
          plainText('machine-b · 示例重构 · Claude · 空闲'),
          { tag: 'markdown', content: '已接管 · <at id=ou_user></at>' },
        ]),
      ],
    ]);
    assert.deepEqual(adoptLogs(f).at(-1), ['info', '个人助手：已接管 machine-b 上的 示例重构']);
    // The picker takes no further selection.
    assert.deepEqual(f.pick('om_bot_1', codexChoice), {
      toast: { type: 'info', content: '这个话题已接管 Agent，不能再选择' },
    });
    await f.settled();
    assert.equal(f.rt.calls.length, 3);
  } finally {
    f.close();
  }
});
test('an agent without a reported session gets a warning in the intro; an agent without replies gets no reply', async () => {
  const f = await adoptFixture();
  try {
    await f.send({ messageId: 'om_cmd', content: '/adopt' });
    f.rt.calls.length = 0;
    f.replies.length = 0;
    f.pick('om_bot_1', codexChoice);
    await f.settled();
    assert.deepEqual(f.rt.calls, [
      ['list', {}],
      ['claim', { agent: 'w2:p2' }],
    ]);
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [
        notice(
          [
            '已接管 machine-b 上的 Codex · 出题',
            '工作目录：/srv/app',
            ...introLines,
            '这个 Agent 没有上报自己的会话（例如使用后台 app-server 的 Codex），它的回复可能无法转发到飞书。',
          ].join('\n'),
          '已接管 machine-b 上的 Codex · 出题 工作目录：/srv/app 话题里的消息会发给这个 Agent，它的回复会转到这里。发送 /release 结束接管，Agent 会继续在终端…',
        ),
      ],
    );
    const t = f.topic('om_cmd')!;
    assert.deepEqual(
      [t!.agent, t!.agentName, t!.title, t!.replySeq, t!.adopted],
      ['w2:p2', '出题', '接管 · 出题', 0, { picker: 'om_bot_1', kind: 'codex' }],
    );
  } finally {
    f.close();
  }
});
test('a selection whose agent exited or changed meanwhile, that cannot be claimed or whose machine was disconnected links nothing and redraws the picker with the reason and the agents left', async () => {
  const f = await adoptFixture();
  try {
    await f.send({ messageId: 'om_cmd', content: '/adopt' });
    const t = f.topic('om_cmd')!;
    f.rt.agents = f.rt.agents.filter((a) => a.ref !== 'w2:p1');
    f.rt.calls.length = 0;
    assert.deepEqual(f.pick('om_bot_1', claudeChoice), { toast: { type: 'info', content: '正在接管' } });
    await f.settled();
    assert.deepEqual(f.updated, [
      [
        'a',
        'om_bot_1',
        cardOf('接管 Agent', 'blue', [
          plainText('所选的 Agent 已退出或已被替换，请重新选择'),
          pickerForm(2, codexOption),
          machineADown,
        ]),
      ],
    ]);
    assert.equal(
      f.rt.calls.some((c) => c[0] === 'claim'),
      false,
    );
    assert.deepEqual([t!.state, t!.agent], ['choosing', '']);
    // The same reference with another session holds another agent.
    f.rt.agents.push({ ...structuredClone(claudeAgent), session: 's-other' });
    f.rt.calls.length = 0;
    f.pick('om_bot_1', claudeChoice, 2);
    await f.settled();
    assert.deepEqual(f.updated.at(-1)![2].body.elements[0], plainText('所选的 Agent 已退出或已被替换，请重新选择'));
    assert.equal(
      f.rt.calls.some((c) => c[0] === 'claim'),
      false,
    );
    assert.equal(t!.state, 'choosing');
    f.rt.on.claim = () => {
      throw Error('连接超时，请检查机器客户端');
    };
    f.pick('om_bot_1', codexChoice, 3);
    await f.settled();
    assert.deepEqual(f.updated.at(-1)![2].body.elements[0], plainText('接管失败，请稍后重试'));
    assert.deepEqual([t!.state, t!.agent], ['choosing', '']);
    assert.deepEqual(
      adoptLogs(f).filter((l) => l[1].startsWith('个人助手：接管失败')),
      [['error', '个人助手：接管失败，连接超时，请检查机器客户端']],
    );
    // A machine disconnected meanwhile is left out of the redrawn picker.
    f.m.enabled = false;
    f.pick('om_bot_1', codexChoice, 4);
    await f.settled();
    assert.deepEqual(
      f.updated.at(-1)![2],
      cardOf('接管 Agent', 'blue', [
        plainText('所选的机器已断开，请重新选择'),
        plainText('没有可以接管的 Agent'),
        machineADown,
      ]),
    );
    assert.deepEqual([t!.state, t!.agent], ['choosing', '']);
    f.m.enabled = true;
    // A selection from the redrawn picker still works.
    f.pick('om_bot_1', codexChoice, 5);
    await f.settled();
    assert.deepEqual([t!.state, t!.agent], ['ready', 'w2:p2']);
  } finally {
    f.close();
  }
});
test('two pickers selecting the same agent at once link it to one topic only; the other picker says it was adopted meanwhile and no longer lists it', async () => {
  const f = await adoptFixture();
  try {
    await f.send({ messageId: 'om_a', content: '/adopt' });
    await f.send({ messageId: 'om_b', content: '/adopt' });
    f.rt.calls.length = 0;
    f.pick('om_bot_1', codexChoice);
    f.pick('om_bot_2', codexChoice, 2);
    await f.settled();
    assert.deepEqual([f.topic('om_a')!.state, f.topic('om_b')!.state], ['ready', 'choosing']);
    assert.equal(f.rt.calls.filter((c) => c[0] === 'claim').length, 1);
    const [, , card] = f.updated.find((u) => u[1] === 'om_bot_2')!;
    assert.deepEqual(
      card,
      cardOf('接管 Agent', 'blue', [
        plainText('所选的 Agent 已被其他话题接管，请重新选择'),
        pickerForm(3, claudeOption),
        machineADown,
      ]),
    );
  } finally {
    f.close();
  }
});
test('agents offered under the same name on one machine are told apart by their references, in the picker and in the topic that adopts one; agents that topics hold do not count', async () => {
  const f = await adoptFixture();
  try {
    // A second Codex labelled 出题 like the first, and a Claude labelled so too that a ready topic of another binding holds.
    f.rt.agents.push(
      listed('w2:p5', { kind: 'codex', stateSeq: 2, labels: ['出题', '客户端'] }),
      listed('w2:p4', { kind: 'claude', claimed: true, labels: ['出题', '客户端'] }),
    );
    f.store.data.topics.push({
      ...f.topic('om_1')!,
      id: 'other',
      bindingId: 'other',
      rootId: 'om_other',
      agent: 'w2:p4',
    });
    const offered = (card: Card) =>
      find(card, 'select_static')[0].options.map((o: Record<string, any>) => o.text.content);
    await f.send({ messageId: 'om_a', content: '/adopt' });
    assert.deepEqual(offered(f.pickers()[0]), [
      'machine-b · 示例重构 · Claude · 空闲',
      'machine-b · 出题 (w2:p2) · Codex · 运行中',
      'machine-b · 出题 (w2:p5) · Codex · 空闲',
    ]);
    f.pick('om_bot_1', { machine: 'm', agent: 'w2:p5', kind: 'codex' });
    await f.settled();
    assert.deepEqual([f.topic('om_a')!.agentName, f.topic('om_a')!.title], ['出题 (w2:p5)', '接管 · 出题 (w2:p5)']);
    // Once a topic holds w2:p5, the Codex left goes by its label alone.
    await f.send({ messageId: 'om_b', content: '/adopt' });
    assert.deepEqual(offered(f.pickers()[1]), [
      'machine-b · 示例重构 · Claude · 空闲',
      'machine-b · 出题 · Codex · 运行中',
    ]);
    f.pick('om_bot_3', codexChoice, 2);
    await f.settled();
    assert.deepEqual([f.topic('om_b')!.agentName, f.topic('om_b')!.title], ['出题', '接管 · 出题']);
  } finally {
    f.close();
  }
});
test('a submission without a chosen agent, or with a value that is no choice of the picker, gets a warning, adopts nothing and draws the picker again so that it can be submitted again', async () => {
  const f = await adoptFixture();
  try {
    await f.send({ messageId: 'om_cmd', content: '/adopt' });
    const t = f.topic('om_cmd')!;
    f.rt.calls.length = 0;
    assert.deepEqual(f.pick('om_bot_1', undefined), { toast: { type: 'warning', content: '请选择要接管的 Agent' } });
    await f.settled();
    assert.deepEqual(f.updated, [['a', 'om_bot_1', pickerCard(2, '请选择要接管的 Agent')]]);
    for (const [i, value] of ['not json', 'null', '{"machine":"m"}'].entries()) {
      assert.deepEqual(
        f.pick('om_bot_1', value, 2 + i),
        { toast: { type: 'warning', content: '请选择要接管的 Agent' } },
        value,
      );
      await f.settled();
      assert.deepEqual(f.updated.at(-1)![2], pickerCard(3 + i, '请选择要接管的 Agent'), value);
    }
    assert.equal(
      f.rt.calls.some((c) => c[0] === 'claim'),
      false,
    );
    assert.deepEqual([t!.state, t!.agent], ['choosing', '']);
    // The picker drawn again takes a choice.
    f.pick('om_bot_1', claudeChoice, 5);
    await f.settled();
    assert.deepEqual([t!.state, t!.agent, t!.agentName], ['ready', 'w2:p1', '示例重构']);
  } finally {
    f.close();
  }
});
test('a click on a picker without a topic gets a toast that the card has expired; a second click while one is being adopted waits for it', async () => {
  const f = await adoptFixture();
  try {
    assert.deepEqual(f.pick('om_unknown', claudeChoice), {
      toast: { type: 'info', content: '这张卡片已失效，请重新发送 /adopt' },
    });
    await f.send({ messageId: 'om_cmd', content: '/adopt' });
    let release!: () => void;
    f.rt.on.claim = (params, run) =>
      new Promise((r) => {
        release = () => r(run(params));
      });
    f.pick('om_bot_1', claudeChoice);
    await later(5);
    assert.deepEqual(f.pick('om_bot_1', codexChoice, 1, 'ou_owner'), {
      toast: { type: 'info', content: '正在接管，请稍候' },
    });
    release();
    await f.settled();
    assert.equal(f.topic('om_cmd')!.agent, 'w2:p1');
    assert.equal(f.rt.calls.filter((c) => c[0] === 'claim').length, 1);
  } finally {
    f.close();
  }
});
test('an adopted topic prompts its pane, forwards only the replies after the one in the intro, sends request cards, opens a COT for a prompted message and completes it when the turn ends, and never opens a tab', async () => {
  const f = await adoptFixture();
  try {
    const t = await f.adopt('om_cmd', claudeChoice);
    f.rt.calls.length = 0;
    f.rt.machines.length = 0;
    f.replies.length = 0;
    f.api.length = 0;
    await f.send({ messageId: 'om_2', rootId: 'om_cmd', content: '继续' });
    assert.deepEqual(callsOn(f), [
      ['m', 'list', {}],
      ['m', 'prompt', { agent: 'w2:p1', text: '继续' }],
    ]);
    assert.deepEqual([t!.reactions, t!.cot!.origin, t!.cot!.stateSeq], [[], 'om_2', 4]);
    assert.deepEqual(cotLog(f), [
      ['create', 'om_2'],
      ['update', 'c2', ['RUN_STARTED', { threadId: 'om_cmd', runId: 'om_2' }]],
    ]);
    const agent = f.rt.agents.find((a) => a.ref === 'w2:p1');
    f.rt.replies['w2:p1'].push({ seq: 3, text: '新回复' });
    f.rt.requests['w2:p1'] = [bash];
    f.rt.calls.length = 0;
    await f.topics.sync(
      f.m,
      f.rt.agents.map((a) => (a === agent ? { ...a, replySeq: 3, requestIds: [1], status: 'done', stateSeq: 9 } : a)),
    );
    assert.deepEqual(
      f.replies.map((r) => r[2]),
      ['om_cmd', 'om_cmd'],
    );
    assert.deepEqual(f.replies[0][3], replyOf('新回复'));
    assert.equal(f.replies[1][3].card.header!.title.content, '权限确认 · Bash');
    assert.deepEqual(f.rt.calls, [
      ['replies', { agent: 'w2:p1', after: 2 }],
      ['requests', { agent: 'w2:p1' }],
    ]);
    assert.deepEqual(t!.cards, [{ requestId: 1, messageId: 'om_bot_5', title: '权限确认 · Bash' }]);
    // The agent reports done while the request waits for its answer, so its turn goes on and the COT says that it waits.
    assert.deepEqual(cotLog(f).slice(2), [
      [
        'update',
        'c2',
        ['TEXT_MESSAGE_START', { messageId: 'status-9', role: 'assistant' }],
        ['TEXT_MESSAGE_CONTENT', { messageId: 'status-9', delta: '等待确认' }],
        ['TEXT_MESSAGE_END', { messageId: 'status-9' }],
      ],
    ]);
    assert.equal(t!.cot?.cotId, 'c2');
    // Once nothing waits for an answer any more, the turn has ended.
    f.rt.requests['w2:p1'] = [];
    await f.topics.sync(
      f.m,
      f.rt.agents.map((a) => (a === agent ? { ...a, replySeq: 3, requestIds: [], status: 'done', stateSeq: 10 } : a)),
    );
    assert.deepEqual(cotLog(f).slice(3), [
      ['update', 'c2', ['RUN_FINISHED', { threadId: 'om_cmd', runId: 'om_2', status: 'done' }]],
      ['complete', 'c2', 'done'],
    ]);
    assert.equal(t!.cot, undefined);
  } finally {
    f.close();
  }
});
test('/release in an adopted topic releases its claim and ends the topic without closing the agent, which keeps running; later messages are not prompted', async () => {
  const f = await adoptFixture();
  try {
    const t = await f.adopt('om_cmd', claudeChoice);
    await f.send({ messageId: 'om_2', rootId: 'om_cmd', content: '继续' });
    f.rt.calls.length = 0;
    f.replies.length = 0;
    f.reacted.length = 0;
    f.unreacted.length = 0;
    f.api.length = 0;
    await f.send({ messageId: 'om_3', rootId: 'om_cmd', content: ' /release ' });
    assert.deepEqual(f.rt.calls, [['release', { agent: 'w2:p1' }]]);
    assert.equal(t!.state, 'closed');
    assert.equal(new Store(f.dir).data.topics.find((x) => x.id === t!.id)!.state, 'closed');
    assert.deepEqual(
      f.replies.map((r) => r.slice(2)),
      [['om_cmd', notice('已结束接管。Agent 仍在终端里运行，话题里的消息不再发给它')]],
    );
    assert.equal(f.rt.agents.find((a) => a.ref === 'w2:p1')!.claimed, false);
    assert.deepEqual(adoptLogs(f).at(-1), ['info', '个人助手：已结束接管 machine-b 上的 示例重构']);
    // The command gets no reaction; the COT of the turn still running ends as failed with the topic.
    assert.deepEqual(f.reacted, []);
    assert.deepEqual(f.unreacted, []);
    assert.deepEqual(cotLog(f), [
      ['update', 'c2', ['RUN_ERROR', { message: '已结束接管' }]],
      ['complete', 'c2', 'error'],
    ]);
    f.rt.calls.length = 0;
    await f.send({ messageId: 'om_4', rootId: 'om_cmd', content: '还在吗' });
    await f.send({ messageId: 'om_5', rootId: 'om_cmd', content: '/release' });
    assert.deepEqual(f.rt.calls, []);
    assert.equal(f.replies.length, 1);
  } finally {
    f.close();
  }
});
test('/release anywhere but an adopted topic is an ordinary message: a bridge topic prompts it to its agent', async () => {
  const f = await adoptFixture();
  try {
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '/release' });
    assert.deepEqual(f.rt.calls, [
      ['list', {}],
      ['prompt', { agent: 'a1', text: '/release' }],
    ]);
    assert.equal(f.topic('om_1')!.state, 'ready');
  } finally {
    f.close();
  }
});
test('when /release cannot release the claim the topic stays linked with a notice, unless its agent turns out to be gone, which ends the topic', async () => {
  const f = await adoptFixture();
  try {
    const t = await f.adopt('om_cmd', claudeChoice);
    f.replies.length = 0;
    f.rt.on.release = () => {
      throw Error('连接超时，请检查机器客户端');
    };
    await f.send({ messageId: 'om_2', rootId: 'om_cmd', content: '/release' });
    assert.equal(t!.state, 'ready');
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [notice('未能结束接管，请稍后重试')],
    );
    assert.match(adoptLogs(f).at(-1)![1], /^个人助手：未能结束接管，连接超时/);
    f.rt.agents = f.rt.agents.filter((a) => a.ref !== 'w2:p1');
    f.rt.on.release = () => {
      throw coded('agent_not_found', 'no agent w2:p1');
    };
    f.replies.length = 0;
    await f.send({ messageId: 'om_3', rootId: 'om_cmd', content: '/release' });
    assert.equal(t!.state, 'closed');
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [adoptedGone],
    );
  } finally {
    f.close();
  }
});
test('in a binding that requires the mention, a topic that waits for a choice ignores messages without it; with it they get the notice to choose', async () => {
  const f = await adoptFixture({ requireMention: true });
  try {
    await f.send({ messageId: 'om_cmd', content: '/adopt', mentionedBot: true });
    const t = f.topic('om_cmd')!;
    f.rt.calls.length = 0;
    f.replies.length = 0;
    await f.send({ messageId: 'om_2', rootId: 'om_cmd', content: '选好了吗' });
    assert.deepEqual([f.rt.calls, f.replies, f.reacted, t!.messageIds], [[], [], [], ['om_cmd']]);
    await f.send({ messageId: 'om_3', rootId: 'om_cmd', content: '选好了吗', mentionedBot: true });
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [notice('请先在上面的卡片中选择要接管的 Agent')],
    );
    assert.deepEqual(t!.messageIds, ['om_cmd', 'om_3']);
  } finally {
    f.close();
  }
});
test('in a binding that requires the mention, messages in an adopted topic need it too, /release included: without it the topic stays linked and nothing is prompted', async () => {
  const f = await adoptFixture({ requireMention: true });
  try {
    const t = await f.adopt('om_cmd', claudeChoice);
    assert.equal(t!.state, 'ready');
    f.rt.calls.length = 0;
    f.replies.length = 0;
    f.reacted.length = 0;
    await f.send({ messageId: 'om_2', rootId: 'om_cmd', content: '继续' });
    await f.send({ messageId: 'om_3', rootId: 'om_cmd', content: '/release' });
    assert.deepEqual([f.rt.calls, f.replies, f.reacted, t!.state, t!.messageIds], [[], [], [], 'ready', ['om_cmd']]);
    await f.send({ messageId: 'om_4', rootId: 'om_cmd', content: '继续', mentionedBot: true });
    assert.deepEqual(f.rt.calls, [
      ['list', {}],
      ['prompt', { agent: 'w2:p1', text: '继续' }],
    ]);
    f.rt.calls.length = 0;
    await f.send({ messageId: 'om_5', rootId: 'om_cmd', content: '/release', mentionedBot: true });
    assert.deepEqual(f.rt.calls, [['release', { agent: 'w2:p1' }]]);
    assert.equal(t!.state, 'closed');
  } finally {
    f.close();
  }
});
test('hiding an adopted agent does not end its topic: a hidden agent is still there, as Bridge-started agents always are', async () => {
  const f = await adoptFixture();
  try {
    const t = await f.adopt('om_cmd', claudeChoice);
    f.replies.length = 0;
    f.rt.agents = f.rt.agents.map((a) => (a.ref === 'w2:p1' ? { ...a, hidden: true } : a));
    await f.topics.sync(f.m, f.rt.agents);
    assert.equal(t!.state, 'ready');
    assert.deepEqual(f.replies, [], 'no notice that the agent is gone');
  } finally {
    f.close();
  }
});
test('an adopted topic ends with its own notice when its agent exits or another agent takes its reference; no agent is closed', async () => {
  const changes = {
    gone: (agents: ListedAgent[]) => agents.filter((a) => a.ref !== 'w2:p1'),
    replaced: (agents: ListedAgent[]) =>
      agents.map((a) => (a.ref === 'w2:p1' ? { ...a, kind: 'codex', session: undefined, claimed: false } : a)),
  };
  for (const [name, change] of Object.entries(changes)) {
    const f = await adoptFixture();
    try {
      const t = await f.adopt('om_cmd', claudeChoice);
      f.rt.calls.length = 0;
      f.replies.length = 0;
      f.rt.agents = change(f.rt.agents);
      await f.topics.sync(f.m, f.rt.agents);
      assert.equal(t!.state, 'closed', name);
      assert.deepEqual(
        f.replies.map((r) => r.slice(2)),
        [['om_cmd', adoptedGone]],
        name,
      );
      assert.deepEqual(f.rt.calls, [['list', {}]], name);
      assert.equal(f.topic('om_1')!.state, 'ready', name);
    } finally {
      f.close();
    }
  }
});
test('removing a binding drops its topics, releases the claim on those linked to an agent, bridge-opened or adopted, and shows their open COT failed; a failure is only logged', async () => {
  const f = await adoptFixture();
  try {
    await f.adopt('om_cmd', claudeChoice);
    await f.send({ messageId: 'om_cmd2', content: '/adopt' });
    const { cot, ...linked } = f.topic('om_1')!,
      other = { ...linked, id: 'other', bindingId: 'other', rootId: 'om_other', agent: 'w2:p2' };
    f.store.data.topics.push(other);
    f.rt.calls.length = 0;
    f.rt.machines.length = 0;
    f.api.length = 0;
    await f.topics.lifecycle.unbind('b');
    assert.deepEqual(f.store.data.topics, [other]);
    assert.deepEqual(
      new Store(f.dir).data.topics.map((t) => t.id),
      ['other'],
    );
    assert.deepEqual(callsOn(f), [
      ['m', 'release', { agent: 'a1' }],
      ['m', 'release', { agent: 'w2:p1' }],
    ]);
    assert.equal(cot!.cotId, 'c1');
    assert.deepEqual(cotLog(f), [
      ['update', 'c1', ['RUN_ERROR', { message: '会话绑定已移除' }]],
      ['complete', 'c1', 'error'],
    ]);
    f.rt.on.release = () => {
      throw Error('连接超时，请检查机器客户端');
    };
    await f.topics.lifecycle.unbind('other');
    assert.deepEqual(f.store.data.topics, []);
    assert.match(f.store.data.logs.at(-1)!.message, /未能释放 Agent，连接超时/);
  } finally {
    f.close();
  }
});
test('removing a binding removes the workspaces of its topics that ended or failed, which no record would drive later; the workspace of a topic whose agent still runs stays for it, and a failure is only logged', async () => {
  const f = topicFixture();
  withProjects(f, webapp);
  f.b.defaultProjectId = 'g';
  try {
    await f.send({ messageId: 'om_1', content: 'one' });
    await f.send({ messageId: 'om_2', content: 'two' });
    await f.send({ messageId: 'om_3', content: 'three' });
    const [ended, running, failed] = f.store.data.topics;
    ended.state = 'closed';
    ended.endedAt = 1;
    failed.state = 'failed';
    failed.endedAt = 1;
    await f.topics.lifecycle.unbind('b');
    const params = (t: Topic) => [
      'm',
      { project: { id: 'g', repos: webapp.repos, workMode: 'isolated' }, topicId: t.id, branch: t.branch },
      600000,
    ];
    assert.deepEqual(
      f.dropped.map((d) => d.slice(0, 2)).sort(),
      [params(ended), params(failed)].map((d) => d.slice(0, 2)).sort(),
    );
    assert.equal(f.dropped.length, 2);
    assert.equal(running.state, 'ready');
    assert.deepEqual(f.store.data.topics, []);
    // A client that is offline or a project that is gone only costs the cleaning.
    const g = topicFixture();
    withProjects(g, webapp);
    g.b.defaultProjectId = 'g';
    try {
      await g.send({ messageId: 'om_1', content: 'one' });
      const [t] = g.store.data.topics;
      t.state = 'closed';
      t.endedAt = 1;
      g.fake.fail.remove = Error('机器 machine-b 离线');
      await g.topics.lifecycle.unbind('b');
      assert.deepEqual(
        g.store.data.logs.filter((l) => l.level === 'error').map((l) => l.message),
        [`${t.agentName}：未能删除工作目录，机器 machine-b 离线`],
      );
    } finally {
      g.close();
    }
  } finally {
    f.close();
  }
});
test('an adopted topic writes attachments under the working directory that the runtime reports for its agent; without one they fail; /release removes the directory', async () => {
  const f = await adoptFixture();
  try {
    const t = await f.adopt('om_cmd', claudeChoice),
      prompts = () => f.rt.calls.filter((c) => c[0] === 'prompt').map((c) => c[1].text),
      root = '/home/someone/code/webapp/.herdr-bridge';
    f.replies.length = 0;
    await f.send({ messageId: 'om_2', rootId: 'om_cmd', ...imageOf('img_a') });
    assert.deepEqual(f.stored, [['m', root, t!.id, 'om_2-1.png', 'data:img_a']]);
    assert.deepEqual(prompts().at(-1), `[图片 1：${root}/${t!.id}/om_2-1.png]`);
    const agent = f.rt.agents.find((a) => a.ref === 'w2:p1');
    agent!.cwd = '/home/someone/code/webapp/sub';
    await f.send({ messageId: 'om_3', rootId: 'om_cmd', ...imageOf('img_b') });
    assert.equal(f.stored.at(-1)![1], '/home/someone/code/webapp/sub/.herdr-bridge');
    assert.equal(t!.attachmentDir, `/home/someone/code/webapp/sub/.herdr-bridge/${t!.id}`);
    delete agent!.cwd;
    assert.deepEqual(f.replies, []);
    await f.send({ messageId: 'om_4', rootId: 'om_cmd', ...imageOf('img_c') });
    assert.deepEqual([f.stored.length, f.downloads.length, prompts().at(-1)], [2, 2, '[图片 1：下载失败]']);
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [notice('未能把附件交给 Agent：图片 1 写入失败')],
    );
    assert.match(attachmentLogs(f).at(-1)![1], /图片 1 写入失败，Agent 的工作目录未知/);
    await f.send({ messageId: 'om_5', rootId: 'om_cmd', content: '/release' });
    assert.equal(t!.state, 'closed');
    assert.deepEqual(f.removed, [['m', `/home/someone/code/webapp/sub/.herdr-bridge/${t!.id}`]]);
    assert.equal(t!.attachmentDir, undefined);
  } finally {
    f.close();
  }
});
test("an adopted topic prompts the owner's text as it is, also with attachments, as a topic that Bridge opened does", async () => {
  const f = await adoptFixture();
  try {
    const t = await f.adopt('om_cmd', claudeChoice),
      prompts = () => f.rt.calls.filter((c) => c[0] === 'prompt').map((c) => c[1].text),
      root = '/home/someone/code/webapp/.herdr-bridge';
    await f.send({ messageId: 'om_2', rootId: 'om_cmd', content: '继续' });
    await f.send({ messageId: 'om_3', rootId: 'om_cmd', ...imageOf('img_a') });
    assert.deepEqual(prompts().slice(-2), ['继续', `[图片 1：${root}/${t!.id}/om_3-1.png]`]);
    await f.send({ messageId: 'om_4', rootId: 'om_1', content: '普通话题' });
    assert.deepEqual(prompts().at(-1), '普通话题');
  } finally {
    f.close();
  }
});
test("adopting an agent session that an earlier topic adopted continues that topic's task if it is open: the new topic holds the same task and the log says so; its replies and the notices of the task go to the new thread", async () => {
  const f = await adoptFixture();
  try {
    const one = await f.adopt('om_cmd', claudeChoice),
      task = one!.taskId!;
    assert.ok(task);
    const before = f.tasks.list().length,
      two = await readopt(f, 'om_cmd', 'om_cmd2');
    assert.deepEqual([two!.state, two!.taskId], ['ready', task]);
    assert.equal(f.tasks.list().length, before);
    assert.match(adoptLogs(f).at(-1)![1], /已接管 machine-b 上的 示例重构.*延续/);
    f.replies.length = 0;
    const o = f.tasks.addOutput(task, { text: '新进展' });
    await f.tasks.deliver(o.id, { sink: 'thread', to: task });
    await f.tasks.settled();
    assert.deepEqual(
      f.replies.map((r) => r[2]),
      ['om_cmd2'],
    );
    assert.equal(new Store(f.dir).data.topics.find((x) => x.id === two!.id)!.taskId, task);
  } finally {
    f.close();
  }
});
test('an agent session whose earlier task has ended, that no earlier topic adopted, that is another one, or that is not reported gets a task of its own', async () => {
  const f = await adoptFixture();
  try {
    const one = await f.adopt('om_cmd', claudeChoice);
    f.tasks.end(one!.taskId!, 'achieved', '好了');
    const ended = await readopt(f, 'om_cmd', 'om_cmd2');
    assert.notEqual(ended!.taskId, one!.taskId);
    assert.equal(f.tasks.get(ended!.taskId!).state, 'open');
    // The latest topic of the session decides: its task is open, the first topic's ended one is not looked at.
    const third = await readopt(f, 'om_cmd2', 'om_cmd3');
    assert.equal(third!.taskId, ended!.taskId);
    const agent = f.rt.agents.find((a) => a.ref === 'w2:p1')!;
    agent.session = 's-new';
    const other = await readopt(f, 'om_cmd3', 'om_cmd4', { ...claudeChoice, session: 's-new' });
    assert.notEqual(other!.taskId, third!.taskId);
    const codex = await f.adopt('om_cmd5', codexChoice, f.replies.length + 1);
    await f.send({ messageId: 'om_c1', rootId: 'om_cmd5', content: 'hi' });
    assert.ok(codex!.taskId);
    const again = await readopt(f, 'om_cmd5', 'om_cmd6', codexChoice);
    assert.notEqual(again!.taskId, codex!.taskId);
  } finally {
    f.close();
  }
});
