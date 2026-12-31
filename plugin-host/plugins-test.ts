import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { Settings } from '../settings/settings.ts';
import { Store } from '../server/storage.ts';
import { Plugins } from './plugins.ts';
import { until, removeDir } from '../testing/fixtures.ts';
import type { PluginManifest, PluginActions } from './api.ts';

function pack(name: string, code: string, fields: Partial<PluginManifest> = {}) {
  const manifest: PluginManifest = {
    apiVersion: 1,
    name,
    entry: 'index.mjs',
    commands: [name],
    events: ['topic.opened'],
    ...fields,
  };
  return {
    name,
    files: {
      'plugin.json': Buffer.from(JSON.stringify(manifest)).toString('base64'),
      'index.mjs': Buffer.from(code).toString('base64'),
    },
  };
}
const echo = `export default async () => {
  const seen=[];
  return {
    async event(e){seen.push(e)},
    async command({argv}){return {exitCode:0,text:'ok', result:{seen,argv}}},
    async note(){return {note:'extra'}},
    async http(request){return {status:201,body:request}}
  }
}`;
function fixture(t: TestContext, options: Partial<ConstructorParameters<typeof Plugins>[0]> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugins-'));
  const settings = new Settings(path.join(dir, 'tasks.db'), { own: [], log() {} });
  const alerts: string[] = [];
  const api: PluginActions['api'] = async () => ({ status: 200, body: {} });
  let host: Plugins;
  let store: Store;
  function open() {
    store = new Store(dir);
    host = new Plugins({
      store,
      settings,
      actions: () => ({
        api,
        send: async () => {
          throw Error();
        },
        withdraw: async () => [],
      }),
      disable: async () => {},
      alert: (message) => alerts.push(message),
      eventMs: 400,
      retryWait: async () => {},
      ...options,
    });
    return host.start();
  }
  t.after(async () => {
    await host.stop();
    settings.close();
    removeDir(dir);
  });
  return {
    open,
    get host() {
      return host;
    },
    get store() {
      return store;
    },
    settings,
    alerts,
    dir,
    publish(topicId: string) {
      store.stage({ type: 'topic.opened', topicId, at: 1 });
      store.save();
    },
    async read(name = 'echo', argv = ['--help']) {
      const reply = await host.command({ name, argv, caller: null });
      if (reply.exitCode) throw Error(reply.text);
      return reply.result as any;
    },
  };
}
// Exit the host without running stop hooks or closing SQLite. The plugin's effect and the recovered
// command result are the only evidence of what made it through the interruption.
function interrupted(dir: string, before: 'transfer' | 'finish') {
  const program = `
    import {Settings} from './settings/settings.ts';
    import {Store} from './server/storage.ts';
    import {Plugins} from './plugin-host/plugins.ts';
    import {join} from 'node:path';
    const store=new Store(process.argv[1]);
    const settings=new Settings(join(store.dir,'tasks.db'),{own:[],log(){}});
    const host=new Plugins({store,settings,actions:()=>({}),disable:async()=>{},alert(){}});
    await host.start();
    host.journal[process.argv[2]]=()=>process.exit(42);
    store.stage({type:'topic.opened',topicId:'child',at:1});
    store.save();
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', program, dir, before], {
    cwd: new URL('../', import.meta.url),
    timeout: 15000,
    encoding: 'utf8',
  });
  assert.equal(result.status, 42, result.stderr);
}

test('restart after the state rename recovers the outstanding event exactly once in the journal', async (t) => {
  const f = fixture(t);
  await f.open();
  await f.host.install(pack('echo', echo));
  await f.host.stop();
  interrupted(f.dir, 'transfer');
  await f.open();
  assert.deepEqual(
    (await f.read()).seen.map((e: any) => e.topicId),
    ['child'],
  );
  await f.host.stop();
  await f.open();
  assert.deepEqual((await f.read()).seen, []);
});
test('restart after handling but before acknowledgement replays the same cursor', async (t) => {
  const f = fixture(t);
  await f.open();
  const file = path.join(f.dir, 'seen');
  const handler = echo.replace(
    'seen.push(e)',
    `seen.push(e);fs.appendFileSync(${JSON.stringify(file)},JSON.stringify(e)+'\\n')`,
  );
  await f.host.install(pack('echo', `import fs from 'node:fs';${handler}`));
  await f.host.stop();
  interrupted(f.dir, 'finish');
  const first = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(first.topicId, 'child');
  await f.open();
  assert.deepEqual((await f.read()).seen, [first]);
  const attempts = fs
    .readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.deepEqual(attempts, [first, first]);
});
test('first command sees topic.opened and repeated flags in original order', async (t) => {
  const f = fixture(t);
  await f.open();
  await f.host.install(pack('echo', echo));
  f.publish('child');
  const flags = ['--x', '', '--x', 'one two'];
  const { seen, argv } = await f.read('echo', flags);
  assert.equal(seen[0].topicId, 'child');
  assert.deepEqual(argv, flags);
});
for (const [name, fail] of [
  ['crash', 'process.exit(1)'],
  ['loop', 'for (;;) {}'],
  ['throw', "throw Error('bad')"],
]) {
  test(name + ' in an event leaves other plugins responsive and skips only after five failures', async (t) => {
    const f = fixture(t);
    await f.open();
    const file = JSON.stringify(path.join(f.dir, 'attempts'));
    await f.host.install(
      pack(
        'bad',
        `import fs from 'node:fs';
${echo.replace('seen.push(e)', `if(e.topicId==='bad'){fs.appendFileSync(${file},'x');${fail}} else seen.push(e)`)}`,
      ),
    );
    await f.host.install(pack('echo', echo));
    f.publish('bad');
    f.publish('good');
    assert.equal((await f.read()).seen.length, 2);
    await until(() => f.host.list().some((p) => p.lastSkipped), 'event skipped', 15000);
    assert.ok(f.alerts.length);
    assert.equal(fs.readFileSync(JSON.parse(file), 'utf8'), 'xxxxx');
    await until(() => f.host.list().find((p) => p.manifest.name === 'bad')?.running, 'restart');
    assert.equal((await f.read('bad')).seen.at(-1).topicId, 'good');
  });
}
test('a broken upgrade serves waiting commands after rollback', async (t) => {
  const f = fixture(t);
  await f.open();
  const original = pack('echo', echo, { http: [{ prefix: 'example', auth: 'bearer' }] });
  await f.host.install(original);
  const changed = f.host.install(pack('echo', "throw Error('startup')"));
  const waiting = Promise.allSettled([f.read()]);
  await assert.rejects(changed);
  assert.equal((await waiting)[0].status, 'fulfilled');
  assert.deepEqual(f.host.read('echo'), original);
  assert.equal((await f.host.http({ method: 'GET', path: '/api/example/test?q=1' })).status, 201);
  assert.deepEqual((await f.read()).argv, ['--help']);
  assert.ok(f.alerts.length);
});
test('disabling removes notes, commands and HTTP service without deleting the package', async (t) => {
  const f = fixture(t);
  await f.open();
  const original = pack('echo', echo, { http: [{ prefix: 'example', auth: 'bearer' }] });
  await f.host.install(original);
  const note = { when: 'turn' as const, topicId: 'a', session: 'a', text: 'hello', openedByOwner: true };
  assert.equal(await f.host.note(note), 'extra');
  f.settings.set('plugin-echo', 'off', 'test');
  assert.equal(await f.host.note(note), undefined);
  await assert.rejects(f.read());
  assert.equal((await f.host.http({ method: 'GET', path: '/api/example' })).status, 503);
  assert.deepEqual(f.host.read('echo'), original);
});

test('an entry can read the local API before registering its handlers', async (t) => {
  const f = fixture(t);
  await f.open();
  const code = echo.replace(
    'async () => {',
    `async ({actions})=>{
    const response=await actions.api({method:'GET',path:'/api/settings'});
    if(response.status!==200)throw Error('no settings');`,
  );
  assert.equal((await f.host.install(pack('echo', code))).running, true);
});

test('an upgrade while disabled stays stopped and falls back on first activation', async (t) => {
  const f = fixture(t);
  await f.open();
  const first = pack('echo', echo);
  await f.host.install(first);
  f.settings.set('plugin-echo', 'off', 'test');
  const changed = await f.host.install(pack('echo', "throw Error('broken')"));
  assert.equal(changed.running, false);
  f.settings.set('plugin-echo', 'on', 'test');
  await until(() => f.alerts.length > 0, 'upgrade reported');
  assert.deepEqual(f.host.read('echo'), first);
  assert.deepEqual((await f.read()).seen, []);
});

test('unsupported interfaces and conflicting names cannot displace a working package', async (t) => {
  const f = fixture(t);
  await f.open();
  const first = pack('echo', echo, { http: [{ prefix: 'items', auth: 'authorized' }] });
  await f.host.install(first);
  for (const other of [
    pack('echo', echo, { apiVersion: 2 as 1 }),
    pack('other', echo, { commands: ['task'] }),
    pack('other', echo, { commands: ['echo'] }),
    pack('other', echo, { http: [{ prefix: 'items/new', auth: 'bearer' }] }),
    pack('other', echo, { http: [{ prefix: 'topics', auth: 'authorized' }] }),
  ])
    await assert.rejects(f.host.install(other));
  assert.deepEqual(f.host.read('echo'), first);
  assert.deepEqual((await f.read()).seen, []);
});

test('every top-level API route of the server is reserved against plugin registration', async (t) => {
  const f = fixture(t);
  await f.open();
  const source = fs.readFileSync(new URL('../server/server.ts', import.meta.url), 'utf8');
  const prefixes = new Set([...source.matchAll(/['"`]\/api\/([a-z0-9-]+)/g)].map((match) => match[1]));
  assert.ok(prefixes.has('plugins') && prefixes.has('topics'));
  for (const prefix of prefixes) {
    await assert.rejects(f.host.install(pack('sample', echo, { http: [{ prefix, auth: 'bearer' }] })), prefix);
  }
});

test('invalid stored packages are reported individually and leave other registrations usable', async (t) => {
  const f = fixture(t);
  await f.open();
  const save = f.host.journal.db.prepare('insert into plugin_packages(name,current) values(?,?)');
  save.run('broken', '{');
  save.run('reserved', JSON.stringify(pack('reserved', echo, { commands: ['task'] })));
  save.run('conflict', JSON.stringify(pack('conflict', echo)));
  f.settings.define({
    source: 'other',
    settings: [
      {
        key: 'plugin-conflict',
        name: '其他',
        about: '其他',
        values: [
          { value: 'on', label: '开' },
          { value: 'off', label: '关' },
        ],
        default: 'on',
      },
    ],
  });
  await f.host.install(pack('echo', echo));
  await f.host.stop();
  await f.open();
  assert.deepEqual((await f.read()).seen, []);
  for (const name of ['broken', 'reserved', 'conflict']) {
    const invalid = f.host.list().find((item) => item.manifest.name === name);
    assert.ok(invalid?.lastError && !invalid.running);
    assert.ok(f.alerts.some((text) => text.includes(name)));
    await f.host.remove(name);
  }
  assert.equal(f.host.list().length, 1);
});

function gated(dir: string) {
  const gate = path.join(dir, 'gate');
  const code = `import fs from 'node:fs';
 const file=${JSON.stringify(gate)};
 if(fs.existsSync(file)){
   await new Promise(resolve=>{
     const watcher=fs.watch(file,()=>{watcher.close();resolve()});
     fs.writeFileSync(file+'.started','');
   });
 }
 ${echo}`;
  return {
    pkg: pack('echo', code, { http: [{ prefix: 'example', auth: 'bearer' }] }),
    hold: () => fs.writeFileSync(gate, 'hold'),
    entered: () => until(() => fs.existsSync(gate + '.started'), 'entry waiting'),
    release: () => fs.writeFileSync(gate, 'go'),
  };
}

test('registration returns before a blocked entry and calls wait for startup', async (t) => {
  const f = fixture(t),
    gate = gated(f.dir);
  await f.open();
  await f.host.install(gate.pkg);
  await f.host.stop();
  gate.hold();
  let registered = false;
  const starting = Promise.resolve(f.open()).then(() => {
    registered = true;
  });
  await gate.entered();
  const ready = registered;
  const requests = Promise.allSettled([f.read(), f.host.http({ method: 'GET', path: '/api/example' })]);
  f.publish('child');
  gate.release();
  await starting;
  const [cmd, http] = await requests;
  assert.ok(ready);
  assert.equal(cmd.status, 'fulfilled');
  assert.equal(http.status, 'fulfilled');
  assert.equal(http.value.status, 201);
  assert.equal((await f.read()).seen[0].topicId, 'child');
});

test('new and existing routes wait for a replacement within the original deadline', async (t) => {
  const f = fixture(t),
    gate = gated(f.dir);
  await f.open();
  await f.host.install(pack('echo', echo));
  gate.hold();
  const changed = f.host.install(gate.pkg);
  await gate.entered();
  const calls = Promise.allSettled([f.read(), f.host.http({ method: 'GET', path: '/api/example' })]);
  gate.release();
  await changed;
  const [command, http] = await calls;
  assert.equal(command.status, 'fulfilled');
  assert.equal(http.status, 'fulfilled');
  assert.equal(http.value.status, 201);
});

test('a confirmed version never rolls back on a later startup failure', async (t) => {
  const f = fixture(t);
  await f.open();
  await f.host.install(pack('echo', echo));
  const file = path.join(f.dir, 'broken');
  const next = pack(
    'echo',
    `import fs from 'node:fs';if(fs.existsSync(${JSON.stringify(file)}))throw Error('temporary');${echo}`,
  );
  await f.host.install(next);
  await f.host.stop();
  fs.writeFileSync(file, '');
  await f.open();
  await until(() => f.alerts.length > 0, 'startup failure');
  assert.deepEqual(f.host.read('echo'), next);
  await assert.rejects(f.read());
  fs.unlinkSync(file);
  await until(() => f.host.list()[0].running, 'retry');
  assert.deepEqual((await f.read()).seen, []);
});

test('failed deliveries wait one, two, five and ten seconds before skipping', async (t) => {
  const delays: number[] = [];
  const f = fixture(t, {
    retryWait: async (ms) => {
      delays.push(ms);
    },
  });
  await f.open();
  await f.host.install(
    pack('echo', echo.replace('seen.push(e)', "if(e.topicId==='bad')throw Error('temporary');seen.push(e)")),
  );
  f.publish('bad');
  f.publish('next');
  assert.equal((await f.read()).seen[0].topicId, 'next');
  assert.deepEqual(delays, [1000, 2000, 5000, 10000]);
  assert.equal(f.alerts.length, 1);
});
for (const operation of ['disable', 'replace', 'stop']) {
  test(operation + ' interrupts a pending event retry', async (t) => {
    let waiting = false,
      aborted = false;
    const f = fixture(t, {
      retryWait: (_, signal) =>
        new Promise<void>((resolve) => {
          waiting = true;
          signal.addEventListener(
            'abort',
            () => {
              aborted = true;
              resolve();
            },
            { once: true },
          );
        }),
    });
    await f.open();
    await f.host.install(pack('echo', echo.replace('seen.push(e)', "throw Error('temporary')")));
    f.publish('pending');
    await until(() => waiting || !!f.alerts.length, 'first failure');
    assert.ok(waiting);
    if (operation === 'replace') await f.host.install(pack('echo', echo));
    if (operation === 'disable') f.settings.set('plugin-echo', 'off', 'test');
    if (operation === 'stop') {
      await f.host.stop();
      await f.open();
    }
    await until(() => aborted, 'cancelled retry');
    if (operation === 'replace') assert.equal((await f.read()).seen[0].topicId, 'pending');
    assert.equal(f.alerts.length, 0);
  });
}
for (const method of ['note', 'command', 'http'] as const) {
  test('a late ' + method + ' result does not restart a responsive process', async (t) => {
    const f = fixture(t, { requestMs: 100 });
    await f.open();
    const code = `export default async()=>{
    const hang=()=>new Promise(()=>{});
    return {
      async command({argv}){if(argv.includes('block'))return hang();return {exitCode:0,text:'ok',result:process.pid}},
      note:hang, http:hang
    };
  }`;
    await f.host.install(pack('echo', code, { events: [], http: [{ prefix: 'items', auth: 'bearer' }] }));
    const pid = await f.read();
    if (method === 'command') await assert.rejects(f.read('echo', ['block']), { timedOut: true });
    if (method === 'http') assert.equal((await f.host.http({ path: '/api/items', method: 'GET' })).status, 504);
    if (method === 'note')
      assert.equal(
        await f.host.note({ when: 'turn', session: 's', topicId: 't', text: 'hi', openedByOwner: true }),
        undefined,
      );
    assert.equal(await f.read(), pid);
  });
}

test('an unresponsive idle process is detected without an event', async (t) => {
  const f = fixture(t, { heartbeatMs: 80 });
  await f.open();
  const code = `import fs from 'node:fs';
 export default async ({dataDir})=>{
   const file=dataDir+'/ran';
   if(!fs.existsSync(file)){
     fs.writeFileSync(file,'');
     setImmediate(()=>{for(;;){}});
   }
   return {async command(){return {exitCode:0,text:'ok',result:'alive'}}};
 }`;
  await f.host.install(pack('echo', code, { events: [] }));
  await until(() => f.alerts.length && f.host.list()[0].running, 'replacement after missed heartbeat', 3000);
  assert.equal(await f.read(), 'alive');
});

test('one owner alert covers an exit streak and stable service resets it', async (t) => {
  let now = 0;
  const f = fixture(t, { now: () => now });
  await f.open();
  await f.host.install(
    pack('echo', echo.replace('return {exitCode:0', "if(argv.includes('exit'))process.exit(0);return {exitCode:0")),
  );
  for (const count of [1, 1, 2]) {
    if (count === 2) now += 120000;
    await assert.rejects(f.read('echo', ['exit']));
    await until(() => f.host.list()[0].running, 'restarted');
    assert.equal(f.alerts.length, count);
    assert.ok(f.host.list()[0].lastError);
  }
});

test('stdout and stderr reach the control-plane log with the package name', async (t) => {
  const f = fixture(t);
  await f.open();
  await f.host.install(pack('echo', "console.log('out-mark');console.error('err-mark');" + echo));
  for (const marker of ['out-mark', 'err-mark']) {
    await until(
      () => f.store.data.logs.some((l) => l.message.includes(marker) && l.message.includes('echo')),
      'named output',
      1500,
    );
  }
});

test('a locked writer cannot stall state saves or let a command overtake committed events', async (t) => {
  const f = fixture(t);
  await f.open();
  await f.host.install(pack('echo', echo));
  const writer = new DatabaseSync(path.join(f.dir, 'tasks.db'));
  try {
    writer.exec('begin immediate');
    const start = performance.now();
    f.publish('first');
    f.publish('second');
    assert.ok(performance.now() - start < 800);
  } finally {
    writer.close();
  }
  f.store.stage({ type: 'topic.opened', topicId: 'unsaved', at: 2 });
  assert.deepEqual(
    (await f.read()).seen.map((e: any) => e.topicId),
    ['first', 'second'],
  );
  f.store.save();
  assert.deepEqual(
    (await f.read()).seen.map((e: any) => e.topicId),
    ['first', 'second', 'unsaved'],
  );
});

test('a large JSON response keeps nested strings and Unicode intact across both IPC directions', async (t) => {
  const f = fixture(t);
  await f.open();
  await f.host.install(pack('echo', echo, { http: [{ prefix: 'example', auth: 'bearer' }] }));
  const request = {
    method: 'POST',
    path: '/api/example',
    body: { items: Array.from({ length: 500 }, (_, id) => ({ id, text: '示例\n"引用" 📝'.repeat(25) })) },
  };
  assert.deepEqual(await f.host.http(request), { status: 201, body: request });
});
