import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { createLarkChannel } from '@larksuite/channel';
import { Store } from '../server/storage.ts';
import type { App, Binding } from './contracts.ts';
import { Platforms } from './platform.ts';
import { ReceivedMessages } from './received-messages.ts';
import { assert, removeDir } from '../testing/fixtures.ts';
import { fakeFeishu, fakeTenantToken, messageEvent } from '../testing/fake-feishu.ts';
import type { FakeFeishu } from '../testing/fake-feishu.ts';

// The long connection of an app, between a real channel of @larksuite/channel with the options that Bridge gives it and a fake Feishu
// (see testing/fake-feishu.ts). Only the address of the platform is changed, so that the channel reaches the fake instead of Feishu.
const app = {
  id: 'a',
  name: 'bot',
  appId: 'cli_0123456789abcdef',
  appSecret: 'app-secret-value-1234',
  domain: 'feishu',
  allowedUsers: ['ou_owner'],
  enabled: true,
  verifiedAt: null,
} as App;
const dm: Binding = {
  id: 'b',
  name: '私聊',
  appId: 'a',
  chatId: 'oc_dm',
  chatType: 'p2p',
  requireMention: false,
  enabled: true,
};
const ownerMessage = (messageId: string, createdAt?: number) =>
  messageEvent(messageId, { chatId: dm.chatId, ownerId: 'ou_owner', createdAt });

// Waits for condition while the network goes on. The tests mock the timers, so this cannot wait with setTimeout.
async function until(condition: () => boolean) {
  while (!condition()) await new Promise((resolve) => setImmediate(resolve));
}

// Bridge's platforms on state directory dir, with the app and its direct chat, whose channel reaches the fake Feishu feishu. Another
// Bridge on the same directory is Bridge after a restart.
function bridge(feishu: FakeFeishu, dir: string) {
  const store = new Store(dir);
  if (!store.data.apps.length) {
    store.data.apps.push(structuredClone(app));
    store.data.bindings.push(structuredClone(dm));
    store.save();
  }
  const messages: string[] = [];
  const platforms = new Platforms(store.feishu, {
    onMessage: (_a, _b, msg) => messages.push(msg.messageId),
    onUnbound: () => {},
    onCardAction: () => ({}),
    received: new ReceivedMessages(path.join(dir, 'tasks.db')),
    channelFactory: (o) => createLarkChannel({ ...o, domain: feishu.url }),
  });
  const a = store.data.apps[0];
  return {
    platforms,
    store,
    start: () => platforms.start(a),
    stop: () => platforms.stop(a.id),
    connection: () => platforms.status(a).connection,
    // The ids of the messages that reached the topics, in order.
    delivered: () => messages,
    errors: () => store.data.logs.filter((l) => l.level === 'error'),
  };
}

// A fake Feishu that refuses the calls of refused, and a Bridge on a new state directory that it reaches.
async function withFeishu(options: Parameters<typeof fakeFeishu>[0] = {}) {
  const feishu = await fakeFeishu(options);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-long-connection-'));
  const bridges = [bridge(feishu, dir)];
  return {
    feishu,
    ...bridges[0],
    // Stops the Bridge and starts another one on the same state directory.
    async restart() {
      await bridges.at(-1)!.stop();
      bridges.push(bridge(feishu, dir));
      await bridges.at(-1)!.start();
      return bridges.at(-1)!;
    },
    async close() {
      for (const b of bridges) await b.stop();
      await feishu.close();
      removeDir(dir);
    },
  };
}

// Pushes over connection c the event of message messageId, and then the event of message barrier, and resolves once the barrier has
// reached the topics: the messages of a chat are handled in order, so whatever became of messageId is settled by then.
async function pushThenBarrier(
  s: { delivered: () => string[] },
  c: Awaited<ReturnType<FakeFeishu['connection']>>,
  messageId: string,
  barrier: string,
) {
  await c.push(ownerMessage(messageId));
  await c.push(ownerMessage(barrier));
  await until(() => s.delivered().includes(barrier));
}

test('a long connection whose peer stops answering is given up within 15 seconds of the ping that goes unanswered, and the messages that follow come over a new connection; the log shows that it was dropped', async (t) => {
  // The timers are mocked from before the channel exists, so that every timer of the libraries is.
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const s = await withFeishu();
  try {
    await s.start();
    const first = await s.feishu.connection(0);
    await first.pinged();
    await first.push(ownerMessage('om_before'));
    await until(() => s.delivered().length === 1);
    assert.deepEqual(s.errors(), []);
    first.silence();
    // The client pings again after the interval that Feishu gave it, and nobody answers.
    t.mock.timers.tick(120_000);
    t.mock.timers.tick(15_000);
    await until(() => s.connection() === 'reconnecting');
    // It connects again after a random wait of at most the ReconnectNonce that Feishu gave it.
    t.mock.timers.tick(30_000);
    const second = await s.feishu.connection(1);
    await second.pinged();
    await second.push(ownerMessage('om_after'));
    await until(() => s.delivered().length === 2);
    assert.deepEqual(s.delivered(), ['om_before', 'om_after']);
    assert.equal(s.connection(), 'connected');
    assert.notDeepEqual(s.errors(), []);
  } finally {
    await s.close();
  }
});

for (const refused of ['/open-apis/auth/v3/tenant_access_token/internal', '/open-apis/bot/v3/info'])
  test(`a call that Feishu refuses while connecting (${refused}) leaves an error in the log, which holds neither the app secret nor the token`, async () => {
    const s = await withFeishu({ refused: [refused] });
    try {
      await assert.rejects(s.start());
      assert.notDeepEqual(s.errors(), []);
      const logged = JSON.stringify(s.store.data.logs);
      assert.equal(logged.includes(app.appSecret), false);
      assert.equal(logged.includes(fakeTenantToken), false);
    } finally {
      await s.close();
    }
  });

test('an enabled app whose first connect Feishu refuses connects by itself 5 seconds later once Feishu answers again, and takes messages', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const refused = ['/open-apis/bot/v3/info'];
  const s = await withFeishu({ refused });
  try {
    await assert.rejects(s.start(), /飞书连接失败/);
    assert.equal(s.connection(), 'error');
    refused.length = 0;
    t.mock.timers.tick(5000);
    const c = await s.feishu.connection(0);
    await c.pinged();
    await until(() => s.connection() === 'connected');
    await c.push(ownerMessage('om_after_retry'));
    await until(() => s.delivered().length === 1);
    assert.deepEqual(s.delivered(), ['om_after_retry']);
  } finally {
    await s.close();
  }
});

test('a message that Feishu pushes again is handled once: over the same connection, over a new connection after a reconnect, and after Bridge restarts', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const s = await withFeishu();
  try {
    await s.start();
    const first = await s.feishu.connection(0);
    await first.pinged();
    await first.push(ownerMessage('om_1'));
    await until(() => s.delivered().length === 1);
    await pushThenBarrier(s, first, 'om_1', 'om_2');
    // Feishu closes the connection; the client connects again after a random wait of at most ReconnectNonce.
    first.socket.close();
    await until(() => s.connection() === 'reconnecting');
    t.mock.timers.tick(30_000);
    const second = await s.feishu.connection(1);
    await second.pinged();
    await pushThenBarrier(s, second, 'om_1', 'om_3');
    assert.deepEqual(s.delivered(), ['om_1', 'om_2', 'om_3']);
    const restarted = await s.restart();
    const third = await s.feishu.connection(2);
    await third.pinged();
    await pushThenBarrier(restarted, third, 'om_1', 'om_4');
    assert.deepEqual(restarted.delivered(), ['om_4']);
  } finally {
    await s.close();
  }
});

test('a message that Bridge never received is taken when Feishu pushes it again hours later, as its last retry comes about 7 hours after the message', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const s = await withFeishu();
  try {
    await s.start();
    const c = await s.feishu.connection(0);
    await c.pinged();
    // Feishu retries after 15 seconds, 5 minutes, 1 hour and 6 hours, one after the other.
    const lastRetry = (15 + 5 * 60 + 60 * 60 + 6 * 60 * 60) * 1000;
    await c.push(ownerMessage('om_late', Date.now() - lastRetry - 60_000));
    await c.push(ownerMessage('om_now'));
    await until(() => s.delivered().includes('om_now'));
    assert.deepEqual(s.delivered(), ['om_late', 'om_now']);
  } finally {
    await s.close();
  }
});
