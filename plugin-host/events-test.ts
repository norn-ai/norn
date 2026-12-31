import { Platforms } from '../feishu/platform.ts';
import { ReceivedMessages } from '../feishu/received-messages.ts';
import { Commands } from '../capabilities/commands.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { allowed, inbound, askFixture } from '../testing/fixtures.ts';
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
  const msg = { messageId: 'msg', content: '回答', source: 'agent' as const, replyToMessageId: 'first' };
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

async function messageFeed(t: test.TestContext, events = ['message.received']) {
  const f = await askFixture(undefined, true);
  const file = path.join(f.store.dir, 'tasks.db');
  const settings = new Settings(file, { own: [], log() {} });
  const open = () =>
    pluginHost({
      store: f.store,
      topics: f.topics,
      asks: f.asks,
      sessions: f.sessions,
      settings,
      schedules: { inDirectChat: () => false },
      api: async () => ({ status: 200, body: {} }),
      alert: assert.fail,
    });
  let host = open();
  t.after(async () => {
    await host.plugins.stop();
    settings.close();
    f.close();
  });
  host.plugins.start();
  const name = 'feed';
  const manifest = { apiVersion: 1, name, entry: 'index.mjs', events, commands: [name] };
  const code = `export default async()=>{const result=[];return {
   async event(event){result.push(event)},
   async command(){return {exitCode:0,text:'ok',result}}
 }}`;
  await host.plugins.install({
    name,
    files: {
      'plugin.json': Buffer.from(JSON.stringify(manifest)).toString('base64'),
      'index.mjs': Buffer.from(code).toString('base64'),
    },
  });
  const platforms = new Platforms(f.store.feishu, {
    received: new ReceivedMessages(file),
    onMessage: (...args) => f.topics.handle(...args),
    onUnbound: () => {},
    onCardAction: () => ({}),
  });
  platforms.onReceived = host.received;
  return {
    f,
    file,
    name,
    platforms,
    get host() {
      return host;
    },
    async restart() {
      await host.plugins.stop();
      host = open();
      platforms.onReceived = host.received;
      host.plugins.start();
    },
  };
}

test('bound chat receipts include unmentioned messages once per app and omit unbound chats', async (t) => {
  const { f, name, host, platforms } = await messageFeed(t);
  const binding = f.store.data.bindings[0];
  binding.requireMention = true;
  const unmentioned = {
    ...inbound,
    chatId: binding.chatId,
    messageId: 'answer',
    senderId: 'member',
    content: '已核对',
    mentionedBot: false,
  };
  await platforms.receive(allowed, unmentioned);
  await platforms.receive(allowed, unmentioned);
  await platforms.receive(allowed, { ...unmentioned, chatId: 'outside', messageId: 'outside' });
  await platforms.receive({ ...allowed, id: 'a2' }, { ...unmentioned, chatId: 'oc_abroad' });
  await platforms.receive(allowed, {
    ...inbound,
    chatId: binding.chatId,
    rootId: f.t.rootId,
    messageId: 'routed',
    mentionedBot: true,
  });
  await f.settle();
  const response = await host.plugins.command({ name, caller: null, argv: ['--help'] });
  assert.equal(response.exitCode, 0);
  const events = response.result as any[];
  assert.deepEqual(
    events.map((e) => [e.appId, e.messageId, e.topicId]),
    [
      ['a', 'answer', undefined],
      ['a2', 'answer', undefined],
      ['a', 'routed', f.t.id],
    ],
  );
  assert.equal(Object.hasOwn(events[0], 'topicId'), false);
  assert.partialDeepStrictEqual(events[0], {
    content: '已核对',
    sender: { id: 'member', owner: false },
    chatId: binding.chatId,
  });
});

test('a failed receipt transaction leaves the message eligible for redelivery', () => {
  const receipts = new ReceivedMessages(':memory:');
  assert.throws(() =>
    receipts.add('app', 'message', 1, () => {
      throw Error('interrupted');
    }),
  );
  assert.equal(receipts.add('app', 'message', 2), true);
});

test('a committed receipt survives a restart before routing completes', async (t) => {
  const feed = await messageFeed(t);
  const { file, name } = feed;
  const receipts = new ReceivedMessages(file);
  receipts.add(allowed.id, inbound.messageId, 1, (db) => {
    feed.host.received(db, allowed, inbound, 1);
  });
  await feed.restart();
  assert.equal(receipts.add(allowed.id, inbound.messageId, 2), false);
  const response = await feed.host.plugins.command({ name, caller: null, argv: ['--help'] });
  assert.equal(response.exitCode, 0);
  assert.deepEqual(
    (response.result as { messageId: string }[]).map((e) => e.messageId),
    [inbound.messageId],
  );
});

test('a platform echo of an internally recorded message produces a single receipt', async (t) => {
  const { f, platforms, name, host } = await messageFeed(t);
  const messageId = 'posted';
  f.topics.record(f.t, { messageId, content: '转交', source: 'agent' });
  await platforms.receive(allowed, {
    ...inbound,
    messageId,
    chatId: f.t.chatId,
    content: '转交',
    senderType: 'app',
    senderId: allowed.appId,
  });
  const response = await host.plugins.command({ name, caller: null, argv: ['--help'] });
  assert.equal(response.exitCode, 0);
  const events = response.result as any[];
  assert.equal(events.length, 1);
  assert.partialDeepStrictEqual(events[0], { messageId, topicId: f.t.id, source: 'agent' });
});

test('a receipt includes the bot sender resolved while routing', async (t) => {
  const { f, platforms, name, host } = await messageFeed(t);
  t.mock.method(platforms, 'getMessage', async () => ({ sender: { id: 'other' } }));
  await platforms.receive(allowed, {
    ...inbound,
    messageId: 'bot-answer',
    chatId: f.t.chatId,
    senderType: 'bot',
    senderId: '',
  });
  const response = await host.plugins.command({ name, caller: null, argv: ['--help'] });
  assert.equal(response.exitCode, 0);
  assert.deepEqual((response.result as any[])[0].sender, { id: 'other', owner: false, bot: true });
});

test('retention forgets only published receipts older than a week, never pending routing', async (t) => {
  const { host } = await messageFeed(t);
  const journal = host.plugins.journal;
  const event = {
    type: 'message.received' as const,
    appId: 'a',
    chatId: 'c',
    messageId: 'first',
    content: 'answer',
    at: 1,
  };
  const pending = { ...event, messageId: 'pending' };
  const recent = { ...event, messageId: 'recent' };
  assert.equal(journal.receive(journal.db, event), true);
  journal.publish(event);
  assert.equal(journal.receive(journal.db, pending), true);
  const next = Date.now() + 8 * 86400000;
  assert.equal(journal.receive(journal.db, { ...recent, at: next }), true);
  journal.publish({ ...recent, at: next }, undefined, next);
  journal.pruneMessages(next);
  assert.equal(journal.receive(journal.db, event), true);
  assert.equal(journal.receive(journal.db, pending), false);
  assert.equal(journal.receive(journal.db, recent), false);
  assert.ok(journal.pendingMessages().some((row) => row.messageId === 'pending'));
});

test('only messages recorded as topic inputs carry an activity role, once per input', async (t) => {
  const { f, name, host, platforms } = await messageFeed(t, ['message.recorded']);
  for (const [messageId, content] of [
    ['stop', '/stop'],
    ['text', '继续'],
    ['text', '继续'],
  ]) {
    await platforms.receive(allowed, {
      ...inbound,
      chatId: f.t.chatId,
      rootId: f.t.rootId,
      messageId,
      content,
      mentionedBot: true,
    });
    await f.settle();
  }
  const response = await host.plugins.command({ name, caller: null, argv: ['--help'] });
  assert.equal(response.exitCode, 0);
  const events = response.result;
  assert.partialDeepStrictEqual(events, [
    { type: 'message.recorded', topicId: f.t.id, messageId: 'text', role: 'owner' },
  ]);
  assert.equal((events as unknown[]).length, 1);
});
