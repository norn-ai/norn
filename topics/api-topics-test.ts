import test from 'node:test';
import { removeProject } from '../capabilities/projects.ts';
import { Store } from '../server/storage.ts';
import { titleOf } from '../feishu/attachments.ts';
import { ApiTopics } from './api-topics.ts';
import {
  allowed,
  assert,
  cotLog,
  type DepsOf,
  notice,
  routeConfig,
  type Sent,
  topicFixture,
  type TopicOptions,
} from '../testing/fixtures.ts';
// The topics that a caller opens through POST /api/topics/open (see ApiTopics) over a topic fixture (see topicFixture), whose binding b binds
// chat oc_1 of app a, the only app, whose App ID is cli_bot. Besides project p and agent configuration c there are project portal (p2) and
// configuration c2, which runs Claude in auto mode on the same machine. f.posted records every message the bot posts into a chat outside a
// thread as [app id, chat id, content], which resolves to the next om_open_<n>; with f.postFails set it rejects with that error instead.
// f.names[chat id] is the name of the chat in Feishu and f.read records every chat whose name is read; reading a chat without a name fails,
// like reading a chat that the bot is not in.
function apiTopicFixture(options: TopicOptions = {}) {
  const f: ReturnType<typeof topicFixture> & { postFails?: Error | null } = topicFixture(options),
    posted: unknown[][] = [],
    read: string[] = [],
    names: Record<string, string> = {};
  let n = 0;
  f.store.data.apps = [{ ...allowed, appId: 'cli_bot' }];
  f.store.data.projects.push({
    id: 'p2',
    name: 'portal',
    description: '',
    repos: [],
    skills: [],
    workMode: 'shared',
  });
  f.store.data.agentConfigs.push({
    ...routeConfig,
    id: 'c2',
    name: 'machine-b · Claude · auto',
    permissionMode: 'auto',
  });
  f.store.save();
  const apiDeps: DepsOf<typeof ApiTopics> = {
    topics: f.topics,
    send: async (a, chatId, content) => {
      posted.push([a.id, chatId, content]);
      await null;
      if (f.postFails) throw f.postFails;
      return 'om_open_' + ++n;
    },
    chatName: async (_a, chatId) => {
      read.push(chatId);
      await null;
      if (!Object.hasOwn(names, chatId)) throw Error('飞书接口错误 232011：Operator can NOT be out of the chat.');
      return names[chatId];
    },
  };
  const apiTopics = new ApiTopics(f.store.topics, apiDeps);
  return Object.assign(f, {
    apiTopics,
    apiDeps,
    posted,
    read,
    names,
    open: (request: Record<string, unknown>) => apiTopics.open(request),
  });
}
test("a caller opens a topic in a chat without a binding: the chat is bound to the project that the request names, under the chat's name and with the defaults of a binding made from the card, and the bot posts the root text of the request, as the caller wrote it, into the chat as the root of a topic whose first message is the prompt; the topic and its tab are named by the title, and its agent configuration is routed like any topic's", async () => {
  const f = apiTopicFixture();
  f.fake.model = () => 'AGENT=machine-b · Claude · auto';
  try {
    f.names.oc_new = '火山发文平台映射 - [需求同步群]';
    const r = await f.open({
      chatId: 'oc_new',
      prompt: ' 读一下需求文档，列出要改的接口\n',
      title: ' 火山发文\n平台映射 ',
      rootText: ' 王小明的 Agent：火山发文\n平台映射 ',
      projectId: 'p2',
      key: 'oc_new',
    });
    const b = f.store.data.bindings[1],
      [t] = f.store.data.topics;
    assert.deepEqual(r, { topicId: t.id, bindingId: b.id, rootMessageId: 'om_open_1', created: true });
    assert.deepEqual(b, {
      id: b.id,
      name: '火山发文平台映射 - [需求同步群]',
      appId: 'a',
      chatId: 'oc_new',
      chatType: 'group',
      requireMention: true,
      enabled: true,
      defaultProjectId: 'p2',
    });
    assert.deepEqual(f.posted, [['a', 'oc_new', notice('王小明的 Agent：火山发文 平台映射')]]);
    assert.deepEqual(f.read, ['oc_new']);
    assert.deepEqual(
      [t.bindingId, t.chatId, t.rootId, t.title, t.messageIds, t.task, t.projectId, t.openKey],
      [
        b.id,
        'oc_new',
        'om_open_1',
        '火山发文 平台映射',
        ['om_open_1'],
        { messageId: 'om_open_1', content: '读一下需求文档，列出要改的接口' },
        'p2',
        'oc_new',
      ],
    );
    const saved = new Store(f.dir).data;
    assert.deepEqual([saved.bindings[1], saved.topics.map((x) => [x.id, x.openKey])], [b, [[t.id, 'oc_new']]]);
    // The topic starts like every other, with the project of the new binding and the configuration that routing picked: its agent gets the
    // prompt, nothing gets a reaction and the COT answers the root.
    await f.settle();
    assert.deepEqual(
      [t.state, t.agentConfigId, (f.prepared[0][1] as Sent).project.id, (f.launched[0][1] as Sent).permissionMode],
      ['open', 'c2', 'p2', 'auto'],
    );
    assert.deepEqual(
      f.rt.calls.find((c) => c[0] === 'prompt'),
      ['prompt', { agent: 'a1', text: '读一下需求文档，列出要改的接口' }],
    );
    assert.deepEqual(
      f.rt.calls.find((c) => c[0] === 'start')![1].title,
      '火山发文 平台映射',
      'the agent is titled by the title, not by the root text',
    );
    assert.deepEqual([f.reacted, f.replies], [[], []]);
    assert.deepEqual(cotLog(f)[0], ['create', 'om_open_1']);
  } finally {
    f.close();
  }
});
test("a caller opens a topic in a bound chat with the chat's binding: the project of the request is ignored, an unknown one too, and so is a field that it does not read, such as agentConfigId, and the chat's name is not read; without a title the topic is named like one that a message opens, without a root text (or a blank one) the root message is the title, and a long title or root text is cut", async () => {
  const f = apiTopicFixture();
  try {
    const prompt = '把首页的按钮改成蓝色，然后跑一遍测试，最后提交一个合并请求';
    const r = await f.open({ chatId: 'oc_1', prompt, projectId: 'gone', agentConfigId: 'c2' });
    const [t] = f.store.data.topics,
      title = titleOf({ content: prompt });
    assert.deepEqual(r, { topicId: t.id, bindingId: 'b', rootMessageId: 'om_open_1', created: true });
    assert.deepEqual(
      [f.store.data.bindings.length, f.read, t.title, t.projectId, Object.hasOwn(t, 'openKey')],
      [1, [], title, 'p', false],
    );
    assert.deepEqual(f.posted, [['a', 'oc_1', notice(title)]]);
    await f.open({ chatId: 'oc_1', prompt: 'x', title: '长'.repeat(61) });
    await f.open({ chatId: 'oc_1', prompt: '先看日志', title: ' \n' });
    await f.open({ chatId: 'oc_1', prompt: 'y', title: '标题', rootText: '根'.repeat(101) });
    await f.open({ chatId: 'oc_1', prompt: 'z', title: '标题二', rootText: ' \n' });
    assert.deepEqual(
      f.store.data.topics.slice(1).map((x) => x.title),
      ['长'.repeat(59) + '…', '先看日志', '标题', '标题二'],
    );
    assert.deepEqual(
      f.posted.slice(1).map((p) => p[2]),
      [notice('长'.repeat(59) + '…'), notice('先看日志'), notice('根'.repeat(99) + '…'), notice('标题二')],
    );
    await f.settle();
  } finally {
    f.close();
  }
});
test('a repeated key answers with the result of the first request and opens nothing, also when both arrive together and after a restart; a request that failed leaves its key to the next one', async () => {
  const f = apiTopicFixture();
  try {
    const request = { chatId: 'oc_1', prompt: '看一下这个需求', key: 'oc_new' };
    const [first, second] = await Promise.all([
      f.open(request),
      f.open({ ...request, prompt: '别的', title: '别的', rootText: '别的' }),
    ]);
    assert.equal(first.created, true);
    assert.deepEqual(second, { ...first, created: false });
    assert.deepEqual(await new ApiTopics(new Store(f.dir).topics, f.apiDeps).open({ ...request, chatId: 'oc_other' }), {
      ...first,
      created: false,
    });
    assert.deepEqual([f.posted.length, f.store.data.topics.length], [1, 1]);
    f.postFails = Error('飞书接口错误 230002：Bot/User can NOT be out of the chat.');
    await assert.rejects(f.open({ ...request, key: 'k2' }), { code: 'bot_cannot_post' });
    assert.equal(f.store.data.topics.length, 1);
    f.postFails = null;
    const third = await f.open({ ...request, key: 'k2' });
    assert.equal(third.created, true);
    assert.notEqual(third.topicId, first.topicId);
    assert.deepEqual(
      f.store.data.topics.map((t) => t.openKey),
      ['oc_new', 'k2'],
    );
    await f.settle();
  } finally {
    f.close();
  }
});
test('a chat without a binding needs a project and nothing else: a missing one is invalid input, also when an agent configuration comes instead, one that does not exist is refused with its own code, and nothing is posted or bound', async () => {
  const f = apiTopicFixture();
  try {
    f.names.oc_new = '新群';
    for (const [fields, code, message] of [
      [{}, 'invalid_request', /需要 projectId$/],
      [{ agentConfigId: 'c' }, 'invalid_request', /需要 projectId$/],
      [{ projectId: '' }, 'invalid_request', /projectId/],
      [{ projectId: 'gone' }, 'unknown_project', /项目不存在/],
    ] satisfies [object, string, RegExp][])
      await assert.rejects(
        f.open({ chatId: 'oc_new', prompt: 'x', ...fields }),
        { code, message },
        JSON.stringify(fields),
      );
    assert.deepEqual([f.posted, f.read, f.store.data.bindings.length, f.store.data.topics], [[], [], 1, []]);
  } finally {
    f.close();
  }
});
test("the binding that a request makes of a chat without one takes who may @ the bot from the app's setting for new groups", async () => {
  const f = apiTopicFixture();
  try {
    f.store.data.apps[0].unboundGroups = { access: 'members' };
    f.names.oc_new = '新群';
    const r = await f.open({ chatId: 'oc_new', prompt: 'x', projectId: 'p' });
    assert.equal(f.store.data.bindings.find((b) => b.id === r.bindingId)!.access, 'members');
  } finally {
    f.close();
  }
});
test("with more than one app a request names its app, by Bridge's id of the app or by its App ID; without one, with one that does not exist and without any app it is invalid input", async () => {
  const f = apiTopicFixture();
  try {
    f.store.data.apps.push({ ...allowed, id: 'a2', name: 'other', appId: 'cli_other' });
    for (const appId of [undefined, null, 'a3', 'cli_none'])
      await assert.rejects(f.open({ chatId: 'oc_1', prompt: 'x', appId }), { code: 'invalid_request' }, String(appId));
    assert.deepEqual(f.posted, []);
    await f.open({ chatId: 'oc_1', prompt: 'x', appId: 'a' });
    await f.open({ chatId: 'oc_1', prompt: 'y', appId: 'cli_bot' });
    assert.deepEqual(
      f.posted.map((p) => p.slice(0, 2)),
      [
        ['a', 'oc_1'],
        ['a', 'oc_1'],
      ],
    );
    assert.deepEqual(
      f.store.data.topics.map((t) => t.bindingId),
      ['b', 'b'],
    );
    // A binding is of the chat of one app: for app a2, chat oc_1 has none, so the request needs a project.
    await assert.rejects(f.open({ chatId: 'oc_1', prompt: 'x', appId: 'cli_other' }), {
      code: 'invalid_request',
      message: /projectId/,
    });
    f.store.data.apps = [];
    await assert.rejects(f.open({ chatId: 'oc_1', prompt: 'x' }), { code: 'invalid_request' });
    await f.settle();
  } finally {
    f.close();
  }
});
test('a request whose root message the bot cannot post, such as before the bot is in the group, is refused with bot_cannot_post and the reason of Feishu, and binds and opens nothing; once the bot can post, the same request binds the chat and opens the topic, and a chat whose name cannot be read is called 群聊', async () => {
  const f = apiTopicFixture();
  try {
    const request = { chatId: 'oc_new', prompt: '开始做', projectId: 'p', key: 'oc_new' };
    f.postFails = Object.assign(Error('飞书接口错误 230002：Bot/User can NOT be out of the chat.'), { code: 230002 });
    await assert.rejects(f.open(request), {
      code: 'bot_cannot_post',
      message: '机器人未能在这个聊天里发消息：飞书接口错误 230002：Bot/User can NOT be out of the chat.',
    });
    assert.deepEqual([f.store.data.bindings.length, f.store.data.topics, f.read], [1, [], []]);
    f.postFails = null;
    const r = await f.open(request),
      b = f.store.data.bindings[1];
    assert.deepEqual(
      [r.created, r.bindingId, b.chatId, b.name, f.store.data.topics.length],
      [true, b.id, 'oc_new', '群聊', 1],
    );
    await f.settle();
  } finally {
    f.close();
  }
});
for (const step of ['send', 'chatName'] as const) {
  test('opening a topic keeps the project until the binding is saved during ' + step, async (t) => {
    const f = apiTopicFixture();
    t.after(f.close);
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const hold = async () => {
      started.resolve();
      await resume.promise;
    };
    const { send, chatName } = f.apiDeps;
    if (step === 'send')
      f.apiTopics.send = async (...args) => {
        await hold();
        return send(...args);
      };
    else
      f.apiTopics.chatName = async (...args) => {
        await hold();
        return chatName(...args);
      };
    const opening = f.apiTopics.answer({ chatId: 'oc_new', prompt: 'start', projectId: 'p2' });
    await started.promise;
    assert.equal(f.store.data.bindings.length, 1);
    let removal: unknown;
    try {
      removeProject(f.store.capabilities, 'p2');
    } catch (error) {
      removal = error;
    }
    resume.resolve();
    const result = await opening;
    await f.settle();
    assert.equal(result.status, 200);
    assert.match(String(removal), /正在.*绑定/);
    assert.equal(f.store.data.bindings[1].defaultProjectId, 'p2');
    assert.equal(f.store.data.topics[0].rootId, 'om_open_1');
  });
}

test('a failed root post releases the project immediately', async (t) => {
  const f = apiTopicFixture();
  t.after(f.close);
  f.postFails = Error('offline');
  await assert.rejects(f.open({ chatId: 'oc_new', prompt: 'start', projectId: 'p2' }), { code: 'bot_cannot_post' });
  removeProject(f.store.capabilities, 'p2');
});

test('a request is checked before anything goes to Feishu: chatId is the open chat id of a chat, prompt a text of at most 16000 characters, and title, rootText, key, projectId and appId are texts when given, a key of at most 200 characters', async () => {
  const f = apiTopicFixture();
  try {
    const valid = { chatId: 'oc_1', prompt: 'x' };
    for (const fields of [
      { chatId: undefined },
      { chatId: '1234' },
      { chatId: 'oc_' },
      { chatId: 7 },
      { chatId: 'oc_1 2' },
      { prompt: undefined },
      { prompt: ' \n' },
      { prompt: 'x'.repeat(16001) },
      { prompt: ['x'] },
      { title: 5 },
      { rootText: 5 },
      { rootText: ['x'] },
      { key: '' },
      { key: 'k'.repeat(201) },
      { key: {} },
      { projectId: 1 },
      { appId: ['a'] },
    ])
      await assert.rejects(
        f.open({ ...valid, ...fields }),
        { code: 'invalid_request' },
        JSON.stringify(fields).slice(0, 60),
      );
    assert.deepEqual([f.posted, f.read, f.store.data.topics], [[], [], []]);
    await f.open({ ...valid, prompt: ` ${'x'.repeat(16000)}\n`, key: 'k'.repeat(200), title: null, projectId: null });
    assert.equal(f.store.data.topics[0].task!.content, 'x'.repeat(16000));
    await f.settle();
  } finally {
    f.close();
  }
});
test('POST /api/topics/open answers 200 with the result; a refusal answers its status with the error and its code: 400 invalid_request, 404 unknown_project, 409 bot_cannot_post; any other failure is left to the server', async () => {
  const f = apiTopicFixture();
  try {
    const ok = await f.apiTopics.answer({ chatId: 'oc_1', prompt: 'x' });
    assert.deepEqual(ok, {
      status: 200,
      body: { topicId: f.store.data.topics[0].id, bindingId: 'b', rootMessageId: 'om_open_1', created: true },
    });
    assert.deepEqual(await f.apiTopics.answer({ chatId: 'oc_1' }), {
      status: 400,
      body: { error: 'prompt 为空或超过 16000 个字符', code: 'invalid_request' },
    });
    assert.deepEqual(await f.apiTopics.answer({ chatId: 'oc_new', prompt: 'x', projectId: 'gone' }), {
      status: 404,
      body: { error: '项目不存在', code: 'unknown_project' },
    });
    f.postFails = Error('飞书未连接');
    assert.deepEqual(await f.apiTopics.answer({ chatId: 'oc_1', prompt: 'x' }), {
      status: 409,
      body: { error: '机器人未能在这个聊天里发消息：飞书未连接', code: 'bot_cannot_post' },
    });
    f.postFails = null;
    f.apiTopics.topics = {
      begin: () => {
        throw Error('磁盘已满');
      },
    };
    await assert.rejects(f.apiTopics.answer({ chatId: 'oc_1', prompt: 'x' }), /磁盘已满/);
    await f.settle();
  } finally {
    f.close();
  }
});

test('an unbound topic releases its open key before cleanup', async (t) => {
  const f = apiTopicFixture();
  t.after(f.close);
  const request = { chatId: 'oc_1', prompt: 'test', key: 'test', projectId: 'p' };
  const first = await f.open(request);
  await f.settle();
  f.store.data.topics[0].going = true;
  f.store.data.bindings = [];
  const second = await f.open(request);
  await f.settle();
  assert.equal(second.created, true);
  assert.notEqual(second.topicId, first.topicId);
});
