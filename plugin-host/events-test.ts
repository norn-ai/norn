import { Commands } from '../capabilities/commands.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { askFixture } from '../testing/fixtures.ts';
import { topicHolder } from '../tasks/task-refs.ts';
import { Settings } from '../settings/settings.ts';
import { pluginHost } from './host.ts';

test('the first command in a new topic sees its opener, then messages, delivered links and closure in order', async (t) => {
  const f = await askFixture(undefined, true);
  const settings = new Settings(path.join(f.store.dir, 'tasks.db'), { own: [], log() {} });
  const host = pluginHost({
    store: f.store,
    topics: f.topics,
    sessions: f.sessions,
    asks: f.asks,
    settings,
    schedules: { inDirectChat: () => false },
    api: async () => ({ status: 200, body: {} }),
    alert: assert.fail,
  });
  t.after(async () => {
    await host.plugins.stop();
    settings.close();
    f.close();
  });
  await host.plugins.start();
  const name = 'sample';
  const manifest = {
    apiVersion: 1,
    name,
    entry: 'main.mjs',
    commands: [name],
    events: ['topic.opened', 'topic.closed', 'message.received', 'ref.delivered'],
  };
  const code = `export default async ({actions})=>{
   const events=[];
   return {
     async event(e){events.push(e)},
     async note(){return {note:'private annotation'}},
     async command({argv}){return {exitCode:0,text:'ok',result:argv.length?await actions.send(JSON.parse(argv[0])):events}}
   }
 }`;
  await host.plugins.install({
    name,
    files: {
      'plugin.json': Buffer.from(JSON.stringify(manifest)).toString('base64'),
      'main.mjs': Buffer.from(code).toString('base64'),
    },
  });
  const caller = await host.caller({
    session: f.t.session!,
    labels: (await f.sessions.get(f.t.session!)).spec.labels!,
  });
  assert.equal(caller.topicId, f.t.id);
  await host.openedBy.run(caller, () => f.ask());
  const child = await f.asked();
  const read = async (argv: string[] = []) => {
    const response = await host.plugins.command({ name, argv, caller });
    assert.equal(response.exitCode, 0);
    return response.result as any[];
  };
  assert.partialDeepStrictEqual((await read())[0], { type: 'topic.opened', topicId: child.id, caller });
  assert.ok(f.prompts('a2').some((x) => x.includes('private annotation')));
  const msg = { messageId: 'msg', content: '回答', sender: { id: 'member', owner: false }, replyToMessageId: 'first' };
  f.topics.record(child, msg);
  f.topics.record(child, msg);
  const url = 'https://example.org/item';
  const holder = topicHolder(child.id);
  f.store.taskRefs.attach(holder, { key: url, url }, Date.now());
  f.store.taskRefs.delivered(holder, [url], Date.now());
  f.topics.update(child, { state: 'closed' });
  const events = await read();
  assert.deepEqual(
    events.map((e) => e.type),
    ['topic.opened', 'message.received', 'message.received', 'ref.delivered', 'topic.closed'],
  );
  assert.partialDeepStrictEqual(events[2], msg);
  assert.equal(events[3].topicId, child.id);
  f.sessions.unavailable(f.m.id, 'machine_offline', 'offline');
  await read([JSON.stringify({ topicId: f.t.id, id: 'waiting', text: '排队' })]);
  assert.equal((await f.sessions.get(f.t.session!)).queued.length, 1);
  settings.set('plugin-sample', 'off', 'test');
  assert.deepEqual((await f.sessions.get(f.t.session!)).queued, []);
  assert.equal(await host.plugins.note({ when: 'command', caller, name, op: 'show', result: {} }), undefined);
  await assert.rejects(read());
});

test('caller lookup failure skips annotations but preserves built-in commands and refusals', async (t) => {
  const f = await askFixture();
  const settings = new Settings(path.join(f.store.dir, 'tasks.db'), { own: [], log() {} });
  const host = pluginHost({
    store: f.store,
    topics: f.topics,
    asks: f.asks,
    sessions: f.sessions,
    settings,
    schedules: { inDirectChat: () => false },
    api: async () => ({ status: 200, body: {} }),
    alert: assert.fail,
  });
  t.after(async () => {
    await host.plugins.stop();
    settings.close();
    f.close();
  });
  host.plugins.start();
  const commands = new Commands({ sessions: f.sessions });
  host.register(commands);
  const session = f.t.session!;
  const state = await f.sessions.get(session);
  t.mock.method(f.sessions, 'caller', () => ({ session, labels: state.spec.labels! }));
  t.mock.method(host.plugins, 'active', () => true);
  t.mock.method(f.topics, 'turnSender', async () => {
    throw Error('lookup');
  });
  const notes = t.mock.method(host.plugins, 'note', async () => 'extra');
  let called = 0;
  for (const name of ['tasks', 'messages']) {
    commands.register(name, 'use', { needs: 'session', words: 'norn', run: () => ++called });
    assert.equal(await commands.run(f.m, name, 'use', {}, { process: 'a1' }), called);
  }
  commands.register('tasks', 'deny', {
    needs: 'session',
    words: 'norn',
    run: () => {
      throw Error('denied');
    },
  });
  await assert.rejects(commands.run(f.m, 'tasks', 'deny', {}, { process: 'a1' }), /denied/);
  await assert.rejects(commands.run(f.m, 'plugins', 'run', { name: 'sample', argv: [] }, { process: 'a1' }));
  assert.equal(called, 2);
  assert.equal(notes.mock.callCount(), 0);
  assert.ok(f.store.data.logs.some((l) => l.kind === '插件' && l.level === 'error'));
});
