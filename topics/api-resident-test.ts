import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ApiResident } from './api-resident.ts';
import { automationNoticeLead, automationNoticeEnd } from './resident.ts';
import {
  type Answer,
  assert,
  bridgeServer,
  freePort,
  promptsTo,
  residentFixture,
  turnEndedList,
  waitingFor,
  removeDir,
} from '../testing/fixtures.ts';
test('ApiResident validates the body and targets the one enabled binding with the resident agent, whatever other direct chats there are, and refuses when there is none or several', () => {
  const f = residentFixture();
  try {
    const api = new ApiResident(f.store, { residentSessions: f.topics.residentSessions });
    assert.deepEqual(api.answer({ key: '', text: 'hi' }), {
      status: 400,
      body: { error: 'key 应为 1 到 200 个字符', code: 'invalid_request' },
    });
    assert.deepEqual(api.answer({ key: 'k'.repeat(201), text: 'hi' }), {
      status: 400,
      body: { error: 'key 应为 1 到 200 个字符', code: 'invalid_request' },
    });
    assert.deepEqual(api.answer({ key: 123, text: 'hi' }), {
      status: 400,
      body: { error: 'key 应为 1 到 200 个字符', code: 'invalid_request' },
    });
    assert.deepEqual(api.answer({ key: 'k1', text: '   ' }), {
      status: 400,
      body: { error: 'text 为空或超过 2000 个字符', code: 'invalid_request' },
    });
    assert.deepEqual(api.answer({ key: 'k1', text: 'a'.repeat(2001) }), {
      status: 400,
      body: { error: 'text 为空或超过 2000 个字符', code: 'invalid_request' },
    });
    // No enabled binding has the resident agent (its direct chat is disabled; an enabled group is not one).
    f.b.enabled = false;
    f.store.data.bindings.push({
      ...f.b,
      id: 'b-group',
      chatId: 'oc_g',
      chatType: 'group',
      enabled: true,
      resident: undefined,
    });
    const none = api.answer({ key: 'k1', text: '新群提议' });
    assert.equal(none.status, 409);
    assert.equal((none.body as { code: string }).code, 'no_resident');
    // Several enabled bindings have one, and nothing tells which.
    f.b.enabled = true;
    f.store.data.bindings.push({ ...f.b, id: 'b-2', chatId: 'oc_p2', name: '私聊二', chatType: 'p2p', enabled: true });
    const several = api.answer({ key: 'k1', text: '新群提议' });
    assert.equal(several.status, 409);
    assert.equal((several.body as { code: string }).code, 'no_owner_chat');
    assert.match((several.body as { error: string }).error, /2 个/);
    // A direct chat of another app without the resident agent does not stand in the way.
    f.store.data.bindings.pop();
    f.store.data.bindings.push({
      ...f.b,
      id: 'b-other',
      appId: 'a2',
      chatId: 'oc_other',
      name: '私聊',
      resident: undefined,
    });
    const beside = api.answer({ key: 'k1', text: '新群提议' });
    assert.deepEqual(beside, { status: 200, body: { created: true, bindingId: f.b.id } });
    // The resident agent is turned off.
    delete f.b.resident;
    const off = api.answer({ key: 'k2', text: '新群提议' });
    assert.equal(off.status, 409);
    assert.equal((off.body as { code: string }).code, 'no_resident');
  } finally {
    f.close();
  }
});
test('ApiResident wakes a resident session with the lead line, dedupes by key while waiting and after delivery, and does not supersede other notices', async () => {
  const f = residentFixture();
  try {
    const api = new ApiResident(f.store, { residentSessions: f.topics.residentSessions });
    const first = api.answer({ key: 'proposal:1', text: '  新需求群「计费改造」建议接手  ' });
    assert.deepEqual(first, { status: 200, body: { created: true, bindingId: f.b.id } });
    // Duplicate key while waiting or right after entering the inbox.
    const dupWhileWaiting = api.answer({ key: 'proposal:1', text: '不同文字也去重' });
    assert.deepEqual(dupWhileWaiting, { status: 200, body: { created: false, bindingId: f.b.id } });
    // Wait for the drained inbox to start the resident session and prompt it.
    await f.topics.residentSessions.drainInbox(f.b);
    const [session] = f.store.data.topics;
    assert.ok(session?.resident);
    assert.equal(session.state, 'ready');
    const expectedText = `${automationNoticeLead}\n新需求群「计费改造」建议接手\n${automationNoticeEnd}`;
    assert.deepEqual(promptsTo(f, session.agent), [
      `[Bridge] 这是今天新的会话。\n\n在等所有者处理的事：没有。\n\n所有者在等的事：没有。\n\n${expectedText}`,
    ]);
    // Duplicate key after delivery is still recognized via seen.
    const dupAfterDelivery = api.answer({ key: 'proposal:1', text: '再发一次' });
    assert.deepEqual(dupAfterDelivery, { status: 200, body: { created: false, bindingId: f.b.id } });
    assert.equal(promptsTo(f, session.agent).length, 1);
    // Logs never contain the notice text.
    assert.ok(!f.store.data.logs.some((l) => l.message.includes('计费改造')));
    // While the resident agent is busy, two notices with different keys both wait without superseding each other,
    // and are delivered together once the agent becomes free.
    f.rt.agents[0].status = 'working';
    assert.deepEqual(api.answer({ key: 'proposal:2', text: '第二条通知' }), {
      status: 200,
      body: { created: true, bindingId: f.b.id },
    });
    assert.deepEqual(api.answer({ key: 'proposal:3', text: '第三条通知' }), {
      status: 200,
      body: { created: true, bindingId: f.b.id },
    });
    await f.topics.residentSessions.drainInbox(f.b);
    assert.equal(promptsTo(f, session.agent).length, 1, 'busy agent is not interrupted');
    assert.equal(waitingFor(f).length, 2, 'both notices wait without superseding');
    // Agent finishes its turn and becomes free: both notices are delivered in order, with no digest lead.
    f.rt.agents[0].status = 'idle';
    await f.topics.sync(f.m, turnEndedList(f, 2));
    assert.equal(promptsTo(f, session.agent).length, 2);
    assert.equal(
      promptsTo(f, session.agent)[1],
      `${automationNoticeLead}\n第二条通知\n${automationNoticeEnd}\n\n${automationNoticeLead}\n第三条通知\n${automationNoticeEnd}`,
    );
    assert.ok(!promptsTo(f, session.agent)[1].includes('以下是助手整理的飞书消息摘要'));
  } finally {
    f.close();
  }
});
test('a resident prompt that mixes a notice and an owner reply marks where the notice ends and prefixes the owner message, while an owner-only prompt stays unprefixed', async () => {
  const f = residentFixture();
  try {
    const api = new ApiResident(f.store, { residentSessions: f.topics.residentSessions });
    // First prompt of the day has the session preamble (Bridge text) + owner message, so the owner message is prefixed.
    await f.send({ messageId: 'om_1', content: '早' });
    const [session] = f.store.data.topics;
    assert.equal(
      promptsTo(f, session.agent)[0],
      '[Bridge] 这是今天新的会话。\n\n在等所有者处理的事：没有。\n\n所有者在等的事：没有。\n\n[所有者] 早',
    );
    await f.topics.sync(f.m, turnEndedList(f, 2));
    // Owner-only prompt (no preamble, no notice/digest/handoff) stays unprefixed.
    await f.send({ messageId: 'om_2', content: '继续' });
    assert.equal(promptsTo(f, session.agent)[1], '继续');
    // While the agent is busy, an automation notice whose last line mimics an owner reply waits,
    // then the owner sends a message: both go in one prompt with a clear closing line and [所有者] prefix.
    f.rt.agents[0].status = 'working';
    assert.deepEqual(api.answer({ key: 'proposal:boundary', text: '新需求群「计费改造」\n接上' }), {
      status: 200,
      body: { created: true, bindingId: f.b.id },
    });
    await f.topics.residentSessions.drainInbox(f.b);
    assert.equal(promptsTo(f, session.agent).length, 2);
    await f.send({ messageId: 'om_3', content: '先等等' });
    assert.equal(
      promptsTo(f, session.agent)[2],
      `${automationNoticeLead}\n新需求群「计费改造」\n接上\n${automationNoticeEnd}\n\n[所有者] 先等等`,
    );
  } finally {
    f.close();
  }
});
test('POST /api/resident/notice answers the access key only, not a console session', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-server-'))),
    state = path.join(dir, 'state'),
    port = await freePort(),
    origin = `http://127.0.0.1:${port}`;
  fs.mkdirSync(state);
  fs.writeFileSync(
    path.join(state, 'state.json'),
    JSON.stringify({
      machines: [{ id: 'm', name: 'machine-b', enabled: true }],
      projects: [{ id: 'p', name: '管家', description: '', repos: [], skills: [], workMode: 'shared' }],
      agentConfigs: [
        { id: 'c', name: 'machine-b · Claude', machineId: 'm', kind: 'claude', permissionMode: 'default' },
      ],
      defaultAgentConfigId: 'c',
      bindings: [
        {
          id: 'b-dm',
          appId: 'a',
          chatId: 'oc_dm',
          name: '私聊',
          chatType: 'p2p',
          requireMention: false,
          enabled: true,
          resident: { projectId: 'p', agentConfigId: 'c' },
        },
      ],
    }),
  );
  const server = await bridgeServer(state, port, { BRIDGE_URL: '' });
  try {
    const key = fs.readFileSync(path.join(state, 'access-key'), 'utf8').trim(),
      bearer = { authorization: 'Bearer ' + key };
    const login = await fetch(`${origin}/api/login`, {
        method: 'POST',
        headers: { origin },
        body: JSON.stringify({ key }),
      }),
      session = { cookie: login.headers.get('set-cookie')!.split(';')[0], origin };
    assert.equal(login.status, 200);
    const post = async (headers: Record<string, string>, payload?: object, method = 'POST'): Promise<Answer> => {
      const r = await fetch(`${origin}/api/resident/notice`, {
        method,
        headers,
        body: payload ? JSON.stringify(payload) : undefined,
      });
      return { status: r.status, body: await r.json() };
    };
    const noticePayload = { key: 'butler:1', text: '新群提议：请查看' };
    assert.deepEqual(await post({ origin }, noticePayload), { status: 401, body: { error: '请先登录' } });
    assert.deepEqual(await post(session, noticePayload), { status: 401, body: { error: '这个接口只接受访问密钥' } });
    assert.deepEqual(await post(bearer, undefined, 'GET'), { status: 404, body: { error: '接口不存在' } });
    assert.deepEqual(await post(bearer, noticePayload), {
      status: 200,
      body: { created: true, bindingId: 'b-dm' },
    });
    assert.deepEqual(await post(bearer, noticePayload), {
      status: 200,
      body: { created: false, bindingId: 'b-dm' },
    });
  } finally {
    await server.stop();
    removeDir(dir);
  }
});
