import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { herdrSocket } from '../runtimes/herdr/relay.ts';
import { fakeHerdrApi } from '../runtimes/herdr/fake-herdr-api.ts';
import { fakeHerdrProgram } from '../runtimes/herdr/fake-herdr-program.ts';
import {
  type Answer,
  assert,
  bridgeClient,
  bridgeServer,
  configFile,
  freePort,
  type Json,
  until,
  removeDir,
} from '../testing/fixtures.ts';
test('the agent network with a real Bridge and the real clients of two machines: a forward goes from the Herdr of machine-b to that of machine-a, the listing holds the agents that the runtime of each machine lists, a notice for a machine whose client is not in is kept across a restart of Bridge and delivered once the client reconnects, and a renamed machine registers its relay under the new name; a name that another machine has is refused', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-network-'))),
    state = path.join(dir, 'state'),
    port = await freePort();
  fs.mkdirSync(state);
  fs.writeFileSync(
    path.join(state, 'state.json'),
    JSON.stringify({
      machines: [
        { id: 'm1', name: 'machine-a', enabled: true },
        { id: 'm2', name: 'machine-b', enabled: true },
      ],
    }),
  );
  let server = await bridgeServer(state, port, { BRIDGE_URL: '' });
  const key = fs.readFileSync(path.join(state, 'access-key'), 'utf8').trim();
  const api = async (p: string, body?: object): Promise<Answer> => {
    const r = await fetch(`http://127.0.0.1:${port}/api/${p}`, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: 'Bearer ' + key },
      body: body && JSON.stringify(body),
    });
    return { status: r.status, body: await r.json() };
  };
  // A machine: its home, the fake API of its herdr, a fake herdr program whose agents hold one named after the machine, and the config
  // of its client; start() starts that client.
  const machine = async (id: string, name: string) => {
    const home = path.join(dir, name),
      env = { HOME: home, XDG_CONFIG_HOME: path.join(home, 'config') };
    fs.mkdirSync(home);
    const agent = { pane_id: 'w1:p1', workspace_id: 'w1', tab_id: 'w1:t1', name: 'agent-' + name, agent: 'codex' };
    const listed = { ...agent, agent_status: 'idle', state_change_seq: 1 };
    const program = fakeHerdrProgram(home);
    program.answer(['agent', 'list'], { result: { type: 'agent_list', agents: [listed] } });
    program.answer(['api', 'snapshot'], {
      result: { type: 'session_snapshot', snapshot: { agents: [listed], panes: [], tabs: [], workspaces: [] } },
    });
    const herdr = await fakeHerdrApi(herdrSocket('default', env));
    const { config } = (await api('machines/token', { id })).body;
    const file = configFile(
      home,
      'client.json',
      JSON.stringify({ ...JSON.parse(config), runtime: { settings: { bin: program.bin } } }),
    );
    const start = () => bridgeClient(file, { ...env, BRIDGE_CLIENT_SOCKET: path.join(home, 'client.sock') });
    return { herdr, start, agent };
  };
  const machineA = await machine('m1', 'machine-a'),
    machineB = await machine('m2', 'machine-b');
  const clients = [machineA.start(), machineB.start()];
  try {
    await until(() => machineA.herdr.relay && machineB.herdr.relay, 'both clients register as relays');
    machineB.herdr.send({
      type: 'forward',
      id: 1,
      machine: 'machine-a',
      request: { id: 'r', method: 'agent.get', params: {} },
    });
    assert.deepEqual(await until(() => machineB.herdr.replies.find((r) => r.id === 1), 'the answer'), {
      type: 'answer',
      id: 1,
      response: { id: 'r', result: { type: 'ok' } },
    });
    assert.deepEqual(
      machineA.herdr.requests.filter((r) => r.method !== 'agent.events.info'),
      [{ id: 'r', method: 'agent.get', params: {} }],
    );
    const listed = await until(async () => {
      machineB.herdr.send({ type: 'list_agents', id: 2 });
      const reply = await until(() => machineB.herdr.replies.find((r) => r.id === 2), 'the listing');
      machineB.herdr.replies.splice(machineB.herdr.replies.indexOf(reply), 1);
      return reply.response.result.agents.length === 2 && reply;
    }, 'both machines list their agents');
    assert.deepEqual(
      listed.response.result.agents.map((a: Json) => [a.machine, a.name, a.agent_status]),
      [
        ['machine-a', 'agent-machine-a', 'idle'],
        ['machine-b', 'agent-machine-b', 'idle'],
      ],
    );
    // machine-b's client stops; a notice for it is kept, and Bridge restarts.
    clients[1].kill();
    await until(async () => (await api('state')).body.machines[1].client.state === 'offline', 'machine-b is offline');
    const notice = { pane_id: 'w1:p1', agent: 'claude', call_id: 7, text: '[herdr] call 7 finished' };
    machineA.herdr.send({ type: 'notice', id: 3, machine: 'machine-b', ...notice });
    assert.deepEqual(await until(() => machineA.herdr.replies.find((r) => r.id === 3), 'the notice is accepted'), {
      type: 'accepted',
      id: 3,
    });
    await server.stop();
    server = await bridgeServer(state, port, { BRIDGE_URL: '' });
    clients[1] = machineB.start();
    await until(
      () => machineB.herdr.requests.some((r) => r.method === 'agent.deliver_call_notice'),
      'the kept notice is delivered',
    );
    assert.deepEqual(
      machineB.herdr.requests.filter((r) => r.method !== 'agent.events.info'),
      [{ id: 'relay:notice', method: 'agent.deliver_call_notice', params: notice }],
    );
    await until(
      () => JSON.parse(fs.readFileSync(path.join(state, 'state.json'), 'utf8')).notices.length === 0,
      'the delivered notice is gone from the state file',
    );
    // A rename needs the machine disconnected first, as the console does it; a name that another machine has is refused.
    assert.equal((await api('machines/disconnect', { id: 'm1' })).status, 200);
    assert.deepEqual(await api('machines/save', { id: 'm1', name: 'machine-b', enabled: true }), {
      status: 400,
      body: { error: '已经有一台叫 machine-b 的机器：机器名称不能重复，Agent 用它指明其他机器上的 Agent' },
    });
    assert.equal((await api('machines/save', { id: 'm1', name: 'cpu9', enabled: true })).status, 200);
    await until(
      () => machineA.herdr.registrations.at(-1) === 'cpu9' && machineA.herdr.relay,
      'machine-a registers as cpu9',
    );
  } finally {
    for (const client of clients) client.kill();
    await server.stop();
    await machineA.herdr.close();
    await machineB.herdr.close();
    removeDir(dir);
  }
});
