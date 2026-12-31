import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { allowed, bridgeServer, freePort, removeDir, route } from '../testing/fixtures.ts';

test('scripts can poll disabled chats, cached places and paged topic activity without fetching state', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'activity-'));
  const port = await freePort();
  const topics = ['one', 'two'].map((id, i) => ({
    id,
    bindingId: route.id,
    appId: route.appId,
    chatId: route.chatId,
    title: id,
    rootId: 'om_' + id,
    state: 'closed',
    messageIds: [],
    reactions: [],
    cards: [],
    createdAt: i + 1,
    endedAt: Date.now(),
    swept: true,
  }));
  writeFileSync(
    join(dir, 'state.json'),
    JSON.stringify({ topics, apps: [{ ...allowed, enabled: false }], bindings: [{ ...route, enabled: false }] }),
  );
  const server = await bridgeServer(dir, port, { HOME: dir });
  t.after(async () => {
    await server.stop();
    removeDir(dir);
  });
  const key = readFileSync(join(dir, 'access-key'), 'utf8').trim();
  const read = async (path: string, status = 200) => {
    const r = await fetch('http://127.0.0.1:' + port + '/api/' + path, { headers: { authorization: 'Bearer ' + key } });
    assert.equal(r.status, status);
    return (await r.json()) as any;
  };
  assert.deepEqual((await read('bindings')).bindings, [
    { id: 'b', name: route.name, appId: 'a', chatType: 'group', chatId: 'oc_1', enabled: false, resident: false },
  ]);
  const places = await read('topics/places?topicId=two&topicId=missing&topicId=one');
  assert.deepEqual(
    places.topics.map((p: any) => [p.topicId, p.createdAt, p.bindingId, p.state]),
    [
      ['two', 2, 'b', 'closed'],
      ['one', 1, 'b', 'closed'],
    ],
  );
  const page = await read('topics/activity?since=0&limit=1');
  assert.equal(page.nextOffset, 1);
  assert.equal(page.topics[0].topicId, 'two');
  assert.deepEqual(page.topics[0].messages, []);
  assert.deepEqual((await read('topics/activity?since=1&offset=1')).topics, []);
  await read('topics/activity?since=x', 400);
  await read('topics/places', 400);
});
