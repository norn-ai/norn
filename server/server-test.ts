import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import net from 'node:net';
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { skillLimit } from '../skill-platform/skills.ts';
import { Sessions } from '../sessions/sessions.ts';
import { FakeAgentRuntime } from '../testing/fake-agent-runtime.ts';
import type { SessionSpec } from '../sessions/session-types.ts';
import type { AddressInfo } from 'node:net';
import type { Binding } from '../feishu/contracts.ts';
import type { Skill } from '../skill-platform/contracts.ts';
import type { Log } from '../store/core.ts';
import type { AgentConfig, Project } from '../capabilities/contracts.ts';
import type { ConsoleMachine } from './console-state.ts';
import type { ConsoleTopic } from '../topics/console-topics.ts';
import {
  adoptedSession,
  type Answer,
  assert,
  bridgeClient,
  bridgeDir,
  bridgeServer,
  type ClientProcess,
  configFile,
  encoded,
  freePort,
  git,
  type Json,
  later,
  script,
  scripted,
  scriptedHerdr,
  skillText,
  spawned,
  until,
  removeDir,
} from '../testing/fixtures.ts';
const png = Buffer.from('89504e470d0a1a0a0000', 'hex');
test('the server changes the defaults of a binding that exists and creates none, lists projects and agent configurations, serves app avatars and reports topics without message ids, the task text, reactions, request cards, COT, a schedule waiting for confirmation, or the sources and drafts of messages sent as the owner', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-server-')),
    state = path.join(dir, 'state');
  fs.mkdirSync(path.join(state, 'avatars'), { recursive: true });
  fs.writeFileSync(path.join(state, 'avatars', 'app-avatar'), png);
  fs.writeFileSync(path.join(state, 'avatars', 'app-gone'), png);
  const topic = {
    bindingId: 'b-old',
    appId: 'x',
    chatId: 'oc_9',
    rootId: 'om_1',
    machineId: 'm',
    title: 't',
    error: '',
    messageIds: ['om_1'],
    task: { messageId: 'om_1', content: '密码是 hunter2' },
    reactions: [{ messageId: 'om_1', reactionId: 'r_1' }],
    cards: [{ request: '1', messageId: 'om_card', title: '权限确认 · Bash' }],
    cot: { cotId: 'c1', messageId: 'om_cot', origin: 'om_1', waiting: false },
    proposal: {
      id: 'p1',
      kind: 'add',
      fields: { mode: 'run', cron: '0 9 * * *', timeZone: 'UTC', task: 'x' },
      messageId: 'om_p',
      expiresAt: 1,
    },
    createdAt: 1,
    sources: [
      {
        chatId: '7001',
        chatName: '孙七',
        chatType: 'p2p',
        messageId: '7002',
        sender: { id: 'u1', name: '孙七' },
        at: 1,
        cardId: 'om_s',
      },
    ],
    drafts: [
      {
        id: 'd1',
        chatId: '7001',
        chatName: '孙七',
        chatType: 'p2p',
        replyTo: '7002',
        mentions: [],
        text: '密码是 hunter2',
        clientId: '00000000-0000-4000-8000-000000000001',
        state: 'pending',
        cardId: 'om_d',
        createdAt: 1,
      },
    ],
  };
  const app = {
    name: 'bot',
    appId: 'cli_test',
    appSecret: 'secret',
    domain: 'feishu',
    allowedUsers: [],
    enabled: false,
  };
  const project = { description: '', repos: [], skills: [], workMode: 'shared' },
    projects = [
      { ...project, id: 'p-1', name: 'work', adopted: { machineId: 'm', dir: '~/work' } },
      { ...project, id: 'p-2', name: 'other' },
    ];
  const agentConfigs = [
    { id: 'c-1', name: 'machine-b · Claude', machineId: 'm', kind: 'claude', permissionMode: 'default' },
    { id: 'c-2', name: 'machine-b · Codex', machineId: 'm', kind: 'codex' },
  ];
  const group = {
    id: 'b-group',
    name: '群',
    appId: 'x',
    chatId: 'oc_8',
    chatType: 'group',
    requireMention: false,
    enabled: true,
    defaultProjectId: 'p-1',
  };
  const direct = {
    id: 'b-direct',
    name: '私聊',
    appId: 'x',
    chatId: 'oc_7',
    chatType: 'p2p',
    requireMention: false,
    enabled: true,
    resident: { projectId: 'p-1', agentConfigId: 'c-1' },
  };
  fs.writeFileSync(
    path.join(state, 'state.json'),
    JSON.stringify({
      apps: [
        { ...app, id: 'app-avatar', avatar: { type: 'image/png', updatedAt: 5 } },
        { ...app, id: 'app-plain', appId: 'cli_plain' },
        { ...app, id: 'app-gone', appId: 'cli_gone', avatar: { type: 'image/png', updatedAt: 5 } },
      ],
      projects,
      agentConfigs,
      defaultAgentConfigId: 'c-1',
      bindings: [
        {
          id: 'b-old',
          name: '旧',
          appId: 'x',
          chatId: 'oc_9',
          chatType: 'group',
          requireMention: true,
          enabled: true,
          defaultProjectId: 'p-1',
        },
        group,
        direct,
      ],
      // A topic that was starting when the control plane stopped, and one that ended, of a binding that is gone.
      topics: [
        { ...topic, id: 't1', state: 'starting' },
        { ...topic, id: 't2', bindingId: 'b-keep', state: 'closed', endedAt: 2 },
      ],
    }),
  );
  const port = await new Promise<number>((r) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => r(port));
    });
  });
  const server = spawn(process.execPath, ['server/server.ts'], {
    cwd: bridgeDir,
    env: {
      ...process.env,
      BRIDGE_STATE: state,
      PORT: String(port),
      BIND: '127.0.0.1',
      BRIDGE_URL: 'http://127.0.0.1:' + port + '/',
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let client: ClientProcess | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      server.stdout.on('data', (d) => {
        if (String(d).includes('listening')) resolve();
      });
      server.on('exit', () => reject(Error('server exited')));
    });
    const key = fs.readFileSync(path.join(state, 'access-key'), 'utf8').trim();
    const api = async (p: string, body?: object): Promise<Answer> => {
      const r = await fetch(`http://127.0.0.1:${port}/api/${p}`, {
        method: body ? 'POST' : 'GET',
        headers: { authorization: 'Bearer ' + key },
        body: body && JSON.stringify(body),
      });
      return { status: r.status, body: await r.json() };
    };
    // A first start adds no machine; a new one is offline until its client is in, and connecting it then reports that.
    assert.deepEqual((await api('state')).body.machines, []);
    const machineId = (
      await api('machines/save', {
        name: 'fake',
        session: 'default',
        type: 'local',
        binary: path.join(dir, 'unused'),
        enabled: true,
      })
    ).body.id;
    const offline = { state: 'offline', agents: [] };
    assert.deepEqual(await api('machines/connect', { id: machineId }), { status: 200, body: offline });
    let [m] = (await api('state')).body.machines;
    assert.deepEqual(m, {
      id: machineId,
      name: 'fake',
      enabled: true,
      hasToken: false,
      client: { state: 'offline' },
      ...offline,
    });
    const s = (await api('state')).body;
    assert.deepEqual(Object.keys(s).sort(), [
      'agentConfigs',
      'apps',
      'asks',
      'bindings',
      'defaultAgentConfigId',
      'host',
      'logs',
      'machines',
      'ownerLoginFlow',
      'permissionGrant',
      'projects',
      'registration',
      'release',
      'schedules',
      'skills',
      'topics',
      'update',
      'version',
    ]);
    assert.deepEqual(s.projects, [
      { ...project, id: 'p-1', name: 'work', adopted: true },
      { ...project, id: 'p-2', name: 'other', adopted: false },
    ]);
    assert.deepEqual([s.agentConfigs, s.defaultAgentConfigId], [agentConfigs, 'c-1']);
    assert.deepEqual(
      s.bindings.map((b: Binding) => b.id),
      ['b-old', 'b-group', 'b-direct'],
    );
    assert.deepEqual(s.bindings.slice(1), [group, direct]);
    assert.deepEqual(s.apps[0].avatar, { type: 'image/png', updatedAt: 5 });
    // The topic that was starting when the control plane stopped starts again, which fails here: the machine of its agent configuration is
    // offline. The console lists what the record says, and names the agent after the topic's id.
    const { messageIds, task, reactions, cards, cot, proposal, sources, drafts, ...listed } = {
      ...topic,
      id: 't1',
      state: 'failed',
      error: '能用的 Agent 配置所在的机器都不在线',
      endedAt: s.topics[0].endedAt,
    };
    assert.deepEqual(s.topics[0], { ...listed, agentName: 'feishu-t1' });
    assert.equal(typeof s.topics[0].endedAt, 'number');
    for (const key of ['messageIds', 'task', 'reactions', 'cards', 'cot', 'proposal', 'sources', 'drafts'])
      assert.equal(key in s.topics[1], false, key);
    assert.ok(!JSON.stringify(s).includes('hunter2'));
    // The console only changes the defaults of a binding: other fields sent along are ignored, an agent configuration among them, and a
    // refused change keeps the saved bindings as they are.
    assert.deepEqual(
      await api('bindings/save', {
        id: 'b-group',
        defaultProjectId: 'p-2',
        defaultAgentConfigId: 'c-2',
        requireMention: true,
        name: '改名',
        chatId: 'oc_x',
        chatType: 'p2p',
        workspaces: {},
      }),
      { status: 200, body: { ok: true } },
    );
    for (const [body, error] of [
      [{ id: 'b-group', defaultProjectId: 'gone' }, '项目不存在'],
      [{ id: 'b-direct', defaultProjectId: 'p-1' }, '私聊不固定项目'],
      [{ id: 'b-group', enabled: 'no' }, '字段无效：enabled'],
      [{ id: 'unknown', defaultAgentConfigId: 'c-1' }, '会话绑定不存在'],
      [{ chatId: 'oc_new', name: '新', defaultAgentConfigId: 'c-1', defaultProjectId: 'p-1' }, '会话绑定不存在'],
    ] satisfies [object, string][])
      assert.deepEqual(await api('bindings/save', body), { status: 400, body: { error } }, JSON.stringify(body));
    const changed = { ...group, defaultProjectId: 'p-2', requireMention: true };
    assert.deepEqual((await api('state')).body.bindings.slice(1), [changed, direct]);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(state, 'state.json'), 'utf8')).bindings.slice(1), [
      changed,
      direct,
    ]);
    assert.deepEqual(
      (await api('state')).body.logs.filter((l: Log) => l.kind === '会话绑定').map((l: Log) => l.message),
      ['群：other，之后新开的话题生效'],
    );
    // Turning the resident off keeps working.
    assert.deepEqual(await api('bindings/save', { id: 'b-direct', resident: null }), {
      status: 200,
      body: { ok: true },
    });
    assert.equal((await api('bindings/remove', { id: 'b-old' })).status, 200);
    assert.deepEqual(
      (await api('state')).body.topics.map((t: ConsoleTopic) => t.id),
      ['t2'],
    );
    // A caller opens a topic with the access key: among three apps it names one, and an app that is not connected cannot post, which binds nothing.
    assert.deepEqual(await api('topics/open', { chatId: 'oc_8', prompt: 'x' }), {
      status: 400,
      body: { error: 'Bridge 有多个应用，需要用 appId 指明', code: 'invalid_request' },
    });
    assert.deepEqual(
      await api('topics/open', {
        appId: 'cli_plain',
        chatId: 'oc_new',
        prompt: 'x',
        projectId: 'p-1',
        agentConfigId: 'c-1',
      }),
      { status: 409, body: { error: '机器人未能在这个聊天里发消息：飞书未连接', code: 'bot_cannot_post' } },
    );
    assert.deepEqual(
      (await api('state')).body.bindings.map((b: Binding) => b.id),
      ['b-group', 'b-direct'],
    );
    const avatar = async (id: string, headers: Record<string, string> = { authorization: 'Bearer ' + key }) =>
      fetch(`http://127.0.0.1:${port}/api/apps/avatar?id=${encodeURIComponent(id)}`, { headers });
    const image = await avatar('app-avatar');
    assert.equal(image.status, 200);
    assert.equal(image.headers.get('content-type'), 'image/png');
    assert.equal(image.headers.get('cache-control'), 'private, max-age=300');
    assert.deepEqual(Buffer.from(await image.arrayBuffer()), png);
    assert.equal((await avatar('app-avatar', {})).status, 401);
    for (const id of ['app-plain', 'unknown', '../state.json']) assert.equal((await avatar(id)).status, 404, id);
    assert.equal((await api('apps/remove', { id: 'app-gone' })).status, 200);
    assert.equal(fs.existsSync(path.join(state, 'avatars', 'app-gone')), false);
    assert.ok(fs.existsSync(path.join(state, 'avatars', 'app-avatar')));
    assert.equal((await api('apps/remove', { id: '../avatars/app-avatar' })).status, 400);
    assert.ok(fs.existsSync(path.join(state, 'avatars', 'app-avatar')));
    // Once the client of the machine is in, Bridge lists the agents there through its runtime, the herdr of the client's config.
    const { config } = (await api('machines/token', { id: machineId })).body;
    client = bridgeClient(
      configFile(dir, 'client.json', JSON.stringify({ ...JSON.parse(config), runtime: scripted({}) })),
      {
        BRIDGE_CLIENT_SOCKET: path.join(dir, 'client.sock'),
      },
    );
    m = await until(async () => {
      const [x] = (await api('state')).body.machines;
      return x.state === 'connected' && x;
    }, 'the agents of the machine are listed');
    assert.deepEqual(m.agents, [
      {
        ref: 'w1:p1',
        kind: 'claude',
        labels: ['评审'],
        status: 'idle',
        attached: false,
        displayRef: 'w1:p1',
        hidden: false,
        resume: 's-1',
      },
    ]);
    assert.deepEqual(Object.keys(m).sort(), [
      'agents',
      'checkedAt',
      'client',
      'enabled',
      'hasToken',
      'id',
      'name',
      'runtime',
      'state',
    ]);
    assert.equal(m.runtime, 'herdr');
    assert.deepEqual([m.client.state, m.hasToken], ['online', true]);
    assert.equal((await api('machines/connect', { id: machineId })).body.state, 'connected');
    // Disconnected from bridging, the machine is disabled whatever its client does; once its client is gone, it is offline.
    assert.equal((await api('machines/disconnect', { id: machineId })).status, 200);
    assert.deepEqual((({ state, agents }) => ({ state, agents }))((await api('state')).body.machines[0]), {
      state: 'disabled',
      agents: [],
    });
    assert.equal((await api('machines/connect', { id: machineId })).body.state, 'connected');
    client.kill();
    await client.exited;
    await until(
      async () => (await api('state')).body.machines[0].state === 'offline',
      'the machine is offline without its client',
    );
    assert.equal((await api('machines/install', { id: machineId })).status, 404);
  } finally {
    client?.kill();
    await client?.exited;
    server.kill();
    if (server.exitCode === null && server.signalCode === null) await new Promise((r) => server.once('exit', r));
    removeDir(dir);
  }
});
test("the server lists the agents of each machine through the runtime of its client; once the client is in, the session of an adopted topic that the control plane ran before it stopped follows its agent again, and the topic forwards its new replies and sends cards for its requests; the topic's agent reaches it with norn schedule through the client of its machine, and the same agent on another machine does not; removing the binding releases the claim on its topic and removes its attachment directory", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-server-')),
    state = path.join(dir, 'state'),
    attachments = path.join(dir, 'work', '.herdr-bridge', 't');
  const { events, calls, commands } = script(dir);
  fs.mkdirSync(state);
  // What the control plane left when it stopped: the session of the adopted topic t, which holds the agent that the topic took over.
  await adoptedSession(state, {
    machine: { id: 'm', name: 'fake', enabled: true },
    topic: 't',
    agent: { ref: 'w1:p1', kind: 'claude', status: 'idle', claimed: true, requestIds: [1], replySeq: 1, stateSeq: 2 },
  });
  fs.writeFileSync(
    path.join(state, 'state.json'),
    JSON.stringify({
      machines: [
        { id: 'm', name: 'fake', enabled: true },
        { id: 'm2', name: 'other', enabled: true },
      ],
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
      topics: [
        {
          id: 't',
          bindingId: 'b',
          appId: 'app',
          chatId: 'oc_1',
          rootId: 'om_1',
          machineId: 'm',
          title: 't',
          state: 'open',
          session: 't',
          adopted: { kind: 'claude' },
          error: '',
          messageIds: ['om_1'],
          reactions: [{ messageId: 'om_1', reactionId: 'r_1' }],
          cards: [],
          attachmentDir: attachments,
          createdAt: 1,
        },
      ],
    }),
  );
  fs.mkdirSync(attachments, { recursive: true });
  fs.writeFileSync(path.join(attachments, 'om_1-1.png'), 'png');
  const port = await new Promise<number>((r) => {
      const s = net.createServer().listen(0, '127.0.0.1', () => {
        const { port } = s.address() as AddressInfo;
        s.close(() => r(port));
      });
    }),
    clients: ClientProcess[] = [];
  const server = spawn(process.execPath, ['server/server.ts'], {
    cwd: bridgeDir,
    env: { ...process.env, BRIDGE_STATE: state, PORT: String(port), BIND: '127.0.0.1', BRIDGE_URL: '' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.stdout.on('data', (d) => {
        if (String(d).includes('listening')) resolve();
      });
      server.on('exit', () => reject(Error('server exited')));
    });
    const key = fs.readFileSync(path.join(state, 'access-key'), 'utf8').trim(),
      api = async (p: string): Promise<Json> =>
        (await fetch(`http://127.0.0.1:${port}/api/${p}`, { headers: { authorization: 'Bearer ' + key } })).json();
    // Nothing is polled until the client of a machine is in; each machine has a client with its own token and socket, and the Herdr of its config.
    const post = async (p: string, body: object): Promise<Json> =>
      (
        await fetch(`http://127.0.0.1:${port}/api/${p}`, {
          method: 'POST',
          headers: { authorization: 'Bearer ' + key },
          body: JSON.stringify(body),
        })
      ).json();
    const [own, other] = ['m', 'm2'].map((id) => path.join(dir, id + '.sock'));
    await later(300);
    assert.deepEqual(commands(), []);
    const configs: Record<string, string> = {};
    for (const [id, socket] of [
      ['m', own],
      ['m2', other],
    ]) {
      configs[socket] = configFile(
        dir,
        id + '.json',
        JSON.stringify({
          ...JSON.parse((await post('machines/token', { id })).config),
          runtime: scripted({ events, calls, request: true }),
        }),
      );
      clients.push(bridgeClient(configs[socket], { BRIDGE_CLIENT_SOCKET: socket }));
    }
    await until(
      async () => (await api('state')).machines.every((m: ConsoleMachine) => m.client.state === 'online'),
      'both clients are online',
    );
    // The session follows its agent again at the first poll of its machine once the client is in, through the runtime of that client, and
    // the request that the agent waits on reaches the topic. The app is not connected, so the forward and the card fail and are logged; no
    // Feishu request is made.
    const logs = (s: Json, kinds: string[]) =>
      s.logs.filter((l: Log) => kinds.includes(l.kind)).map((l: Log) => [l.level, l.message]);
    const s1: Json = await until(
      async () => {
        const state = await api('state');
        return state.topics[0].state === 'ready' && logs(state, ['请求卡片']).length > 0 && state;
      },
      'the session follows its agent again and the request card of the topic fails',
      20000,
    );
    assert.deepEqual(logs(s1, ['请求卡片']), [['error', 'feishu-t：请求 #1 的卡片未发出，飞书未连接']]);
    // The reaction of a message that waits for nothing in the session goes as the topics start (see Lifecycle.settle). Removing it fails here
    // and is logged.
    assert.deepEqual(logs(s1, ['消息表情']), [['error', 'feishu-t：未能取消表情，飞书未连接']]);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(state, 'state.json'), 'utf8')).topics[0].reactions, []);
    // A new reply of the agent, which the next list of its machine announces, reaches the thread.
    fs.appendFileSync(events, 'reply');
    const s2: Json = await until(async () => {
      const state = await api('state');
      return logs(state, ['回复转发']).length > 0 && state;
    }, 'the new reply is forwarded');
    // The agent's replies, the older one with it, each fail to be posted, since the app is not connected.
    for (const entry of logs(s2, ['回复转发'])) {
      assert.deepEqual(entry, ['error', '助手：feishu-t 的回复未发出，飞书未连接']);
    }
    // The agent of the topic reaches Bridge with norn schedule through the client of its machine, on a socket that only its user can open;
    // Bridge takes the machine from the client's connection.
    assert.equal(fs.statSync(own).mode & 0o777, 0o600);
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => !k.startsWith('HERDR_') && !k.startsWith('BRIDGE_')),
    );
    const cli = (socket: string, ...args: string[]) =>
      spawned(process.execPath, [path.join(bridgeDir, 'bin', 'norn.ts'), 'schedule', ...args], {
        ...env,
        BRIDGE_CLIENT_SOCKET: socket,
        BRIDGE_CLIENT_CONFIG: configs[socket],
        HERDR_PANE_ID: 'w1:p1',
      });
    assert.deepEqual(await cli(own, 'list'), { status: 0, stdout: '绑定「助手」上没有定时任务。\n', stderr: '' });
    // The app is not connected, so the card cannot be posted; no session holds another pane, nor the same pane on another machine.
    assert.deepEqual(await cli(own, 'add', '--name', '报时', '--cron', '0 9 * * *', '--mode', 'run', '--task', 'x'), {
      status: 1,
      stdout: '',
      stderr: 'norn schedule: 确认卡片没有发出去，请稍后重试\n',
    });
    const notInSession = {
      status: 1,
      stdout: '',
      stderr: 'norn schedule: 这个 Agent 不属于 Bridge 的任何会话：norn schedule 要由会话里的 Agent 运行\n',
    };
    assert.deepEqual(await cli(own, 'list', '--agent', 'w1:p9'), notInSession);
    assert.deepEqual(await cli(other, 'list'), notInSession);
    // An agent of another herdr session is refused by the runtime of its machine, before the request leaves the machine.
    assert.deepEqual(
      await spawned(process.execPath, [path.join(bridgeDir, 'bin', 'norn.ts'), 'schedule', 'list'], {
        ...env,
        BRIDGE_CLIENT_SOCKET: own,
        BRIDGE_CLIENT_CONFIG: configs[own],
        HERDR_PANE_ID: 'w1:p1',
        HERDR_SESSION: 'other',
      }),
      {
        status: 1,
        stdout: '',
        stderr: 'norn schedule: Herdr session 不匹配\n',
      },
    );
    const removed = await fetch(`http://127.0.0.1:${port}/api/bindings/remove`, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + key },
      body: JSON.stringify({ id: 'b' }),
    });
    assert.equal(removed.status, 200);
    // The claim that the takeover made on the agent before the stop is released with the topic.
    const claims = () => commands().filter((c) => /^(attach|detach) /.test(c));
    await until(() => claims().length > 0, 'the claim on the agent is released');
    assert.deepEqual(claims(), ['detach w1:p1']);
    assert.deepEqual((await api('state')).topics, []);
    for (let i = 0; i < 100 && fs.existsSync(attachments); i++) await later(50);
    assert.equal(fs.existsSync(attachments), false);
    assert.ok(fs.existsSync(path.dirname(attachments)));
  } finally {
    for (const c of clients) c.kill();
    await Promise.all(clients.map((c) => c.exited));
    server.kill();
    if (server.exitCode === null && server.signalCode === null) await new Promise((r) => server.once('exit', r));
    removeDir(dir);
  }
});
test('the server refuses to start with a BRIDGE_URL that is not an http(s) origin', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-server-'));
  try {
    const server = spawn(process.execPath, ['server/server.ts'], {
      cwd: bridgeDir,
      env: {
        ...process.env,
        BRIDGE_STATE: dir,
        PORT: '0',
        BIND: '127.0.0.1',
        BRIDGE_URL: 'http://bridge.example/admin',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let err = '';
    server.stderr.on('data', (d) => {
      err += d;
    });
    const timer = setTimeout(() => server.kill(), 5000);
    const code = await new Promise((r) => server.once('exit', r));
    clearTimeout(timer);
    assert.notEqual(code, 0);
    assert.match(err, /BRIDGE_URL/);
    assert.equal(fs.existsSync(path.join(dir, 'access-key')), false);
  } finally {
    removeDir(dir);
  }
});
test('the server refuses to start on a state directory that a release before norn-d3558129952d wrote: it exits with the release to update to first, before it writes anything there, so that the release before still starts on it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-server-'));
  // A topic that follows its agent itself, as the releases before topics ran on sessions wrote it.
  const older = {
    machines: [{ id: 'm', name: 'machine-a', enabled: true }],
    topics: [
      {
        id: 't1',
        bindingId: 'b',
        appId: 'a',
        chatId: 'oc_1',
        rootId: 'om_1',
        machineId: 'm',
        agent: 'w1:p1',
        agentName: 'feishu-t1',
        title: '修复登录',
        state: 'ready',
        error: '',
        messageIds: [],
        createdAt: 1,
      },
    ],
  };
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(older));
  const files = () => fs.readdirSync(dir).map((name) => [name, fs.readFileSync(path.join(dir, name), 'utf8')]);
  const before = files();
  try {
    const server = spawn(process.execPath, ['server/server.ts'], {
      cwd: bridgeDir,
      env: { ...process.env, BRIDGE_STATE: dir, PORT: '0', BIND: '127.0.0.1', BRIDGE_URL: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let err = '';
    server.stderr.on('data', (d) => {
      err += d;
    });
    const timer = setTimeout(() => server.kill(), 5000);
    const code = await new Promise((r) => server.once('exit', r));
    clearTimeout(timer);
    assert.match(err, /状态目录来自更早的发布版：先更新到 norn-d3558129952d，再更新到这个发布版/);
    assert.notEqual(code, 0);
    assert.deepEqual(files(), before);
  } finally {
    removeDir(dir);
  }
});
test('the server starts on a state directory that norn-ebdfd59e95ee left: it passes the start check, takes away what that release left and this one no longer reads, and serves the records, a run through the interface among them', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-server-')),
    state = path.join(dir, 'state'),
    port = await freePort(),
    origin = `http://127.0.0.1:${port}`;
  fs.mkdirSync(state);
  // A topic whose conversation the migration of norn-ebdfd59e95ee dropped, a schedule whose active run and a background ask that still say
  // how far they read the events of their sessions, and a run through the interface in the table of that release, with its cursor column.
  const topic = {
    id: 't1',
    bindingId: 'b',
    appId: 'a',
    chatId: 'oc_1',
    rootId: 'om_1',
    machineId: 'm',
    title: '修复登录',
    state: 'closed',
    error: '',
    messageIds: ['om_1'],
    reactions: [],
    cards: [],
    createdAt: 1,
    endedAt: 2,
    conversationLost: true,
    resident: { posted: ['private'], replyTo: 'owner' },
    deliveryCards: { delivery: 'card' },
    cardCopies: { delivery: ['copy'] },
    cardsInOwnerChat: ['delivery'],
    ownerNotices: ['notice'],
    taskId: 'shared',
    endReport: { achieved: true, summary: 'private' },
    proposal: {
      id: 'pending',
      messageId: '',
      expiresAt: Date.now() + 600000,
      kind: 'add',
      fields: { mode: 'run', task: 'private', timeZone: 'UTC', cron: '0 9 * * *' },
    },
  };
  const active = { n: 1, due: 1, at: 1, startedAt: 1, machineId: 'm', agentConfigId: 'c', session: 's1-1', cursor: 7 };
  const schedule = {
    id: 's1',
    bindingId: 'b',
    mode: 'run',
    task: '看看告警',
    paused: true,
    count: 1,
    runs: [],
    active,
  };
  const ask = {
    id: 'k1',
    title: '评审',
    bindingId: 'b',
    appId: 'a',
    state: 'closed',
    askers: {},
    unanswered: [],
    cursor: 3,
  };
  fs.writeFileSync(
    path.join(state, 'state.json'),
    JSON.stringify({
      machines: [{ id: 'm', name: 'machine-b', enabled: true }],
      topics: [topic],
      schedules: [schedule],
      asks: [ask],
      residentInboxes: [],
    }),
  );
  const db = new DatabaseSync(path.join(state, 'tasks.db'));
  db.exec(`create table api_runs (
    id text primary key, config_id text not null, config_name text not null, label text, machine_id text not null, kind text not null,
    state text not null, started_at integer not null, ended_at integer, timeout_ms integer not null, reply text, failure text, reason text,
    workspace_id text not null, cwd text, session text, cursor text, conversation text, releasing integer not null default 0)`);
  // The run ended a minute ago, so that it is not old enough to be pruned.
  const ended = Date.now() - 60000;
  db.prepare(
    `insert into api_runs (id, config_id, config_name, machine_id, kind, state, started_at, ended_at, timeout_ms, reply, workspace_id,
     cursor) values ('r1', 'c', '分级', 'm', 'claude', 'done', ?, ?, 60000, '好了', 'api-run-r1', '9')`,
  ).run(ended - 1000, ended);
  db.close();
  const server = await bridgeServer(state, port, { BRIDGE_URL: '' });
  try {
    const key = fs.readFileSync(path.join(state, 'access-key'), 'utf8').trim();
    const get = async (p: string): Promise<Json> =>
      (await fetch(origin + p, { headers: { authorization: 'Bearer ' + key } })).json();
    const { runs } = await get('/api/runs');
    assert.deepEqual(
      runs.map((r: { id: string; state: string; replyHead: string }) => [r.id, r.state, r.replyHead]),
      [['r1', 'done', '好了']],
    );
    const view = await get('/api/state');
    assert.deepEqual(
      view.topics.map((t: { id: string }) => t.id),
      ['t1'],
    );
    assert.equal(view.topics[0].resident, true);
    for (const key of ['topicTasks', 'scheduleNotices', 'scheduleProposals', 'residentSessions', 'messageCards'])
      assert.equal(key in view, false, key);
    for (const key of [
      'taskId',
      'endReport',
      'proposal',
      'deliveryCards',
      'cardCopies',
      'cardsInOwnerChat',
      'ownerNotices',
    ])
      assert.equal(key in view.topics[0], false, key);
    const saved = JSON.parse(fs.readFileSync(path.join(state, 'state.json'), 'utf8'));
    assert.deepEqual(
      [
        'conversationLost' in saved.topics[0],
        'cursor' in saved.schedules[0].active,
        'cursor' in saved.asks[0],
        'residentInboxes' in saved,
      ],
      [false, false, false, false],
    );
  } finally {
    await server.stop();
    removeDir(dir);
  }
});

test('the server starts on a state directory that the cutover to the event streams of the machines left: it takes away the batch, the imports and the seal of the cutover, keeps how far it read each machine, and serves at once', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-server-')),
    state = path.join(dir, 'state'),
    port = await freePort(),
    origin = `http://127.0.0.1:${port}`;
  fs.mkdirSync(state);
  fs.writeFileSync(
    path.join(state, 'state.json'),
    JSON.stringify({ machines: [{ id: 'm', name: 'machine-b', enabled: true }] }),
  );
  fs.writeFileSync(path.join(state, 'runtime-seal.json'), JSON.stringify({ batch: 'b1' }));
  // A batch that every machine imported and the owner opened, and the position of the machine in its event stream since.
  const db = new DatabaseSync(path.join(state, 'tasks.db'));
  db.exec(`create table runtime_migration(batch text primary key, snapshot text, paused integer, complete integer);
    create table runtime_imports(machine text primary key, old_cursor text, old_max integer, receipt text, plan text, sessions text,
      confirmed integer default 0, error text);
    create table session_runtime_cursors(machine text primary key, cursor text not null);
    insert into runtime_migration values('b1', 'snapshot', 0, 1);
    insert into runtime_imports(machine, old_cursor, old_max, receipt, sessions, confirmed) values('m', '7', 7, '{}', '[]', 1);
    insert into session_runtime_cursors values('m', 'stream-m:12')`);
  db.close();
  const server = await bridgeServer(state, port, { BRIDGE_URL: '' });
  try {
    const key = fs.readFileSync(path.join(state, 'access-key'), 'utf8').trim();
    const response = await fetch(origin + '/api/state', { headers: { authorization: 'Bearer ' + key } });
    assert.equal(response.status, 200);
    assert.equal(fs.existsSync(path.join(state, 'runtime-seal.json')), false);
    const after = new DatabaseSync(path.join(state, 'tasks.db'), { readOnly: true });
    try {
      const tables = after
        .prepare(
          "select name from sqlite_schema where type = 'table' and name in ('runtime_migration', 'runtime_imports')",
        )
        .all();
      assert.deepEqual(tables, []);
      const cursors = after.prepare('select * from session_runtime_cursors').all();
      assert.deepEqual(
        cursors.map((row) => ({ ...row })),
        [{ machine: 'm', cursor: 'stream-m:12' }],
      );
    } finally {
      after.close();
    }
  } finally {
    await server.stop();
    removeDir(dir);
  }
});

test('once the client of a machine is in, the server turns a project that adopted a directory there that is the root of a repository with an origin into a repository project, and marks the directory of another as asked', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-server-'))),
    state = path.join(dir, 'state'),
    home = path.join(dir, 'home'),
    app = path.join(home, 'code', 'app'),
    port = await freePort(),
    origin = `http://127.0.0.1:${port}`;
  fs.mkdirSync(app, { recursive: true });
  fs.mkdirSync(path.join(home, 'code', 'plain'));
  git(app, 'init', '-q');
  git(app, 'remote', 'add', 'origin', 'git@example.com:team/app.git');
  fs.mkdirSync(state);
  // The projects that the releases before projects made of the directories of two bindings, which nobody asked about yet.
  const adopting = (id: string, name: string, dir: string) => ({
    id,
    name,
    description: '',
    repos: [],
    skills: [],
    workMode: 'shared',
    adopted: { machineId: 'm', dir },
  });
  const binding = (id: string, defaultProjectId: string) => ({
    id,
    name: '飞书群聊',
    appId: 'a',
    chatId: 'oc_' + id,
    chatType: 'group',
    requireMention: true,
    enabled: true,
    defaultProjectId,
  });
  fs.writeFileSync(
    path.join(state, 'state.json'),
    JSON.stringify({
      machines: [{ id: 'm', name: 'machine-a', enabled: true }],
      projects: [adopting('p-app', 'app', '~/code/app'), adopting('p-plain', 'plain', '~/code/plain')],
      agentConfigs: [
        { id: 'c', name: 'machine-a · Claude', machineId: 'm', kind: 'claude', permissionMode: 'default' },
      ],
      defaultAgentConfigId: 'c',
      bindings: [binding('b1', 'p-app'), binding('b2', 'p-plain')],
    }),
  );
  const server = await bridgeServer(state, port, { BRIDGE_URL: '' });
  let client: ClientProcess | undefined;
  try {
    const key = fs.readFileSync(path.join(state, 'access-key'), 'utf8').trim(),
      admin = { authorization: 'Bearer ' + key };
    const api = async (p: string, body?: object): Promise<Answer> => {
      const r = await fetch(`${origin}/api/${p}`, {
        method: body ? 'POST' : 'GET',
        headers: admin,
        body: body && JSON.stringify(body),
      });
      return { status: r.status, body: await r.json() };
    };
    const shown = async () => (await api('state')).body;
    let s = await shown();
    assert.deepEqual(
      s.projects.map((p: Project) => [p.name, p.workMode, p.adopted]),
      [
        ['app', 'shared', true],
        ['plain', 'shared', true],
      ],
    );
    const { config } = (await api('machines/token', { id: 'm' })).body;
    client = bridgeClient(
      configFile(
        dir,
        'client.json',
        JSON.stringify({ ...JSON.parse(config), runtime: { settings: { bin: scriptedHerdr(dir).bin } } }),
      ),
      { HOME: home, BRIDGE_CLIENT_SOCKET: path.join(dir, 'client.sock') },
    );
    s = await until(async () => {
      const x = await shown();
      return x.projects[0].repos.length && x;
    }, 'the project of the repository is converted');
    assert.deepEqual(
      s.projects.map((p: Project) => [p.name, p.repos, p.workMode, p.adopted]),
      [
        ['app', ['git@example.com:team/app.git'], 'isolated', false],
        ['plain', [], 'shared', true],
      ],
    );
    const saved = JSON.parse(fs.readFileSync(path.join(state, 'state.json'), 'utf8'));
    await until(
      () => JSON.parse(fs.readFileSync(path.join(state, 'state.json'), 'utf8')).projects[1].adopted.inspected,
      'the other directory is marked as asked',
    );
    assert.equal('adopted' in saved.projects[0], false);
  } finally {
    // The client may still be writing under its home in dir while it exits, so it is awaited before dir goes.
    client?.kill();
    await client?.exited;
    await server.stop();
    removeDir(dir);
  }
});
test('the server creates, changes and removes projects and agent configurations, refuses what is invalid or still in use, and only reads requests that are JSON objects; a project saved with repositories asks a machine to describe them, which fails harmlessly when the repository cannot be cloned', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-server-'))),
    state = path.join(dir, 'state'),
    home = path.join(dir, 'home'),
    port = await freePort(),
    origin = `http://127.0.0.1:${port}`;
  fs.mkdirSync(home);
  fs.mkdirSync(state);
  fs.writeFileSync(
    path.join(state, 'state.json'),
    JSON.stringify({ machines: [{ id: 'm', name: 'machine-a', enabled: true }] }),
  );
  const server = await bridgeServer(state, port, { BRIDGE_URL: '' });
  let client: ClientProcess | undefined;
  try {
    const key = fs.readFileSync(path.join(state, 'access-key'), 'utf8').trim();
    const api = async (p: string, body?: object | string): Promise<Answer> => {
      const r = await fetch(`${origin}/api/${p}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { authorization: 'Bearer ' + key },
        body: typeof body === 'string' ? body : body && JSON.stringify(body),
      });
      return { status: r.status, body: await r.json() };
    };
    const shown = async () => (await api('state')).body;
    for (const bad of ['[]', 'null', '"x"', '5', '{']) assert.equal((await api('projects/save', bad)).status, 400, bad);
    assert.deepEqual(await api('projects/save', '[]'), { status: 400, body: { error: '请求内容无效' } });
    // Projects: created, changed in place and refused when invalid.
    const created = await api('projects/save', {
      name: 'webapp',
      description: '示例',
      repos: ['git@github.com:example/webapp.git'],
      skills: [],
      workMode: 'isolated',
    });
    assert.equal(created.status, 200);
    const id = created.body.id as string;
    assert.match(id, /^[0-9a-f-]{36}$/);
    assert.deepEqual((await shown()).projects, [
      {
        id,
        name: 'webapp',
        description: '示例',
        repos: ['git@github.com:example/webapp.git'],
        skills: [],
        workMode: 'isolated',
        adopted: false,
      },
    ]);
    assert.deepEqual(
      await api('projects/save', {
        id,
        name: 'webapp',
        description: '示例服务',
        repos: ['git@github.com:example/webapp.git', 'https://github.com/a/b'],
        skills: ['gone'],
      }),
      { status: 400, body: { error: 'skill 不存在：gone' } },
    );
    assert.equal((await api('projects/save', { id, name: 'webapp', description: '', repos: 'a b' })).status, 400);
    assert.deepEqual(
      await api('projects/save', {
        id,
        name: 'webapp',
        description: '示例服务',
        prompt: '只读，不改代码',
        repos: [],
        workMode: 'shared',
      }),
      { status: 200, body: { id } },
    );
    assert.deepEqual(
      (await shown()).projects.map((p: Project) => [p.name, p.description, p.prompt, p.repos, p.workMode]),
      [['webapp', '示例服务', '只读，不改代码', [], 'shared']],
    );
    assert.deepEqual(await api('projects/save', { id: 'gone', name: 'x' }), {
      status: 400,
      body: { error: '项目不存在' },
    });
    // Agent configurations: machine, kind, model, mode and commands; the name defaults, and a name is not taken twice.
    const made = await api('agent-configs/save', {
      machineId: 'm',
      kind: 'claude',
      model: 'sonnet',
      permissionMode: 'auto',
      allowedCommands: ['helper'],
    });
    assert.equal(made.status, 200);
    const config = made.body.id as string;
    assert.deepEqual((await shown()).agentConfigs, [
      {
        id: config,
        name: 'machine-a · Claude · sonnet',
        machineId: 'm',
        kind: 'claude',
        model: 'sonnet',
        permissionMode: 'auto',
        allowedCommands: ['helper'],
      },
    ]);
    for (const [body, error] of [
      [{ machineId: 'gone', kind: 'claude' }, '机器连接不存在'],
      [{ machineId: 'm', kind: 'bash' }, 'Agent 类型无效'],
      [{ machineId: 'm', kind: 'codex', allowedCommands: ['helper'] }, '只有 Claude 可以限制可执行的命令'],
      [{ name: 'machine-a · Claude · sonnet', machineId: 'm', kind: 'codex' }, '已有同名的 Agent 配置'],
      [{ id: 'gone', machineId: 'm', kind: 'codex' }, 'Agent 配置不存在'],
    ] satisfies [object, string][])
      assert.deepEqual(await api('agent-configs/save', body), { status: 400, body: { error } }, JSON.stringify(body));
    assert.deepEqual(
      await api('agent-configs/save', {
        id: config,
        name: '助手',
        machineId: 'm',
        kind: 'claude',
        allowedCommands: ['helper'],
      }),
      { status: 200, body: { id: config } },
    );
    // The first configuration is the default; another one with a description and open to members can become it, and the default stays
    // while there is another.
    assert.equal((await shown()).defaultAgentConfigId, config);
    const second = await api('agent-configs/save', {
      machineId: 'm',
      kind: 'codex',
      description: '写代码和改需求',
      openToMembers: true,
    });
    assert.deepEqual(
      (await shown()).agentConfigs.find((c: AgentConfig) => c.id === second.body.id),
      {
        id: second.body.id,
        name: 'machine-a · Codex',
        machineId: 'm',
        kind: 'codex',
        description: '写代码和改需求',
        openToMembers: true,
      },
    );
    assert.deepEqual(await api('agent-configs/remove', { id: config }), {
      status: 400,
      body: { error: '这是默认的 Agent 配置，先把另一套设为默认再删除。' },
    });
    assert.deepEqual(await api('agent-configs/default', { id: 'gone' }), {
      status: 400,
      body: { error: 'Agent 配置不存在' },
    });
    assert.deepEqual(await api('agent-configs/default', { id: second.body.id }), { status: 200, body: { ok: true } });
    // A configuration for runs through the interface only has its own field, with a mode and commands for an agent that nobody watches, and
    // is never the default.
    const forRuns = await api('agent-configs/save', {
      name: '接口用',
      machineId: 'm',
      kind: 'claude',
      permissionMode: 'dontAsk',
      allowedCommands: ['helper run', 'mkdir -p images'],
      apiOnly: true,
    });
    assert.deepEqual(
      (await shown()).agentConfigs.find((c: AgentConfig) => c.id === forRuns.body.id),
      {
        id: forRuns.body.id,
        name: '接口用',
        machineId: 'm',
        kind: 'claude',
        permissionMode: 'dontAsk',
        allowedCommands: ['helper run', 'mkdir -p images'],
        apiOnly: true,
      },
    );
    assert.deepEqual(await api('agent-configs/default', { id: forRuns.body.id }), {
      status: 400,
      body: { error: '「只给接口运行用」的 Agent 配置不能设为默认' },
    });
    await api('agent-configs/remove', { id: forRuns.body.id });
    assert.equal((await shown()).defaultAgentConfigId, second.body.id);
    assert.deepEqual(await api('agent-configs/default', { id: config }), { status: 200, body: { ok: true } });
    assert.deepEqual(await api('agent-configs/remove', { id: second.body.id }), { status: 200, body: { ok: true } });
    // A machine that has a configuration stays.
    assert.deepEqual(await api('machines/remove', { id: 'm' }), {
      status: 400,
      body: { error: '请先移除该机器上的 Agent 配置' },
    });
    // Without a client the machine is offline: the project that asks for a description finds none to ask, and nothing is logged.
    assert.deepEqual(
      (await shown()).logs.filter((l: Log) => l.kind === '项目'),
      [],
    );
    const { config: text } = (await api('machines/token', { id: 'm' })).body;
    client = bridgeClient(
      configFile(
        dir,
        'client.json',
        JSON.stringify({ ...JSON.parse(text), runtime: { settings: { bin: scriptedHerdr(dir).bin } } }),
      ),
      { HOME: home, BRIDGE_CLIENT_SOCKET: path.join(dir, 'client.sock') },
    );
    await until(async () => (await shown()).machines[0].client.state === 'online', 'the client is online');
    const other = await api('projects/save', {
      name: 'portal',
      repos: ['ssh://git@127.0.0.1:1/example/portal.git'],
    });
    assert.equal(other.status, 200);
    const log = await until(
      async () => (await shown()).logs.find((l: Log) => l.kind === '项目'),
      'the failed description is logged',
    );
    assert.equal(log.level, 'error');
    assert.match(log.message, /^portal：未能从仓库生成描述，git clone /);
    assert.equal((await shown()).projects.find((p: Project) => p.name === 'portal').description, '');
    assert.deepEqual(await api('projects/remove', { id: other.body.id }), { status: 200, body: { ok: true } });
    assert.deepEqual(await api('projects/remove', { id: other.body.id }), {
      status: 400,
      body: { error: '项目不存在' },
    });
    assert.deepEqual(await api('agent-configs/remove', { id: config }), { status: 200, body: { ok: true } });
    assert.deepEqual(await api('agent-configs/remove', { id: config }), {
      status: 400,
      body: { error: 'Agent 配置不存在' },
    });
    assert.deepEqual((await shown()).agentConfigs, []);
  } finally {
    // The client may still be writing under its home in dir while it exits, so it is awaited before dir goes.
    client?.kill();
    await client?.exited;
    await server.stop();
    removeDir(dir);
  }
});
test("the server reads and writes an app's unboundGroups default through its own endpoint, without touching apps/save's requirement to stop the app first, reports it in /api/state without any secret, and refuses to remove a project or an agent configuration that the default still uses", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-server-')),
    state = path.join(dir, 'state'),
    port = await freePort(),
    origin = `http://127.0.0.1:${port}`;
  const server = await bridgeServer(state, port, { BRIDGE_URL: '' });
  try {
    const key = fs.readFileSync(path.join(state, 'access-key'), 'utf8').trim();
    const api = async (p: string, body?: object | string): Promise<Answer> => {
      const r = await fetch(`${origin}/api/${p}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { authorization: 'Bearer ' + key },
        body: typeof body === 'string' ? body : body && JSON.stringify(body),
      });
      return { status: r.status, body: await r.json() };
    };
    const shown = async () => (await api('state')).body;
    const project = (await api('projects/save', { name: 'webapp', description: '示例', repos: [], skills: [] })).body
      .id as string;
    await api('machines/save', { name: 'machine-a' });
    const machine = (await shown()).machines[0].id as string;
    const privateConfig = (await api('agent-configs/save', { machineId: machine, kind: 'claude' })).body.id as string;
    const memberConfig = (await api('agent-configs/save', { machineId: machine, kind: 'codex', openToMembers: true }))
      .body.id as string;
    const app = (await api('apps/save', { name: 'bot', appId: 'cli_unbound', appSecret: 'secret', allowedUsers: [] }))
      .body.id as string;
    // No app has the default yet, and /api/state never carries the secret regardless.
    assert.deepEqual(
      (await shown()).apps.map((a: Json) => a.unboundGroups),
      [undefined],
    );
    assert.ok(!JSON.stringify(await shown()).includes('secret'));
    // Turning it on needs no id other than the app's, and it does not ask the app to stop first the way apps/save does.
    assert.deepEqual(await api('apps/unbound-groups', { id: app, unboundGroups: { projectId: project } }), {
      status: 200,
      body: { ok: true },
    });
    assert.deepEqual((await shown()).apps[0].unboundGroups, { projectId: project });
    // A fixed configuration needs one that exists, and only one open to members when access is members too.
    assert.deepEqual(
      await api('apps/unbound-groups', {
        id: app,
        unboundGroups: { projectId: project, agentConfigId: 'gone' },
      }),
      { status: 400, body: { error: 'Agent 配置不存在' } },
    );
    assert.deepEqual(
      await api('apps/unbound-groups', {
        id: app,
        unboundGroups: { projectId: project, access: 'members', agentConfigId: privateConfig },
      }),
      { status: 400, body: { error: '这个群允许群成员说话，只能固定对群成员开放的 Agent 配置' } },
    );
    assert.deepEqual(await api('apps/unbound-groups', { id: app, unboundGroups: { projectId: 'gone' } }), {
      status: 400,
      body: { error: '项目不存在' },
    });
    assert.deepEqual(await api('apps/unbound-groups', { id: 'gone', unboundGroups: { projectId: project } }), {
      status: 400,
      body: { error: '应用不存在' },
    });
    assert.deepEqual(await api('apps/unbound-groups', { id: app, unboundGroups: 'members' }), {
      status: 400,
      body: { error: '请求内容无效' },
    });
    // A valid access and fixed configuration are kept, and removing a project or a configuration that the default uses is refused until
    // the app's setting is changed first.
    assert.deepEqual(
      await api('apps/unbound-groups', {
        id: app,
        unboundGroups: { projectId: project, agentConfigId: memberConfig, access: 'members' },
      }),
      { status: 200, body: { ok: true } },
    );
    assert.deepEqual((await shown()).apps[0].unboundGroups, {
      projectId: project,
      agentConfigId: memberConfig,
      access: 'members',
    });
    assert.deepEqual(await api('projects/remove', { id: project }), {
      status: 400,
      body: { error: '请先修改使用该项目的应用的「新群的默认设置」' },
    });
    assert.deepEqual(await api('agent-configs/remove', { id: memberConfig }), {
      status: 400,
      body: { error: 'bot 的「新群的默认设置」固定用这个配置，不能删除' },
    });
    // null turns the default off again, back to the binding card, and then both removals go through.
    assert.deepEqual(await api('apps/unbound-groups', { id: app, unboundGroups: null }), {
      status: 200,
      body: { ok: true },
    });
    assert.equal('unboundGroups' in (await shown()).apps[0], false);
    assert.deepEqual(await api('agent-configs/remove', { id: memberConfig }), { status: 200, body: { ok: true } });
    assert.deepEqual(await api('projects/remove', { id: project }), { status: 200, body: { ok: true } });
  } finally {
    await server.stop();
    removeDir(dir);
  }
});
test('a machine whose client is in but whose first list of its runtime is still running is connecting, with the empty list of agents that the console counts', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-server-'))),
    state = path.join(dir, 'state'),
    port = await freePort(),
    origin = `http://127.0.0.1:${port}`;
  fs.mkdirSync(state);
  fs.writeFileSync(
    path.join(state, 'state.json'),
    JSON.stringify({ machines: [{ id: 'm', name: 'machine-a', enabled: true }] }),
  );
  const server = await bridgeServer(state, port, { BRIDGE_URL: '' });
  let client: ClientProcess | undefined;
  try {
    const key = fs.readFileSync(path.join(state, 'access-key'), 'utf8').trim(),
      api = async (p: string, body?: object): Promise<Json> =>
        (
          await fetch(`${origin}/api/${p}`, {
            method: body ? 'POST' : 'GET',
            headers: { authorization: 'Bearer ' + key },
            body: body && JSON.stringify(body),
          })
        ).json();
    const { config } = await api('machines/token', { id: 'm' });
    client = bridgeClient(
      configFile(dir, 'client.json', JSON.stringify({ ...JSON.parse(config), runtime: scripted({ delay: 1500 }) })),
      {
        BRIDGE_CLIENT_SOCKET: path.join(dir, 'client.sock'),
      },
    );
    const connecting = await until(async () => {
      const [m] = (await api('state')).machines;
      return m.client.state === 'online' && m;
    }, 'the client is online');
    assert.deepEqual([connecting.state, connecting.agents], ['connecting', []]);
    const connected = await until(async () => {
      const [m] = (await api('state')).machines;
      return m.state === 'connected' && m;
    }, 'the first poll is done');
    assert.equal(connected.agents.length, 1);
  } finally {
    // The client may still be writing under its home in dir while it exits, so it is awaited before dir goes.
    client?.kill();
    await client?.exited;
    await server.stop();
    removeDir(dir);
  }
});
test('a node of the graph is offline while the client of its machine is not connected or the machine is disabled, and no longer once the client is in, also before it first listed its runtime', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-server-'))),
    state = path.join(dir, 'state'),
    port = await freePort();
  fs.mkdirSync(state);
  const topic = {
    ...{ id: 't', bindingId: 'b', appId: 'x', chatId: 'oc_1', rootId: 'om_t', title: '修登录', state: 'closed' },
    ...{ error: '', messageIds: [], reactions: [], cards: [], createdAt: 1, machineId: 'm' },
  };
  fs.writeFileSync(
    path.join(state, 'state.json'),
    JSON.stringify({ machines: [{ id: 'm', name: 'machine-a', enabled: true }], topics: [topic] }),
  );
  const server = await bridgeServer(state, port, { BRIDGE_URL: '' });
  let client: ClientProcess | undefined;
  try {
    const key = fs.readFileSync(path.join(state, 'access-key'), 'utf8').trim();
    const api = async (p: string, body?: object): Promise<Json> =>
      (
        await fetch(`http://127.0.0.1:${port}/api/${p}`, {
          method: body ? 'POST' : 'GET',
          headers: { authorization: 'Bearer ' + key },
          body: body && JSON.stringify(body),
        })
      ).json();
    const offline = async () => {
      const [{ node }] = (await api('graph/roots')).roots;
      const [inTree] = (await api('graph/tree?node=topic:t')).nodes;
      assert.deepEqual([node.machine, inTree.machine], ['machine-a', 'machine-a']);
      assert.equal('offline' in node, 'offline' in inTree);
      return 'offline' in node ? node.offline : 'absent';
    };
    const machine = async () => (await api('state')).machines[0];
    const clientIn = async () => (await machine()).client.state === 'online';
    assert.equal(await offline(), true);

    const { config } = await api('machines/token', { id: 'm' });
    client = bridgeClient(
      configFile(dir, 'client.json', JSON.stringify({ ...JSON.parse(config), runtime: scripted({ delay: 1500 }) })),
      { BRIDGE_CLIENT_SOCKET: path.join(dir, 'client.sock') },
    );
    const connecting = await until(async () => {
      const m = await machine();
      return m.client.state === 'online' && m;
    }, 'the client is online');
    assert.equal(connecting.state, 'connecting');
    assert.equal(await offline(), 'absent');

    // The client of a disabled machine stays connected.
    await api('machines/disconnect', { id: 'm' });
    assert.equal(await clientIn(), true);
    assert.equal(await offline(), true);
    await api('machines/connect', { id: 'm' });
    assert.equal(await offline(), 'absent');

    client.kill();
    await client.exited;
    await until(async () => !(await clientIn()), 'the client is gone');
    assert.equal(await offline(), true);
  } finally {
    client?.kill();
    await client?.exited;
    await server.stop();
    removeDir(dir);
  }
});

test('the server keeps skills for the console and the access key alone: the state lists their index without their files; it reads a skill with its files, creates and edits its SKILL.md, imports a whole directory past the limit of other requests up to that of a skill, sets whether it is loaded by default and removes it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-server-')),
    state = path.join(dir, 'state'),
    port = await freePort(),
    origin = `http://127.0.0.1:${port}`;
  const server = await bridgeServer(state, port, { BRIDGE_URL: '' });
  try {
    const key = fs.readFileSync(path.join(state, 'access-key'), 'utf8').trim(),
      admin = { authorization: 'Bearer ' + key };
    const api = async (p: string, body?: object, headers: Record<string, string> = admin): Promise<Answer> => {
      const r = await fetch(`${origin}/api/${p}`, {
        method: body ? 'POST' : 'GET',
        headers,
        body: body && JSON.stringify(body),
      });
      return { status: r.status, body: await r.json() };
    };
    // Without the login or the access key nothing is read or written, also from the console's own origin.
    assert.deepEqual(await api('skills/read?name=alpha', undefined, {}), { status: 401, body: { error: '请先登录' } });
    for (const p of ['skills/save', 'skills/import', 'skills/preload', 'skills/remove'])
      assert.deepEqual(
        await api(p, { name: 'alpha', text: skillText('alpha', 'a'), create: true }, { origin }),
        { status: 401, body: { error: '请先登录' } },
        p,
      );
    assert.deepEqual((await api('state')).body.skills, []);
    const text = skillText('alpha', '用来测试', 'secret-body\n');
    assert.deepEqual(await api('skills/save', { name: 'alpha', text, create: true }), {
      status: 200,
      body: { ok: true },
    });
    let s = (await api('state')).body;
    assert.deepEqual(
      s.skills.map((x: Skill) => Object.keys(x).sort()),
      [['description', 'digest', 'name', 'preload']],
    );
    const [entry] = s.skills;
    assert.deepEqual(entry, { name: 'alpha', description: '用来测试', preload: false, digest: entry.digest });
    assert.ok(!JSON.stringify(s).includes('secret-body'));
    assert.deepEqual(await api('skills/read?name=alpha'), {
      status: 200,
      body: { ...entry, files: encoded({ 'SKILL.md': text }) },
    });
    assert.deepEqual(await api('skills/save', { name: 'alpha', text, create: true }), {
      status: 400,
      body: { error: 'skill 已存在：alpha' },
    });
    // A directory larger than other requests may be; other requests keep their limit.
    const big = 'x'.repeat(200000);
    assert.deepEqual(
      await api('skills/import', { name: 'alpha', files: encoded({ 'SKILL.md': text, 'ref/big.txt': big }) }),
      { status: 200, body: { ok: true } },
    );
    assert.deepEqual(await api('bindings/permission-mode', { id: 'x', pad: big }), {
      status: 400,
      body: { error: '请求内容过大' },
    });
    assert.deepEqual(
      await api('skills/import', { name: 'alpha', files: encoded({ 'SKILL.md': text, big: 'x'.repeat(skillLimit) }) }),
      {
        status: 400,
        body: { error: `skill 的文件合计 ${skillLimit + Buffer.byteLength(text)} 字节，超过上限 ${skillLimit} 字节` },
      },
    );
    // An edit of SKILL.md keeps the other files; a body that arrives in pieces, one of them ending inside a character, is read as the text it is.
    const edited = skillText('alpha', '改过的描述', `${'中文'.repeat(40000)}\n`),
      raw = Buffer.from(JSON.stringify({ name: 'alpha', text: edited })),
      cut = raw.indexOf(Buffer.from('中')) + 1;
    const saved = await new Promise((resolve, reject) => {
      const req = http.request(
        `${origin}/api/skills/save`,
        { method: 'POST', headers: { ...admin, 'content-length': raw.length } },
        (res) => {
          let b = '';
          res.on('data', (d) => {
            b += d;
          });
          res.on('end', () => resolve([res.statusCode, JSON.parse(b)]));
        },
      );
      req.on('error', reject);
      req.write(raw.subarray(0, cut));
      setTimeout(() => req.end(raw.subarray(cut)), 50);
    });
    assert.deepEqual(saved, [200, { ok: true }]);
    assert.deepEqual(
      (await api('skills/read?name=alpha')).body.files,
      encoded({ 'SKILL.md': edited, 'ref/big.txt': big }),
    );
    assert.deepEqual(await api('skills/preload', { name: 'alpha', preload: true }), {
      status: 200,
      body: { ok: true },
    });
    s = (await api('state')).body;
    assert.deepEqual(
      s.skills.map((x: Skill) => [x.name, x.description, x.preload]),
      [['alpha', '改过的描述', true]],
    );
    assert.deepEqual(await api('skills/preload', { name: 'alpha', preload: false }), {
      status: 200,
      body: { ok: true },
    });
    s = (await api('state')).body;
    assert.deepEqual(
      s.skills.map((x: Skill) => [x.name, x.preload]),
      [['alpha', false]],
    );
    assert.deepEqual(
      s.logs.filter((l: Log) => l.kind === 'skill').map((l: Log) => l.message),
      [
        '新建了 skill alpha',
        '导入了 skill alpha',
        '修改了 skill alpha 的 SKILL.md',
        'skill alpha 已设为默认加载，每台机器上之后启动的 Agent 会话都会加载它',
        'skill alpha 已设为按需读取，Agent 需要时用 norn skill 读取',
      ],
    );
    assert.deepEqual(await api('skills/remove', { name: 'alpha' }), { status: 200, body: { ok: true } });
    assert.deepEqual((await api('state')).body.skills, []);
    assert.deepEqual(await api('skills/read?name=alpha'), { status: 400, body: { error: 'skill 不存在：alpha' } });
  } finally {
    await server.stop();
    removeDir(dir);
  }
});
test('a request whose body is over the limit is refused with an answer, also while the rest of its body is still arriving, and the next request on the same kept-alive connection is answered too', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-server-')),
    state = path.join(dir, 'state'),
    port = await freePort(),
    origin = `http://127.0.0.1:${port}`;
  const server = await bridgeServer(state, port, { BRIDGE_URL: '' });
  // One connection that is kept alive carries both requests, as the pool of fetch does.
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  try {
    const key = fs.readFileSync(path.join(state, 'access-key'), 'utf8').trim();
    const read = (res: http.IncomingMessage) =>
      new Promise<[number | undefined, unknown]>((resolve, reject) => {
        let b = '';
        res.setEncoding('utf8');
        res.on('data', (d) => {
          b += d;
        });
        res.on('end', () => resolve([res.statusCode, JSON.parse(b)]));
        res.on('error', reject);
      });
    // A body of 150,000 characters against the limit of 100,000, sent in three pieces. The first is already over the limit. The second
    // goes once the server has answered, or after a pause if it waits for the whole body, so that it arrives after the server has decided
    // to refuse. The last goes after another pause, so that the server would have to read the socket again to get it.
    const raw = Buffer.from(JSON.stringify({ id: 'x', pad: 'x'.repeat(150000) }));
    const req = http.request(`${origin}/api/bindings/permission-mode`, {
      method: 'POST',
      agent,
      headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json', 'content-length': raw.length },
    });
    const refused = new Promise<[number | undefined, unknown]>((resolve, reject) => {
      req.on('response', (res) => read(res).then(resolve, reject));
      req.on('error', reject);
    });
    req.write(raw.subarray(0, 120000));
    await Promise.race([refused.catch(() => {}), later(200)]);
    req.write(raw.subarray(120000, 135000));
    await later(100);
    req.end(raw.subarray(135000));
    assert.deepEqual(await refused, [400, { error: '请求内容过大' }]);
    const next = await new Promise<[number | undefined, unknown]>((resolve, reject) => {
      http.get(`${origin}/health`, { agent }, (res) => read(res).then(resolve, reject)).on('error', reject);
    });
    assert.deepEqual(next, [200, { ok: true, service: 'herdr-bridge' }]);
  } finally {
    agent.destroy();
    await server.stop();
    removeDir(dir);
  }
});
test("an update is the owner's alone: the access key or the console may ask for one, a machine token may not, and a control plane that runs from a checkout refuses it; the release endpoints take only a machine token, and the state names no release and no update", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-server-')),
    state = path.join(dir, 'state'),
    port = await freePort(),
    origin = `http://127.0.0.1:${port}`;
  fs.mkdirSync(state);
  fs.writeFileSync(
    path.join(state, 'state.json'),
    JSON.stringify({ machines: [{ id: 'm', name: 'machine-b', enabled: true }] }),
  );
  const server = await bridgeServer(state, port, { BRIDGE_URL: '' });
  try {
    const key = fs.readFileSync(path.join(state, 'access-key'), 'utf8').trim();
    const call = async (p: string, token: string, body?: object): Promise<Answer> => {
      const r = await fetch(origin + p, {
        method: body ? 'POST' : 'GET',
        headers: token ? { authorization: 'Bearer ' + token } : {},
        body: body && JSON.stringify(body),
      });
      return { status: r.status, body: await r.json() };
    };
    const { token } = JSON.parse((await call('/api/machines/token', key, { id: 'm' })).body.config);
    for (const who of [token, 'wrong'])
      assert.deepEqual(await call('/api/update', who, {}), { status: 401, body: { error: '请先登录' } }, who);
    assert.deepEqual(await call('/api/update', key, { to: 7 }), { status: 400, body: { error: 'to 应为提交哈希' } });
    assert.deepEqual(await call('/api/update', key, {}), {
      status: 400,
      body: { error: '控制面不是按发布版安装的（见 docs/releases.md），不能自己更新' },
    });
    for (const who of ['', key, 'wrong'])
      for (const p of ['/api/client/release', '/api/client/release/0f9e8d7c6b5a'])
        assert.deepEqual(await call(p, who), { status: 401, body: { error: 'token 无效' } }, `${p} ${who}`);
    assert.equal((await call('/api/client/release', token)).status, 404);
    assert.equal((await call('/api/client/release/0f9e8d7c6b5a', token)).status, 404);
    assert.equal((await call('/api/runtime-update', token, {})).status, 401);
    assert.equal((await call('/api/runtime-update', key, { runtime: 'missing' })).status, 400);
    const asset = '/api/client/runtime-assets/' + 'a'.repeat(64);
    assert.equal((await call(asset, key)).status, 401);
    assert.equal((await call(asset, token)).status, 404);
    const { release, update } = (await call('/api/state', key)).body;
    assert.deepEqual([release, update], [null, null]);
  } finally {
    await server.stop();
    removeDir(dir);
  }
});
test('runs through the interface are for the access key and the console alone: a machine token or nothing is refused, and the key reaches submitting, listing, waiting for and reading a run with their refusals as codes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-server-')),
    state = path.join(dir, 'state'),
    port = await freePort(),
    origin = `http://127.0.0.1:${port}`;
  fs.mkdirSync(state);
  fs.writeFileSync(
    path.join(state, 'state.json'),
    JSON.stringify({ machines: [{ id: 'm', name: 'machine-b', enabled: true }] }),
  );
  const server = await bridgeServer(state, port, { BRIDGE_URL: '' });
  try {
    const key = fs.readFileSync(path.join(state, 'access-key'), 'utf8').trim();
    const call = async (
      p: string,
      token: string,
      body?: object,
      headers: Record<string, string> = {},
    ): Promise<Answer> => {
      const r = await fetch(origin + p, {
        method: body ? 'POST' : 'GET',
        headers: { ...(token && { authorization: 'Bearer ' + token }), ...headers },
        body: body && JSON.stringify(body),
      });
      return { status: r.status, body: await r.json() };
    };
    const { token } = JSON.parse((await call('/api/machines/token', key, { id: 'm' })).body.config);
    const unauthorized = { status: 401, body: { error: '请先登录' } };
    for (const who of ['', token, 'wrong']) {
      assert.deepEqual(await call('/api/runs', who), unauthorized, `list ${who}`);
      assert.deepEqual(
        await call('/api/runs', who, { config: 'x', prompt: 'y' }, { origin }),
        unauthorized,
        `submit ${who}`,
      );
      assert.deepEqual(await call('/api/runs/abc?wait=1', who), unauthorized, `get ${who}`);
      assert.deepEqual(await call('/api/runs/abc/conversation', who), unauthorized, `conversation ${who}`);
    }
    assert.deepEqual(await call('/api/runs', key), { status: 200, body: { runs: [] } });
    assert.deepEqual(await call('/api/runs?limit=0', key), {
      status: 400,
      body: { error: 'limit 应为 1 到 200 的整数', code: 'invalid_request' },
    });
    assert.deepEqual(await call('/api/runs', key, { config: 'x', prompt: ' ' }), {
      status: 400,
      body: { error: 'prompt 不能为空', code: 'invalid_request' },
    });
    assert.deepEqual(await call('/api/runs', key, { config: '没有这套', prompt: '你好' }), {
      status: 404,
      body: { error: '没有名为「没有这套」的 Agent 配置', code: 'config_not_found' },
    });
    assert.equal((await call('/api/runs/abc?wait=61', key)).body.code, 'invalid_request');
    assert.equal((await call('/api/runs/abc?wait=1', key)).body.code, 'run_not_found');
    assert.equal((await call('/api/runs/abc/conversation?limit=5', key)).status, 404);
    // The console reaches them with its session.
    const login = await fetch(origin + '/api/login', {
      method: 'POST',
      headers: { origin },
      body: JSON.stringify({ key }),
    });
    const cookie = login.headers.get('set-cookie')!.split(';')[0];
    assert.deepEqual(await call('/api/runs', '', undefined, { cookie }), { status: 200, body: { runs: [] } });
  } finally {
    await server.stop();
    removeDir(dir);
  }
});
test('saving a binding that opens it to its members withdraws the digests that wait in the session of its topics: the agent, free again later, never gets them, and the topic takes no more', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-server-')),
    state = path.join(dir, 'state');
  // Two adopted agents at work, one in a binding that is saved open to its members and one in a binding that is not. A digest only waits while
  // its agent cannot take it: both agents wait on a permission request (see testing/scripted-runtime.ts).
  const { events, calls, commands } = script(dir);
  const digestFor = (n: number) => `张三在私聊里说：第 ${n} 个话题的项目密码已改`;
  fs.mkdirSync(state);
  // What the control plane left when it stopped: the session of each topic, holding its agent at work.
  for (const n of [1, 2])
    await adoptedSession(state, {
      machine: { id: 'm', name: 'fake', enabled: true },
      topic: `t${n}`,
      agent: {
        ref: `w1:p${n}`,
        kind: 'claude',
        status: 'working',
        claimed: true,
        requestIds: [],
        replySeq: 0,
        stateSeq: 2,
      },
    });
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
      agentConfigs: [
        {
          id: 'c',
          name: 'fake · Claude',
          machineId: 'm',
          kind: 'claude',
          permissionMode: 'default',
          openToMembers: true,
        },
      ],
      defaultAgentConfigId: 'c',
      bindings: [1, 2].map((n) => ({
        id: `b${n}`,
        name: `助手${n}`,
        appId: 'app',
        chatId: `oc_${n}`,
        chatType: 'group',
        requireMention: false,
        enabled: true,
        defaultProjectId: 'p',
        agentConfigId: 'c',
      })),
      topics: [1, 2].map((n) => ({
        id: `t${n}`,
        bindingId: `b${n}`,
        appId: 'app',
        chatId: `oc_${n}`,
        rootId: `om_${n}`,
        machineId: 'm',
        title: `t${n}`,
        state: 'open',
        session: `t${n}`,
        adopted: { kind: 'claude' },
        error: '',
        messageIds: [`om_${n}`],
        reactions: [],
        cards: [],
        createdAt: 1,
      })),
    }),
  );
  const port = await freePort();
  const server = await bridgeServer(state, port, { BRIDGE_URL: '' });
  let client: ClientProcess | undefined;
  try {
    const key = fs.readFileSync(path.join(state, 'access-key'), 'utf8').trim();
    const api = async (p: string, body?: object): Promise<Answer> => {
      const r = await fetch(`http://127.0.0.1:${port}/api/${p}`, {
        method: body ? 'POST' : 'GET',
        headers: { authorization: 'Bearer ' + key },
        body: body && JSON.stringify(body),
      });
      return { status: r.status, body: await r.json() };
    };
    const { config } = (await api('machines/token', { id: 'm' })).body;
    client = bridgeClient(
      configFile(
        dir,
        'client.json',
        JSON.stringify({ ...JSON.parse(config), runtime: scripted({ events, calls, waiting: true }) }),
      ),
      { BRIDGE_CLIENT_SOCKET: path.join(dir, 'client.sock') },
    );
    await until(async () => (await api('state')).body.machines[0].client.state === 'online', 'the client is online');
    // The sessions of the topics follow their agents again once the client of their machine is in.
    await until(
      async () => (await api('state')).body.topics.every((topic: ConsoleTopic) => topic.state === 'ready'),
      'the topics have their agents',
      30000,
    );
    for (const n of [1, 2]) {
      const waiting = await api('topics/digest', { topicId: `t${n}`, key: 'k', text: digestFor(n) });
      assert.equal(waiting.status, 200);
      assert.equal(waiting.body.pending, 1, 'the agent waits on a request, so the digest waits');
    }
    // The first binding opens to its members while its digest waits; the second one stays as it is.
    assert.deepEqual(await api('bindings/save', { id: 'b1', access: 'members' }), { status: 200, body: { ok: true } });
    // Neither agent waits on its request any more. The digest of the second topic is given once the session layer has read that, and by
    // then it would have given the first one too, had it been kept.
    fs.appendFileSync(events, 'end');
    const prompted = (n: number) =>
      commands().filter((c) => c.startsWith('deliver w1:p' + n + ' ') && c.includes(digestFor(n)));
    await until(() => prompted(2).length > 0, 'the agent of the second topic is given its digest', 40000);
    assert.deepEqual(prompted(1), []);
    assert.equal((await api('topics/digest', { topicId: 't1', key: 'k2', text: digestFor(1) })).status, 409);
  } finally {
    client?.kill();
    await client?.exited;
    await server.stop();
    removeDir(dir);
  }
});

test('removing a machine preserves runtime cursors for retained sessions', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-remove-')),
    state = path.join(dir, 'state'),
    port = await freePort();
  const server = await bridgeServer(state, port, { BRIDGE_URL: '' });
  try {
    const key = fs.readFileSync(path.join(state, 'access-key'), 'utf8').trim();
    async function post(op: string, body: object) {
      const result = await fetch(`http://127.0.0.1:${port}/api/machines/${op}`, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + key },
        body: JSON.stringify(body),
      });
      assert.equal(result.status, 200);
      return (await result.json()) as { id: string };
    }
    const { id } = await post('save', { name: 'removed' });
    const { id: kept } = await post('save', { name: 'kept' });
    const db = new DatabaseSync(path.join(state, 'tasks.db'));
    try {
      db.prepare('insert into session_runtime_cursors values (?, ?),(?, ?)').run(id, '4', kept, '7');
      await post('remove', { id });
      assert.deepEqual(
        db
          .prepare('select * from session_runtime_cursors order by cursor')
          .all()
          .map((row) => ({ ...row })),
        [
          { machine: id, cursor: '4' },
          { machine: kept, cursor: '7' },
        ],
      );
    } finally {
      db.close();
    }
  } finally {
    await server.stop();
    removeDir(dir);
  }
});

test('the console reads the events of sessions a page at a time, with the full text of each input whether its agent has it or not, and at most 2,000,000 characters of them in one answer; the detail of a background ask lists its session while the session layer keeps it, and reads its conversation on its machine only once the session is gone', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-server-')),
    state = path.join(dir, 'state'),
    port = await freePort();
  fs.mkdirSync(state);
  fs.writeFileSync(
    path.join(state, 'state.json'),
    JSON.stringify({
      machines: [{ id: 'm', name: 'machine-b', enabled: true }],
      asks: ['ask-kept', 'ask-gone'].map((id) => ({
        id,
        title: id,
        bindingId: 'b',
        appId: 'x',
        state: 'closed',
        askers: {},
        unanswered: [],
        machineId: 'm',
        kind: 'claude',
        conversation: `conversation-of-${id}`,
        createdAt: 1,
        lastInputAt: 1,
        closedAt: 2,
      })),
    }),
  );
  // What the control plane left when it stopped: the session of an ask, whose agent has the first input and then waits on a request, so
  // that the second input waits; and two sessions with long inputs.
  const runtime = new FakeAgentRuntime();
  const left = new Sessions({ runtime: () => runtime, database: path.join(state, 'tasks.db') });
  left.start();
  const spec: SessionSpec = {
    title: '后台',
    agent: { machine: 'm', start: { kind: 'claude', cwd: '/w', title: '后台' } },
  };
  const first = '先看看登录为什么超时：\n- 日志在 /var/log/app\n- 只读，不要改';
  await left.open(spec, { id: 'ask-kept' });
  await left.send('ask-kept', { id: 'i1', text: first });
  await left.settled();
  const request = { id: 'q1', kind: 'permission' as const, toolName: 'Bash', inputPreview: 'ls' };
  runtime.emit('p1', { type: 'request.opened', request });
  await left.settled();
  await left.send('ask-kept', { id: 'i2', text: '再看看注册' });
  await left.settled();
  assert.deepEqual(
    runtime.typed.map(([, input]) => input.text),
    [first],
  );
  await left.open(spec, { id: 'long' });
  for (const n of [1, 2, 3, 4]) await left.send('long', { id: `l${n}`, text: String(n).repeat(700000) });
  await left.open(spec, { id: 'huge' });
  for (const n of [1, 2]) await left.send('huge', { id: `h${n}`, text: String(n).repeat(2100000) });
  await left.settled();
  await left.stop();

  const server = await bridgeServer(state, port, { BRIDGE_URL: '' });
  try {
    const key = fs.readFileSync(path.join(state, 'access-key'), 'utf8').trim();
    const get = async (query: string, token = key): Promise<Answer> => {
      const r = await fetch(`http://127.0.0.1:${port}/api/${query}`, {
        headers: { ...(token && { authorization: 'Bearer ' + token }) },
      });
      return { status: r.status, body: await r.json() };
    };
    // The inputs of an answer, each by its session and id, and whether there is more.
    const inputs = ({ body }: Answer) => ({
      inputs: body.events.map((e: Json) => `${e.session} ${e.input}`),
      more: body.more,
    });
    const cursorOf = ({ body }: Answer, input: string) => body.events.find((e: Json) => e.input === input).cursor;

    assert.deepEqual(await get('sessions/events?session=ask-kept', ''), { status: 401, body: { error: '请先登录' } });
    const kept = await get('sessions/events?session=ask-kept&types=input');
    assert.equal(kept.status, 200);
    assert.deepEqual(kept.body, {
      events: [
        {
          session: 'ask-kept',
          at: kept.body.events[0].at,
          cursor: cursorOf(kept, 'i1'),
          type: 'input',
          input: 'i1',
          text: first,
        },
        {
          session: 'ask-kept',
          at: kept.body.events[1].at,
          cursor: cursorOf(kept, 'i2'),
          type: 'input',
          input: 'i2',
          text: '再看看注册',
        },
      ],
      more: false,
    });
    const every = await get('sessions/events?session=ask-kept');
    assert.deepEqual(
      every.body.events.map((e: Json) => e.type),
      ['input', 'turn.started', 'request.opened', 'input'],
    );

    // A page at a time, back from the latest and on after a cursor.
    assert.deepEqual(inputs(await get('sessions/events?session=ask-kept&types=input&limit=1')), {
      inputs: ['ask-kept i2'],
      more: true,
    });
    const before = `sessions/events?session=ask-kept&types=input&limit=1&before=${cursorOf(kept, 'i2')}`;
    assert.deepEqual(inputs(await get(before)), { inputs: ['ask-kept i1'], more: false });
    const after = `sessions/events?session=ask-kept&types=input&after=${cursorOf(kept, 'i1')}`;
    assert.deepEqual(inputs(await get(after)), { inputs: ['ask-kept i2'], more: false });

    // At most 2,000,000 characters of events: fewer from the end away from where the reading starts, and at least one, however long.
    const long = await get('sessions/events?session=long&types=input');
    assert.deepEqual(inputs(long), { inputs: ['long l3', 'long l4'], more: true });
    assert.equal(long.body.events[0].text, '3'.repeat(700000));
    const l2 = await get(`sessions/events?session=long&types=input&limit=1&before=${cursorOf(long, 'l3')}`);
    const l1 = await get(`sessions/events?session=long&types=input&limit=1&before=${cursorOf(l2, 'l2')}`);
    assert.deepEqual(inputs(l1), { inputs: ['long l1'], more: false });
    const afterFirst = await get(`sessions/events?session=long&types=input&after=${cursorOf(l1, 'l1')}`);
    assert.deepEqual(inputs(afterFirst), { inputs: ['long l2', 'long l3'], more: true });
    const huge = await get('sessions/events?session=huge&types=input');
    assert.deepEqual(inputs(huge), { inputs: ['huge h2'], more: true });
    assert.equal(huge.body.events[0].text.length, 2100000);

    // Sessions that are gone are left out; when none of them is there, there is no such session.
    assert.deepEqual(inputs(await get('sessions/events?session=gone&session=ask-kept&types=input')), {
      inputs: ['ask-kept i1', 'ask-kept i2'],
      more: false,
    });
    assert.deepEqual(await get('sessions/events?session=gone'), { status: 404, body: { error: '没有这个会话' } });
    const tooMany = Array.from({ length: 21 }, (_, n) => `session=s${n}`).join('&');
    for (const query of [
      '',
      tooMany,
      'session=ask-kept&types=input,nothing',
      'session=ask-kept&before=1&after=2',
      'session=ask-kept&before=x',
      'session=ask-kept&after=1.5',
      'session=ask-kept&limit=0',
      'session=ask-kept&limit=501',
      'session=ask-kept&limit=abc',
    ]) {
      const refused = await get('sessions/events?' + query);
      assert.equal(refused.status, 400, query);
      assert.equal(typeof refused.body.error, 'string', query);
    }

    // The detail of a background ask lists its session while the session layer keeps it, and reads no transcript from its machine then;
    // once the session is gone it lists none and reads the conversation that the ask kept, here from a machine whose client is not in.
    const keptAsk = await get('asks/detail?id=ask-kept');
    assert.equal(keptAsk.status, 200);
    assert.deepEqual(keptAsk.body.sessions, ['ask-kept']);
    assert.equal('transcript' in keptAsk.body, false);
    const goneAsk = await get('asks/detail?id=ask-gone');
    assert.equal(goneAsk.status, 200);
    assert.deepEqual(goneAsk.body.sessions, []);
    assert.deepEqual(goneAsk.body.transcript, { status: 'offline', machineName: 'machine-b' });
  } finally {
    await server.stop();
    removeDir(dir);
  }
});

test('the console reads the root sessions and the tree under one with the access key: what one topic opened and what that asked in the background is under it, and any session of a tree finds it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-server-')),
    state = path.join(dir, 'state'),
    port = await freePort();
  fs.mkdirSync(state);
  const topic = (id: string, createdAt: number, fields: object = {}) => ({
    id,
    bindingId: 'b',
    appId: 'x',
    chatId: 'oc_1',
    rootId: `om_${id}`,
    title: id,
    state: 'closed',
    error: '',
    messageIds: [],
    reactions: [],
    cards: [],
    createdAt,
    ...fields,
  });
  const ask = {
    id: 'asked',
    title: 'asked',
    asker: { external: 'topic:opened' },
    bindingId: 'b',
    appId: 'x',
    state: 'closed',
    askers: {},
    unanswered: [],
    createdAt: 3,
    lastInputAt: 3,
    closedAt: 9,
  };
  fs.writeFileSync(
    path.join(state, 'state.json'),
    JSON.stringify({
      topics: [topic('root', 1), topic('opened', 2, { openedBy: { topic: 'root' } }), topic('alone', 4)],
      asks: [ask],
    }),
  );
  const server = await bridgeServer(state, port, { BRIDGE_URL: '' });
  try {
    const key = fs.readFileSync(path.join(state, 'access-key'), 'utf8').trim();
    const get = async (query: string, token = key): Promise<Answer> => {
      const r = await fetch(`http://127.0.0.1:${port}/api/graph/${query}`, {
        headers: { ...(token && { authorization: 'Bearer ' + token }) },
      });
      return { status: r.status, body: await r.json() };
    };
    const unauthorized = { status: 401, body: { error: '请先登录' } };
    assert.deepEqual(await get('roots', ''), unauthorized);
    assert.deepEqual(await get('tree?node=topic:root', ''), unauthorized);
    const { status, body } = await get('roots');
    assert.equal(status, 200);
    assert.deepEqual(
      body.roots.map((root: Json) => [root.node.key, root.descendants, root.lastActiveAt]),
      [
        ['topic:root', 2, 9],
        ['topic:alone', 0, 4],
      ],
    );
    const tree = await get(`tree?node=${encodeURIComponent('topic:root')}`);
    assert.equal(tree.status, 200);
    assert.deepEqual(
      [tree.body.nodes.map((node: Json) => node.key), tree.body.edges, tree.body.omitted],
      [
        ['topic:root', 'topic:opened', 'ask:asked'],
        [
          { from: 'topic:root', to: 'topic:opened', kind: 'opened', tree: true },
          { from: 'topic:opened', to: 'ask:asked', kind: 'asked', tree: true },
        ],
        0,
      ],
    );
    assert.equal((await get('tree')).status, 400);
    assert.deepEqual(await get('tree?node=ask:asked'), tree);
    assert.deepEqual(await get('tree?node=topic:gone'), { status: 404, body: { error: '没有这个会话' } });
  } finally {
    await server.stop();
    removeDir(dir);
  }
});

test('a web page reads the chats that take work, the detail of a schedule and where each node of the graph runs with the access key, and nothing without a login or the key', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-server-')),
    state = path.join(dir, 'state'),
    port = await freePort();
  fs.mkdirSync(state);
  const app = { name: '助手', appSecret: 's', domain: 'feishu', allowedUsers: ['ou_1'], verifiedAt: null };
  const binding = { appId: 'x', chatType: 'group', requireMention: true, enabled: true, defaultProjectId: 'p' };
  const run = { due: 5, at: 5, endedAt: 9, outcome: 'failed', n: 1, reason: 'Agent 没有说明结果就结束了' };
  fs.writeFileSync(
    path.join(state, 'state.json'),
    JSON.stringify({
      machines: [{ id: 'm', name: 'machine-a', enabled: true }],
      projects: [{ id: 'p', name: '示例', description: '', repos: [], skills: [], workMode: 'isolated' }],
      agentConfigs: [{ id: 'c', name: '日常', machineId: 'm', kind: 'claude' }],
      // The app is not connected: a test never reaches Feishu.
      apps: [{ ...app, id: 'x', appId: 'cli_x', enabled: false }],
      bindings: [{ ...binding, id: 'b', name: '研发群', chatId: 'oc_1' }],
      topics: [
        {
          ...{ id: 't', bindingId: 'b', appId: 'x', chatId: 'oc_1', rootId: 'om_t', title: '修登录', state: 'closed' },
          ...{ error: '', messageIds: [], reactions: [], cards: [], createdAt: 6, machineId: 'm', agentConfigId: 'c' },
          openedBy: { schedule: 's', run: 1 },
        },
      ],
      schedules: [
        {
          ...{ id: 's', bindingId: 'b', mode: 'run', cron: '0 9 * * *', timeZone: 'Asia/Shanghai', task: '看看告警' },
          ...{ paused: true, createdBy: { api: true }, createdAt: 1, handledUntil: 1, count: 1, runs: [run] },
        },
      ],
    }),
  );
  const server = await bridgeServer(state, port, { BRIDGE_URL: '' });
  try {
    const key = fs.readFileSync(path.join(state, 'access-key'), 'utf8').trim();
    const get = async (query: string, token = key): Promise<Answer> => {
      const r = await fetch(`http://127.0.0.1:${port}/api/${query}`, {
        headers: { ...(token && { authorization: 'Bearer ' + token }) },
      });
      return { status: r.status, body: await r.json() };
    };
    for (const query of ['chats', 'schedules/detail?id=s'])
      assert.deepEqual(await get(query, ''), { status: 401, body: { error: '请先登录' } });

    assert.deepEqual(await get('chats'), { status: 200, body: { chats: [] } });

    const { status, body } = await get('schedules/detail?id=s');
    assert.equal(status, 200);
    const { id, name, trigger, phrase, timeZone, next, task, paused, active, runs } = body;
    assert.deepEqual(
      { id, name, trigger, phrase, timeZone, next, task, paused, active, runs },
      {
        ...{ id: 's', name: '看看告警', trigger: 'cron', phrase: '每天 09:00', timeZone: 'Asia/Shanghai', next: null },
        ...{ task: '看看告警', paused: true, active: false, runs: [{ ...run, topics: ['topic:t'] }] },
      },
    );
    const missing = { status: 404, body: { error: '没有这个自动化任务' } };
    for (const query of ['schedules/detail', 'schedules/detail?id=gone']) assert.deepEqual(await get(query), missing);

    const { nodes } = (await get('graph/tree?node=schedule:s')).body;
    assert.deepEqual(
      nodes.map(({ key, chat, machine, agent }: Json) => ({ key, chat, machine, agent })),
      [
        { key: 'schedule:s', chat: '研发群', machine: undefined, agent: undefined },
        { key: 'topic:t', chat: '研发群', machine: 'machine-a', agent: '日常' },
      ],
    );
  } finally {
    await server.stop();
    removeDir(dir);
  }
});

test('the runtime timer reports a persistent write error once on stderr when logging fails and retries', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-server-'));
  const file = path.join(dir, 'runtime-update.json');
  const port = await freePort();
  // A missing machine makes the first tick save a terminal failure without any network access.
  const machines = [{ id: 'gone', name: 'gone', state: 'running', message: '' }];
  fs.writeFileSync(file, JSON.stringify({ id: 'plan', runtime: 'demo', state: 'running', machines }));
  fs.mkdirSync(file + '.tmp');
  const server = spawn(process.execPath, ['server/server.ts'], {
    cwd: bridgeDir,
    env: { ...process.env, HOME: dir, BRIDGE_STATE: dir, BIND: '127.0.0.1', PORT: String(port) },
  });
  let stderr = '';
  server.stderr.on('data', (data) => {
    stderr += data;
  });
  const exited = new Promise((resolve) => server.once('exit', resolve));
  try {
    await new Promise<void>((resolve, reject) => {
      server.stdout.on('data', (data) => {
        if (String(data).includes('listening')) resolve();
      });
      server.once('exit', () => reject(Error(stderr)));
    });
    fs.mkdirSync(path.join(dir, 'state.json.tmp'));
    await until(() => stderr.includes('EISDIR') || server.exitCode !== null, 'the write error reaches stderr');
    await later(2500);
    assert.equal(server.exitCode, null, stderr);
    assert.equal(stderr.match(/runtime-update\.json\.tmp/g)?.length, 1, stderr);
    fs.rmdirSync(path.join(dir, 'state.json.tmp'));
    fs.rmdirSync(file + '.tmp');
    await until(() => JSON.parse(fs.readFileSync(file, 'utf8')).state === 'failed', 'the timer saves the result');
    assert.equal((await fetch(`http://127.0.0.1:${port}/health`)).status, 200);
  } finally {
    server.kill();
    await exited;
    removeDir(dir);
  }
});

test('the update status timer also survives failure to persist a restart while logging is unavailable', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-server-'));
  const file = path.join(dir, 'update.json');
  fs.writeFileSync(file, JSON.stringify({ state: 'staging', machines: [] }));
  fs.mkdirSync(file + '.tmp');
  const server = await bridgeServer(dir, await freePort(), { HOME: dir });
  try {
    fs.mkdirSync(path.join(dir, 'state.json.tmp'));
    await later(5500);
    assert.equal(server.exitCode, null);
    fs.rmdirSync(path.join(dir, 'state.json.tmp'));
    fs.rmdirSync(file + '.tmp');
    await until(() => JSON.parse(fs.readFileSync(file, 'utf8')).state === 'failed', 'the status timer retries');
  } finally {
    await server.stop();
    removeDir(dir);
  }
});
