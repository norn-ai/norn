import test from 'node:test';
import { assert, fixtureApp, route, topicFixture } from '../testing/fixtures.ts';

test('the chats that take work are those whose binding and whose app are on, each with the ID that Feishu gives the app, whether it is a direct chat and whether a resident agent answers there', () => {
  const f = topicFixture();
  try {
    const app = (id: string, enabled: boolean) => ({ ...fixtureApp('a'), id, appId: 'cli_' + id, enabled });
    f.store.data.apps = [app('a', true), app('off', false)];
    const chat = { ...route, chatId: '' };
    f.store.data.bindings = [
      { ...chat, id: 'group', name: '研发群', chatId: 'oc_group' },
      { ...chat, id: 'direct', name: '私聊', chatId: 'oc_direct', chatType: 'p2p' },
      {
        ...chat,
        id: 'resident',
        name: '管家',
        chatId: 'oc_resident',
        chatType: 'p2p',
        resident: { projectId: 'p', agentConfigId: 'c' },
      },
      { ...chat, id: 'disabled', name: '停用群', chatId: 'oc_disabled', enabled: false },
      { ...chat, id: 'app-off', name: '应用停用的群', chatId: 'oc_app_off', appId: 'off' },
      { ...chat, id: 'app-gone', name: '应用已删的群', chatId: 'oc_app_gone', appId: 'gone' },
    ];
    assert.deepEqual(f.topics.chats.takingWork(), [
      { chatId: 'oc_group', name: '研发群', direct: false, appId: 'cli_a' },
      { chatId: 'oc_direct', name: '私聊', direct: true, appId: 'cli_a' },
      { chatId: 'oc_resident', name: '管家', direct: true, appId: 'cli_a', resident: true },
    ]);
  } finally {
    f.close();
  }
});
