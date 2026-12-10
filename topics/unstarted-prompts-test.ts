// What Bridge does with a prompt whose text the agent's terminal took but that the agent never started on (see Runtime.prompt and
// prompt_not_started): whatever it carried, an owner message, a digest, a reply handed back or what waits for the resident, it is not
// typed in again, the place where its turn would show says that the agent did not start on it, and no COT opens for a turn that never
// began. The first test runs the herdr runtime over a fake herdr program, which answers a prompt as herdr does (see FakeAnswer); the others
// use the in-memory runtime, whose agents in stalled never start (see fakeRuntimes).
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { herdrRuntime } from '../runtimes/herdr/herdr.ts';
import { fakeHerdrProgram } from '../runtimes/herdr/fake-herdr-program.ts';
import type { Topic } from '../store/state.ts';
import {
  askFixture,
  assert,
  cotLog,
  notice,
  promptsTo,
  readyTopic,
  residentFixture,
  turnEndedList,
  waitingFor,
} from '../testing/fixtures.ts';

// A topic asked by the topic of a fixture, as the reply that it hands back names it.
const askedBy = (t: Topic) => ({ ...t, id: 'asked', title: '评审 MR' }) as Topic;
// A notice of lines, whose summary has them on one line.
const noticeOf = (lines: string[]) => notice(lines.join('\n'), lines.join(' '));

test('a reply handed back to a topic whose agent took the text into its terminal under herdr but never started on it opens no COT, which would show the topic running for as long as the agent stays idle; the thread says that the agent did not start on it, and it is not typed in again', async () => {
  const f = await readyTopic();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'norn-unstarted-'));
  try {
    await f.topics.sync(f.m, turnEndedList(f, 2));
    f.replies.length = 0;
    f.api.length = 0;
    const program = fakeHerdrProgram(dir);
    const agent = {
      pane_id: 'a1',
      workspace_id: 'w1',
      tab_id: 'w1:t1',
      agent: 'agy',
      agent_status: 'idle',
      state_change_seq: 5,
      remote_answers: true,
    };
    const snapshot = { agents: [agent], panes: [], tabs: [], workspaces: [] };
    program.answer(['api', 'snapshot'], { result: { type: 'session_snapshot', snapshot } });
    program.answer(['agent', 'prompt', 'a1'], { prompted: agent, starts: false });
    const herdr = herdrRuntime({ bin: program.bin, session: 'work', env: { HOME: dir }, log: () => {} });
    f.rt.runtimes[f.m.id] = herdr;
    f.topics.handovers.handBackReply(askedBy(f.t), '看过了，没问题', f.t.id);
    // The agent stays idle in the same state: no list shows it start or end a turn.
    for (let i = 0; i < 3; i++) await f.topics.sync(f.m, await herdr.list());
    assert.equal(f.t.cot, undefined, 'no COT runs for a turn that never started');
    assert.deepEqual(cotLog(f), []);
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [noticeOf([`已把「${f.b.name}」话题「评审 MR」的回复交给 Agent`, 'Agent 没有开始处理，可能没有收到'])],
    );
    const prompts = program.calls().filter((call) => call.args[2] === 'agent' && call.args[3] === 'prompt');
    assert.equal(prompts.length, 1, 'the text may be in the terminal, so it is not typed in again');
    assert.deepEqual(f.t.handbacks, []);
  } finally {
    f.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a message of the owner that the agent never started on gets a notice in the thread that says so, loses its reaction and opens no COT; it is not typed in again', async () => {
  const f = await readyTopic();
  try {
    await f.topics.sync(f.m, turnEndedList(f, 2));
    f.replies.length = 0;
    f.api.length = 0;
    f.rt.stalled.push('a1');
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: 'two' });
    await f.topics.sync(f.m, f.rt.agents);
    assert.equal(f.t.cot, undefined);
    assert.deepEqual(cotLog(f), []);
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [notice(`Agent ${f.t.agentName} 没有开始处理这条消息，可能没有收到。它一直没有回复的话，请重发这条消息`)],
    );
    assert.deepEqual(f.unreacted.at(-1), ['a', 'om_2', 'r_om_2']);
    assert.deepEqual(f.t.reactions, []);
    assert.deepEqual(promptsTo(f, 'a1'), ['two']);
  } finally {
    f.close();
  }
});

test('a message of the asking agent that the agent of the asked topic never started on is given back to the asking topic with the notice that the thread shows', async () => {
  const f = await askFixture();
  try {
    await f.ask();
    const b = await f.asked();
    f.rt.stalled.push(b.agent);
    await f.again({ topic: b.id, text: '继续' });
    await f.topics.queue(b, async () => {});
    const reason = `Agent ${b.agentName} 没有开始处理这条消息，可能没有收到。它一直没有回复的话，请重发这条消息`;
    assert.deepEqual(
      f.t.handbacks!.map((x) => x.text),
      [`[Bridge] 你在「评审群」问的话题「评审 MR」（话题 ID ${b.id}）没能处理你的消息：${reason}`],
    );
    assert.deepEqual(f.replies.at(-1)!.slice(2), [b.rootId, notice(reason)]);
  } finally {
    f.close();
  }
});

test('digests and replies handed back that the agent never started on are not given again: the thread names what they were and says that the agent did not start on them, and no COT opens', async () => {
  const f = await readyTopic();
  try {
    await f.topics.sync(f.m, turnEndedList(f, 2));
    f.replies.length = 0;
    f.api.length = 0;
    f.rt.calls.length = 0;
    f.rt.stalled.push('a1');
    f.topics.handovers.hold(f.t, { key: 'k1', text: '群里有人问周报' });
    f.topics.handovers.handBackReply(askedBy(f.t), '看过了', f.t.id);
    await f.topics.sync(f.m, f.rt.agents);
    await f.topics.sync(f.m, f.rt.agents);
    assert.equal(promptsTo(f, 'a1').length, 1);
    assert.equal(f.t.cot, undefined);
    assert.deepEqual(cotLog(f), []);
    const handedOver = [
      '助手转来 1 份相关的新消息摘要，已交给 Agent',
      `已把「${f.b.name}」话题「评审 MR」的回复交给 Agent`,
      'Agent 没有开始处理，可能没有收到',
    ];
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [noticeOf(handedOver)],
    );
    assert.deepEqual([f.t.digests!.pending, f.t.handbacks], [[], []]);
  } finally {
    f.close();
  }
});

test('a message of the owner to the resident agent that the agent never started on is answered in the direct chat with a notice that says so, quoting it, and is not typed in again', async () => {
  const f = residentFixture();
  try {
    await f.send({ messageId: 'om_1', content: '早' });
    await f.topics.sync(f.m, turnEndedList(f, 2));
    f.quotes.length = 0;
    f.api.length = 0;
    f.rt.stalled.push('a1');
    await f.send({ messageId: 'om_2', content: '在吗' });
    await f.topics.sync(f.m, f.rt.agents);
    const [t] = f.store.data.topics;
    assert.equal(t.cot, undefined);
    assert.deepEqual(cotLog(f), []);
    assert.deepEqual(
      f.quotes.map((q) => q.slice(2)),
      [['om_2', notice('管家没有开始处理这条消息，可能没有收到。它一直没有回复的话，请再发一次。')]],
    );
    assert.deepEqual(waitingFor(f), []);
    assert.deepEqual(promptsTo(f, 'a1').slice(1), ['在吗']);
  } finally {
    f.close();
  }
});
