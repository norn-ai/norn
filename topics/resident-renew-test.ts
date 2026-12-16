import test from 'node:test';
import { changeBinding } from '../feishu/platform.ts';
import { ApiResident } from './api-resident.ts';
import { automationNoticeLead, handoffPrompt } from './resident.ts';
import { assert, localTime, promptsTo, refOf, residentFixture } from '../testing/fixtures.ts';

type Fixture = ReturnType<typeof residentFixture>;

// The daily renew of the resident of a direct chat, and what goes wrong around it: the session finishes every renew, with the handoff of the
// agent or without it, and the next day's renew works all the same.

// What the agent of a context reads first when nothing waits on the owner and the owner waits on nothing.
const opening = '[Bridge] 这是今天新的会话。\n\n在等所有者处理的事：没有。\n\n所有者在等的事：没有。';
const handoffText = '王五在等周报的数据。';

// The record of the resident of fixture f.
const residentOf = (f: Fixture) => f.store.data.topics.find((t) => t.resident)!;

// The model that the latest agent of fixture f was started with.
const launchedModel = (f: Fixture) => (f.launched.at(-1)![1] as { model?: string }).model;

// The agent ref ends its turn, with reply as its last reply. The runtime ends a turn that inputs joined only once a second poll sees the
// agent at the same state, so that the turn is over after both polls.
async function finishTurn(f: Fixture, ref: string, reply?: string) {
  f.endTurn(ref, reply);
  await f.poll();
  await f.poll();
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
  await f.poll();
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
    f.agentOf(first).session = 's-1';
    await finishTurn(f, first, '早上好');
    // The agent exited in the night, and its start for the handoff fails.
    f.rt.agents.length = 0;
    await f.poll();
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
    await f.poll();
    f.rt.agents = f.rt.agents.filter((x) => x.ref !== old);
    await f.poll();
    const next = refOf(f, residentOf(f));
    assert.notEqual(next, old);
    assert.deepEqual(promptsTo(f, next), [opening], 'the new context starts with its opening and no handoff');
    await nextDayRenews(f, next);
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
    await f.poll();
    assert.equal(promptsTo(f, old).at(-1), handoffPrompt);
    f.says(old, '写到一半');
    await f.poll();
    f.clock.now = localTime(8, 6, 34);
    await f.tick();
    await f.poll();
    assert.equal(refOf(f, residentOf(f)), old, 'until 06:35 the agent is given the time to write it');
    f.clock.now = localTime(8, 6, 35);
    await f.tick();
    await f.poll();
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
    const api = new ApiResident(f.store, { residentSessions: f.topics.residentSessions });
    await talk(f, 'om_1', '早', '早上好');
    const old = refOf(f, residentOf(f));
    // The agent works on a message of the owner, and a notice waits for it to be free.
    await f.send({ messageId: 'om_2', content: '整理一下这周的事' });
    await f.settle();
    f.says(old, '好，先看日程');
    await f.poll();
    await api.answer({ key: 'proposal:1', text: '新需求群「计费改造」建议接手' });
    // The owner gives the resident another configuration, and writes again.
    changeBinding(f.b, { resident: { projectId: 'p', agentConfigId: 'c2' } }, f.store.data);
    await f.topics.residentSessions.bindingChanged(f.b);
    await f.send({ messageId: 'om_3', content: '顺便看看邮件' });
    await f.settle();
    // The agent ends its turn and is asked for the handoff, which it writes.
    await finishTurn(f, old, '日程看完了');
    assert.equal(promptsTo(f, old).at(-1), handoffPrompt);
    await finishTurn(f, old, handoffText);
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
    await f.poll();
    assert.deepEqual(promptsTo(f, old), before, 'a new name changes nothing of the agent, which goes on');
    f.config.model = 'opus';
    await f.topics.residentSessions.agentConfigSaved(f.config.id);
    await f.poll();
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
    await f.poll();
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
    await f.runtimes.observe(f.m, f.rt.agents);
    await f.runtimes.observe(f.m, f.rt.agents);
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

// Waits until condition holds, as long as there is work under way for it.
async function until(condition: () => Promise<boolean>) {
  for (let i = 0; i < 1000; i++) {
    if (await condition()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw Error('the condition never held');
}
