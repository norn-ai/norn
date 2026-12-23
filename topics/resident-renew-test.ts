import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { changeBinding } from '../feishu/platform.ts';
import { KnowledgeStore } from '../knowledge/knowledge.ts';
import { Store } from '../server/storage.ts';
import { ApiResident } from './api-resident.ts';
import { automationNoticeLead, handoffPrompt } from './resident.ts';
import { assert, bash, localTime, promptsTo, refOf, residentFixture } from '../testing/fixtures.ts';

type Fixture = ReturnType<typeof residentFixture>;

// The daily renew of the resident of a direct chat, and what goes wrong around it: the session finishes every renew, with the handoff of the
// agent or without it, and the next day's renew works all the same.

// The renew is due at 04:00 local time. The tests run in a time zone ahead of UTC, where a local day and a UTC day differ, whatever the zone
// of the machine that runs them: 04:00 of one day there is still the UTC day before. Node applies a change of TZ at once.
process.env.TZ = 'Asia/Shanghai';

// What the agent of a context reads first when nothing waits on the owner and the owner waits on nothing.
const opening = '[Bridge] 这是今天新的会话。\n\n在等所有者处理的事：没有。\n\n所有者在等的事：没有。';
const handoffText = '王五在等周报的数据。';

// The record of the resident of fixture f.
const residentOf = (f: Fixture) => f.store.data.topics.find((t) => f.store.residents.has(t.id))!;

// The model that the latest agent of fixture f was started with.
const launchedModel = (f: Fixture) => (f.launched.at(-1)![1] as { model?: string }).model;
// The instructions that the latest agent of fixture f was started with.
const launchedInstructions = (f: Fixture) => (f.launched.at(-1)![1] as { prompt?: string }).prompt ?? '';

// The agent ref ends its turn, with reply as its last reply. The runtime ends a turn that inputs joined only once a second commit sees the
// agent at the same state, so that the turn is over after both polls.
async function finishTurn(f: Fixture, ref: string, reply?: string) {
  f.endTurn(ref, reply);
  await f.commit();
  await f.commit();
}

// The owner says text in the direct chat, and the resident answers it with reply: the turn ends, so the agent is free again.
async function talk(f: Fixture, messageId: string, text: string, reply: string) {
  await f.send({ messageId, content: text });
  await f.settle();
  await finishTurn(f, refOf(f, residentOf(f)), reply);
}

// It is 04:00 of day: the 10-second tick finds the renew due, and the agent reads what it is given.
async function renewTime(f: Fixture, day: number) {
  f.clock.now = localTime(day, 4);
  await f.tick();
  await f.commit();
}

// The owner gives the resident another task, and its agent, ref, starts on it and keeps working: a renew asked now waits for its turn to end.
async function keepBusy(f: Fixture, ref: string) {
  await f.send({ messageId: 'om_2', content: '整理一下这周的事' });
  await f.settle();
  f.says(ref, '好，先看日程');
  await f.commit();
}

// The session takes the renew that asks asks for, and the control plane stops before the topic hears back from the session; then the control
// plane starts again, running between before it does, as the restart of the fixture does.
async function restartOnceRenewTaken(f: Fixture, asks: () => Promise<unknown>, between?: () => void) {
  const sessions = f.sessions;
  const renew = sessions.renew.bind(sessions);
  let took!: () => void;
  const taken = new Promise<void>((resolve) => (took = resolve));
  sessions.renew = async (...args) => {
    await renew(...args);
    took();
    return new Promise<boolean>(() => {});
  };
  void asks();
  await taken;
  await f.restart(between);
}

// At 20:00 of day 7 the owner gives the resident another model while its agent works, and the session takes the renew onto an agent of that
// model just before the control plane stops, before the topic recorded it; the control plane starts again at 21:00. Resolves to the agent.
async function configurationRenewBeforeRestart(f: Fixture) {
  await talk(f, 'om_1', '早', '早上好');
  const old = refOf(f, residentOf(f));
  await keepBusy(f, old);
  f.clock.now = localTime(7, 20);
  f.config.model = 'opus';
  await restartOnceRenewTaken(
    f,
    () => f.topics.residentSessions.agentConfigSaved(f.config.id),
    () => (f.clock.now = localTime(7, 21)),
  );
  return old;
}

// The renew of day 9 works after whatever went wrong before it: the agent of the resident, ref, which works on the opening of its context,
// ends that turn, is asked for the handoff at 04:00, writes it, and the agent of the new context reads it first, then the opening of its day.
async function nextDayRenews(f: Fixture, ref: string) {
  await finishTurn(f, ref);
  await renewTime(f, 9);
  assert.equal(promptsTo(f, ref).at(-1), handoffPrompt, 'the next day the agent is asked for its handoff');
  await finishTurn(f, ref, handoffText);
  const next = refOf(f, residentOf(f));
  assert.notEqual(next, ref, 'and the agent is replaced once it wrote it');
  const [first] = promptsTo(f, next);
  assert.ok(first.includes(handoffText), 'the new context reads the handoff');
  assert.ok(first.indexOf(handoffText) < first.indexOf(opening), 'before the opening of its day');
}

test('a daily renew whose handoff may not have reached the agent still renews the context, without a handoff, and the next day renews as usual', async () => {
  const f = residentFixture();
  try {
    await talk(f, 'om_1', '早', '早上好');
    const old = refOf(f, residentOf(f));
    // The handoff is typed into the terminal, but the runtime cannot tell whether the agent got it.
    f.rt.on.prompt = (params, run) => {
      if (params.text === handoffPrompt) throw Error('输入超时');
      return run(params);
    };
    await renewTime(f, 8);
    const next = refOf(f, residentOf(f));
    assert.notEqual(next, old, 'the agent of the day before is replaced');
    assert.deepEqual(promptsTo(f, next), [opening], 'the new context starts with its opening and no handoff');
    await nextDayRenews(f, next);
  } finally {
    f.close();
  }
});
test('a daily renew whose agent cannot start for the handoff asks for it once the agent starts again on its conversation, and the next day renews as usual', async () => {
  const f = residentFixture();
  try {
    // The client would resume the conversation of the agent if it were asked to.
    f.fake.sessions = ['s-1'];
    await f.send({ messageId: 'om_1', content: '早' });
    await f.settle();
    const first = refOf(f, residentOf(f));
    f.rt.stream(first).emit({ type: 'resume', resume: 's-1' });
    await finishTurn(f, first, '早上好');
    // The agent exited in the night, and its start for the handoff fails.
    for (const a of f.rt.agents) f.rt.stream(a.ref).exit();
    await f.commit();
    f.fake.fail.launch = Error('启动参数错误');
    await renewTime(f, 8);
    // Ten minutes later the start works, on the conversation of the day before, which writes the handoff.
    delete f.fake.fail.launch;
    f.clock.now += 10 * 60 * 1000;
    await f.tick();
    const resumed = refOf(f, residentOf(f));
    assert.deepEqual(promptsTo(f, resumed), [handoffPrompt]);
    await finishTurn(f, resumed, handoffText);
    const next = refOf(f, residentOf(f));
    assert.notEqual(next, resumed);
    const [read] = promptsTo(f, next);
    assert.ok(read.includes(handoffText) && read.indexOf(handoffText) < read.indexOf(opening));
    await nextDayRenews(f, next);
  } finally {
    f.close();
  }
});
test('a daily renew whose agent exits while it writes the handoff still renews the context, without a handoff, and the next day renews as usual', async () => {
  const f = residentFixture();
  try {
    await talk(f, 'om_1', '早', '早上好');
    const old = refOf(f, residentOf(f));
    await renewTime(f, 8);
    f.says(old, '写到一半');
    await f.commit();
    f.rt.stream(old).exit();
    await f.commit();
    const next = refOf(f, residentOf(f));
    assert.notEqual(next, old);
    assert.deepEqual(promptsTo(f, next), [opening], 'the new context starts with its opening and no handoff');
    await nextDayRenews(f, next);
  } finally {
    f.close();
  }
});
test('a daily renew that runs late in the morning leaves the next renew at 04:00 of the next day, which prepares the workspace of the next agent once while the agent finishes its turn', async () => {
  const f = residentFixture();
  try {
    await talk(f, 'om_1', '早', '早上好');
    const old = refOf(f, residentOf(f));
    // The renew of day 8 is first asked for at 08:30, as after the control plane was down in the early morning. In this time zone 08:30 of
    // day 8 and 04:00 of day 9 fall on the same UTC day.
    f.clock.now = localTime(8, 8, 30);
    await f.tick();
    await f.commit();
    assert.equal(promptsTo(f, old).at(-1), handoffPrompt);
    await finishTurn(f, old, handoffText);
    const next = refOf(f, residentOf(f));
    assert.notEqual(next, old);
    await finishTurn(f, next);
    // On day 9 a message of the owner keeps the agent at work when the renew is due, and the 10-second tick runs meanwhile.
    f.clock.now = localTime(9, 3, 50);
    await f.send({ messageId: 'om_2', content: '整理一下这周的事' });
    await f.settle();
    f.says(next, '好，先看日程');
    await f.commit();
    const prepared = f.prepared.length;
    for (let seconds = 0; seconds <= 40; seconds += 10) {
      f.clock.now = localTime(9, 4) + seconds * 1000;
      await f.tick();
    }
    assert.equal(f.prepared.length - prepared, 1, 'the renew of 04:00 prepares the workspace of the next agent once');
    await finishTurn(f, next, '日程看完了');
    assert.equal(promptsTo(f, next).at(-1), handoffPrompt, 'the agent is asked for its handoff once its turn ends');
    await finishTurn(f, next, '李四在等合同的回复。');
    const third = refOf(f, residentOf(f));
    assert.notEqual(third, next, 'and the agent is replaced once it wrote it');
    assert.ok(promptsTo(f, third)[0].includes('李四在等合同的回复。'), 'the new context reads the handoff');
  } finally {
    f.close();
  }
});
test('a daily renew that the session took just before the control plane stopped, before the topic recorded it, goes on after the restart: the ticks prepare no workspace, and the handoff stays out of the chat', async () => {
  const f = residentFixture();
  try {
    await talk(f, 'om_1', '早', '早上好');
    const old = refOf(f, residentOf(f));
    await keepBusy(f, old);
    // At 04:00 the session takes the renew, and the control plane stops before the topic hears back.
    f.clock.now = localTime(8, 4);
    await restartOnceRenewTaken(f, () => f.topics.tick());
    const prepared = f.prepared.length;
    for (let seconds = 10; seconds <= 50; seconds += 10) {
      f.clock.now = localTime(8, 4) + seconds * 1000;
      await f.tick();
    }
    assert.equal(f.prepared.length, prepared, 'the ticks after the restart prepare no workspace');
    await finishTurn(f, old, '日程看完了');
    assert.equal(promptsTo(f, old).at(-1), handoffPrompt, 'the agent is asked for its handoff once its turn ends');
    const chat = [f.quotes.length, f.posted.length];
    await finishTurn(f, old, handoffText);
    assert.deepEqual([f.quotes.length, f.posted.length], chat, 'the handoff is not for the chat');
    const next = refOf(f, residentOf(f));
    assert.notEqual(next, old);
    assert.ok(promptsTo(f, next)[0].includes(handoffText), 'the new context reads the handoff');
  } finally {
    f.close();
  }
});
test('a renew for a change of the configuration that the session took just before the control plane stopped, before the topic recorded it, goes on after the restart: the handoff stays out of the chat, and the agent of the new configuration reads it', async () => {
  const f = residentFixture();
  try {
    const old = await configurationRenewBeforeRestart(f);
    f.clock.now = localTime(7, 21, 30);
    await f.tick();
    await finishTurn(f, old, '日程看完了');
    assert.equal(promptsTo(f, old).at(-1), handoffPrompt, 'the agent is asked for its handoff once its turn ends');
    const chat = [f.quotes.length, f.posted.length];
    await finishTurn(f, old, handoffText);
    assert.deepEqual([f.quotes.length, f.posted.length], chat, 'the handoff is not for the chat');
    const next = refOf(f, residentOf(f));
    assert.notEqual(next, old);
    assert.equal(launchedModel(f), 'opus', 'the agent after the handoff runs as the new configuration');
    assert.ok(promptsTo(f, next)[0].includes(handoffText), 'the new context reads the handoff');
  } finally {
    f.close();
  }
});
test('a renew for a change of the configuration that the session took just before the control plane stopped, before the topic recorded it, while the agent works until 04:00: the ticks from 04:00 prepare no workspace, and the agent is replaced without the handoff by one of the new configuration, as its time to write it ran out', async () => {
  const f = residentFixture();
  try {
    const old = await configurationRenewBeforeRestart(f);
    // The first tick after the restart is the one of 04:00, past the time to write the handoff, which counts from the restart at 21:00. The
    // ticks used to prepare a workspace every 10 seconds from then on, and the renew went on waiting for the handoff.
    const prepared = f.prepared.length;
    for (let seconds = 0; seconds <= 40; seconds += 10) {
      f.clock.now = localTime(8, 4) + seconds * 1000;
      await f.tick();
    }
    assert.equal(f.prepared.length, prepared, 'the ticks from 04:00 prepare no workspace');
    await f.commit();
    const next = refOf(f, residentOf(f));
    assert.notEqual(next, old, 'the agent is replaced without the handoff');
    assert.equal(launchedModel(f), 'opus', 'by an agent of the new configuration');
    assert.deepEqual(promptsTo(f, next), [opening], 'which reads only the opening of its context');
  } finally {
    f.close();
  }
});
test('a renew for a change of the configuration that the session took just before the control plane stopped, before the topic recorded it, renews without the handoff once the agent has not written it two hours after the restart', async () => {
  const f = residentFixture();
  try {
    const old = await configurationRenewBeforeRestart(f);
    f.clock.now = localTime(7, 21, 30);
    await f.tick();
    await finishTurn(f, old, '日程看完了');
    assert.equal(promptsTo(f, old).at(-1), handoffPrompt);
    f.says(old, '写到一半');
    await f.commit();
    // The topic does not know when the renew was asked for, before the control plane stopped: the time to write the handoff counts from the
    // restart at 21:00.
    f.clock.now = localTime(7, 22, 59);
    await f.tick();
    await f.commit();
    assert.equal(refOf(f, residentOf(f)), old, 'until 23:00 the agent is given the time to write it');
    f.clock.now = localTime(7, 23);
    await f.tick();
    await f.commit();
    const next = refOf(f, residentOf(f));
    assert.notEqual(next, old, 'at 23:00 the agent is replaced without it');
    assert.equal(launchedModel(f), 'opus', 'by an agent of the new configuration');
    assert.deepEqual(promptsTo(f, next), [opening]);
  } finally {
    f.close();
  }
});
test('the handoff of the day before, which the migration carried from the inbox of the resident of before the session layer, is no renew of the session when it waits for the agent at a restart: the chat sees the reply of its turn, and the context is renewed at 04:00 as usual', async () => {
  const f = residentFixture();
  try {
    await talk(f, 'om_1', '早', '早上好');
    const old = refOf(f, residentOf(f));
    await keepBusy(f, old);
    // What the migration left of the inbox of the resident: the handoff of the session of the day before, under the id that those versions
    // gave it, waits in the carry of the open topic, which gives it to the session as the control plane starts.
    await f.restart(() => {
      const store = new Store(f.dir);
      store.data.topics.find((t) => store.residents.has(t.id))!.carry = [{ id: 'handoff:t-old', text: handoffText }];
      store.save();
    });
    // The control plane stops again while the handoff waits in the session for the agent, which still works.
    await f.restart();
    await finishTurn(f, old, '日程看完了');
    assert.ok(promptsTo(f, old).at(-1)!.includes(handoffText), 'the agent reads the handoff of the day before');
    await finishTurn(f, old, '王五的数据我下午发');
    assert.ok(
      JSON.stringify([f.quotes, f.posted]).includes('王五的数据我下午发'),
      'the chat sees the reply of that turn',
    );
    await renewTime(f, 8);
    assert.equal(promptsTo(f, old).at(-1), handoffPrompt, 'at 04:00 the agent is asked for its handoff');
    await finishTurn(f, old, handoffText);
    assert.notEqual(refOf(f, residentOf(f)), old, 'and the agent is replaced once it wrote it');
  } finally {
    f.close();
  }
});
test('a renew first asked after 06:00, as after the control plane was down at 04:00, gives the agent half an hour to write its handoff before it renews without it', async () => {
  const f = residentFixture();
  try {
    await talk(f, 'om_1', '早', '早上好');
    const old = refOf(f, residentOf(f));
    f.clock.now = localTime(8, 6, 5);
    await f.tick();
    await f.commit();
    assert.equal(promptsTo(f, old).at(-1), handoffPrompt);
    f.says(old, '写到一半');
    await f.commit();
    f.clock.now = localTime(8, 6, 34);
    await f.tick();
    await f.commit();
    assert.equal(refOf(f, residentOf(f)), old, 'until 06:35 the agent is given the time to write it');
    f.clock.now = localTime(8, 6, 35);
    await f.tick();
    await f.commit();
    const next = refOf(f, residentOf(f));
    assert.notEqual(next, old, 'at 06:35 the agent is replaced without it');
    assert.deepEqual(promptsTo(f, next), [opening]);
  } finally {
    f.close();
  }
});
test('a change of the configuration of the resident while things wait for it renews the same session onto an agent of the new configuration, which reads the handoff and everything that waited', async () => {
  const f = residentFixture();
  try {
    f.store.data.agentConfigs.push({ ...f.config, id: 'c2', name: 'machine-b · Claude Opus', model: 'opus' });
    const api = new ApiResident(f.store.topics, { residentSessions: f.topics.residentSessions });
    await talk(f, 'om_1', '早', '早上好');
    const old = refOf(f, residentOf(f));
    // The agent works on a message of the owner and asks for a permission, so a notice waits for the answer.
    await f.send({ messageId: 'om_2', content: '整理一下这周的事' });
    await f.settle();
    f.says(old, '好，先看日程');
    f.rt.requests[old] = [bash];
    f.rt.stream(old).open(bash.id);
    await f.commit();
    await api.answer({ key: 'proposal:1', text: '新需求群「计费改造」建议接手' });
    // The owner gives the resident another configuration, and writes again.
    changeBinding(f.b, { resident: { projectId: 'p', agentConfigId: 'c2' } }, f.store.data);
    await f.topics.residentSessions.bindingChanged(f.b);
    await f.send({ messageId: 'om_3', content: '顺便看看邮件' });
    await f.settle();
    // The request is withdrawn, and the agent ends its turn and is asked for the handoff, which it writes. Neither the notice nor the message
    // that waited goes to it.
    f.rt.requests[old] = [];
    f.rt.stream(old).withdraw(bash.id);
    await finishTurn(f, old, '日程看完了');
    assert.equal(promptsTo(f, old).at(-1), handoffPrompt);
    await finishTurn(f, old, handoffText);
    for (const text of [automationNoticeLead, '顺便看看邮件'])
      assert.ok(!promptsTo(f, old).join('\n').includes(text), `the agent before never gets ${text}`);
    const next = refOf(f, residentOf(f));
    assert.notEqual(next, old);
    assert.equal(launchedModel(f), 'opus', 'the agent after the handoff runs as the new configuration');
    // What came while the agent before it worked may go in the first turn of the new agent, ahead of the opening of its context.
    await finishTurn(f, next, '好的');
    const read = promptsTo(f, next).join('\n\n');
    assert.ok(
      read.startsWith(`[Bridge] 会话「常驻 Agent」`) && read.indexOf(handoffText) >= 0,
      'it reads the handoff first',
    );
    for (const text of [opening, automationNoticeLead, '顺便看看邮件'])
      assert.ok(read.indexOf(text) > read.indexOf(handoffText), `and then ${text}`);
    assert.equal(f.store.data.topics.length, 1, 'the chat goes on with the same topic');
  } finally {
    f.close();
  }
});
test('a save of the configuration of the resident renews its session onto an agent of the configuration as saved, once it changes what the agent starts as', async () => {
  const f = residentFixture();
  try {
    await talk(f, 'om_1', '早', '早上好');
    const old = refOf(f, residentOf(f));
    const before = promptsTo(f, old);
    f.config.name = '常驻用的配置';
    await f.topics.residentSessions.agentConfigSaved(f.config.id);
    await f.commit();
    assert.deepEqual(promptsTo(f, old), before, 'a new name changes nothing of the agent, which goes on');
    f.config.model = 'opus';
    await f.topics.residentSessions.agentConfigSaved(f.config.id);
    await f.commit();
    assert.equal(promptsTo(f, old).at(-1), handoffPrompt);
    await finishTurn(f, old, handoffText);
    const next = refOf(f, residentOf(f));
    assert.notEqual(next, old);
    assert.equal(launchedModel(f), 'opus');
    assert.ok(promptsTo(f, next)[0].includes(handoffText));
  } finally {
    f.close();
  }
});
test('the daily renew starts the agent of the new context as its configuration is then, also after an edit that nothing told the resident of', async () => {
  const f = residentFixture();
  try {
    await talk(f, 'om_1', '早', '早上好');
    const old = refOf(f, residentOf(f));
    f.config.model = 'opus';
    await renewTime(f, 8);
    assert.equal(promptsTo(f, old).at(-1), handoffPrompt);
    await finishTurn(f, old, handoffText);
    assert.notEqual(refOf(f, residentOf(f)), old);
    assert.equal(launchedModel(f), 'opus');
  } finally {
    f.close();
  }
});
test('a handoff written just before its deadline renews the context once: the agent that took it over is not replaced as well', async () => {
  const f = residentFixture();
  try {
    await talk(f, 'om_1', '早', '早上好');
    const old = refOf(f, residentOf(f));
    await renewTime(f, 8);
    f.says(old, handoffText);
    await f.commit();
    // A message of the owner holds the queue of the topic, since Feishu takes a while to answer its reaction, while the agent ends the
    // handoff turn at 05:59 and the session starts the agent of the new context with the handoff.
    let answer!: () => void;
    const react = f.topics.deps.react;
    f.topics.deps.react = async (a, messageId, emoji) => {
      if (messageId === 'om_2') await new Promise<void>((resolve) => (answer = resolve));
      return react(a, messageId, emoji);
    };
    const sent = f.send({ messageId: 'om_2', content: '在吗' });
    f.clock.now = localTime(8, 5, 59);
    f.endTurn(old);
    await f.runtimes.commit(f.m);
    await f.runtimes.commit(f.m);
    await until(async () => f.rt.calls.filter((c) => c[0] === 'start').length === 2);
    // The tick of 06:00 comes before the topic heard that the renew finished.
    f.clock.now = localTime(8, 6);
    const ticked = f.tick();
    answer();
    await sent;
    await ticked;
    const next = refOf(f, residentOf(f));
    assert.notEqual(next, old);
    assert.ok(promptsTo(f, next)[0].includes(handoffText));
    await finishTurn(f, next, '好的');
    assert.equal(refOf(f, residentOf(f)), next, 'the agent of the new context goes on');
  } finally {
    f.close();
  }
});

test('the agent of the context after a daily renew starts with the entries that were written during the day before into a knowledge base of its project that loads by default, which the agent of that day did not start with', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'norn-resident-memory-'));
  const memory = new KnowledgeStore(path.join(dir, 'knowledge.db'));
  memory.saveBase({ name: '长期记忆', preload: true });
  const f = residentFixture(undefined, { project: { knowledgeBases: ['长期记忆'] }, knowledge: memory });
  try {
    await talk(f, 'om_1', '早', '早上好');
    const old = refOf(f, residentOf(f));
    // In the evening the agent writes down what the owner told it.
    f.clock.now = localTime(7, 21);
    const remembered = memory.addEntry(
      {
        base: '长期记忆',
        title: '关于所有者',
        summary: '汇报的习惯',
        body: '先说结论，再说理由。',
        kind: 'fact',
        confidence: 'confirmed',
      },
      { kind: 'owner' },
    );
    const written = `### 关于所有者（${remembered.id}）\n先说结论，再说理由。`;
    assert.equal(
      launchedInstructions(f).includes(written),
      false,
      'the agent of the day started before it was written',
    );
    await renewTime(f, 8);
    assert.equal(promptsTo(f, old).at(-1), handoffPrompt);
    await finishTurn(f, old, handoffText);
    assert.notEqual(refOf(f, residentOf(f)), old);
    assert.ok(launchedInstructions(f).includes(written), launchedInstructions(f));
  } finally {
    f.close();
    memory.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Waits until condition holds, as long as there is work under way for it.
async function until(condition: () => Promise<boolean>) {
  for (let i = 0; i < 1000; i++) {
    if (await condition()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw Error('the condition never held');
}
