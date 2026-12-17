import test from 'node:test';
import type { TestContext } from 'node:test';
import { createLarkChannel } from '@larksuite/channel';
import type { App, Binding } from '../store/state.ts';
import { assert, platformFixture } from '../testing/fixtures.ts';
import { fakeFeishu, fakeTenantToken, messageEvent } from '../testing/fake-feishu.ts';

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
const ownerMessage = (messageId: string) => messageEvent(messageId, { chatId: dm.chatId, ownerId: 'ou_owner' });

// Waits for condition while the network goes on. The tests mock the timers, so this cannot wait with setTimeout.
async function until(condition: () => boolean) {
  while (!condition()) await new Promise((resolve) => setImmediate(resolve));
}

// Bridge's platforms with the app and its direct chat, whose channel reaches a fake Feishu that refuses the calls of refused.
async function withFeishu(options: Parameters<typeof fakeFeishu>[0] = {}) {
  const feishu = await fakeFeishu(options);
  const f = platformFixture({ channelFactory: (o) => createLarkChannel({ ...o, domain: feishu.url }) });
  f.store.data.apps.push(app);
  f.store.data.bindings.push(dm);
  return {
    feishu,
    platforms: f.platforms,
    store: f.store,
    // The ids of the messages that reached the topics, in order.
    delivered: () => f.messages.map(([, , msg]) => msg.messageId),
    errors: () => f.store.data.logs.filter((l) => l.level === 'error'),
    async close() {
      await f.platforms.stop(app.id);
      await feishu.close();
      f.close();
    },
  };
}

test('a long connection whose peer stops answering is given up within 15 seconds of the ping that goes unanswered, and the messages that follow come over a new connection; the log shows that it was dropped', async (t) => {
  // The timers are mocked from before the channel exists, so that every timer of the libraries is.
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const s = await withFeishu();
  try {
    await s.platforms.start(app);
    const first = await s.feishu.connection(0);
    await first.pinged();
    await first.push(ownerMessage('om_before'));
    await until(() => s.delivered().length === 1);
    assert.deepEqual(s.errors(), []);
    first.silence();
    // The client pings again after the interval that Feishu gave it, and nobody answers.
    t.mock.timers.tick(120_000);
    t.mock.timers.tick(15_000);
    await until(() => s.platforms.status(app).connection === 'reconnecting');
    // It connects again after a random wait of at most the ReconnectNonce that Feishu gave it.
    t.mock.timers.tick(30_000);
    const second = await s.feishu.connection(1);
    await second.pinged();
    await second.push(ownerMessage('om_after'));
    await until(() => s.delivered().length === 2);
    assert.deepEqual(s.delivered(), ['om_before', 'om_after']);
    assert.equal(s.platforms.status(app).connection, 'connected');
    assert.notDeepEqual(s.errors(), []);
  } finally {
    await s.close();
  }
});

for (const refused of ['/open-apis/auth/v3/tenant_access_token/internal', '/open-apis/bot/v3/info'])
  test(`a call that Feishu refuses while connecting (${refused}) leaves an error in the log, which holds neither the app secret nor the token`, async () => {
    const s = await withFeishu({ refused: [refused] });
    try {
      await assert.rejects(s.platforms.start(app));
      assert.notDeepEqual(s.errors(), []);
      const logged = JSON.stringify(s.store.data.logs);
      assert.equal(logged.includes(app.appSecret), false);
      assert.equal(logged.includes(fakeTenantToken), false);
    } finally {
      await s.close();
    }
  });
