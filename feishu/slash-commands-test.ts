import test from 'node:test';
import { registerCommands, commands } from '../topics/commands.ts';
import {
  type ApiRequest,
  assert,
  botFixture,
  type BotOptions,
  described,
  registered,
  type Sent,
  slashPath,
  startSynced,
} from '../testing/fixtures.ts';
// The /wt that earlier versions registered, which an app may still list.
const oldWt = { command_id: 'c-wt', command: 'wt', description: described('在新的 Git worktree 里开一个话题') };
const botInfo =
  (bot = {}) =>
  () => ({
    code: 0,
    bot: { app_name: '飞书机器人', open_id: 'ou_bot', avatar_url: 'https://cdn.example/avatar.png', ...bot },
  });
test('connecting offers the commands in the slash command panel of the app: a missing one is created and one with another description updated; commands of the app are never deleted', async () => {
  const items = [
    registered[0],
    { ...registered[1], description: described('旧的说明') },
    { command_id: 'c-deploy', command: 'deploy', description: described('部署') },
  ];
  const f = botFixture({
    info: botInfo({ avatar_url: '' }),
    avatar: () => assert.fail('no download'),
    commands: (o) => (o.method === 'GET' ? { code: 0, data: { items } } : { code: 0, data: { command_id: 'c-new' } }),
  });
  try {
    await startSynced(f.platforms, f.a);
    assert.deepEqual(f.requests.slice(1), [
      { method: 'GET', url: slashPath },
      {
        method: 'PATCH',
        url: slashPath + '/c-release',
        data: { command: 'release', description: described('结束接管') },
      },
      { method: 'POST', url: slashPath, data: { command: 'stop', description: described('停止 Agent 当前的工作') } },
    ]);
    assert.deepEqual(
      f.store.data.logs.filter((l) => l.kind === '斜杠命令').map((l) => [l.level, l.message]),
      [['info', '飞书机器人：已注册斜杠命令 /release、/stop']],
    );
  } finally {
    f.close();
  }
});
test('without the slash command scopes, or when Feishu refuses a command, connecting logs one line and the app stays connected; every connection tries again', async () => {
  const denied = (code: number) => () => {
    throw Object.assign(Error('Request failed with status code 400'), {
      response: { status: 400, data: { code, msg: 'Access denied. One of the following scopes is required' } },
    });
  };
  const scopes =
    '飞书机器人：未能注册斜杠命令，应用缺少权限 application:app_slash_command:read / write；命令仍可手动输入';
  for (const [commands, message, calls] of [
    [denied(99991672), scopes, 1],
    [(o) => (o.method === 'GET' ? { code: 0, data: { items: [] } } : denied(99991640)()), scopes, 2],
    [
      () => ({ code: 40000000, msg: 'command already exists' }),
      '飞书机器人：未能注册斜杠命令，飞书接口错误 40000000：command already exists',
      1,
    ],
  ] satisfies [BotOptions['commands'], string, number][]) {
    const f = botFixture({ info: botInfo({ avatar_url: '' }), avatar: () => assert.fail('no download'), commands });
    try {
      const logs = () => f.store.data.logs.filter((l) => l.kind === '斜杠命令').map((l) => [l.level, l.message]);
      await startSynced(f.platforms, f.a);
      assert.equal(f.platforms.status(f.a).connection, 'connected', message);
      assert.deepEqual(logs(), [['error', message]]);
      assert.equal(f.requests.length - 1, calls, message);
      await f.platforms.stop(f.a.id);
      await startSynced(f.platforms, f.a);
      assert.equal(logs().length, 2, message);
    } finally {
      f.close();
    }
  }
});
// Binding a chat from the chat (task 3 of bridge-projects: the binding half). The commands of the slash command panel come first.
test('connecting deletes the /wt that earlier versions registered and keeps every command of the app: the deletion is logged apart from the registrations', async () => {
  const seen: ApiRequest[] = [];
  const f = botFixture({
    info: botInfo({ avatar_url: '' }),
    avatar: () => assert.fail('no download'),
    commands: (o) => {
      seen.push(o);
      return o.method === 'GET'
        ? {
            code: 0,
            data: {
              items: [
                ...registered,
                oldWt,
                { command_id: 'c-deploy', command: 'deploy', description: described('部署') },
              ],
            },
          }
        : { code: 0, data: {} };
    },
  });
  try {
    await startSynced(f.platforms, f.a);
    assert.deepEqual(seen, [
      { method: 'GET', url: slashPath },
      { method: 'DELETE', url: slashPath + '/c-wt' },
    ]);
    assert.deepEqual(
      f.store.data.logs.filter((l) => l.kind === '斜杠命令').map((l) => [l.level, l.message]),
      [['info', '飞书机器人：已删除斜杠命令 /wt']],
    );
  } finally {
    f.close();
  }
});
test("a command that is not Bridge's to delete stays: a wt of the app with a description of its own, and the commands Bridge offers; an app without a wt gets no deletion", async () => {
  const own = { ...oldWt, description: described('我们自己的 wt') },
    seen: ApiRequest[] = [];
  const request: Parameters<typeof registerCommands>[0] = async (o) => {
    seen.push(o as ApiRequest);
    return { items: [...registered, own] };
  };
  assert.deepEqual(await registerCommands(request), { registered: [], removed: [] });
  assert.deepEqual(
    seen.map((o) => o.method),
    ['GET'],
  );
  seen.length = 0;
  const none = await registerCommands(async (o) => {
    seen.push(o as ApiRequest);
    return { items: registered };
  });
  assert.deepEqual(none, { registered: [], removed: [] });
  assert.deepEqual(
    seen.map((o) => o.method),
    ['GET'],
  );
});
test('the panel offers adopt, release and stop and no wt; a wt with the description Bridge gave it is deleted by its command id, and a failing deletion rejects like a failing registration', async () => {
  const seen: ApiRequest[] = [];
  const done = await registerCommands(async (o) => {
    seen.push(o as ApiRequest);
    return o.method === 'GET' ? { items: [oldWt] } : {};
  });
  assert.deepEqual(done, { registered: ['adopt', 'release', 'stop'], removed: ['wt'] });
  assert.deepEqual(Object.keys(commands), ['adopt', 'release', 'stop']);
  assert.deepEqual(
    seen.filter((o) => o.method === 'POST').map((o) => (o.data as Sent).command),
    ['adopt', 'release', 'stop'],
  );
  assert.deepEqual(seen.at(-1), { method: 'DELETE', url: slashPath + '/c-wt' });
  await assert.rejects(
    registerCommands(async (o) => {
      if (o.method === 'DELETE') throw Error('denied');
      return { items: [...registered, oldWt] };
    }),
    /denied/,
  );
});
