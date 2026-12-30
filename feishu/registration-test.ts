import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { Store } from '../server/storage.ts';
import { assert, type RegisterApp, registrationFixture } from '../testing/fixtures.ts';
const ready = (o: Parameters<RegisterApp>[0]) =>
  o.onQRCodeReady({ url: 'https://open.feishu.cn/page/launcher?user_code=test', expireIn: 600 });
test('registration stores credentials server-side, uses minimal bot scopes and allows only the creator', async () => {
  const f = registrationFixture(async (o) => {
    assert.equal(o.createOnly, false);
    assert.equal(o.addons!.preset, false);
    assert.equal(o.addons!.scopes!.user, undefined);
    assert.deepEqual(o.addons!.events!.items!.tenant, ['im.message.receive_v1', 'im.chat.updated_v1']);
    assert.deepEqual(o.addons!.scopes!.tenant, [
      'im:message:send_as_bot',
      'im:message.p2p_msg:readonly',
      'im:message.group_at_msg:readonly',
      'application:bot.basic_info:read',
      'im:message.reactions:write_only',
      'application:app_slash_command:read',
      'application:app_slash_command:write',
      'im:message:readonly',
      'im:chat:readonly',
      'im:resource',
      'im:message.group_msg.include_bot:read',
    ]);
    ready(o);
    return {
      client_id: 'cli_test',
      client_secret: 'private-test-secret',
      user_info: { open_id: 'ou_owner', tenant_brand: 'feishu' },
    };
  });
  try {
    f.registrations.start({ name: 'test' })!;
    await f.registrations.current!.done;
    assert.equal(f.registrations.status()!.status, 'completed');
    const a = new Store(f.store.dir).data.apps[0];
    assert.equal(a.appSecret, 'private-test-secret');
    assert.deepEqual(a.allowedUsers, ['ou_owner']);
    assert.equal(a.enabled, false);
    assert.equal(a.domain, 'feishu');
    assert.ok(!JSON.stringify(f.registrations.status()).includes('private-test-secret'));
    assert.equal(f.registrations.status()!.url, undefined);
    assert.equal(fs.statSync(path.join(f.store.dir, 'state.json')).mode & 0o777, 0o600);
  } finally {
    f.close();
  }
});
test('duplicate starts reuse pending flow; cancellation fences a late SDK result and stale cancel', async () => {
  let resolve!: (result: unknown) => void;
  let calls = 0;
  const f = registrationFixture((o) => {
    calls++;
    ready(o);
    return new Promise((r) => (resolve = r));
  });
  try {
    const one = f.registrations.start({ name: 'one' })!,
      two = f.registrations.start({ name: 'two' })!;
    assert.equal(one.id, two.id);
    assert.equal(calls, 1);
    const done = f.registrations.current!.done;
    f.registrations.cancel(one.id);
    resolve({ client_id: 'cli_late', client_secret: 'late' });
    await done;
    assert.equal(f.store.data.apps.length, 0);
    assert.equal(f.registrations.status()!.status, 'cancelled');
    const next = f.registrations.start({ name: 'next' })!;
    assert.notEqual(next.id, one.id);
    assert.throws(() => f.registrations.cancel(one.id));
    f.registrations.cancel(next.id);
    resolve({});
    await f.registrations.current!.done;
  } finally {
    f.close();
  }
});
test('denial, expiry and errors do not expose SDK details or credentials', async () => {
  for (const [error, status] of [
    [{ code: 'access_denied' }, 'denied'],
    [{ code: 'expired_token' }, 'expired'],
    [{ message: 'secret must not leak', response: { device_code: 'private' } }, 'error'],
  ]) {
    const f = registrationFixture(async (o) => {
      ready(o);
      throw error;
    });
    try {
      f.registrations.start({ name: 'test' })!;
      await f.registrations.current!.done;
      assert.equal(f.registrations.status()!.status, status);
      assert.equal(f.registrations.status()!.url, undefined);
      assert.ok(!JSON.stringify(f.registrations.status()).includes('private'));
      assert.equal(f.store.data.apps.length, 0);
    } finally {
      f.close();
    }
  }
});
test('registration rejects unsafe URLs, handles missing owner and honors Lark tenant brand', async () => {
  // The console only opens a creation page of the open platform, so a link to the login pages would leave it waiting for nothing.
  for (const url of ['https://attacker.example/qr', 'https://accounts.feishu.cn/page/launcher?user_code=test']) {
    const bad = registrationFixture(async (o) => {
      o.onQRCodeReady({ url, expireIn: 600 });
      return { client_id: 'cli_bad', client_secret: 'secret' };
    });
    try {
      bad.registrations.start({ name: 'test' })!;
      await bad.registrations.current!.done;
      assert.equal(bad.registrations.status()!.status, 'error');
      assert.equal(bad.registrations.status()!.url, undefined);
      assert.equal(bad.store.data.apps.length, 0);
    } finally {
      bad.close();
    }
  }
  const f = registrationFixture(async (o) => {
    ready(o);
    return { client_id: 'cli_lark', client_secret: 'secret', user_info: { tenant_brand: 'lark' } };
  });
  try {
    f.registrations.start({ name: 'test' })!;
    await f.registrations.current!.done;
    assert.equal(f.store.data.apps[0].domain, 'lark');
    assert.deepEqual(f.store.data.apps[0].allowedUsers, []);
    assert.equal(f.store.data.apps[0].enabled, false);
    assert.equal(f.registrations.status()!.status, 'needs_owner');
  } finally {
    f.close();
  }
});
test('begin timeout ignores late callback and does not publish an expired authorization link', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let options!: Parameters<RegisterApp>[0], resolve!: (result: unknown) => void;
  const f = registrationFixture(
    (o) => {
      options = o;
      return new Promise((r) => (resolve = r));
    },
    { timeoutMs: 10 },
  );
  try {
    f.registrations.start({ name: 'test' })!;
    t.mock.timers.tick(10);
    ready(options);
    resolve({ client_id: 'cli_late', client_secret: 'late' });
    await f.registrations.current!.done;
    assert.equal(f.registrations.status()!.status, 'error');
    assert.equal(f.registrations.status()!.url, undefined);
    assert.equal(f.store.data.apps.length, 0);
  } finally {
    f.close();
  }
});
