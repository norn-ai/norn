import test from 'node:test';
import { Store } from '../store/core.ts';
import { nameOf } from '../feishu/adoption.ts';
import { topicConsumer, topicLabels } from './topics.ts';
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
  refOf,
  replyOf,
  topicFixture,
  webapp,
  withProjects,
} from '../testing/fixtures.ts';
// The runtime operations of fixture f as [machine id, operation, params].
const callsOn = (f: { rt: FakeRuntimes }) => f.rt.calls.map((c, i) => [f.rt.machines[i], ...c]);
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
// The adoption fixture, whose unreachable machine lists no agents, as f.says and f.poll read the agents of every machine.
async function adopting(binding?: Parameters<typeof adoptFixture>[0]) {
  const f = await adoptFixture(binding);
  f.rt.hosts.m2.agents = [];
  return f;
}
// Sends /adopt as root message rootId and submits adopt on its picker, once the picker is posted: the fixture's own adopt clicks before the
// topic has had the time to record its picker, which the click then does not find.
async function adoptTopic(f: Awaited<ReturnType<typeof adopting>>, rootId: string, adopt: unknown) {
  await f.send({ messageId: rootId, content: '/adopt', mentionedBot: true });
  await f.settle();
  f.pick(f.topic(rootId)!.adopted!.picker!, adopt);
  await f.settled();
  return f.topic(rootId);
}
// Opens a session that holds the agent ref of machine m as the topic with id topicId would, as a topic of another binding does: no record
// of the fixture is needed for the agent to be held.
async function holdAs(f: Awaited<ReturnType<typeof adoptFixture>>, topicId: string, ref: string) {
  const { session } = await f.sessions.open({
    title: topicId,
    labels: topicLabels(topicId),
    agent: { machine: 'm', adopt: ref },
  });
  return session;
}
// Releases the topic whose thread starts at root and adopts the same agent again in a new topic, whose picker is the next message of the bot.
async function readopt(
  f: Awaited<ReturnType<typeof adoptFixture>>,
  root: string,
  newRoot: string,
  choice: object = claudeChoice,
) {
  await f.send({ messageId: 'om_rel_' + newRoot, rootId: root, content: '/release' });
  return adoptTopic(f, newRoot, choice);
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
  const f = await adopting();
  try {
    // An open topic of another binding holds w2:p4, which is labelled 出题 like the Codex: only the agents offered are told apart by their
    // references. A topic that let the Codex go no longer holds it.
    f.rt.agents.push(listed('w2:p4', { kind: 'claude', name: 'other', labels: ['出题', '客户端'] }));
    await holdAs(f, 'other', 'w2:p4');
    await f.sessions.close(await holdAs(f, 'old', 'w2:p2'), 'release');
    f.rt.calls.length = 0;
    f.rt.machines.length = 0;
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
      title: '接管 Agent',
      state: 'choosing',
      error: '',
      messageIds: ['om_cmd'],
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
  } finally {
    f.close();
  }
});
test('/adopt leaves out an agent that herdr marks hidden, such as a scheduled run or a helper nobody watches, and still offers the visible ones', async () => {
  const f = await adopting();
  try {
    f.rt.agents.push(listed('w2:p5', { kind: 'claude', name: 'helper', labels: ['后台任务'], hidden: true }));
    await f.send({ messageId: 'om_cmd', content: ' /adopt ' });
    assert.deepEqual(f.replies, [['a', 'oc_1', 'om_cmd', { card: pickerCard(1) }]]);
  } finally {
    f.close();
  }
});
test('/adopt is a command only on a root message: in a thread it is a message to the agent, a mention-only group needs the @, and a repeated delivery sends one picker', async () => {
  const f = await adopting({ requireMention: true });
  try {
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '/adopt', mentionedBot: true });
    assert.deepEqual(f.prompts('a1'), ['/adopt']);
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
  const f = await adopting();
  try {
    await adoptTopic(f, 'om_cmd', claudeChoice);
    f.rt.calls.length = 0;
    await f.send({ messageId: 'om_2', rootId: 'om_cmd', content: '/compact' });
    await f.send({ messageId: 'om_3', rootId: 'om_cmd', content: '看看 /compact 之后还剩多少' });
    await f.settle();
    assert.deepEqual(f.prompts('w2:p1'), ['/compact', '看看 /compact 之后还剩多少']);
  } finally {
    f.close();
  }
});
test('the Chinese commands of earlier versions are messages like any other: /接管 opens a topic and /结束接管 is prompted to the adopted agent', async () => {
  const f = await adopting();
  try {
    await f.send({ messageId: 'om_old', content: '/接管' });
    await f.settle();
    assert.equal(f.topic('om_old')!.adopted, undefined);
    assert.deepEqual(f.prompts('a2'), ['/接管']);
    assert.equal(f.pickers().length, 0);
    const t = await adoptTopic(f, 'om_cmd', claudeChoice);
    f.rt.calls.length = 0;
    await f.send({ messageId: 'om_2', rootId: 'om_cmd', content: '/结束接管' });
    await f.settle();
    assert.deepEqual(f.prompts('w2:p1'), ['/结束接管']);
    assert.equal(t!.state, 'open');
  } finally {
    f.close();
  }
});
test('a message in the thread of a picker before any selection gets a notice, is not prompted and opens no tab', async () => {
  const f = await adopting();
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
  const f = await adopting();
  try {
    f.topics.deps.reply = async () => {
      throw Error('飞书未连接');
    };
    await f.send({ messageId: 'om_cmd', content: '/adopt' });
    await f.settle();
    assert.equal(f.topic('om_cmd')!.state, 'closed');
  } finally {
    f.close();
  }
});
test('submitting an agent claims it, links the topic to its machine and reference under its name, posts the intro with its full latest reply and marks the picker adopted', async () => {
  const f = await adopting();
  try {
    await f.send({ messageId: 'om_cmd', content: '/adopt' });
    f.rt.calls.length = 0;
    f.rt.machines.length = 0;
    f.replies.length = 0;
    assert.deepEqual(f.pick('om_bot_1', claudeChoice), { toast: { type: 'info', content: '正在接管' } });
    await f.settled();
    const t = f.topic('om_cmd')!,
      { id, createdAt, messageIds, taskId, session, ...rest } = t;
    assert.equal(f.tasks.get(taskId!).goal, '接管 · 示例重构');
    // The first session of a topic carries the topic's id, and the agent's directory is not the topic's workspace.
    assert.equal(session, id);
    assert.deepEqual(rest, {
      bindingId: 'b',
      appId: 'a',
      chatId: 'oc_1',
      rootId: 'om_cmd',
      machineId: 'm',
      cwd: '/home/someone/code/webapp',
      conversation: 's-claude',
      title: '接管 · 示例重构',
      state: 'open',
      error: '',
      reactions: [],
      cards: [],
      adopted: { picker: 'om_bot_1', kind: 'claude' },
    });
    assert.equal(refOf(f, t), 'w2:p1');
    assert.equal(new Store(f.dir).data.topics.find((x) => x.id === id)!.state, 'open');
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
    // The picker takes no further selection.
    f.rt.calls.length = 0;
    assert.deepEqual(f.pick('om_bot_1', codexChoice), {
      toast: { type: 'info', content: '这个话题已接管 Agent，不能再选择' },
    });
    await f.settled();
    assert.deepEqual(f.rt.calls, []);
    assert.equal(f.rt.agents.find((a) => a.ref === 'w2:p2')!.claimed, false);
  } finally {
    f.close();
  }
});
test('an agent without a reported session gets a warning in the intro; an agent without replies gets no reply', async () => {
  const f = await adopting();
  try {
    await f.send({ messageId: 'om_cmd', content: '/adopt' });
    f.rt.calls.length = 0;
    f.replies.length = 0;
    f.pick('om_bot_1', codexChoice);
    await f.settled();
    assert.equal(f.rt.agents.find((a) => a.ref === 'w2:p2')!.claimed, true);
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
      [refOf(f, t), t!.title, t!.conversation, t!.adopted],
      ['w2:p2', '接管 · 出题', undefined, { picker: 'om_bot_1', kind: 'codex' }],
    );
  } finally {
    f.close();
  }
});
test('a selection whose agent exited or changed meanwhile, that cannot be claimed or whose machine was disconnected links nothing and redraws the picker with the reason and the agents left', async () => {
  const f = await adopting();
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
    assert.deepEqual([t!.state, t!.session], ['choosing', undefined]);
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
    assert.deepEqual([t!.state, t!.session], ['choosing', undefined]);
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
    assert.deepEqual([t!.state, t!.session], ['choosing', undefined]);
    f.m.enabled = true;
    // A selection from the redrawn picker still works.
    f.pick('om_bot_1', codexChoice, 5);
    await f.settled();
    assert.deepEqual([t!.state, refOf(f, t)], ['open', 'w2:p2']);
  } finally {
    f.close();
  }
});
test('two pickers selecting the same agent at once link it to one topic only; the other picker says it was adopted meanwhile and no longer lists it', async () => {
  const f = await adopting();
  try {
    await f.send({ messageId: 'om_a', content: '/adopt' });
    await f.send({ messageId: 'om_b', content: '/adopt' });
    f.rt.calls.length = 0;
    f.pick('om_bot_1', codexChoice);
    f.pick('om_bot_2', codexChoice, 2);
    await f.settled();
    assert.deepEqual([f.topic('om_a')!.state, f.topic('om_b')!.state], ['open', 'choosing']);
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
  const f = await adopting();
  try {
    // A second Codex labelled 出题 like the first, and a Claude labelled so too that an open topic of another binding holds.
    f.rt.agents.push(
      listed('w2:p5', { kind: 'codex', stateSeq: 2, labels: ['出题', '客户端'] }),
      listed('w2:p4', { kind: 'claude', labels: ['出题', '客户端'] }),
    );
    await holdAs(f, 'other', 'w2:p4');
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
    assert.equal(f.topic('om_a')!.title, '接管 · 出题 (w2:p5)');
    // Once a topic holds w2:p5, the Codex left goes by its label alone.
    await f.send({ messageId: 'om_b', content: '/adopt' });
    assert.deepEqual(offered(f.pickers()[1]), [
      'machine-b · 示例重构 · Claude · 空闲',
      'machine-b · 出题 · Codex · 运行中',
    ]);
    f.pick('om_bot_3', codexChoice, 2);
    await f.settled();
    assert.equal(f.topic('om_b')!.title, '接管 · 出题');
  } finally {
    f.close();
  }
});
test('a submission without a chosen agent, or with a value that is no choice of the picker, gets a warning, adopts nothing and draws the picker again so that it can be submitted again', async () => {
  const f = await adopting();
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
    assert.deepEqual([t!.state, t!.session], ['choosing', undefined]);
    // The picker drawn again takes a choice.
    f.pick('om_bot_1', claudeChoice, 5);
    await f.settled();
    assert.deepEqual([t!.state, refOf(f, t), t!.title], ['open', 'w2:p1', '接管 · 示例重构']);
  } finally {
    f.close();
  }
});
test('a click on a picker without a topic gets a toast that the card has expired; a second click while one is being adopted waits for it', async () => {
  const f = await adopting();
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
    assert.equal(refOf(f, f.topic('om_cmd')!), 'w2:p1');
    assert.equal(f.rt.calls.filter((c) => c[0] === 'claim').length, 1);
  } finally {
    f.close();
  }
});
test('an adopted topic prompts its pane, forwards only the replies after the one in the intro, sends request cards, opens a COT for a prompted message and completes it when the turn ends, and never opens a tab', async () => {
  const f = await adopting();
  try {
    const t = await adoptTopic(f, 'om_cmd', claudeChoice);
    f.rt.calls.length = 0;
    f.replies.length = 0;
    f.api.length = 0;
    await f.send({ messageId: 'om_2', rootId: 'om_cmd', content: '继续' });
    await f.settle();
    assert.deepEqual(f.prompts('w2:p1'), ['继续']);
    assert.equal(
      f.rt.calls.some((c) => c[0] === 'start'),
      false,
    );
    // The agent works on the message: its COT opens under it and the reaction of the message gives way to it.
    f.says('w2:p1', '新回复');
    await f.poll();
    assert.deepEqual([t!.reactions, t!.cot!.origin], [[], 'om_2']);
    assert.deepEqual(cotLog(f)[0], ['create', 'om_2']);
    assert.deepEqual(
      f.replies.map((r) => r[2]),
      ['om_cmd'],
    );
    assert.deepEqual(f.replies[0][3], replyOf('新回复'));
    // The agent asks for a permission: the thread gets the card of the request, and the COT says that it waits.
    f.rt.requests['w2:p1'] = [bash];
    const agent = f.agentOf('w2:p1');
    Object.assign(agent, { requestIds: [1], status: 'blocked', stateSeq: agent.stateSeq + 1 });
    await f.poll();
    assert.equal(f.replies.at(-1)![3].card.header!.title.content, '权限确认 · Bash');
    assert.equal(t!.cards.length, 1);
    assert.equal(t!.cards[0].title, '权限确认 · Bash');
    assert.equal(t!.cot?.cotId, 'c2');
    // Once nothing waits for an answer any more and the turn is over, the COT is done.
    f.rt.requests['w2:p1'] = [];
    Object.assign(agent, { requestIds: [] });
    f.endTurn('w2:p1');
    await f.poll();
    assert.deepEqual(cotLog(f).slice(-2), [
      ['update', 'c2', ['RUN_FINISHED', { threadId: 'om_cmd', runId: 'om_2', status: 'done' }]],
      ['complete', 'c2', 'done'],
    ]);
    assert.equal(t!.cot, undefined);
  } finally {
    f.close();
  }
});
test('/release in an adopted topic releases its claim and ends the topic without closing the agent, which keeps running; later messages are not prompted', async () => {
  const f = await adopting();
  try {
    const t = await adoptTopic(f, 'om_cmd', claudeChoice);
    await f.send({ messageId: 'om_2', rootId: 'om_cmd', content: '继续' });
    await f.settle();
    f.says('w2:p1', '处理中');
    await f.poll();
    f.rt.calls.length = 0;
    f.replies.length = 0;
    f.reacted.length = 0;
    f.unreacted.length = 0;
    f.api.length = 0;
    await f.send({ messageId: 'om_3', rootId: 'om_cmd', content: ' /release ' });
    await f.settle();
    assert.deepEqual(
      f.rt.calls.filter((c) => c[0] === 'release'),
      [['release', { agent: 'w2:p1' }]],
    );
    assert.equal(t!.state, 'closed');
    assert.equal(new Store(f.dir).data.topics.find((x) => x.id === t!.id)!.state, 'closed');
    assert.deepEqual(
      f.replies.map((r) => r.slice(2)),
      [['om_cmd', notice('已结束接管。Agent 仍在终端里运行，话题里的消息不再发给它')]],
    );
    assert.equal(f.rt.agents.find((a) => a.ref === 'w2:p1')!.claimed, false);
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
    await f.settle();
    assert.deepEqual(f.rt.calls, []);
    assert.equal(f.replies.length, 1);
  } finally {
    f.close();
  }
});
test('/release anywhere but an adopted topic is an ordinary message: a bridge topic prompts it to its agent', async () => {
  const f = await adopting();
  try {
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '/release' });
    assert.deepEqual(f.prompts('a1'), ['/release']);
    assert.equal(f.topic('om_1')!.state, 'open');
  } finally {
    f.close();
  }
});
test('when /release cannot let the agent go at once the topic still ends with its notice, and the session layer lets the agent go on a later tick', async () => {
  const f = await adopting();
  try {
    const t = await adoptTopic(f, 'om_cmd', claudeChoice);
    f.replies.length = 0;
    f.rt.on.release = () => {
      throw Error('连接超时，请检查机器客户端');
    };
    await f.send({ messageId: 'om_2', rootId: 'om_cmd', content: '/release' });
    await f.settle();
    assert.equal(t!.state, 'closed');
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [notice('已结束接管。Agent 仍在终端里运行，话题里的消息不再发给它')],
    );
    assert.equal(f.rt.agents.find((a) => a.ref === 'w2:p1')!.claimed, true);
    await f.tick();
    assert.equal(f.rt.agents.find((a) => a.ref === 'w2:p1')!.claimed, false);
    assert.equal(
      f.rt.agents.some((a) => a.ref === 'w2:p1'),
      true,
    );
  } finally {
    f.close();
  }
});
test('in a binding that requires the mention, a topic that waits for a choice ignores messages without it; with it they get the notice to choose', async () => {
  const f = await adopting({ requireMention: true });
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
  const f = await adopting({ requireMention: true });
  try {
    const t = await adoptTopic(f, 'om_cmd', claudeChoice);
    assert.equal(t!.state, 'open');
    f.rt.calls.length = 0;
    f.replies.length = 0;
    f.reacted.length = 0;
    await f.send({ messageId: 'om_2', rootId: 'om_cmd', content: '继续' });
    await f.send({ messageId: 'om_3', rootId: 'om_cmd', content: '/release' });
    await f.settle();
    assert.deepEqual([f.rt.calls, f.replies, f.reacted, t!.state, t!.messageIds], [[], [], [], 'open', ['om_cmd']]);
    await f.send({ messageId: 'om_4', rootId: 'om_cmd', content: '继续', mentionedBot: true });
    await f.settle();
    assert.deepEqual(f.prompts('w2:p1'), ['继续']);
    f.rt.calls.length = 0;
    await f.send({ messageId: 'om_5', rootId: 'om_cmd', content: '/release', mentionedBot: true });
    await f.settle();
    assert.deepEqual(
      f.rt.calls.filter((c) => c[0] === 'release'),
      [['release', { agent: 'w2:p1' }]],
    );
    assert.equal(t!.state, 'closed');
  } finally {
    f.close();
  }
});
test('hiding an adopted agent does not end its topic: a hidden agent is still there, as Bridge-started agents always are', async () => {
  const f = await adopting();
  try {
    const t = await adoptTopic(f, 'om_cmd', claudeChoice);
    f.replies.length = 0;
    f.rt.agents = f.rt.agents.map((a) => (a.ref === 'w2:p1' ? { ...a, hidden: true } : a));
    await f.poll();
    assert.equal(t!.state, 'open');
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
    const f = await adopting();
    try {
      const t = await adoptTopic(f, 'om_cmd', claudeChoice);
      f.rt.calls.length = 0;
      f.replies.length = 0;
      f.rt.agents = change(f.rt.agents);
      await f.poll();
      assert.equal(t!.state, 'closed', name);
      assert.deepEqual(
        f.replies.map((r) => r.slice(2)),
        [['om_cmd', adoptedGone]],
        name,
      );
      assert.deepEqual(
        f.rt.calls.filter((c) => c[0] === 'close'),
        [],
        name,
      );
      assert.equal(f.topic('om_1')!.state, 'open', name);
    } finally {
      f.close();
    }
  }
});
test('removing a binding drops its topics and lets go of the agents of those linked to an agent, bridge-started or adopted, shows their open COT failed, and keeps the topics of other bindings; an agent that cannot be let go at once is let go on a later tick', async () => {
  const f = await adopting();
  try {
    await adoptTopic(f, 'om_cmd', claudeChoice);
    await f.send({ messageId: 'om_cmd2', content: '/adopt' });
    const { cot, ...linked } = f.topic('om_1')!;
    // An open topic of another binding holds the Codex.
    const session = await holdAs(f, 'other', 'w2:p2');
    const other = { ...linked, id: 'other', bindingId: 'other', rootId: 'om_other', session };
    f.store.data.topics.push(other);
    f.rt.calls.length = 0;
    f.rt.machines.length = 0;
    f.api.length = 0;
    await f.topics.lifecycle.unbind('b');
    await f.settle();
    assert.deepEqual(f.store.data.topics, [other]);
    assert.deepEqual(
      new Store(f.dir).data.topics.map((t) => t.id),
      ['other'],
    );
    assert.deepEqual(
      f.rt.calls
        .filter((c) => c[0] === 'release')
        .map((c) => c[1].agent)
        .sort(),
      ['a1', 'w2:p1'],
    );
    assert.equal(cot!.cotId, 'c1');
    assert.deepEqual(cotLog(f), [
      ['update', 'c1', ['RUN_ERROR', { message: '会话绑定已移除' }]],
      ['complete', 'c1', 'error'],
    ]);
    assert.equal(f.rt.agents.find((a) => a.ref === 'w2:p2')!.claimed, true);
    // The machine does not answer the release: the topic is gone all the same, and the agent is let go once the machine answers.
    f.rt.on.release = () => {
      throw Error('连接超时，请检查机器客户端');
    };
    await f.topics.lifecycle.unbind('other');
    await f.settle();
    assert.deepEqual(f.store.data.topics, []);
    assert.equal(f.rt.agents.find((a) => a.ref === 'w2:p2')!.claimed, true);
    await f.tick();
    assert.equal(f.rt.agents.find((a) => a.ref === 'w2:p2')!.claimed, false);
  } finally {
    f.close();
  }
});
test('an adopted topic of before the session layer that waits to take its agent over again keeps what comes for it meanwhile, and its agent gets it once it took the agent over', async () => {
  const f = topicFixture({ machines: [{ id: 'm2', name: 'machine-a', enabled: true }] });
  try {
    // A topic of the fixture's machine, which the adopted topic asked in the chat and whose replies it follows.
    await f.send({ messageId: 'om_1', content: '评审一下' });
    await f.settle();
    const asked = f.store.data.topics[0];
    // The adopted agent runs on machine-a, whose client is offline as the control plane starts.
    f.rt.hosts.m2 = {
      agents: [listed('w2:p1', { kind: 'claude', name: 'review', status: 'idle' })],
      replies: {},
      toolCalls: {},
      requests: {},
      down: coded('client_offline', '机器 machine-a 离线：它的 Bridge 客户端没有连上'),
    };
    const waiting: Topic = {
      id: 'adopted',
      bindingId: 'b',
      appId: 'a',
      chatId: 'oc_1',
      rootId: 'om_adopted',
      title: '接管的话题',
      state: 'starting',
      error: '',
      messageIds: [],
      reactions: [],
      cards: [],
      createdAt: Date.now(),
      machineId: 'm2',
      adopted: { kind: 'claude' },
      adoptRef: 'w2:p1',
    };
    await f.restart(() => {
      const store = new Store(f.dir);
      store.data.topics.push(waiting);
      store.data.topics[0].subscribers = [{ consumer: { external: topicConsumer('adopted') }, types: ['reply'] }];
      store.save();
    });
    f.endTurn('a1', '结论：通过');
    await f.poll();
    const adopted = f.store.data.topics.find((t) => t.id === 'adopted')!;
    assert.equal(adopted.state, 'starting');
    delete f.rt.hosts.m2.down;
    await f.tick();
    assert.equal(adopted.state, 'open');
    assert.deepEqual(f.prompts('w2:p1'), [`[Bridge] 会话「评审一下」（ID ${asked.id}）回复了：\n结论：通过`]);
    // The thread of the adopted topic says what its agent was given, under which the COT of the turn opens.
    assert.ok(
      f.replies.some(
        (r) =>
          r[2] === 'om_adopted' && JSON.stringify(r[3]).includes('已把「个人助手」话题「评审一下」的回复交给 Agent'),
      ),
    );
  } finally {
    f.close();
  }
});
test('an adopted topic of before the session layer whose agent goes right after it was taken over again ends with its notice, and the messages that waited for the agent lose their reactions, each offered to the session once', async () => {
  const f = topicFixture({ machines: [{ id: 'm2', name: 'machine-a', enabled: true }] });
  try {
    // The adopted agent runs on machine-a, whose client is offline as the control plane starts.
    f.rt.hosts.m2 = {
      agents: [listed('w2:p1', { kind: 'claude', name: 'review', status: 'idle' })],
      replies: {},
      toolCalls: {},
      requests: {},
      down: coded('client_offline', '机器 machine-a 离线：它的 Bridge 客户端没有连上'),
    };
    const waiting: Topic = {
      id: 'adopted',
      bindingId: 'b',
      appId: 'a',
      chatId: 'oc_1',
      rootId: 'om_adopted',
      title: '接管的话题',
      state: 'starting',
      error: '',
      messageIds: [],
      reactions: [],
      cards: [],
      createdAt: Date.now(),
      machineId: 'm2',
      adopted: { kind: 'claude' },
      adoptRef: 'w2:p1',
    };
    await f.restart(() => {
      const store = new Store(f.dir);
      store.data.topics.push(waiting);
      store.save();
    });
    await f.send({ messageId: 'om_2', rootId: 'om_adopted', content: 'two' });
    await f.send({ messageId: 'om_3', rootId: 'om_adopted', content: 'three' });
    await f.settle();
    // The session closes as soon as it took the agent over again, before the topic has read anything of it, as when the agent goes at once.
    const open = f.sessions.open.bind(f.sessions);
    f.sessions.open = async (...args) => {
      f.sessions.open = open;
      const opened = await open(...args);
      await f.sessions.close(opened.session);
      return opened;
    };
    delete f.rt.hosts.m2.down;
    await f.tick();
    const adopted = f.store.data.topics.find((t) => t.id === 'adopted')!;
    assert.equal(adopted.state, 'closed');
    assert.deepEqual(
      f.replies.filter((r) => r[2] === 'om_adopted').map((r) => r[3]),
      [adoptedGone],
    );
    assert.deepEqual(
      f.unreacted.map((r) => r[1]),
      ['om_2', 'om_3'],
    );
    assert.deepEqual(
      ['om_2', 'om_3'].map((id) => f.sendsOf('msg:' + id) <= 1),
      [true, true],
      'each message is offered to the session that closed once',
    );
    assert.deepEqual(f.prompts('w2:p1'), []);
  } finally {
    f.close();
  }
});
test('a topic whose agent goes right after /adopt took it over ends with its notice after the intro', async () => {
  const f = await adopting();
  try {
    // The session closes as soon as it took the agent over, before the topic has read anything of it, as when the agent goes at once.
    const open = f.sessions.open.bind(f.sessions);
    f.sessions.open = async (...args) => {
      f.sessions.open = open;
      const opened = await open(...args);
      await f.sessions.close(opened.session);
      return opened;
    };
    const t = await adoptTopic(f, 'om_cmd', claudeChoice);
    assert.equal(t!.state, 'closed');
    assert.deepEqual(f.replies.filter((r) => r[2] === 'om_cmd').at(-1), ['a', 'oc_1', 'om_cmd', adoptedGone]);
  } finally {
    f.close();
  }
});
test('removing a binding removes the workspaces of its topics, those that ended or failed and those whose agent still runs, which the topic owns until then; a failure keeps the record until a later tick removes the workspace', async () => {
  const f = topicFixture();
  withProjects(f, webapp);
  f.b.defaultProjectId = 'g';
  try {
    await f.send({ messageId: 'om_1', content: 'one' });
    await f.send({ messageId: 'om_2', content: 'two' });
    await f.send({ messageId: 'om_3', content: 'three' });
    await f.settle();
    const [ended, running, failed] = f.store.data.topics;
    await f.topics.lifecycle.end(ended, undefined, '话题结束了');
    failed.state = 'failed';
    failed.endedAt = 1;
    await f.topics.lifecycle.unbind('b');
    await f.settle();
    const params = (t: Topic) => [
      'm',
      { project: { id: 'g', repos: webapp.repos, workMode: 'isolated' }, topicId: t.id, branch: t.branch },
    ];
    assert.deepEqual(
      f.dropped.map((d) => JSON.stringify(d.slice(0, 2))).sort(),
      [params(ended), params(running), params(failed)].map((p) => JSON.stringify(p)).sort(),
    );
    assert.equal(f.dropped.length, 3);
    assert.deepEqual(f.store.data.topics, []);
    // A client that is offline only costs the cleaning: the record stays until the workspace is removed.
    const g = topicFixture();
    withProjects(g, webapp);
    g.b.defaultProjectId = 'g';
    try {
      await g.send({ messageId: 'om_1', content: 'one' });
      await g.settle();
      g.fake.fail.remove = Error('机器 machine-b 离线');
      await g.topics.lifecycle.unbind('b');
      assert.equal(g.store.data.topics.length, 1);
      assert.equal(g.dropped.length, 1);
      delete g.fake.fail.remove;
      await g.tick();
      assert.equal(g.dropped.length, 2);
      assert.deepEqual(g.store.data.topics, []);
    } finally {
      g.close();
    }
  } finally {
    f.close();
  }
});
test('an adopted topic writes attachments under the working directory that the runtime reported for its agent when it was adopted; without one they fail; /release removes the directory', async () => {
  const f = await adopting();
  try {
    const t = await adoptTopic(f, 'om_cmd', claudeChoice),
      root = '/home/someone/code/webapp/.herdr-bridge';
    f.replies.length = 0;
    await f.send({ messageId: 'om_2', rootId: 'om_cmd', ...imageOf('img_a') });
    await f.settle();
    assert.deepEqual(f.stored, [['m', root, t!.id, 'om_2-1.png', 'data:img_a']]);
    assert.deepEqual(f.prompts('w2:p1').at(-1), `[图片 1：${root}/${t!.id}/om_2-1.png]`);
    assert.equal(t!.attachmentDir, `${root}/${t!.id}`);
    // An agent that does not report its directory has none to write into: the images fail, and the owner is told.
    f.rt.agents.push(listed('w2:p6', { kind: 'claude', name: 'nowhere', labels: ['无目录'] }));
    const bare = await adoptTopic(f, 'om_bare', { machine: 'm', agent: 'w2:p6', kind: 'claude' });
    f.replies.length = 0;
    await f.send({ messageId: 'om_4', rootId: 'om_bare', ...imageOf('img_c') });
    await f.settle();
    assert.deepEqual([f.stored.length, f.prompts('w2:p6').at(-1)], [1, '[图片 1：下载失败]']);
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [notice('未能把附件交给 Agent：图片 1 写入失败')],
    );
    assert.equal(bare!.attachmentDir, undefined);
    await f.send({ messageId: 'om_5', rootId: 'om_cmd', content: '/release' });
    await f.settle();
    assert.equal(t!.state, 'closed');
    assert.deepEqual(f.removed, [['m', `${root}/${t!.id}`]]);
    assert.equal(t!.attachmentDir, undefined);
  } finally {
    f.close();
  }
});
test("an adopted topic prompts the owner's text as it is, also with attachments, as a topic that Bridge opened does", async () => {
  const f = await adopting();
  try {
    const t = await adoptTopic(f, 'om_cmd', claudeChoice),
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
test("adopting an agent session that an earlier topic adopted continues that topic's task if it is open: the new topic holds the same task; its replies and the notices of the task go to the new thread", async () => {
  const f = await adopting();
  try {
    const one = await adoptTopic(f, 'om_cmd', claudeChoice),
      task = one!.taskId!;
    assert.ok(task);
    const before = f.tasks.list().length,
      two = await readopt(f, 'om_cmd', 'om_cmd2');
    assert.deepEqual([two!.state, two!.taskId], ['open', task]);
    assert.equal(f.tasks.list().length, before);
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
  const f = await adopting();
  try {
    const one = await adoptTopic(f, 'om_cmd', claudeChoice);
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
    const codex = await adoptTopic(f, 'om_cmd5', codexChoice);
    await f.send({ messageId: 'om_c1', rootId: 'om_cmd5', content: 'hi' });
    assert.ok(codex!.taskId);
    const again = await readopt(f, 'om_cmd5', 'om_cmd6', codexChoice);
    assert.notEqual(again!.taskId, codex!.taskId);
  } finally {
    f.close();
  }
});
