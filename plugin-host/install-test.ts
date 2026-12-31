import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  adoptedSession,
  bridgeServer,
  bridgeClient,
  freePort,
  removeDir,
  scripted,
  until,
  configFile,
  route,
  routeConfig,
  routeProject,
} from '../testing/fixtures.ts';
import { main } from '../releases/norn-command.ts';
import { protocol } from '../machines/link.ts';

function pack(next = false) {
  const name = 'sample';
  const manifest = {
    name,
    apiVersion: 1,
    entry: 'main.mjs',
    commands: next ? ['echo-one', 'echo-two'] : ['echo-one'],
    http: [{ prefix: 'samples', auth: 'bearer' }],
    settings: next
      ? [
          {
            key: 'sample-color',
            name: '颜色',
            about: '输出颜色',
            values: [
              { value: 'red', label: '红' },
              { value: 'blue', label: '蓝' },
            ],
            default: 'red',
          },
        ]
      : [],
  };
  const code = `export default async ({actions})=>({
   async command({name,argv,caller}){
     const {body}=await actions.api({method:'GET',path:'/api/settings'});
     return {exitCode:0,text:name,result:{argv,caller,color:body.settings.find(x=>x.key==='sample-color')?.value}};
   },
   async http(request){
     if(request.path==='/api/samples/write')return actions.api({method:'POST',path:'/api/settings/set',body:request.body});
     return {status:201,body:request}
   },
   async note(input){if(input.when==='command')return {note:'after '+input.name}}
 })`;
  return {
    name,
    files: {
      'plugin.json': Buffer.from(JSON.stringify(manifest)).toString('base64'),
      'main.mjs': Buffer.from(code).toString('base64'),
    },
  };
}

test('one connected machine discovers a new command and setting by replacing only the plugin package', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-install-'));
  t.after(() => removeDir(dir));
  const state = path.join(dir, 'state'),
    events = path.join(dir, 'events'),
    calls = path.join(dir, 'calls');
  fs.mkdirSync(state);
  fs.writeFileSync(events, '');
  const machine = { id: 'm', name: 'machine', enabled: true };
  await adoptedSession(state, { machine, agent: { ref: 'w1:p1' }, topic: 'topic' });
  fs.writeFileSync(
    path.join(state, 'state.json'),
    JSON.stringify({
      machines: [machine],
      apps: [{ id: 'a', name: 'bot', enabled: false, allowedUsers: [] }],
      bindings: [route],
      projects: [routeProject],
      agentConfigs: [routeConfig],
      topics: [
        {
          id: 'topic',
          appId: 'a',
          chatId: route.chatId,
          bindingId: route.id,
          machineId: 'm',
          rootId: 'first',
          title: 'test',
          state: 'open',
          session: 'topic',
          adopted: { kind: 'claude' },
          error: '',
          messageIds: ['first'],
          reactions: [],
          cards: [],
          createdAt: 1,
        },
      ],
    }),
  );
  const port = await freePort();
  const server = await bridgeServer(state, port, { HOME: dir, BRIDGE_URL: '' });
  t.after(() => server.stop());
  const key = fs.readFileSync(path.join(state, 'access-key'), 'utf8').trim();
  const api = async (p: string, body?: object, authorized = true) => {
    const response = await fetch('http://127.0.0.1:' + port + '/api/' + p, {
      method: body ? 'POST' : 'GET',
      headers: authorized ? { authorization: 'Bearer ' + key } : {},
      body: body && JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as any };
  };
  assert.equal((await api('plugins', undefined, false)).status, 401);
  const first = await api('plugins/import', pack());
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.running, true);
  const { config } = (await api('machines/token', { id: 'm' })).body;
  const env = { HOME: dir, BRIDGE_CLIENT_SOCKET: path.join(dir, 'local.sock') };
  const client = bridgeClient(
    configFile(
      dir,
      'client.json',
      JSON.stringify({ ...JSON.parse(config), runtime: scripted({ events, calls, request: true }) }),
    ),
    env,
  );
  t.after(async () => {
    client.kill();
    await client.exited;
  });
  const cli = async (...args: string[]) => {
    let out = '',
      err = '';
    const status = await main(args, { env, out: { write: (s) => (out += s) }, err: { write: (s) => (err += s) } });
    return { status, out, err };
  };
  await until(async () => (await api('state')).body.machines[0].state === 'connected', 'machine is connected');
  assert.match((await cli('--help')).out, /echo-one/);
  const unknown = await cli('no-such-command', '--agent', 'w1:p1');
  assert.equal(unknown.status, 2);
  assert.match(unknown.err, /no-such-command/);
  assert.equal((await cli('echo-one', '--help')).out.trim(), 'echo-one');
  const version = protocol;
  assert.equal((await api('plugins/import', pack(true))).status, 200);
  assert.equal(protocol, version);
  assert.deepEqual((await api('plugins/read?name=sample')).body, pack(true));
  assert.match((await cli('--help')).out, /echo-two/);
  const args = ['--agent', 'w1:p1', '--label=a b', '', '--again', '--again', '--json'];
  const result = await cli('echo-two', ...args);
  assert.equal((await cli('echo-two', '--agent=w1:p1')).status, 0);
  assert.equal(result.status, 0, result.err);
  assert.match(result.err, /after echo-two/);
  assert.partialDeepStrictEqual(JSON.parse(result.out), {
    argv: args,
    color: 'red',
    caller: { session: 'topic', topicId: 'topic', kind: 'topic', privateOutput: false, inDirectChat: false },
  });
  assert.equal((await api('samples/write', { key: 'sample-color', value: 'blue' })).status, 200);
  assert.equal(JSON.parse((await cli('echo-two', ...args)).out).color, 'blue');
  assert.equal((await api('samples', undefined, false)).status, 401);
  assert.deepEqual(await api('samples/items?q=test', { custom: 1 }), {
    status: 201,
    body: { method: 'POST', path: '/api/samples/items?q=test', body: { custom: 1 } },
  });
  assert.equal((await api('settings/set', { key: 'plugin-sample', value: 'off' })).status, 200);
  assert.match((await cli('--help')).out, /echo-two.*已停用/);
  assert.equal((await api('samples')).status, 503);
  assert.equal((await cli('echo-one', ...args)).status, 1);
  assert.equal((await api('plugins/remove', { name: 'sample' })).status, 200);
  assert.equal((await api('samples')).status, 404);
  assert.deepEqual((await api('plugins')).body, { plugins: [] });
});
