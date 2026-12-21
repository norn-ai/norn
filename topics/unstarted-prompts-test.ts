// An uncertain delivery must not open a turn or be typed into the terminal again.
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DurableRuntime } from '../runtimes/herdr/durable-runtime.ts';
import { journalServer } from '../runtimes/herdr/fake-herdr-events.ts';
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
  const env = { HOME: dir, XDG_CONFIG_HOME: dir, CLAUDE_CONFIG_DIR: dir };
  const { state, api } = await journalServer(env);
  const runtime = await DurableRuntime.open(
    {
      env,
      root: dir,
      machine: f.m.id,
      address: 'https://example.org',
      session: 'default',
      automatic: false,
      log: () => {},
    },
    true,
  );
  try {
    await endTurnWithoutReply(f, 'a1');
    f.replies.length = 0;
    f.api.length = 0;
    const { process } = await runtime.start({ kind: 'agy', cwd: dir, title: 'digest' }, 'start');
    state.after = (m) => (m === 'agent.prompt' ? { error: { code: 'agent_prompt_stalled' } } : undefined);
    f.rt.calls.length = 0;
    // Exercise the runtime contract directly. The terminal hook treats any
    // resolved promise (even an uncertain result) as a new turn.
    const ids = new Set<string>();
    const results: unknown[] = [];
    f.rt.of(f.m.id).deliver = async (_, input) => {
      ids.add(input.id);
      const result = await runtime.deliver(process, input);
      results.push(result);
      return result;
    };
    await f.topics.tell(f.t, { id: 'digest:k1', text: '群里有人问周报' }, { digest: true });
    for (let i = 0; i < 3; i++) await f.commit();
    assert.equal(f.t.cot, undefined, 'no COT runs for a turn that never started');
    assert.deepEqual(cotLog(f), []);
    assert.deepEqual(state.inputs, ['群里有人问周报']);
    assert.equal(ids.size, 1);
    assert.ok(results.length);
    for (const result of results) assert.deepEqual(result, { delivered: false, reason: 'uncertain' });
    assert.equal(f.rt.log(f.m.id).inTurn('a1'), false);
    assert.equal(
      runtime.store.read().some((e) => e.type === 'turn.started'),
      false,
    );
  } finally {
    await runtime.stop();
    await api.close();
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
