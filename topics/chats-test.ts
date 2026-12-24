import test from 'node:test';
import { assert, fixtureApp, route, topicFixture } from '../testing/fixtures.ts';

test('the chats that take work are those whose binding and whose app are on, each with the name and the Feishu ID of its app, whether it is a direct chat and whether a resident agent answers there', () => {
  const f = topicFixture();
  try {
    const app = (id: string, name: string, enabled = true) => ({
      ...fixtureApp('a'),
      id,
      name,
      appId: 'cli_' + id,
      enabled,
    });
    f.store.data.apps = [app('a', '开发助手'), app('b', '值班助手'), app('off', '停用的助手', false)];
    const chat = { ...route, chatId: '' };
    f.store.data.bindings = [
      { ...chat, id: 'group', name: '研发群', chatId: 'oc_group' },
      // Both the group and the name of the direct chats are those of two apps, which only the bot tells apart.
      { ...chat, id: 'group-b', name: '研发群', chatId: 'oc_group', appId: 'b' },
      { ...chat, id: 'direct', name: '私聊', chatId: 'oc_direct', chatType: 'p2p' },
      { ...chat, id: 'direct-b', name: '私聊', chatId: 'oc_direct_b', chatType: 'p2p', appId: 'b' },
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
      { chatId: 'oc_group', name: '研发群', direct: false, bot: '开发助手', appId: 'cli_a' },
      { chatId: 'oc_group', name: '研发群', direct: false, bot: '值班助手', appId: 'cli_b' },
      { chatId: 'oc_direct', name: '私聊', direct: true, bot: '开发助手', appId: 'cli_a' },
      { chatId: 'oc_direct_b', name: '私聊', direct: true, bot: '值班助手', appId: 'cli_b' },
      { chatId: 'oc_resident', name: '管家', direct: true, bot: '开发助手', appId: 'cli_a', resident: true },
    ]);
  } finally {
    f.close();
  }
});
