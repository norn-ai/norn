// What Bridge does with a prompt whose text the agent's terminal took but that the agent never started on (see Runtime.prompt and
// prompt_not_started): whatever it carried, an owner message, a digest, a message of another agent or what waits for the resident, it is
// not typed in again, a person who wrote it is told that the agent did not start on it, and no COT opens for a turn that never began. The
// first test runs the herdr runtime over a fake herdr program, which answers a prompt as herdr does (see FakeAnswer); the others use the
// in-memory runtime, whose agents in stalled never start (see fakeRuntimes).
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { herdrRuntime } from '../runtimes/herdr/herdr.ts';
import { fakeHerdrProgram } from '../runtimes/herdr/fake-herdr-program.ts';
import { agentNameOf } from './agent-name.ts';
import {
  askFixture,
  assert,
  cotLog,
  notice,
  promptsTo,
  readyTopic,
  refOf,
  residentFixture,
} from '../testing/fixtures.ts';

// The agent ref ends its turn without a reply, which the machine event source only takes for the end once a second commit sees the same state.
async function endTurnWithoutReply(f: { endTurn: (ref: string) => void; commit: () => Promise<void> }, ref: string) {
  f.endTurn(ref);
  await f.commit();
  await f.commit();
}

test('a digest handed to a topic whose agent took the text into its terminal under herdr but never started on it opens no COT, which would show the topic running for as long as the agent stays idle; it is not typed in again', async () => {
  const f = await readyTopic();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'norn-unstarted-'));
  try {
    await endTurnWithoutReply(f, 'a1');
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
    await f.topics.tell(f.t, { id: 'digest:k1', text: '群里有人问周报' }, { digest: true });
    // The agent stays idle in the same state: no list shows it start or end a turn.
    for (let i = 0; i < 3; i++) {
      await f.runtimes.commit(f.m, await herdr.list());
      await f.settle();
    }
    assert.equal(f.t.cot, undefined, 'no COT runs for a turn that never started');
    assert.deepEqual(cotLog(f), []);
    const prompts = program.calls().filter((call) => call.args[2] === 'agent' && call.args[3] === 'prompt');
    assert.equal(prompts.length, 1, 'the text may be in the terminal, so it is not typed in again');
  } finally {
    f.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a message of the owner that the agent never started on gets a notice in the thread that says so, loses its reaction and opens no COT; it is not typed in again', async () => {
  const f = await readyTopic();
  try {
    await endTurnWithoutReply(f, 'a1');
    f.replies.length = 0;
    f.api.length = 0;
    f.rt.stalled.push('a1');
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: 'two' });
    await f.commit();
    assert.equal(f.t.cot, undefined);
    assert.deepEqual(cotLog(f), []);
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [notice(`Agent ${agentNameOf(f.t)} 没有开始处理这条消息，可能没有收到。它一直没有回复的话，请重发这条消息`)],
    );
    assert.deepEqual(f.unreacted.at(-1), ['a', 'om_2', 'r_om_2']);
    assert.deepEqual(f.t.reactions, []);
    assert.deepEqual(promptsTo(f, 'a1'), ['two']);
  } finally {
    f.close();
  }
});

test('a message of the asking agent that the agent of the asked topic never started on is given back to the asking topic as an input that did not go through', async () => {
  const f = await askFixture();
  try {
    await f.ask();
    const b = await f.asked();
    const ref = refOf(f, b);
    await endTurnWithoutReply(f, ref);
    f.rt.stalled.push(ref);
    await f.again({ topic: b.id, text: '继续' });
    await f.commit();
    await endTurnWithoutReply(f, 'a1');
    assert.deepEqual(promptsTo(f, ref), ['[发起话题的 Agent] 请评审 MR !12', '[发起话题的 Agent] 继续']);
    const failure = `[Bridge] 会话「评审 MR」（ID ${b.id}）没能处理交给它的输入：不确定 Agent 有没有收到，没有再交一遍。`;
    assert.equal(promptsTo(f, 'a1').filter((text) => text === failure).length, 1);
  } finally {
    f.close();
  }
});

test('digests that the agent never started on are not given again, and no COT opens', async () => {
  const f = await readyTopic();
  try {
    await endTurnWithoutReply(f, 'a1');
    f.replies.length = 0;
    f.api.length = 0;
    f.rt.calls.length = 0;
    f.rt.stalled.push('a1');
    await f.topics.tell(f.t, { id: 'digest:k1', text: '群里有人问周报' }, { digest: true });
    await f.commit();
    await f.commit();
    assert.deepEqual(promptsTo(f, 'a1'), ['群里有人问周报']);
    assert.equal(f.t.cot, undefined);
    assert.deepEqual(cotLog(f), []);
  } finally {
    f.close();
  }
});

test('a message of the owner to the resident agent that the agent never started on is answered in the direct chat with a notice that says so, quoting it, and is not typed in again', async () => {
  const f = residentFixture();
  try {
    await f.send({ messageId: 'om_1', content: '早' });
    await f.settle();
    await endTurnWithoutReply(f, 'a1');
    f.quotes.length = 0;
    f.api.length = 0;
    f.rt.stalled.push('a1');
    await f.send({ messageId: 'om_2', content: '在吗' });
    await f.commit();
    const [t] = f.store.data.topics;
    assert.equal(t.cot, undefined);
    assert.deepEqual(cotLog(f), []);
    assert.deepEqual(
      f.quotes.map((q) => q.slice(2)),
      [['om_2', notice('管家没有开始处理这条消息，可能没有收到。它一直没有回复的话，请再发一次。')]],
    );
    assert.equal(promptsTo(f, 'a1').filter((text) => text === '在吗').length, 1);
  } finally {
    f.close();
  }
});
