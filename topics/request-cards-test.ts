import test from 'node:test';
import { Store } from '../store/core.ts';
import { check } from '../feishu/request-cards.ts';
import type { AgentRequest, AgentStatus } from '../machines/runtime.ts';
import type { RequestCard } from '../store/state.ts';
import {
  assert,
  bash,
  type Card,
  cardOf,
  coded,
  find,
  later,
  list,
  notice,
  plainText,
  readyTopic,
  requestTopic,
} from '../testing/fixtures.ts';
const edit: AgentRequest = {
  id: 2,
  kind: 'permission',
  toolName: 'Edit',
  inputPreview: '{"file_path":"a.txt"}',
  decisions: ['allow', 'deny'],
};
const ask: AgentRequest = {
  id: 3,
  kind: 'question',
  toolName: 'AskUserQuestion',
  inputPreview: '{}',
  questions: [
    {
      question: '用哪种数据库？',
      header: '数据库',
      options: [{ label: 'PostgreSQL', description: '关系型' }, { label: 'SQLite' }],
      multiSelect: false,
    },
    {
      question: '需要哪些功能？',
      options: [{ label: '登录' }, { label: '搜索' }, { label: '导出' }],
      multiSelect: true,
    },
  ],
};
const expiredCard = (title: string) => cardOf(title, 'grey', [plainText('已失效，Agent 不再等待这个请求')]);
const cardLogs = (f: { store: Store }) =>
  f.store.data.logs.filter((l) => l.kind === '请求卡片').map((l) => [l.level, l.message]);
const blockedNotice = (name: string) => notice(`Agent ${name} 正在终端里等待操作，请到终端里打开它处理`);
test('each new request gets a card in the topic thread, recorded with its request id, card message and title only after Feishu took it', async () => {
  const f = await requestTopic(bash, edit);
  try {
    const reply = f.topics.reply,
      onDiskAtSend: unknown[] = [];
    f.topics.reply = async (...args) => {
      onDiskAtSend.push(f.records() || []);
      return reply(...args);
    };
    await f.topics.sync(f.m, f.pending());
    assert.deepEqual(f.rt.calls, [['requests', { agent: 'a1' }]]);
    assert.deepEqual(
      f.replies.map((r) => r.slice(0, 3)),
      [
        ['a', 'oc_1', 'om_1'],
        ['a', 'oc_1', 'om_1'],
      ],
    );
    const buttons = (value: object, ...decisions: string[][]) => ({
      tag: 'column_set',
      horizontal_spacing: '8px',
      columns: decisions.map(([content, type, decision]) => ({
        tag: 'column',
        width: 'auto',
        elements: [
          {
            tag: 'button',
            text: { tag: 'plain_text', content },
            type,
            behaviors: [{ type: 'callback', value: { ...value, decision } }],
          },
        ],
      })),
    });
    const allow = ['允许', 'primary', 'allow'],
      always = ['总是允许', 'default', 'allow_always'],
      deny = ['拒绝', 'danger', 'deny'];
    assert.deepEqual(f.cards(), [
      cardOf('权限确认 · Bash', 'orange', [
        plainText('列出文件'),
        plainText('ls -la'),
        buttons({ request: 1, check: check(bash), render: 1 }, allow, always, deny),
      ]),
      // "总是允许" only when the request offers it.
      cardOf('权限确认 · Edit', 'orange', [
        plainText('{"file_path":"a.txt"}'),
        buttons({ request: 2, check: check(edit), render: 2 }, allow, deny),
      ]),
    ]);
    assert.deepEqual(onDiskAtSend, [[], [{ requestId: 1, messageId: 'om_bot_1', title: '权限确认 · Bash' }]]);
    assert.deepEqual(f.records(), [
      { requestId: 1, messageId: 'om_bot_1', title: '权限确认 · Bash' },
      { requestId: 2, messageId: 'om_bot_2', title: '权限确认 · Edit' },
    ]);
    assert.deepEqual(cardLogs(f), [
      ['info', `${f.t.agentName}：已发送请求 #1 的卡片`],
      ['info', `${f.t.agentName}：已发送请求 #2 的卡片`],
    ]);
    assert.ok(!JSON.stringify(f.store.data.logs).includes('ls -la'));
    // Lists with the recorded ids, or from an older Herdr without request ids, call nothing.
    f.rt.calls.length = 0;
    await f.topics.sync(f.m, f.pending());
    f.t.cards = [];
    await f.topics.sync(f.m, f.rt.agents);
    assert.deepEqual(f.rt.calls, []);
    assert.equal(f.cards().length, 2);
    assert.deepEqual(f.updated, []);
  } finally {
    f.close();
  }
});
test('a question card lists each question in a form with a single or multi select and an 其他 input, and submits them with one button', async () => {
  const f = await requestTopic(ask);
  try {
    await f.topics.sync(f.m, f.pending());
    const options = (labels: string[]) =>
        labels.map((content, i) => ({ text: { tag: 'plain_text', content }, value: String(i) })),
      other = (i: number) => ({
        tag: 'input',
        name: 'other' + i,
        width: 'fill',
        placeholder: { tag: 'plain_text', content: '其他（填写后以此为准）' },
      });
    assert.deepEqual(f.cards(), [
      cardOf('Agent 提问', 'blue', [
        {
          tag: 'form',
          name: 'answers',
          elements: [
            plainText('数据库：用哪种数据库？\n· PostgreSQL：关系型'),
            {
              tag: 'select_static',
              name: 'q0',
              width: 'fill',
              placeholder: { tag: 'plain_text', content: '选择一项' },
              options: options(['PostgreSQL', 'SQLite']),
            },
            other(0),
            plainText('需要哪些功能？'),
            {
              tag: 'multi_select_static',
              name: 'q1',
              width: 'fill',
              placeholder: { tag: 'plain_text', content: '选择一项或多项' },
              options: options(['登录', '搜索', '导出']),
            },
            other(1),
            {
              tag: 'button',
              text: { tag: 'plain_text', content: '提交' },
              type: 'primary',
              form_action_type: 'submit',
              name: 'submit',
              behaviors: [{ type: 'callback', value: { request: 3, check: check(ask), render: 1, questions: 2 } }],
            },
          ],
        },
      ]),
    ]);
    assert.deepEqual(f.records(), [{ requestId: 3, messageId: 'om_bot_1', title: 'Agent 提问' }]);
  } finally {
    f.close();
  }
});
test('a question without options has only the 其他 input and is answered by it; a permission without decisions has no buttons', async () => {
  const open: AgentRequest = {
      id: 6,
      kind: 'question',
      toolName: 'AskUserQuestion',
      inputPreview: '{}',
      questions: [{ question: '项目叫什么？', options: [], multiSelect: false }],
    },
    bare: AgentRequest = { id: 7, kind: 'permission', toolName: 'Bash', inputPreview: 'ls', decisions: [] };
  const f = await requestTopic(open, bare);
  try {
    await f.topics.sync(f.m, f.pending());
    const [card, plainCard] = f.cards();
    assert.deepEqual(
      find(card, 'form')[0].elements.map((e: Card) => e.tag),
      ['div', 'input', 'button'],
    );
    assert.deepEqual(plainCard, cardOf('权限确认 · Bash', 'orange', [plainText('ls')]));
    assert.deepEqual(f.click('om_bot_1', f.value(card), {}), { toast: { type: 'warning', content: '请回答所有问题' } });
    await f.settled();
    f.click('om_bot_1', f.value(f.updated[0][2]), { other0: 'norn' });
    await f.settled();
    assert.deepEqual(
      f.rt.calls.filter((c) => c[0] === 'answer'),
      [['answer', { agent: 'a1', request: 6, answer: { answers: { '项目叫什么？': ['norn'] } } }]],
    );
  } finally {
    f.close();
  }
});
test('a card Feishu refuses is logged and left unrecorded, so the next list sends it again; lists with the same ids send each card once', async () => {
  const f = await requestTopic(bash);
  try {
    const reply = f.topics.reply;
    let refuse = true;
    f.topics.reply = async (...args) => {
      if (refuse) throw Error('飞书未连接');
      return reply(...args);
    };
    await f.topics.sync(f.m, f.pending());
    assert.deepEqual(f.records(), []);
    assert.deepEqual(cardLogs(f), [['error', `${f.t.agentName}：请求 #1 的卡片未发出，飞书未连接`]]);
    refuse = false;
    const list = f.pending();
    await Promise.all([f.topics.sync(f.m, list), f.topics.sync(f.m, list)]);
    await f.topics.sync(f.m, list);
    assert.equal(f.cards().length, 1);
    assert.deepEqual(f.records(), [{ requestId: 1, messageId: 'om_bot_1', title: '权限确认 · Bash' }]);
    assert.deepEqual(f.rt.calls, [
      ['requests', { agent: 'a1' }],
      ['requests', { agent: 'a1' }],
    ]);
  } finally {
    f.close();
  }
});
test('a request that agent requests shows but the agent list did not report yet waits for a list that does', async () => {
  const f = await requestTopic(bash, edit);
  try {
    await f.topics.sync(f.m, f.pending([1]));
    assert.deepEqual(
      f.records().map((c) => c.requestId),
      [1],
    );
    await f.topics.sync(f.m, f.pending([1, 2]));
    assert.deepEqual(
      f.records().map((c) => c.requestId),
      [1, 2],
    );
    assert.equal(f.cards().length, 2);
  } finally {
    f.close();
  }
});
test('the card of a request that ended outside Feishu shows 已失效 with its title; the record is dropped before the update, which is not repeated', async () => {
  const f = await requestTopic(bash, edit, ask);
  try {
    await f.topics.sync(f.m, f.pending());
    f.rt.calls.length = 0;
    let onDiskAtUpdate: RequestCard[] | undefined;
    const update = f.topics.updateCard;
    f.topics.updateCard = async (...args) => {
      onDiskAtUpdate = f.records();
      return update(...args);
    };
    await f.topics.sync(f.m, f.pending([2, 3]));
    assert.deepEqual(f.updated, [['a', 'om_bot_1', expiredCard('权限确认 · Bash')]]);
    assert.deepEqual(
      onDiskAtUpdate!.map((c) => c.requestId),
      [2, 3],
    );
    assert.deepEqual(f.rt.calls, []);
    f.topics.updateCard = async () => {
      throw Error('飞书未连接');
    };
    await f.topics.sync(f.m, f.pending([3]));
    await f.topics.sync(f.m, f.pending([3]));
    assert.deepEqual(
      f.records().map((c) => c.requestId),
      [3],
    );
    assert.deepEqual(
      cardLogs(f).filter((l) => l[0] === 'error'),
      [['error', `${f.t.agentName}：请求 #2 的卡片未能更新，飞书未连接`]],
    );
    // An agent missing from the list waits on nothing.
    f.topics.updateCard = update;
    await f.topics.sync(f.m, []);
    assert.deepEqual(f.updated.at(-1), ['a', 'om_bot_3', expiredCard('Agent 提问')]);
    assert.deepEqual(f.records(), []);
  } finally {
    f.close();
  }
});
test('a topic closed because its agent is gone marks its cards 已失效', async () => {
  const f = await requestTopic(bash);
  try {
    await f.topics.sync(f.m, f.pending());
    f.rt.agents.length = 0;
    await f.topics.sync(f.m, []);
    assert.equal(f.t.state, 'closed');
    assert.deepEqual(f.updated, [['a', 'om_bot_1', expiredCard('权限确认 · Bash')]]);
    assert.deepEqual(f.records(), []);
  } finally {
    f.close();
  }
});
test('a click gets its toast at once; the decision then goes to Herdr outside the topic queue and the card shows it with the person, without buttons', async () => {
  const f = await requestTopic(bash);
  try {
    await f.topics.sync(f.m, f.pending());
    const [card] = f.cards();
    // A message whose prompt hangs holds the topic queue.
    let release!: () => void;
    f.rt.on.prompt = (params, run) =>
      new Promise((r) => {
        release = () => r(run(params));
      });
    const message = f.send({ messageId: 'om_2', rootId: 'om_1', content: 'two' });
    await later(5);
    f.rt.calls.length = 0;
    assert.deepEqual(f.click('om_bot_1', f.value(card, 'allow')), { toast: { type: 'info', content: '正在提交' } });
    assert.equal(
      f.rt.calls.some((c) => c[0] === 'answer'),
      false,
    );
    await f.settled();
    assert.deepEqual(f.rt.calls, [
      ['requests', { agent: 'a1' }],
      ['answer', { agent: 'a1', request: 1, answer: { decision: 'allow' } }],
    ]);
    assert.deepEqual(f.updated, [
      [
        'a',
        'om_bot_1',
        cardOf('权限确认 · Bash', 'green', [
          plainText('列出文件'),
          plainText('ls -la'),
          { tag: 'markdown', content: '已允许 · <at id=ou_user></at>' },
        ]),
      ],
    ]);
    assert.deepEqual(f.records(), []);
    assert.deepEqual(cardLogs(f).at(-1), ['info', `${f.t.agentName}：请求 #1 已在飞书中回答`]);
    release();
    await message;
    assert.equal(f.topics.requestCards.answering.size, 0);
  } finally {
    f.close();
  }
});
test('拒绝 tells the agent that the person refused in Feishu; 总是允许 is passed on as allow_always', async () => {
  const f = await requestTopic(bash, { ...bash, id: 4 });
  try {
    await f.topics.sync(f.m, f.pending());
    const [first, second] = f.cards();
    f.click('om_bot_1', f.value(first, 'deny'));
    f.click('om_bot_2', f.value(second, 'allow_always'));
    await f.settled();
    assert.deepEqual(
      f.rt.calls.filter((c) => c[0] === 'answer'),
      [
        ['answer', { agent: 'a1', request: 1, answer: { decision: 'deny', message: '用户在飞书中拒绝了这次操作' } }],
        ['answer', { agent: 'a1', request: 4, answer: { decision: 'allow_always' } }],
      ],
    );
    assert.deepEqual(
      f.updated.map((u) => [u[1], u[2].header!.template, find(u[2], 'markdown')[0].content]),
      [
        ['om_bot_1', 'red', '已拒绝 · <at id=ou_user></at>'],
        ['om_bot_2', 'green', '已总是允许 · <at id=ou_user></at>'],
      ],
    );
    assert.equal(find(f.updated, 'button').length, 0);
  } finally {
    f.close();
  }
});
test('a click on a request that has ended, that the runtime reports as not found, or whose id the runtime now gives another request shows 已失效', async () => {
  const f = await requestTopic(bash, edit, ask);
  try {
    await f.topics.sync(f.m, f.pending());
    const [one, two, three] = f.cards();
    // Ended before the click: nothing is answered.
    f.rt.requests['a1'] = [edit, ask];
    f.click('om_bot_1', f.value(one, 'allow'));
    await f.settled();
    // The runtime restarted and counts ids from 1 again: id 2 is now another request.
    f.rt.requests['a1'] = [{ ...bash, id: 2 }, ask];
    f.click('om_bot_2', f.value(two, 'allow'));
    await f.settled();
    assert.equal(
      f.rt.calls.some((c) => c[0] === 'answer'),
      false,
    );
    f.rt.on.answer = () => {
      throw coded('request_not_found', 'request 3 not found');
    };
    f.click('om_bot_3', f.value(three), { q0: '0', q1: ['1'] });
    await f.settled();
    assert.deepEqual(f.updated, [
      ['a', 'om_bot_1', expiredCard('权限确认 · Bash')],
      ['a', 'om_bot_2', expiredCard('权限确认 · Edit')],
      ['a', 'om_bot_3', expiredCard('Agent 提问')],
    ]);
    assert.deepEqual(f.records(), []);
  } finally {
    f.close();
  }
});
test('a click whose answer fails for another reason marks the card failed and drops its record, so the next list sends a new card', async () => {
  const f = await requestTopic(bash);
  try {
    await f.topics.sync(f.m, f.pending());
    const [card] = f.cards();
    f.rt.on.answer = () => {
      throw Error('连接超时，请检查机器客户端');
    };
    f.click('om_bot_1', f.value(card, 'allow'));
    await f.settled();
    assert.deepEqual(f.updated, [
      ['a', 'om_bot_1', cardOf('权限确认 · Bash', 'grey', [plainText('提交失败。Agent 仍在等待时会重新发送卡片')])],
    ]);
    assert.deepEqual(f.records(), []);
    assert.deepEqual(cardLogs(f).at(-1), ['error', `${f.t.agentName}：请求 #1 未能回答，连接超时，请检查机器客户端`]);
    await f.topics.sync(f.m, f.pending());
    assert.equal(f.cards().length, 2);
    assert.deepEqual(f.records(), [{ requestId: 1, messageId: 'om_bot_2', title: '权限确认 · Bash' }]);
    assert.notEqual(f.value(f.cards()[1], 'allow').render, f.value(card, 'allow').render);
  } finally {
    f.close();
  }
});
test('while a card is being answered from Feishu, a list without its request does not mark it 已失效 and a second click is not answered', async () => {
  const f = await requestTopic(bash);
  try {
    await f.topics.sync(f.m, f.pending());
    const [card] = f.cards();
    let release!: () => void;
    f.rt.on.answer = (params, run) =>
      new Promise((r) => {
        release = () => r(run(params));
      });
    f.click('om_bot_1', f.value(card, 'allow'));
    await later(5);
    await f.topics.sync(f.m, f.pending([]));
    assert.deepEqual(f.updated, []);
    assert.deepEqual(
      f.records().map((c) => c.requestId),
      [1],
    );
    assert.deepEqual(f.click('om_bot_1', f.value(card, 'deny'), undefined, 'ou_owner'), {
      toast: { type: 'info', content: '正在提交，请稍候' },
    });
    release();
    await f.settled();
    assert.equal(f.rt.calls.filter((c) => c[0] === 'answer').length, 1);
    assert.deepEqual(
      f.updated.map((u) => find(u[2], 'markdown')[0]?.content),
      ['已允许 · <at id=ou_user></at>'],
    );
    await f.topics.sync(f.m, f.pending([]));
    assert.equal(f.updated.length, 1);
    assert.deepEqual(f.records(), []);
  } finally {
    f.close();
  }
});
test('a question card answers each question by its text: the chosen option, the chosen options, or the 其他 text instead of any choice', async () => {
  const f = await requestTopic(ask, { ...ask, id: 5 });
  try {
    await f.topics.sync(f.m, f.pending());
    const [first, second] = f.cards();
    assert.deepEqual(f.click('om_bot_1', f.value(first), { q0: '1', other0: '  ', q1: ['0', '2'], other1: '' }), {
      toast: { type: 'info', content: '正在提交' },
    });
    f.click('om_bot_2', f.value(second), { q0: '0', other0: ' MySQL ', q1: ['1'], other1: '全部' });
    await f.settled();
    assert.deepEqual(
      f.rt.calls.filter((c) => c[0] === 'answer'),
      [
        [
          'answer',
          {
            agent: 'a1',
            request: 3,
            answer: { answers: { '用哪种数据库？': ['SQLite'], '需要哪些功能？': ['登录', '导出'] } },
          },
        ],
        [
          'answer',
          { agent: 'a1', request: 5, answer: { answers: { '用哪种数据库？': ['MySQL'], '需要哪些功能？': ['全部'] } } },
        ],
      ],
    );
    assert.deepEqual(f.updated[0], [
      'a',
      'om_bot_1',
      cardOf('Agent 提问', 'green', [
        plainText('用哪种数据库？\n回答：SQLite'),
        plainText('需要哪些功能？\n回答：登录、导出'),
        { tag: 'markdown', content: '已回答 · <at id=ou_user></at>' },
      ]),
    ]);
  } finally {
    f.close();
  }
});
test('a question card with a question left unanswered gets a toast, is not submitted, and is drawn again with the choices kept so it can be submitted again', async () => {
  const f = await requestTopic(ask);
  try {
    await f.topics.sync(f.m, f.pending());
    const [card] = f.cards();
    for (const form of [{ q0: '1', other1: '  ' }, { q1: [], other0: 'x' }, undefined]) {
      assert.deepEqual(f.click('om_bot_1', f.value(card), form), {
        toast: { type: 'warning', content: '请回答所有问题' },
      });
      await f.settled();
    }
    assert.equal(
      f.rt.calls.some((c) => c[0] === 'answer'),
      false,
    );
    assert.deepEqual(
      f.records().map((c) => c.messageId),
      ['om_bot_1'],
    );
    const [again] = f.updated.map((u) => u[2]);
    // The channel drops a repeated click with the same button value, so every drawing carries a new render number.
    assert.deepEqual(
      f.updated.map((u) => [u[1], f.value(u[2]).render]),
      [
        ['om_bot_1', 2],
        ['om_bot_1', 3],
        ['om_bot_1', 4],
      ],
    );
    assert.equal(find(again, 'select_static')[0].initial_option, '1');
    assert.equal(find(again, 'multi_select_static')[0].selected_values, undefined);
    assert.deepEqual(
      find(f.updated[1][2], 'input').map((i) => i.default_value),
      ['x', undefined],
    );
    f.click('om_bot_1', f.value(f.updated[2][2]), { q0: '0', q1: ['2'] });
    await f.settled();
    assert.deepEqual(
      f.rt.calls.filter((c) => c[0] === 'answer').map((c) => c[1].answer),
      [{ answers: { '用哪种数据库？': ['PostgreSQL'], '需要哪些功能？': ['导出'] } }],
    );
  } finally {
    f.close();
  }
});
test('a click on a card without a record gets a toast that the request has ended; a card in a topic that is no longer ready shows 已失效', async () => {
  const f = await requestTopic(bash);
  try {
    await f.topics.sync(f.m, f.pending());
    const [card] = f.cards();
    const ended = { toast: { type: 'info', content: '这个请求已失效' } };
    assert.deepEqual(f.click('om_other', f.value(card, 'allow')), ended);
    assert.deepEqual(f.click('om_bot_1', { ...f.value(card, 'allow'), request: 9 }), ended);
    f.t.state = 'closed';
    assert.deepEqual(f.click('om_bot_1', f.value(card, 'allow')), ended);
    await f.settled();
    assert.deepEqual(f.updated, [['a', 'om_bot_1', expiredCard('权限确认 · Bash')]]);
    assert.deepEqual(f.records(), []);
    assert.deepEqual(f.rt.calls, [['requests', { agent: 'a1' }]]);
  } finally {
    f.close();
  }
});
test('an agent blocked without requests in two lists in a row with the same stateSeq gets one notice for that blocked episode', async () => {
  const f = await requestTopic(bash);
  try {
    f.rt.requests['a1'] = [];
    const agents = (status: AgentStatus, stateSeq: number, requestIds: number[] = []) =>
      list(f, { status, stateSeq, requestIds });
    await f.topics.sync(f.m, agents('blocked', 4));
    assert.deepEqual(f.replies, []);
    await f.topics.sync(f.m, agents('blocked', 4));
    assert.deepEqual(
      f.replies.map((r) => r.slice(1)),
      [['oc_1', 'om_1', blockedNotice(f.t.agentName)]],
    );
    assert.equal(new Store(f.dir).data.topics[0].blockedSeq, 4);
    await f.topics.sync(f.m, agents('blocked', 4));
    assert.equal(f.replies.length, 1);
    // A new blocked episode gets its own notice; a list without the agent, or with the agent working, breaks the run of lists.
    await f.topics.sync(f.m, agents('blocked', 6));
    await f.topics.sync(f.m, []);
    await f.topics.sync(f.m, agents('blocked', 6));
    assert.equal(f.replies.length, 1);
    await f.topics.sync(f.m, agents('blocked', 6));
    assert.equal(f.replies.length, 2);
    // A blocked agent that waits on a request has a card instead.
    f.rt.requests['a1'] = [bash];
    await f.topics.sync(f.m, agents('blocked', 8, [1]));
    await f.topics.sync(f.m, agents('blocked', 8, [1]));
    assert.deepEqual(
      f.replies.slice(2).map((r) => r[3].card.header?.title.content),
      ['权限确认 · Bash'],
    );
    // Other states never get the notice.
    for (const status of ['working', 'idle', 'unknown'] as AgentStatus[])
      for (let i = 0; i < 2; i++) await f.topics.sync(f.m, agents(status, 10));
    assert.equal(f.replies.length, 3);
  } finally {
    f.close();
  }
});
test('a prompt that meets a blocked agent posts its own notice for that episode, and the lists that follow post none', async () => {
  const f = await readyTopic();
  try {
    Object.assign(f.rt.agents[0], { status: 'blocked', stateSeq: 3 });
    f.rt.on.prompt = () => {
      throw coded('agent_blocked', 'agent a1 is blocked');
    };
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: 'two' });
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [notice(`Agent ${f.t.agentName} 正在等待确认，请到终端里打开它，处理后重发这条消息`)],
    );
    assert.deepEqual(
      f.rt.calls.map((c) => c[0]),
      ['list', 'prompt', 'list'],
    );
    for (let i = 0; i < 3; i++) await f.topics.sync(f.m, f.rt.agents);
    assert.equal(f.replies.length, 1);
    assert.equal(f.t.blockedSeq, 3);
  } finally {
    f.close();
  }
});
