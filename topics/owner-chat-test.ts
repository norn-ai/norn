// Tests of owner-chat.ts (see package.json); run with node --test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ownerChats } from './owner-chat.ts';
import type { App, Binding } from '../feishu/contracts.ts';

const app = { id: 'a', allowedUsers: ['ou_first', 'ou_second'] } as App;
// A binding of chat id of app appId; a direct chat unless the fields say otherwise.
const bound = (id: string, appId: string, fields: Partial<Binding> = {}): Binding => ({
  id,
  name: id,
  appId,
  chatId: 'oc_' + id,
  chatType: 'p2p',
  requireMention: false,
  enabled: true,
  ...fields,
});

test('the owners of an app are reached in its enabled direct chats, and only in those of the app itself', () => {
  const bindings = [
    bound('dm', 'a'),
    bound('off', 'a', { enabled: false }),
    bound('group', 'a', { chatType: 'group' }),
    bound('other', 'b', { resident: { projectId: 'p', agentConfigId: 'c' } }),
  ];
  assert.deepEqual(ownerChats(bindings, app), ['oc_dm']);
});
test('an app without an enabled direct chat reaches each person on its allowlist by open_id, whatever other apps have', () => {
  const bindings = [
    bound('off', 'a', { enabled: false }),
    bound('group', 'a', { chatType: 'group' }),
    bound('other', 'b'),
  ];
  assert.deepEqual(ownerChats(bindings, app), ['ou_first', 'ou_second']);
});
