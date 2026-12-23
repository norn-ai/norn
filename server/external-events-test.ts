import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {
  adoptedSession,
  type Answer,
  assert,
  bridgeClient,
  bridgeDir,
  bridgeServer,
  type ClientProcess,
  configFile,
  freePort,
  type Json,
  removeDir,
  spawned,
  until,
} from '../testing/fixtures.ts';
import type { Log } from '../store/core.ts';

// Events from outside through the control plane of a test over HTTP (see ScheduleEvents and the route of /hooks/ in server.ts): the
// address of an event schedule takes a request that carries nothing but its secret, and the events reach the session of the topic whose
// task holds one of their links.

const mr = 'https://code.example/group/app/merge_requests/12';

// The state of a control plane whose app is disabled, so that nothing of these tests reaches Feishu: machine m, project p, which adopted a
// directory there, configuration c and group binding b of chat oc_1, which only the owners may @ the bot in; and topics, when given.
function stateFile(state: string, topics: object[] = []) {
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(
    path.join(state, 'state.json'),
    JSON.stringify({
      machines: [{ id: 'm', name: 'fake', enabled: true }],
      apps: [
        {
          id: 'app',
          name: 'bot',
          appId: 'cli_test',
          appSecret: 'secret',
          domain: 'feishu',
          allowedUsers: [],
          enabled: false,
        },
      ],
      projects: [
        {
          id: 'p',
          name: 'work',
          description: '',
          repos: [],
          skills: [],
          workMode: 'shared',
          adopted: { machineId: 'm', dir: '~/work' },
        },
      ],
      agentConfigs: [{ id: 'c', name: 'fake · Claude', machineId: 'm', kind: 'claude', permissionMode: 'default' }],
      defaultAgentConfigId: 'c',
      bindings: [
        {
          id: 'b',
          name: '助手',
          appId: 'app',
          chatId: 'oc_1',
          chatType: 'group',
          requireMention: false,
          enabled: true,
          defaultProjectId: 'p',
        },
      ],
      topics,
    }),
  );
}

// Posts body to url with headers and nothing else that the test chose: no Origin, no Content-Type and no cookie, as a sender that is not a
// browser does. Resolves to the status and the JSON of the answer.
function rawPost(url: string, headers: Record<string, string>, body: string | Buffer): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: 'POST', headers }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (piece) => (text += piece));
      res.on('end', () => resolve({ status: res.statusCode!, body: JSON.parse(text) }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

// The access key of the control plane of state, and the requests of the owner's scripts with it: api reads, post writes.
function owner(state: string, origin: string) {
  const key = fs.readFileSync(path.join(state, 'access-key'), 'utf8').trim(),
    bearer = { authorization: 'Bearer ' + key };
  return {
    key,
    bearer,
    api: async (p: string): Promise<Json> => (await fetch(`${origin}/api/${p}`, { headers: bearer })).json(),
    post: async (p: string, body: object): Promise<Answer> => {
      const r = await fetch(`${origin}/api/${p}`, { method: 'POST', headers: bearer, body: JSON.stringify(body) });
      return { status: r.status, body: await r.json() };
    },
  };
}

test('the address of an event schedule takes a POST that carries only its secret, before the checks of the console; a wrong secret, an unknown task and a body over 1 MB are refused; the console may not make one, only the access key may renew its secret, and neither the state nor any answer holds a secret', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-events-'))),
    state = path.join(dir, 'state'),
    port = await freePort(),
    origin = `http://127.0.0.1:${port}`;
  stateFile(state);
  const server = await bridgeServer(state, port, { BRIDGE_URL: origin });
  try {
    const { key, bearer, api, post } = owner(state, origin);
    const added = await post('schedules/add', {
      bindingId: 'b',
      trigger: 'event',
      name: 'CI 通知',
      mode: 'none',
      idField: 'id',
    });
    assert.equal(added.status, 200);
    const { scheduleId, url, secret } = added.body as { scheduleId: string; url: string; secret: string };
    assert.equal(url, `${origin}/hooks/${scheduleId}`);

    const event = JSON.stringify({ id: 'evt-1', mr });
    assert.deepEqual(await rawPost(url, { authorization: 'Bearer ' + secret }, event), {
      status: 202,
      body: { accepted: true, duplicate: false, matched: 0 },
    });
    const unauthorized = { status: 401, body: { error: '未授权' } };
    assert.deepEqual(await rawPost(url, { authorization: 'Bearer ' + 'f'.repeat(64) }, event), unauthorized);
    assert.deepEqual(await rawPost(url, {}, event), unauthorized);
    // The access key is no secret of a task.
    assert.deepEqual(await rawPost(url, bearer, event), unauthorized);
    assert.deepEqual(
      await rawPost(`${origin}/hooks/nothing`, { authorization: 'Bearer ' + secret }, event),
      unauthorized,
    );
    const big = Buffer.from(JSON.stringify({ text: 'x'.repeat(1024 * 1024) }));
    assert.deepEqual(await rawPost(url, { authorization: 'Bearer ' + secret }, big), {
      status: 413,
      body: { error: '请求体超过 1 MB' },
    });
    assert.equal((await fetch(url, { headers: { authorization: 'Bearer ' + secret } })).status, 404);

    // The console makes no event schedule and renews no secret: its session is not the owner's key.
    const login = await fetch(`${origin}/api/login`, {
      method: 'POST',
      headers: { origin },
      body: JSON.stringify({ key }),
    });
    const session = { cookie: login.headers.get('set-cookie')!.split(';')[0], origin };
    const fromConsole = async (p: string, body: object) => {
      const r = await fetch(`${origin}/api/${p}`, { method: 'POST', headers: session, body: JSON.stringify(body) });
      return { status: r.status, body: await r.json() };
    };
    assert.deepEqual(
      await fromConsole('schedules/save', { bindingId: 'b', trigger: 'event', name: '另一个', task: 'x' }),
      {
        status: 400,
        body: {
          error:
            '管理台不能新建收到外部事件时触发的自动化任务：请用 POST /api/schedules/add，或者在私聊里让 Agent 提交',
        },
      },
    );
    assert.deepEqual(await fromConsole('schedules/secret', { id: scheduleId }), {
      status: 401,
      body: { error: '这个接口只接受访问密钥' },
    });
    const renewed = await post('schedules/secret', { id: scheduleId });
    const fresh = (renewed.body as { secret: string }).secret;
    assert.deepEqual(renewed, { status: 200, body: { url, secret: fresh } });
    assert.deepEqual(await rawPost(url, { authorization: 'Bearer ' + secret }, event), unauthorized);
    assert.deepEqual(await rawPost(url, { authorization: 'Bearer ' + fresh }, event), {
      status: 202,
      body: { accepted: true, duplicate: true },
    });

    // The state shows the task with its address and its recent events, and holds neither secret nor the collections of the secrets and
    // of the links.
    const shown = await api('state');
    const [listed] = shown.schedules;
    assert.deepEqual(
      [listed.trigger, listed.address, listed.recentEvents.map((e: Json) => [e.id, e.result])],
      [
        'event',
        url,
        [
          ['evt-1', 'recorded'],
          ['evt-1', 'duplicate'],
        ],
      ],
    );
    const text = JSON.stringify(shown);
    for (const value of [secret, fresh, 'scheduleSecrets', 'taskRefs', 'unhanded'])
      assert.ok(!text.includes(value), value);
    assert.ok(!JSON.stringify(shown.logs as Log[]).includes(secret));
  } finally {
    await server.stop();
    removeDir(dir);
  }
});

test('an event reaches the session of the topic whose agent attached one of its links with norn task ref, over a real request to the control plane; the link stays across a restart of the control plane, and goes with the record of the topic', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-events-'))),
    state = path.join(dir, 'state'),
    events = path.join(dir, 'events'),
    calls = path.join(dir, 'calls'),
    socket = path.join(dir, 'm.sock'),
    port = await freePort(),
    origin = `http://127.0.0.1:${port}`;
  fs.writeFileSync(events, '');
  fs.writeFileSync(calls, '');
  fs.mkdirSync(state);
  // What a control plane that ran the adopted topic t left: its session, which holds the idle agent w1:p1 of machine m.
  await adoptedSession(state, {
    machine: { id: 'm', name: 'fake', enabled: true },
    topic: 't',
    agent: { ref: 'w1:p1', kind: 'claude', status: 'idle', claimed: true, requestIds: [], replySeq: 1, stateSeq: 2 },
  });
  stateFile(state, [
    {
      id: 't',
      bindingId: 'b',
      appId: 'app',
      chatId: 'oc_1',
      rootId: 'om_1',
      machineId: 'm',
      title: '登录修复',
      state: 'open',
      session: 't',
      adopted: { kind: 'claude' },
      error: '',
      messageIds: ['om_1'],
      reactions: [],
      cards: [],
      createdAt: 1,
    },
  ]);
  const env = { BRIDGE_URL: origin };
  let server = await bridgeServer(state, port, env);
  let client: ClientProcess | undefined;
  try {
    const { api, post } = owner(state, origin);
    const config = configFile(
      dir,
      'm.json',
      JSON.stringify({
        ...JSON.parse((await post('machines/token', { id: 'm' })).body.config),
        runtime: {
          module: path.join(bridgeDir, 'testing/scripted-runtime.ts'),
          settings: { events, calls, waiting: true },
        },
      }),
    );
    client = bridgeClient(config, { BRIDGE_CLIENT_SOCKET: socket });
    const followed = async () => {
      const shown = await api('state');
      return shown.machines[0].client.state === 'online' && shown.machines[0].state === 'connected';
    };
    await until(followed, 'the client of the machine is in and its runtime lists the agent', 20000);

    // The agent of the topic attaches the merge request that it opened, through the client of its machine.
    const agentEnv = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => !k.startsWith('HERDR_') && !k.startsWith('BRIDGE_')),
    );
    // norn task as the agent of the topic runs it, through the client of its machine. Until the session of the topic follows its agent
    // again, which it does at a poll of the machine after the client is in, the agent belongs to no session and the command says so; while
    // the client is not back after a restart of the control plane, the command cannot reach it. accepted runs it until it is accepted.
    const task = (...args: string[]) =>
      spawned(process.execPath, [path.join(bridgeDir, 'bin', 'norn.ts'), 'task', ...args], {
        ...agentEnv,
        BRIDGE_CLIENT_SOCKET: socket,
        BRIDGE_CLIENT_CONFIG: config,
        HERDR_PANE_ID: 'w1:p1',
      });
    const accepted = (...args: string[]) =>
      until(
        async () => {
          const r = await task(...args);
          const notYet = /不属于 Bridge 的任何会话|连不上本机的 Bridge 客户端|Bridge 客户端没有连上控制面/.test(
            r.stderr,
          );
          assert.ok(r.status === 0 || notYet, r.stderr);
          return r.status === 0 ? r.stdout : undefined;
        },
        'norn task ' + args.join(' ') + ' is accepted',
        20000,
      );
    assert.match((await accepted('ref', '--url', mr, '--label', '登录修复 MR'))!, /登录修复 MR/);

    // The agent ends the turn that it was in, and is free for what is given to it.
    fs.appendFileSync(events, 'turn ended');
    const added = await post('schedules/add', {
      bindingId: 'b',
      trigger: 'event',
      name: 'CI 通知',
      mode: 'none',
      idField: 'id',
    });
    const { url, secret } = added.body as { url: string; secret: string };
    const send = (id: string) =>
      rawPost(
        url,
        { authorization: 'Bearer ' + secret },
        JSON.stringify({ id, title: '流水线失败', mr: mr + '/pipelines' }),
      );
    // What the agent was given of event id, once it was given.
    const given = (id: string) =>
      until<string | undefined>(
        () =>
          fs
            .readFileSync(calls, 'utf8')
            .split('\n')
            .find((line) => line.startsWith('deliver w1:p1 ') && line.includes('事件 ID ' + id)),
        `the agent is given ${id}`,
        20000,
      );

    assert.deepEqual((await send('evt-1')).body, { accepted: true, duplicate: false, matched: 1 });
    const first = (await given('evt-1'))!;
    assert.ok(first.includes('[Bridge] 外部事件：自动化任务「CI 通知」'), first);
    assert.ok(first.includes(`登录修复 MR ${mr}`), first);

    // A restart of the control plane keeps the link: the task still lists it, and the next event still finds the topic.
    await server.stop();
    server = await bridgeServer(state, port, env);
    const listed = (await accepted('refs'))!;
    assert.ok(listed.includes(mr) && listed.includes('登录修复 MR'), listed);
    assert.deepEqual((await send('evt-2')).body, { accepted: true, duplicate: false, matched: 1 });

    // Removing the binding removes the record of the topic once it is cleaned up, and its link goes with it, in the same save. The topic
    // finds no event from the removal on, as it is going.
    assert.equal((await post('bindings/remove', { id: 'b' })).status, 200);
    assert.deepEqual((await send('evt-3')).body, { accepted: true, duplicate: false, matched: 0 });
    const saved = () => JSON.parse(fs.readFileSync(path.join(state, 'state.json'), 'utf8'));
    await until(() => saved().topics.length === 0, 'the record of the topic is gone', 20000);
    assert.deepEqual(saved().taskRefs, []);
  } finally {
    client?.kill();
    await client?.exited;
    await server.stop();
    removeDir(dir);
  }
});
