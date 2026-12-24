import test from 'node:test';
import { check, refTo } from '../sessions/requests.ts';
import { agentNameOf } from './agent-name.ts';
import type { AgentRequest as RuntimeRequest } from '../runtimes/herdr/terminal.ts';
import type { AgentRequest } from '../sessions/session-types.ts';
import type { RequestCard } from './contracts.ts';
import {
  assert,
  bash,
  type Card,
  cardOf,
  coded,
  find,
  later,
  notice,
  plainText,
  readyTopic,
  requestTopic,
  topicViewsOf,
} from '../testing/fixtures.ts';
const edit: RuntimeRequest = {
  id: 2,
  kind: 'permission',
  toolName: 'Edit',
  inputPreview: '{"file_path":"a.txt"}',
  decisions: ['allow', 'deny'],
};
const ask: RuntimeRequest = {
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
// A request as the session layer holds it, which is what a card's check is made of: the id is a string and a question says multiple.
function inSession(listed: RuntimeRequest): AgentRequest {
  const request: AgentRequest = {
    id: String(listed.id),
    kind: listed.kind,
    toolName: listed.toolName,
    ...(listed.description && { description: listed.description }),
    inputPreview: listed.inputPreview,
  };
  if (listed.kind === 'permission') request.decisions = listed.decisions;
  if (listed.kind === 'question') {
    request.questions = listed.questions.map((q) => ({
      question: q.question,
      ...(q.header && { header: q.header }),
      options: q.options.map((o) => ({ label: o.label, ...(o.description && { description: o.description }) })),
      multiple: q.multiSelect,
    }));
  }
  return request;
}
const expiredCard = (title: string) => cardOf(title, 'grey', [plainText('已失效，Agent 不再等待这个请求')]);
const inTerminal = '只能到终端里处理';
const blockedNotice = (name: string) => notice(`Agent ${name} 正在终端里等待操作，请到终端里打开它处理`);
// The records without when their requests opened, which is the time of the test's run.
const untimed = (records: RequestCard[]) => records.map(({ openedAt, ...card }) => card);
const answersOf = (f: { rt: { calls: [string, any][] } }) => f.rt.calls.filter((c) => c[0] === 'answer');

test('each new request gets a card in the topic thread, recorded with its request id, card message and title only after Feishu took it', async () => {
  const f = await requestTopic(bash, edit);
  try {
    const reply = f.topics.deps.reply;
    const onDiskAtSend: unknown[] = [];
    f.topics.deps.reply = async (...args) => {
      onDiskAtSend.push(untimed(f.records()));
      return reply(...args);
    };
    await f.openRequests();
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
    const allow = ['允许', 'primary', 'allow'];
    const always = ['总是允许', 'default', 'allow_always'];
    const deny = ['拒绝', 'danger', 'deny'];
    assert.deepEqual(f.cards(), [
      cardOf('权限确认 · Bash', 'orange', [
        plainText('列出文件'),
        plainText('ls -la'),
        buttons({ request: '1', check: check(inSession(bash)), render: 1 }, allow, always, deny),
      ]),
      // "总是允许" only when the request offers it.
      cardOf('权限确认 · Edit', 'orange', [
        plainText('{"file_path":"a.txt"}'),
        buttons({ request: '2', check: check(inSession(edit)), render: 2 }, allow, deny),
      ]),
    ]);
    assert.deepEqual(onDiskAtSend, [[], [{ request: '1', messageId: 'om_bot_1', title: '权限确认 · Bash' }]]);
    assert.deepEqual(untimed(f.records()), [
      { request: '1', messageId: 'om_bot_1', title: '权限确认 · Bash' },
      { request: '2', messageId: 'om_bot_2', title: '权限确认 · Edit' },
    ]);
    assert.ok(!JSON.stringify(f.store.data.logs).includes('ls -la'));
    // A later commit that lists the same requests sends no second card and changes none.
    await f.commit();
    assert.equal(f.cards().length, 2);
    assert.deepEqual(f.updated, []);
  } finally {
    f.close();
  }
});
test('a question card lists each question in a form with a single or multi select and an 其他 input, and submits them with one button', async () => {
  const f = await requestTopic(ask);
  try {
    await f.openRequests();
    const options = (labels: string[]) =>
      labels.map((content, i) => ({ text: { tag: 'plain_text', content }, value: String(i) }));
    const other = (i: number) => ({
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
              behaviors: [
                { type: 'callback', value: { request: '3', check: check(inSession(ask)), render: 1, questions: 2 } },
              ],
            },
          ],
        },
      ]),
    ]);
    assert.deepEqual(untimed(f.records()), [{ request: '3', messageId: 'om_bot_1', title: 'Agent 提问' }]);
  } finally {
    f.close();
  }
});
test('a question without options has only the 其他 input and is answered by it; a permission without decisions has no buttons and says that the terminal is where to handle it', async () => {
  const open: RuntimeRequest = {
    id: 6,
    kind: 'question',
    toolName: 'AskUserQuestion',
    inputPreview: '{}',
    questions: [{ question: '项目叫什么？', options: [], multiSelect: false }],
  };
  const bare: RuntimeRequest = { id: 7, kind: 'permission', toolName: 'Bash', inputPreview: 'ls', decisions: [] };
  const f = await requestTopic(open, bare);
  try {
    await f.openRequests();
    const [card, plainCard] = f.cards();
    assert.deepEqual(
      find(card, 'form')[0].elements.map((e: Card) => e.tag),
      ['div', 'input', 'button'],
    );
    assert.deepEqual(plainCard, cardOf('权限确认 · Bash', 'orange', [plainText('ls'), plainText(inTerminal)]));
    assert.deepEqual(f.click('om_bot_1', f.value(card), {}), { toast: { type: 'warning', content: '请回答所有问题' } });
    await f.settled();
    f.click('om_bot_1', f.value(f.updated[0][2]), { other0: 'norn' });
    await f.settled();
    assert.deepEqual(answersOf(f), [
      ['answer', { agent: 'a1', request: 6, answer: { answers: { '项目叫什么？': ['norn'] } } }],
    ]);
  } finally {
    f.close();
  }
});
test('a question that the runtime reports without its content has no form, and neither a click on a card with one from before nor a decision on the web page gives the agent an empty answer', async () => {
  const empty: RuntimeRequest = {
    id: 6,
    kind: 'question',
    toolName: 'AskUserQuestion',
    inputPreview: '{"questions":',
    questions: [],
  };
  const f = await requestTopic(empty);
  try {
    await f.openRequests();
    const drawn = cardOf('Agent 提问', 'blue', [plainText('{"questions":'), plainText(inTerminal)]);
    assert.deepEqual(f.cards(), [drawn]);
    const before = { request: '6', check: check(inSession(empty)), render: 1, questions: 0 };
    assert.equal(f.click('om_bot_1', before, {}).toast.type, 'warning');
    await f.settled();
    await assert.rejects(decide(f, empty, { action: 'answer', answers: {} }), { code: 'invalid_request' });
    assert.deepEqual(answersOf(f), []);
    assert.deepEqual(f.updated, [['a', 'om_bot_1', drawn]]);
    assert.deepEqual(await listedRequests(f), ['6']);
  } finally {
    f.close();
  }
});
test('a card Feishu refuses is left unrecorded, so a request that comes again gets its card; a request that has its card gets no second one', async () => {
  const f = await requestTopic(bash);
  try {
    const reply = f.topics.deps.reply;
    let refuse = true;
    f.topics.deps.reply = async (...args) => {
      if (refuse) throw Error('飞书未连接');
      return reply(...args);
    };
    await f.openRequests();
    assert.deepEqual(f.records(), []);
    assert.deepEqual(f.cards(), []);
    refuse = false;
    // The agent stops waiting on the request and waits on it again, which is the request opening again.
    await f.withdrawRequest(1);
    await f.openRequests();
    await f.commit();
    assert.equal(f.cards().length, 1);
    assert.deepEqual(untimed(f.records()), [{ request: '1', messageId: 'om_bot_1', title: '权限确认 · Bash' }]);
  } finally {
    f.close();
  }
});
test('a card that Feishu refused is posted once Feishu accepts again, and only once', async () => {
  const f = await requestTopic(bash);
  try {
    const reply = f.topics.deps.reply;
    let refuse = true;
    f.topics.deps.reply = async (...args) => {
      if (refuse) throw Error('飞书未连接');
      return reply(...args);
    };
    await f.openRequests();
    assert.deepEqual(f.cards(), []);
    // Feishu still refuses at the next tick, and the card is not forgotten.
    await f.tick();
    assert.deepEqual(f.cards(), []);
    refuse = false;
    await f.tick();
    assert.equal(f.cards().length, 1);
    assert.deepEqual(untimed(f.records()), [{ request: '1', messageId: 'om_bot_1', title: '权限确认 · Bash' }]);
    await f.tick();
    await f.tick();
    assert.equal(f.cards().length, 1);
  } finally {
    f.close();
  }
});
test('a card that Feishu keeps refusing shows once in the log, however often it is tried again', async () => {
  const f = await requestTopic(bash);
  try {
    f.topics.deps.reply = async () => {
      throw Error('飞书未连接');
    };
    await f.openRequests();
    for (let i = 0; i < 3; i++) await f.tick();
    assert.deepEqual(f.cards(), []);
    assert.deepEqual(
      f.store.data.logs.filter((l) => l.kind === '请求卡片').map((l) => l.level),
      ['error'],
    );
  } finally {
    f.close();
  }
});
test('a card that Feishu refused before Bridge restarted is posted once Bridge started again, as the agent still waits on its request', async () => {
  const f = await requestTopic(bash);
  try {
    const reply = f.topics.deps.reply;
    let refuse = true;
    f.topics.deps.reply = async (...args) => {
      if (refuse) throw Error('飞书未连接');
      return reply(...args);
    };
    await f.openRequests();
    assert.deepEqual(f.cards(), []);
    // Feishu accepts again by the time Bridge starts again, which forgot what it was to post again.
    await f.restart(() => (refuse = false));
    assert.equal(f.cards().length, 1);
    assert.deepEqual(
      f.records().map((c) => [c.request, c.title]),
      [['1', '权限确认 · Bash']],
    );
    await f.tick();
    await f.commit();
    assert.equal(f.cards().length, 1);
  } finally {
    f.close();
  }
});
test('a request that closes while its card waits to be posted again gets no card', async () => {
  const f = await requestTopic(bash);
  try {
    const reply = f.topics.deps.reply;
    let refuse = true;
    f.topics.deps.reply = async (...args) => {
      if (refuse) throw Error('飞书未连接');
      return reply(...args);
    };
    await f.openRequests();
    await f.withdrawRequest(1);
    refuse = false;
    await f.tick();
    await f.tick();
    assert.deepEqual(f.cards(), []);
    assert.deepEqual(f.records(), []);
  } finally {
    f.close();
  }
});
test('a request that the agent lists but the runtime does not show yet gets its card once the runtime shows it', async () => {
  const f = await requestTopic(bash);
  try {
    await f.openRequests(1);
    assert.deepEqual(
      f.records().map((c) => c.request),
      ['1'],
    );
    f.rt.requests['a1'] = [bash, edit];
    await f.openRequests(2);
    assert.deepEqual(
      f.records().map((c) => c.request),
      ['1', '2'],
    );
    assert.equal(f.cards().length, 2);
  } finally {
    f.close();
  }
});
test('the card of a request that ended outside Feishu shows 已失效 with its title; the record is dropped before the update, which is not repeated', async () => {
  const f = await requestTopic(bash, edit, ask);
  try {
    await f.openRequests();
    let onDiskAtUpdate: string[] | undefined;
    const update = f.topics.deps.updateCard;
    f.topics.deps.updateCard = async (...args) => {
      onDiskAtUpdate = f.records().map((c) => c.request);
      return update(...args);
    };
    f.rt.requests['a1'] = [edit, ask];
    await f.withdrawRequest(1);
    assert.deepEqual(f.updated, [['a', 'om_bot_1', expiredCard('权限确认 · Bash')]]);
    assert.deepEqual(onDiskAtUpdate, ['2', '3']);
    await f.commit();
    assert.equal(f.updated.length, 1);
    // A card whose update Feishu refuses is dropped all the same, and not tried again.
    f.topics.deps.updateCard = async () => {
      throw Error('飞书未连接');
    };
    f.rt.requests['a1'] = [ask];
    await f.withdrawRequest(2);
    await f.commit();
    assert.deepEqual(
      f.records().map((c) => c.request),
      ['3'],
    );
    assert.equal(f.updated.length, 1);
  } finally {
    f.close();
  }
});
test('the card of a request that still waits after a turn ended can be answered, and one that nobody answers shows 已失效 once the agent waits on it no longer, which lets a message through', async () => {
  const f = await requestTopic(bash, edit);
  try {
    const status = async () => (await f.sessions.get(f.t.session!)).status;
    await f.openRequests();
    f.endTurn('a1', '后台的子任务还在跑');
    await f.commit();
    assert.deepEqual(
      f.records().map((c) => c.request),
      ['1', '2'],
    );
    assert.equal(await status(), 'waiting');
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '再看一眼测试' });
    await f.settle();
    f.click(f.records()[0].messageId, f.value(f.cards()[0], 'deny'));
    await f.settled();
    assert.equal(answersOf(f).length, 1);
    assert.deepEqual(f.prompts('a1'), []);
    f.rt.requests['a1'] = [];
    await f.withdrawRequest(2);
    assert.deepEqual(f.records(), []);
    assert.deepEqual(f.updated.at(-1)![2], expiredCard('权限确认 · Edit'));
    await f.settle();
    assert.equal(f.prompts('a1').length, 1);
    assert.equal(await status(), 'working');
  } finally {
    f.close();
  }
});
test('a topic whose session closed marks its cards 已失效', async () => {
  const f = await requestTopic(bash);
  try {
    await f.openRequests();
    await f.sessions.close(f.t.session!);
    await f.settle();
    assert.equal(f.t.state, 'closed');
    assert.deepEqual(f.updated, [['a', 'om_bot_1', expiredCard('权限确认 · Bash')]]);
    assert.deepEqual(f.records(), []);
  } finally {
    f.close();
  }
});
test('a click gets its toast at once; the decision then goes to the agent outside the topic queue and the card shows it with the person, without buttons', async () => {
  const f = await requestTopic(bash);
  try {
    await f.openRequests();
    const [card] = f.cards();
    // A reply that Feishu is slow to take holds the topic queue.
    const reply = f.topics.deps.reply;
    let release!: () => void;
    f.topics.deps.reply = (...args) =>
      new Promise((r) => {
        release = () => r(reply(...args));
      });
    f.says('a1', '稍等');
    const polled = f.commit();
    await later(5);
    f.rt.calls.length = 0;
    assert.deepEqual(f.click('om_bot_1', f.value(card, 'allow')), { toast: { type: 'info', content: '正在提交' } });
    assert.deepEqual(answersOf(f), []);
    // Only the click is waited for here: settling the topics would wait for the reply that holds the queue.
    await f.topics.requestCards.settled();
    assert.deepEqual(answersOf(f), [['answer', { agent: 'a1', request: 1, answer: { decision: 'allow' } }]]);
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
    release();
    await polled;
    await f.settled();
  } finally {
    f.close();
  }
});
test('拒绝 tells the agent that the person refused in Feishu; 总是允许 is passed on as allow_always', async () => {
  const f = await requestTopic(bash, { ...bash, id: 4 });
  try {
    await f.openRequests();
    const [first, second] = f.cards();
    f.click('om_bot_1', f.value(first, 'deny'));
    f.click('om_bot_2', f.value(second, 'allow_always'));
    await f.settled();
    assert.deepEqual(answersOf(f), [
      ['answer', { agent: 'a1', request: 1, answer: { decision: 'deny', message: '用户在飞书中拒绝了这次操作' } }],
      ['answer', { agent: 'a1', request: 4, answer: { decision: 'allow_always' } }],
    ]);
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
test('a click on a request that the agent no longer waits on, that the runtime reports as not found, or whose card does not match the request shows 已失效', async () => {
  const f = await requestTopic(bash, edit, ask);
  try {
    await f.openRequests();
    const [one, two, three] = f.cards();
    // The agent stopped waiting on the first request in its terminal, and the session has not seen it yet: nothing is answered.
    f.rt.requests['a1'] = [edit, ask];
    f.click('om_bot_1', f.value(one, 'allow'));
    await f.settled();
    // A card whose check does not match the request that the session holds under its id is never answered.
    f.click('om_bot_2', { ...f.value(two, 'allow'), check: 'another-request' });
    await f.settled();
    assert.deepEqual(f.rt.requests['a1'], [edit, ask]);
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
test('a click whose answer fails for another reason marks the card failed and drops its record, and the request that the agent still waits on gets a new card', async () => {
  const f = await requestTopic(bash);
  try {
    await f.openRequests();
    const [card] = f.cards();
    f.rt.on.answer = () => {
      throw Error('连接超时，请检查机器客户端');
    };
    f.click('om_bot_1', f.value(card, 'allow'));
    await f.settled();
    assert.deepEqual(f.updated, [
      ['a', 'om_bot_1', cardOf('权限确认 · Bash', 'grey', [plainText('提交失败。Agent 仍在等待时会重新发送卡片')])],
    ]);
    assert.equal(f.cards().length, 2);
    assert.deepEqual(untimed(f.records()), [{ request: '1', messageId: 'om_bot_2', title: '权限确认 · Bash' }]);
    assert.notEqual(f.value(f.cards()[1], 'allow').render, f.value(card, 'allow').render);
  } finally {
    f.close();
  }
});
test('while a card is being answered from Feishu, a list without its request does not mark it 已失效 and a second click is not answered', async () => {
  const f = await requestTopic(bash);
  try {
    await f.openRequests();
    const [card] = f.cards();
    let release!: () => void;
    f.rt.on.answer = (params, run) =>
      new Promise((r) => {
        release = () => r(run(params));
      });
    f.click('om_bot_1', f.value(card, 'allow'));
    await later(5);
    // The commit that no longer lists the request waits behind the answer in the agent's queue.
    const polled = f.withdrawRequest(1);
    await later(5);
    assert.deepEqual(f.updated, []);
    assert.deepEqual(
      f.records().map((c) => c.request),
      ['1'],
    );
    assert.deepEqual(f.click('om_bot_1', f.value(card, 'deny'), undefined, 'ou_owner'), {
      toast: { type: 'info', content: '正在提交，请稍候' },
    });
    release();
    await polled;
    await f.settled();
    assert.equal(answersOf(f).length, 1);
    assert.deepEqual(
      f.updated.map((u) => find(u[2], 'markdown')[0]?.content),
      ['已允许 · <at id=ou_user></at>'],
    );
    await f.commit();
    assert.equal(f.updated.length, 1);
    assert.deepEqual(f.records(), []);
  } finally {
    f.close();
  }
});
test('a question card answers each question by its text: the chosen option, the chosen options, or the 其他 text instead of any choice', async () => {
  const f = await requestTopic(ask, { ...ask, id: 5 });
  try {
    await f.openRequests();
    const [first, second] = f.cards();
    assert.deepEqual(f.click('om_bot_1', f.value(first), { q0: '1', other0: '  ', q1: ['0', '2'], other1: '' }), {
      toast: { type: 'info', content: '正在提交' },
    });
    f.click('om_bot_2', f.value(second), { q0: '0', other0: ' MySQL ', q1: ['1'], other1: '全部' });
    await f.settled();
    assert.deepEqual(answersOf(f), [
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
    ]);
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
    await f.openRequests();
    const [card] = f.cards();
    for (const form of [{ q0: '1', other1: '  ' }, { q1: [], other0: 'x' }, undefined]) {
      assert.deepEqual(f.click('om_bot_1', f.value(card), form), {
        toast: { type: 'warning', content: '请回答所有问题' },
      });
      await f.settled();
    }
    assert.deepEqual(answersOf(f), []);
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
      answersOf(f).map((c) => c[1].answer),
      [{ answers: { '用哪种数据库？': ['PostgreSQL'], '需要哪些功能？': ['导出'] } }],
    );
  } finally {
    f.close();
  }
});
test('a click on a card without a record gets a toast that the request has ended; a card in a topic that is no longer open shows 已失效', async () => {
  const f = await requestTopic(bash);
  try {
    await f.openRequests();
    const [card] = f.cards();
    const ended = { toast: { type: 'info', content: '这个请求已失效' } };
    assert.deepEqual(f.click('om_other', f.value(card, 'allow')), ended);
    assert.deepEqual(f.click('om_bot_1', { ...f.value(card, 'allow'), request: '9' }), ended);
    f.t.state = 'closed';
    assert.deepEqual(f.click('om_bot_1', f.value(card, 'allow')), ended);
    await f.settled();
    assert.deepEqual(f.updated, [['a', 'om_bot_1', expiredCard('权限确认 · Bash')]]);
    assert.deepEqual(f.records(), []);
    assert.deepEqual(answersOf(f), []);
  } finally {
    f.close();
  }
});
// ---- decided on the web page

type RequestFixture = Awaited<ReturnType<typeof requestTopic>>;
// What the owner decides on the web page about a request that the list gave (see ApiPending): the latest one with the number and the
// content of listed.
async function decide(f: RequestFixture, listed: RuntimeRequest, decision: { action: unknown; answers?: unknown }) {
  const { events } = await f.sessions.events([f.t.session!], { types: ['request.opened'], limit: 100 });
  const opened = events.flatMap((e) => (e.type === 'request.opened' ? [refTo(e.request)] : []));
  const ref = opened.findLast((r) => r.id === String(listed.id) && r.check === check(inSession(listed)))!;
  return f.topics.requestCards.decide(f.t.session!, ref, decision);
}
const waitingAgents = async (f: RequestFixture) => {
  const { items, unread } = await topicViewsOf(f).waitingAgents();
  assert.deepEqual(unread, []);
  return items.filter((wait) => wait.kind === 'request');
};
const listedRequests = async (f: RequestFixture) => (await waitingAgents(f)).map((wait) => wait.request.id);
// The text of the last line of a card, which says how it ended.
const lastLine = (card: Card) => {
  const last = card.body!.elements.at(-1)!;
  return last.text?.content ?? last.content;
};
const settledCode = { code: 'settled' };
const answeringCode = { code: 'request_answering' };

test('a request that waits is listed whole, with its topic, its session and since when it waits, and no longer once it was decided on the web page', async () => {
  const f = await requestTopic(bash, ask);
  try {
    const before = Date.now();
    await f.openRequests();
    const waits = await waitingAgents(f);
    assert.deepEqual(
      waits.map(({ since, ...wait }) => wait),
      [bash, ask].map((r, i) => ({
        kind: 'request',
        topic: f.t,
        session: f.t.session,
        request: { ...JSON.parse(JSON.stringify(inSession(r))), openedAt: waits[i].since },
        card: true,
      })),
    );
    for (const { since } of waits) assert.ok(since! >= before && since! <= Date.now());
    // The runtime took the answer, and its event that the request closed is still on its way.
    f.rt.closesLate = true;
    await decide(f, bash, { action: 'allow' });
    assert.deepEqual(await listedRequests(f), ['3']);
  } finally {
    f.close();
  }
});
test('a decision on the web page reaches the agent as a click does, and the card says what was decided on the web page, never 已失效', async () => {
  const f = await requestTopic(bash, { ...bash, id: 4 }, { ...bash, id: 5 }, ask);
  try {
    await f.openRequests();
    await decide(f, bash, { action: 'allow' });
    await decide(f, { ...bash, id: 4 }, { action: 'allow_always' });
    await decide(f, { ...bash, id: 5 }, { action: 'deny' });
    await decide(f, ask, {
      action: 'answer',
      answers: { '用哪种数据库？': [' MySQL '], '需要哪些功能？': ['登录', '导出'] },
    });
    await f.commit();
    await f.settled();
    assert.deepEqual(
      answersOf(f).map((c) => [c[1].request, c[1].answer]),
      [
        [1, { decision: 'allow' }],
        [4, { decision: 'allow_always' }],
        [5, { decision: 'deny', message: '用户在网页上拒绝了这次操作' }],
        [3, { answers: { '用哪种数据库？': ['MySQL'], '需要哪些功能？': ['登录', '导出'] } }],
      ],
    );
    assert.deepEqual(
      f.updated.map((u) => [u[1], u[2].header!.template, lastLine(u[2])]),
      [
        ['om_bot_1', 'green', '已在网页上允许'],
        ['om_bot_2', 'green', '已在网页上总是允许'],
        ['om_bot_3', 'red', '已在网页上拒绝'],
        ['om_bot_4', 'green', '已在网页上回答'],
      ],
    );
    assert.deepEqual(f.records(), []);
    assert.deepEqual(await listedRequests(f), []);
  } finally {
    f.close();
  }
});
test('of a click and a decision on the web page about the same request, whichever comes first is the one answer, and the other is told that it was decided', async () => {
  const f = await requestTopic(bash, { ...bash, id: 4 });
  try {
    await f.openRequests();
    const [one, two] = f.cards();
    // Holds the next answer on its way to the agent until the returned function is called.
    const hold = () => {
      let release!: () => void;
      f.rt.on.answer = (params, run) =>
        new Promise((r) => {
          release = () => r(run(params));
        });
      return () => release();
    };
    let release = hold();
    f.click('om_bot_1', f.value(one, 'allow'));
    await later(5);
    assert.deepEqual(await listedRequests(f), ['4']);
    await assert.rejects(decide(f, bash, { action: 'deny' }), answeringCode);
    release();
    await f.settled();
    await assert.rejects(decide(f, bash, { action: 'deny' }), { code: 'request_not_found' });

    release = hold();
    const decided = decide(f, { ...bash, id: 4 }, { action: 'deny' });
    await later(5);
    assert.deepEqual(f.click('om_bot_2', f.value(two, 'allow')), {
      toast: { type: 'info', content: '正在提交，请稍候' },
    });
    await assert.rejects(decide(f, { ...bash, id: 4 }, { action: 'allow' }), answeringCode);
    release();
    await decided;
    assert.deepEqual(f.click('om_bot_2', f.value(two, 'allow')), {
      toast: { type: 'info', content: '这个请求已失效' },
    });
    await f.settled();
    assert.deepEqual(
      answersOf(f).map((c) => [c[1].request, c[1].answer.decision]),
      [
        [1, 'allow'],
        [4, 'deny'],
      ],
    );
    assert.deepEqual(
      f.updated.map((u) => [u[1], lastLine(u[2])]),
      [
        ['om_bot_1', '已允许 · <at id=ou_user></at>'],
        ['om_bot_2', '已在网页上拒绝'],
      ],
    );
  } finally {
    f.close();
  }
});
test('a decision on a request whose number stands for another request by now answers nothing and leaves the card of the new one', async () => {
  const f = await requestTopic(bash);
  try {
    await f.openRequests();
    await f.withdrawRequest(1);
    const reused: RuntimeRequest = { ...bash, inputPreview: 'rm -rf build' };
    f.rt.requests['a1'] = [reused];
    await f.openRequests();
    await assert.rejects(decide(f, bash, { action: 'allow' }), { code: 'request_not_found' });
    assert.deepEqual(answersOf(f), []);
    assert.deepEqual(
      f.records().map((c) => c.messageId),
      ['om_bot_2'],
    );
    await decide(f, reused, { action: 'deny' });
    assert.equal(answersOf(f).length, 1);
    assert.deepEqual(
      f.updated.map((u) => [u[1], lastLine(u[2])]),
      [
        ['om_bot_1', '已失效，Agent 不再等待这个请求'],
        ['om_bot_2', '已在网页上拒绝'],
      ],
    );
  } finally {
    f.close();
  }
});
test('a request whose card Feishu refused is listed and can be decided on the web page, and no card is posted for it afterwards, also not after a restart', async () => {
  const f = await requestTopic(bash);
  try {
    const reply = f.topics.deps.reply;
    let refuse = true;
    f.topics.deps.reply = async (...args) => {
      if (refuse) throw Error('飞书未连接');
      return reply(...args);
    };
    await f.openRequests();
    assert.deepEqual(await listedRequests(f), ['1']);
    // The event that the request closed is still on its way when Feishu accepts again.
    f.rt.closesLate = true;
    await decide(f, bash, { action: 'allow' });
    refuse = false;
    await f.tick();
    await f.tick();
    await f.restart();
    assert.deepEqual(f.cards(), []);
    assert.deepEqual(f.records(), []);
  } finally {
    f.close();
  }
});
test('a request that was decided on the web page before its topic read that it opened gets no card', async () => {
  const f = await requestTopic(bash);
  try {
    // The topic still works on something else when the request opens.
    let goOn!: () => void;
    void f.topics.queue(f.t, () => new Promise<void>((r) => (goOn = r)));
    f.rt.closesLate = true;
    const opening = f.openRequests();
    await later(5);
    assert.deepEqual(await listedRequests(f), ['1']);
    await decide(f, bash, { action: 'allow' });
    goOn();
    await opening;
    await f.settled();
    assert.deepEqual(f.cards(), []);
    assert.deepEqual(f.records(), []);
  } finally {
    f.close();
  }
});
test('a card that is on its way to Feishu while its request is decided on the web page shows the decision once it is there', async () => {
  const f = await requestTopic(bash);
  try {
    const reply = f.topics.deps.reply;
    let release!: () => void;
    f.topics.deps.reply = (...args) =>
      new Promise((r) => {
        release = () => r(reply(...args));
      });
    const opening = f.openRequests();
    await later(5);
    assert.deepEqual(await listedRequests(f), ['1']);
    await decide(f, bash, { action: 'allow' });
    release();
    await opening;
    await f.settled();
    assert.deepEqual(
      f.updated.map((u) => [u[1], lastLine(u[2])]),
      [['om_bot_1', '已在网页上允许']],
    );
    assert.deepEqual(f.records(), []);
  } finally {
    f.close();
  }
});
test('a card answers only the request that it was posted for: neither a click on it nor the end of that request touches one that asks the same under its number, which has a card of its own', async () => {
  const f = await requestTopic(bash);
  try {
    await f.openRequests();
    const [first] = f.cards();
    // The session has the second request before the topic, which still works on something else, reads that the first one ended.
    let goOn!: () => void;
    void f.topics.queue(f.t, () => new Promise<void>((r) => (goOn = r)));
    await later(5);
    f.rt.stream('a1').withdraw(1);
    const reopening = f.openRequests();
    await later(5);
    f.click('om_bot_1', f.value(first, 'allow'));
    await f.topics.requestCards.settled();
    assert.deepEqual(answersOf(f), []);
    goOn();
    await reopening;
    await f.settled();
    const [record] = f.records();
    assert.deepEqual([f.records().length, record.messageId], [1, 'om_bot_2']);
    assert.deepEqual(f.updated, [['a', 'om_bot_1', expiredCard('权限确认 · Bash')]]);
    f.click('om_bot_2', f.value(f.cards()[1], 'allow'));
    await f.settled();
    assert.equal(answersOf(f).length, 1);
    assert.equal(lastLine(f.updated[1][2]), '已允许 · <at id=ou_user></at>');
  } finally {
    f.close();
  }
});
test('a request that opens under the number of one whose answer is still on its way gets a card of its own, which stays when the answer ends', async () => {
  const f = await requestTopic(bash);
  try {
    await f.openRequests();
    const [first] = f.cards();
    let fail!: () => void;
    f.rt.on.answer = () =>
      new Promise((_, reject) => {
        fail = () => reject(coded('client_offline', '机器 machine-b 离线'));
      });
    f.click('om_bot_1', f.value(first, 'allow'));
    await later(5);
    f.rt.stream('a1').withdraw(1);
    await f.openRequests();
    assert.equal(f.cards().length, 2);
    fail();
    await f.settled();
    assert.deepEqual(
      f.records().map((c) => c.messageId),
      ['om_bot_2'],
    );
    assert.deepEqual(await listedRequests(f), ['1']);
  } finally {
    f.close();
  }
});
test('a decision on the web page that does not reach the agent leaves the request waiting with its card, which shows 已失效 only when the request ended meanwhile', async () => {
  const f = await requestTopic(bash, edit);
  try {
    await f.openRequests();
    f.rt.down = coded('client_offline', '机器 machine-b 离线');
    await assert.rejects(decide(f, bash, { action: 'allow' }), { code: 'machine_offline' });
    f.rt.down = undefined;
    assert.deepEqual(await listedRequests(f), ['1', '2']);
    assert.deepEqual(f.updated, []);
    f.click('om_bot_1', f.value(f.cards()[0], 'allow'));
    await f.settled();
    assert.deepEqual(lastLine(f.updated[0][2]), '已允许 · <at id=ou_user></at>');

    // The person answers in the terminal while the decision is on its way.
    let fail!: () => void;
    f.rt.on.answer = () =>
      new Promise((_, reject) => {
        fail = () => reject(coded('client_offline', '机器 machine-b 离线'));
      });
    const decided = decide(f, edit, { action: 'deny' });
    await later(5);
    f.rt.requests['a1'] = [];
    await f.withdrawRequest(2);
    fail();
    await assert.rejects(decided, { code: 'machine_offline' });
    await f.settled();
    assert.deepEqual(f.updated[1], ['a', 'om_bot_2', expiredCard('权限确认 · Edit')]);
    assert.deepEqual(f.records(), []);
  } finally {
    f.close();
  }
});
// The answers to a request that went out without a result, as the two ways to lose it say it: the machine did not answer in time, and the
// connection broke while the answer was under way.
const unansweredBefore = '之前提交的回答没有结果，不能确定 Agent 有没有收到。可以再提交一次';
const lost = {
  late: () => Object.assign(Error('timed out'), { timedOut: true }),
  cut: () => coded('disconnected', 'the client disconnected'),
};
test('a click whose answer gets no result says on the card that nobody knows whether the agent got it, and the card can be answered again; once the runtime says that it took the answer, the card shows that answer', async () => {
  for (const [name, error] of Object.entries(lost)) {
    const f = await requestTopic(bash);
    try {
      await f.openRequests();
      const [card] = f.cards();
      f.rt.on.answer = () => {
        throw error();
      };
      f.click('om_bot_1', f.value(card, 'allow'));
      await f.settled();
      const again = f.updated[0][2];
      assert.equal(f.updated.length, 1, name);
      assert.equal(again.body!.elements[0].text!.content, unansweredBefore);
      assert.equal(again.header!.template, 'orange');
      assert.notEqual(f.value(again, 'allow').render, f.value(card, 'allow').render);
      assert.equal(f.cards().length, 1, 'the card itself stays, so that it can show the end');
      assert.deepEqual(await listedRequests(f), ['1']);
      // The runtime had taken the answer, and says so later.
      f.rt.stream('a1').emit({ type: 'request.closed', request: '1', how: 'answered' });
      await f.commit();
      await f.settled();
      assert.equal(lastLine(f.updated[1][2]), '已允许 · <at id=ou_user></at>', name);
      assert.equal(f.updated.length, 2);
      assert.deepEqual(f.records(), []);
    } finally {
      f.close();
    }
  }
});
test('a decision on the web page that gets no result says so on the card, which can still be answered, and the card shows the decision once the runtime says that it took it, also when that comes first', async () => {
  const f = await requestTopic(bash, edit);
  try {
    await f.openRequests();
    f.rt.on.answer = () => {
      throw lost.late();
    };
    await assert.rejects(decide(f, bash, { action: 'deny' }), { code: 'runtime_unreachable', timedOut: true });
    await f.settled();
    const [again] = f.updated.map((u) => u[2]);
    assert.equal(again.body!.elements[0].text!.content, unansweredBefore);
    assert.ok(f.value(again, 'allow'));
    f.rt.stream('a1').emit({ type: 'request.closed', request: '1', how: 'answered' });
    await f.commit();
    await f.settled();
    assert.deepEqual(
      f.updated.slice(1).map((u) => [u[1], lastLine(u[2])]),
      [['om_bot_1', '已在网页上拒绝']],
    );

    // The event that the request closed is there before the call fails.
    let fail!: () => void;
    f.rt.on.answer = () =>
      new Promise((_, reject) => {
        fail = () => reject(lost.cut());
      });
    const decided = decide(f, edit, { action: 'allow' });
    await later(5);
    f.rt.stream('a1').emit({ type: 'request.closed', request: '2', how: 'answered' });
    await f.commit();
    assert.equal(f.updated.length, 2);
    fail();
    await assert.rejects(decided, { code: 'machine_offline', notSent: false });
    await f.settled();
    assert.deepEqual(
      f.updated.slice(2).map((u) => [u[1], lastLine(u[2])]),
      [['om_bot_2', '已在网页上允许']],
    );
  } finally {
    f.close();
  }
});
test('every card of a request that was answered without a result says so: one on its way to Feishu meanwhile, one that Feishu refused before, and one that is there when the control plane stops during the answer', async () => {
  const noteOf = (card: Card) => card.body!.elements[0].text?.content;
  const noResult = (f: RequestFixture) => {
    f.rt.on.answer = () => {
      throw lost.late();
    };
    return assert.rejects(decide(f, bash, { action: 'allow' }), { timedOut: true });
  };
  const underWay = await requestTopic(bash);
  try {
    const reply = underWay.topics.deps.reply;
    let release!: () => void;
    underWay.topics.deps.reply = (...args) => new Promise((r) => (release = () => r(reply(...args))));
    const opening = underWay.openRequests();
    await later(5);
    await noResult(underWay);
    release();
    await opening;
    await underWay.settled();
    assert.deepEqual(
      underWay.updated.map((u) => noteOf(u[2])),
      [unansweredBefore],
    );
  } finally {
    underWay.close();
  }
  const refused = await requestTopic(bash);
  try {
    const reply = refused.topics.deps.reply;
    refused.topics.deps.reply = () => Promise.reject(Error('飞书没有响应'));
    await refused.openRequests();
    await noResult(refused);
    refused.topics.deps.reply = reply;
    await refused.tick();
    assert.deepEqual(refused.cards().map(noteOf), [unansweredBefore]);
  } finally {
    refused.close();
  }
  const stopped = await requestTopic(bash);
  try {
    await stopped.openRequests();
    stopped.rt.on.answer = () => new Promise(() => {});
    stopped.click('om_bot_1', stopped.value(stopped.cards()[0], 'allow'));
    await later(5);
    await stopped.restart();
    assert.deepEqual(
      stopped.updated.map((u) => [u[1], noteOf(u[2])]),
      [['om_bot_1', unansweredBefore]],
    );
    await stopped.restart();
    await stopped.withdrawRequest(1);
    await stopped.settled();
    assert.equal(
      lastLine(stopped.updated.at(-1)![2]),
      'Agent 不再等待这个请求。之前提交的回答没有结果，不能确定 Agent 有没有收到',
    );
  } finally {
    stopped.close();
  }
});
test('the card of a request that ended after an answer without a result says that nobody knows whether the agent got it, and one that was answered without Bridge knowing with what says only that', async () => {
  const f = await requestTopic(bash, edit, ask);
  try {
    await f.openRequests();
    f.rt.on.answer = () => {
      throw lost.late();
    };
    await assert.rejects(decide(f, bash, { action: 'allow' }));
    await f.withdrawRequest(1);
    // Two answers without a result, of which the agent got one.
    for (const action of ['allow', 'deny']) {
      f.rt.on.answer = () => {
        throw lost.late();
      };
      await assert.rejects(decide(f, edit, { action }));
    }
    f.rt.stream('a1').emit({ type: 'request.closed', request: '2', how: 'answered' });
    await f.commit();
    // Bridge stopped while the answer was on its way.
    await f.restart();
    f.rt.stream('a1').emit({ type: 'request.closed', request: '3', how: 'answered' });
    await f.commit();
    await f.settled();
    // The last that each card shows.
    assert.deepEqual(Object.entries(Object.fromEntries(f.updated.map((u) => [u[1], lastLine(u[2])]))), [
      ['om_bot_1', 'Agent 不再等待这个请求。之前提交的回答没有结果，不能确定 Agent 有没有收到'],
      ['om_bot_2', '已回答'],
      ['om_bot_3', '已回答'],
    ]);
    assert.deepEqual(f.records(), []);
  } finally {
    f.close();
  }
});
test('a decision that the request does not offer, and answers that do not answer each question, are refused and reach nobody', async () => {
  const f = await requestTopic(edit, ask);
  try {
    await f.openRequests();
    const invalid = { code: 'invalid_request' };
    for (const action of ['allow_always', 'answer', 'send', undefined, 'constructor'])
      await assert.rejects(decide(f, edit, { action }), invalid, String(action));
    const both = { '用哪种数据库？': ['SQLite'], '需要哪些功能？': ['登录'] };
    for (const answers of [
      undefined,
      [],
      {},
      { '用哪种数据库？': ['SQLite'] },
      { ...both, '需要哪些功能？': [] },
      { ...both, '需要哪些功能？': ['  '] },
      { ...both, '需要哪些功能？': [1] },
      { ...both, '需要哪些功能？': '登录' },
      { ...both, '用哪种数据库？': ['SQLite', 'PostgreSQL'] },
      { ...both, '没有问过的问题？': ['是'] },
    ])
      await assert.rejects(decide(f, ask, { action: 'answer', answers }), invalid, JSON.stringify(answers));
    await assert.rejects(decide(f, ask, { action: 'allow' }), invalid);
    assert.deepEqual(answersOf(f), []);
    assert.deepEqual(await listedRequests(f), ['2', '3']);
    assert.deepEqual(f.updated, []);
  } finally {
    f.close();
  }
});
test('the requests of a topic that ended, or whose binding was removed, are not listed, and a decision on them answers nothing', async () => {
  const f = await requestTopic(bash);
  try {
    await f.openRequests();
    f.t.going = true;
    assert.deepEqual(await listedRequests(f), []);
    await assert.rejects(decide(f, bash, { action: 'allow' }), settledCode);
    delete f.t.going;
    assert.deepEqual(await listedRequests(f), ['1']);
    await f.sessions.close(f.t.session!);
    await f.settle();
    assert.deepEqual(await listedRequests(f), []);
    await assert.rejects(decide(f, bash, { action: 'allow' }), settledCode);
    assert.deepEqual(answersOf(f), []);
  } finally {
    f.close();
  }
});

test('an agent blocked in its terminal without requests for two polls in a row gets one notice for that blocked episode', async () => {
  const f = await requestTopic(bash);
  try {
    f.rt.requests['a1'] = [];

    await f.commit();
    assert.deepEqual(f.replies, []);
    f.rt.stream('a1').emit({ type: 'stuck' });
    await f.commit();
    assert.deepEqual(
      f.replies.map((r) => r.slice(1)),
      [['oc_1', 'om_1', blockedNotice(agentNameOf(f.t))]],
    );
    await f.commit();
    assert.equal(f.replies.length, 1);
    // A new blocked episode gets its own notice.

    await f.commit();
    assert.equal(f.replies.length, 1);
    f.rt.stream('a1').emit({ type: 'stuck' });
    await f.commit();
    assert.equal(f.replies.length, 2);
    // A blocked agent that waits on a request has a card instead.
    f.rt.requests['a1'] = [bash];
    await f.openRequests();
    await f.commit();
    assert.deepEqual(
      f.replies.slice(2).map((r) => r[3].card.header?.title.content),
      ['权限确认 · Bash'],
    );
  } finally {
    f.close();
  }
});
test('an agent that works or sits idle never gets the notice for an agent blocked in its terminal', async () => {
  const f = await readyTopic();
  try {
    f.says('a1', '收到');
    await f.commit();
    f.replies.length = 0;
    for (const status of ['working', 'idle', 'unknown']) {
      Object.assign(f.agentOf('a1'), { status, stateSeq: 10 });
      await f.commit();
      await f.commit();
    }
    assert.deepEqual(f.replies, []);
  } finally {
    f.close();
  }
});
test('a message to an agent blocked in its terminal is not typed into it and adds no second notice for that episode', async () => {
  const f = await readyTopic();
  try {
    f.rt.stream('a1').emit({ type: 'stuck' });
    await f.commit();
    await f.commit();
    assert.equal(f.replies.length, 1);
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: 'two' });
    await f.settle();
    for (let i = 0; i < 3; i++) await f.commit();
    assert.deepEqual(f.prompts('a1'), []);
    assert.equal(f.replies.length, 1);
  } finally {
    f.close();
  }
});
