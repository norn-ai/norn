import test from 'node:test';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { journalServer } from '../runtimes/herdr/fake-herdr-events.ts';
import { Commands } from '../capabilities/commands.ts';
import { AgentKnowledge } from '../knowledge/agent-knowledge.ts';
import { BeforeCommand } from '../knowledge/before-command.ts';
import { CommandStops } from '../knowledge/command-stops.ts';
import { KnowledgeStore } from '../knowledge/knowledge.ts';
import { link, protocol } from '../machines/link.ts';
import type { ClientApi, ControlApi } from '../machines/link.ts';
import {
  assert,
  bridgeClient,
  bridgeServer,
  clientsFixture,
  configFile,
  freePort,
  removeDir,
  stopClients,
  until,
} from '../testing/fixtures.ts';

// An agent about to run a command that an entry of the knowledge base names, through all the parts that a real one passes: the hook that
// the client of the machine started it with, the client, the link and the control plane.

const entry = {
  base: '发布',
  title: '合并发布',
  summary: '一次发完所有机房。',
  body: '带上 --all-zones，不要逐个机房发。',
  kind: 'convention',
  confidence: 'confirmed',
  commands: ['deployctl release'],
};

test('an agent that Bridge starts while the feature is on reads the entry instead of running the command, and the same command runs the next time; one that started before has no hook', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'norn-before-command-e2e-'));
  const env = { HOME: dir, XDG_CONFIG_HOME: dir, BRIDGE_CLIENT_SOCKET: path.join(dir, 'client.sock') };
  const herdr = await journalServer(env);
  const database = path.join(dir, 'tasks.db');
  const knowledge = new KnowledgeStore(database),
    stops = new CommandStops(database);
  const setting = { on: false };
  let sessionOf = (_: string) => 't1';
  const f = await clientsFixture({
    // The runtime of the client begins with a database of its own.
    initialize: () => true,
    methods: {
      runtimeStatus: () => ({}),
      commandWatch: () => ({ watched: before.watched() }),
      beforeCommand: async (m, { caller, ...body }) =>
        (await commands.run(m, 'hooks', 'before', body, caller)) as { stop: string | null },
      commandStopped: async (m, { caller, ...body }) =>
        (await commands.run(m, 'hooks', 'stopped', body, caller)) as { recorded: boolean },
    },
  });
  const commands = new Commands({
    sessions: { caller: (_, process) => ({ session: sessionOf(process), labels: { topic: 't1' } }) },
  });
  const agents = new AgentKnowledge(f.store.knowledge, knowledge, {
    topics: { placeOf: () => ({ topic: 't1', title: '发布', messageTime: () => undefined }) },
    runs: { runPlaceOf: () => undefined },
    asks: { placeOf: () => undefined },
  });
  const before = new BeforeCommand({ knowledge, agents, stops, isOn: () => setting.on, now: Date.now });
  before.register(commands);
  knowledge.saveBase({ name: '发布', shared: true });
  const { id } = knowledge.addEntry(entry, { kind: 'owner' });

  const client = bridgeClient(configFile(dir, 'client.json', JSON.stringify({ url: f.url, token: f.token })), env);
  try {
    await until(() => f.clients.online('m'), 'the client is online');
    const machine = f.store.data.machines[0];
    // Starts an agent and returns what it was started with: the settings of Claude, when it has any, and its pane.
    const start = async (operationId: string) => {
      const spec = { kind: 'claude' as const, cwd: dir, title: operationId };
      // The runtime of the client opens a moment after the client is in.
      await until(
        () =>
          f.clients.call(machine, 'start', { spec, operationId }, { timeoutMs: 20000 }).then(
            () => true,
            () => false,
          ),
        'the agent starts',
        20000,
      );
      const { params } = herdr.api.requests.filter((r) => r.method === 'agent.start_in_new_workspace').at(-1)!;
      const at = params.args.indexOf('--settings');
      return {
        settings: at < 0 ? undefined : JSON.parse(fs.readFileSync(params.args[at + 1], 'utf8')),
        pane: herdr.state.agents.at(-1)!.pane_id,
      };
    };
    assert.equal((await start('started while off')).settings, undefined);

    setting.on = true;
    const { settings, pane } = await start('started while on');
    const run = async (command: string) => {
      const p = spawn('sh', ['-c', settings.hooks.PreToolUse[0].hooks[0].command], {
        env: { ...process.env, ...env, HERDR_PANE_ID: pane, HERDR_SESSION: 'default' },
      });
      let out = '';
      p.stdout.setEncoding('utf8').on('data', (d) => (out += d));
      const event = { session_id: 's', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } };
      p.stdin.end(JSON.stringify(event));
      assert.equal(await new Promise((r) => p.once('close', r)), 0);
      return out && JSON.parse(out).hookSpecificOutput;
    };
    assert.equal(await run('ls'), '');
    const refusal = await run('cd /srv && deployctl release api --zone a');
    assert.equal(refusal.permissionDecision, 'deny');
    for (const part of [id, entry.title, entry.body]) assert.ok(refusal.permissionDecisionReason.includes(part), part);
    assert.equal(await run('deployctl release api --all-zones'), '');
    assert.deepEqual(
      stops.list().map((x) => [x.entryId, x.session]),
      [[id, 't1']],
    );

    // Turned off, an agent that has the hook runs everything, also in a session that never read the entry.
    setting.on = false;
    sessionOf = () => 't2';
    assert.equal(await run('deployctl release api --zone a'), '');
    // Without the control plane too.
    setting.on = true;
    f.clients.close();
    await until(() => client.log.includes('断开'), 'the client lost the control plane');
    assert.equal(await run('deployctl release api --zone a'), '');
    assert.equal(stops.list().length, 1);
  } finally {
    await stopClients(f, [client]);
    await herdr.api.close();
    stops.close();
    knowledge.close();
    removeDir(dir);
  }
});

test('the control plane tells machines what to watch only while the owner has the setting on, which is off at first, and answers the question of an agent that no session holds with a refusal', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'norn-before-command-server-'));
  fs.writeFileSync(
    path.join(dir, 'state.json'),
    JSON.stringify({ machines: [{ id: 'm', name: 'machine-a', enabled: true }] }),
  );
  const port = await freePort();
  const server = await bridgeServer(dir, port);
  let ws: WebSocket | undefined;
  try {
    const key = fs.readFileSync(path.join(dir, 'access-key'), 'utf8').trim();
    const api = async (p: string, body?: object, headers = { authorization: 'Bearer ' + key }) => {
      const answer = await fetch(`http://127.0.0.1:${port}/api/${p}`, {
        method: body ? 'POST' : 'GET',
        headers,
        ...(body && { body: JSON.stringify(body) }),
      });
      return { status: answer.status, body: (await answer.json()) as any };
    };
    const { config } = (await api('machines/token', { id: 'm' })).body;
    ws = new WebSocket(`ws://127.0.0.1:${port}/api/client`, {
      headers: { authorization: 'Bearer ' + JSON.parse(config).token },
    });
    const center = link<ClientApi, ControlApi>(ws as unknown as Parameters<typeof link>[0], {});
    await new Promise((r) => ws!.once('open', r));
    await center.call('hello', {
      protocol,
      host: 'h',
      services: [],
      runtime: 'herdr',
      release: null,
      failedReleases: [],
    });
    await api('knowledge/bases/save', { name: '发布', shared: true });
    const { id } = (await api('knowledge/entries/save', entry)).body.entry;
    const watched = async () => (await center.call('commandWatch', {})).watched;
    const words = [{ id, words: ['deployctl', 'release'] }];

    const setting = (await api('settings')).body.settings.find((x: any) => x.key === 'knowledge-before-command');
    assert.deepEqual([setting.value, setting.default], ['off', 'off']);
    assert.equal(await watched(), null);
    await api('settings/set', { key: 'knowledge-before-command', value: 'on' });
    assert.deepEqual(await watched(), words);
    for (const method of ['beforeCommand', 'commandStopped'] as const)
      await assert.rejects(
        center.call(method, { caller: { agent: 'w1:p1' }, entries: [id], context: 'c' }),
        /不属于 Bridge 的任何会话/,
      );
    assert.deepEqual(await api('knowledge/stops'), { status: 200, body: { stops: [] } });
    assert.equal((await api('knowledge/stops', undefined, { authorization: 'Bearer no' })).status, 401);

    await api('machines/disconnect', { id: 'm' });
    assert.equal(await watched(), null);
    await api('machines/connect', { id: 'm' });
    await api('settings/set', { key: 'knowledge-before-command', value: 'off' });
    assert.equal(await watched(), null);
  } finally {
    ws?.close();
    await server.stop();
    removeDir(dir);
  }
});
