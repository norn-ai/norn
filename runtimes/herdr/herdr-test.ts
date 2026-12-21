// Tests of the herdr runtime module (herdr.ts): the herdr command line of each operation and how herdr's JSON maps onto norn's runtime
// types (see runtime.ts), against a fake herdr program (see fake-herdr-program.ts), and the agent network against the fake herdr socket
// API (see fake-herdr-api.ts); run with node --test. Nothing here reaches a real herdr or the home directory.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import herdr, { herdrRuntime, herdrSettings } from './herdr.ts';
import { fakeHerdrProgram } from './fake-herdr-program.ts';
import { fakeHerdrApi } from './fake-herdr-api.ts';
import { herdrSocket } from './relay.ts';
import type { HerdrOptions } from './herdr.ts';
import type { FakeAnswer } from './fake-herdr-program.ts';

type Thrown = Error & { code?: string };
const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
// Polls check every 20 ms until it gives something truthy and resolves to that; fails naming what after ms.
async function until<T>(check: () => T, what: string, ms = 5000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end; await later(20)) {
    const value = check();
    if (value) return value;
  }
  assert.fail('timed out waiting until ' + what);
}
// A temporary directory that goes when the test ends.
function tempDir(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'norn-herdr-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
// A herdr runtime of session work whose program is a fake in a temporary directory and whose environment points there. commands() are
// the arguments of the calls so far after --session work.
function fixture(t: TestContext, options: Partial<HerdrOptions> = {}) {
  const dir = tempDir(t);
  const program = fakeHerdrProgram(dir);
  const env = { HOME: dir, XDG_CONFIG_HOME: path.join(dir, 'config') };
  const logs: string[] = [];
  const runtime = herdrRuntime({
    bin: program.bin,
    session: 'work',
    env,
    log: (line) => logs.push(line),
    ...options,
  });
  const commands = () => program.calls().map((call) => call.args.slice(2));
  return { dir, program, env, logs, runtime, commands };
}
const rejectsWith = (code: string, message?: RegExp) => (e: Thrown) =>
  e.code === code && (!message || message.test(e.message));

// An agent of herdr's agent list as a current herdr prints it, and one of an older herdr without replies, requests and tool calls.
const reviewer = {
  pane_id: 'w1:p1',
  workspace_id: 'w1',
  tab_id: 'w1:t1',
  terminal_id: 'term-1',
  agent: 'claude',
  display_agent: 'Claude Code',
  name: 'reviewer',
  agent_session: { source: 'hook', agent: 'claude', kind: 'session_id', value: 's-1' },
  agent_status: 'working',
  focused: false,
  state_change_seq: 7,
  reply_seq: 3,
  tool_call_seq: 11,
  request_ids: [2, 4],
  remote_answers: true,
  cwd: '/home/me',
  foreground_cwd: '/home/me/app',
  revision: 1,
};
const older = {
  pane_id: 'w2:p3',
  workspace_id: 'w2',
  tab_id: 'w2:t2',
  agent: 'codex',
  agent_status: 'idle',
  state_change_seq: 1,
  cwd: '/srv',
};

test('the settings take the program and the session of herdr, by default ~/.local/bin/herdr and default, and refuse what is not a path or a session name', () => {
  assert.deepEqual(herdrSettings(undefined), { bin: '~/.local/bin/herdr', session: 'default' });
  assert.deepEqual(herdrSettings({}), { bin: '~/.local/bin/herdr', session: 'default' });
  assert.deepEqual(herdrSettings({ bin: '/opt/herdr/bin/herdr', session: 'work_2' }), {
    bin: '/opt/herdr/bin/herdr',
    session: 'work_2',
  });
  assert.deepEqual(herdrSettings({ bin: '~/bin/herdr' }), { bin: '~/bin/herdr', session: 'default' });
  for (const settings of ['herdr', [], null, { bin: 'herdr' }, { bin: 3 }, { session: '' }, { session: '../x' }])
    assert.throws(() => herdrSettings(settings), /herdr 运行时的 settings/, JSON.stringify(settings));
});

test('the module is a factory of the runtime named herdr from its settings, and refuses settings that it cannot take', (t) => {
  const context = { env: { HOME: tempDir(t) }, log: () => {} };
  assert.equal(herdr({ bin: '/opt/herdr' }, context).name, 'herdr');
  assert.throws(() => herdr({ session: 'a b' }, context), /settings\.session/);
});

test('list reads the snapshot of the session and gives each agent its reference, kind, name, the directory it works in, the labels of its pane, tab and workspace, its status, claim, session, requests and counters; an older herdr leaves out the counters of replies and tool calls', async (t) => {
  const { runtime, program, commands } = fixture(t);
  const unknown = { pane_id: 'w3:p1', workspace_id: 'w3', tab_id: 'w3:t1', agent_status: 'sleeping' };
  program.answer(['api', 'snapshot'], {
    result: {
      type: 'session_snapshot',
      snapshot: {
        agents: [reviewer, older, unknown],
        panes: [{ pane_id: 'w1:p1', label: 'review pane' }, { pane_id: 'w2:p3' }, { pane_id: 'w3:p1' }],
        tabs: [
          { tab_id: 'w1:t1', label: 'review' },
          { tab_id: 'w2:t2', label: '2' },
          { tab_id: 'w3:t1', label: '' },
        ],
        workspaces: [
          { workspace_id: 'w1', label: '飞书 · team' },
          { workspace_id: 'w2', label: 'misc' },
          { workspace_id: 'w3', label: '' },
        ],
      },
    },
  });
  assert.deepEqual(await runtime.list(), [
    {
      ref: 'w1:p1',
      kind: 'claude',
      kindName: 'Claude Code',
      name: 'reviewer',
      cwd: '/home/me/app',
      labels: ['review pane', 'review', '飞书 · team'],
      status: 'working',
      claimed: true,
      session: 's-1',
      requestIds: [2, 4],
      replySeq: 3,
      toolCallSeq: 11,
      stateSeq: 7,
    },
    {
      ref: 'w2:p3',
      kind: 'codex',
      cwd: '/srv',
      labels: ['misc'],
      status: 'idle',
      claimed: false,
      requestIds: [],
      stateSeq: 1,
    },
    { ref: 'w3:p1', labels: [], status: 'unknown', claimed: false, requestIds: [], stateSeq: 0 },
  ]);
  assert.deepEqual(program.calls()[0].args, ['--session', 'work', 'api', 'snapshot']);
  assert.deepEqual(commands(), [['api', 'snapshot']]);
});

test('list marks an agent hidden when herdr reports it in a hidden workspace and says nothing for a visible one, which herdr reports without the field', async (t) => {
  const { runtime, program } = fixture(t);
  program.answer(['api', 'snapshot'], {
    result: {
      type: 'session_snapshot',
      snapshot: {
        agents: [{ ...reviewer, hidden: true }, older],
        panes: [],
        tabs: [],
        workspaces: [],
      },
    },
  });
  const agents = await runtime.list();
  assert.deepEqual(
    agents.map((a) => [a.ref, a.hidden]),
    [
      ['w1:p1', true],
      ['w2:p3', undefined],
    ],
  );
  assert.equal('hidden' in agents[1], false);
});

test("prompt types the text into the agent's pane and resolves once herdr sees the agent start on it, to the agent as herdr reports it then; herdr's own wait ends 2 s before the call's, so that herdr answers first; herdr's refusals keep their meaning", async (t) => {
  const { runtime, program, commands } = fixture(t);
  program.answer(['agent', 'prompt', 'w2:p3'], { prompted: older, starts: true });
  program.answer(['agent', 'prompt', 'w1:p1'], {
    error: { code: 'agent_blocked', message: 'agent w1:p1 is blocked and requires interactive input' },
  });
  program.answer(['agent', 'prompt', 'w1:p2'], { error: { code: 'agent_not_ready', message: 'not active' } });
  program.answer(['agent', 'prompt', 'w1:p3'], { error: { code: 'agent_not_found', message: 'not found' } });
  program.answer(['agent', 'prompt', 'w1:p4'], { error: { code: 'pane_not_found', message: 'pane not found' } });
  program.answer(['agent', 'prompt', 'w1:p5'], {
    error: { code: 'agent_not_running', message: 'agent is no longer running in the target pane' },
  });
  // The agent started at state_change_seq 2; its stateSeq is one below (see the test of stateSeq below).
  assert.deepEqual(await runtime.prompt({ agent: 'w2:p3', text: 'hello there' }), {
    ref: 'w2:p3',
    kind: 'codex',
    cwd: '/srv',
    status: 'working',
    claimed: false,
    requestIds: [],
    stateSeq: 1,
  });
  await runtime.prompt({ agent: 'w2:p3', text: 'again', timeoutMs: 20000 });
  await assert.rejects(runtime.prompt({ agent: 'w1:p1', text: 'x' }), rejectsWith('agent_blocked', /is blocked/));
  await assert.rejects(runtime.prompt({ agent: 'w1:p2', text: 'x' }), rejectsWith('agent_not_ready'));
  await assert.rejects(runtime.prompt({ agent: 'w1:p3', text: 'x' }), rejectsWith('agent_not_found'));
  await assert.rejects(runtime.prompt({ agent: 'w1:p4', text: 'x' }), rejectsWith('agent_not_found', /pane not found/));
  await assert.rejects(
    runtime.prompt({ agent: 'w1:p5', text: 'x' }),
    rejectsWith('agent_not_found', /no longer running/),
  );
  const waits = (timeoutMs: string) => ['--wait', '--until', 'working', '--until', 'blocked', '--timeout', timeoutMs];
  assert.deepEqual(commands().slice(0, 2), [
    ['agent', 'prompt', 'w2:p3', 'hello there', ...waits('10000')],
    ['agent', 'prompt', 'w2:p3', 'again', ...waits('18000')],
  ]);
});

test('a prompt whose text herdr typed into the terminal but that the agent never started on rejects with prompt_not_started, instead of resolving as if the agent had taken it', async (t) => {
  const { runtime, program } = fixture(t);
  program.answer(['agent', 'prompt', 'w1:p1'], { prompted: { ...reviewer, agent_status: 'idle' }, starts: false });
  await assert.rejects(
    runtime.prompt({ agent: 'w1:p1', text: '话题「评审 MR」回复了' }),
    rejectsWith('prompt_not_started', /no observed working or blocked state/),
  );
});

test('the agent of a prompt has a stateSeq below the one that herdr reports with the start, so that the first list after the prompt that shows the agent idle or done shows the end of its turn: herdr matches the start as it happens, but reports the seq of its next look at the agent, which a short turn may already have ended by', async (t) => {
  const { runtime, program } = fixture(t);
  // herdr saw the agent start, and looked again after the turn had ended: the status is the one that matched, the seq that of the end.
  // Without --wait, herdr answers with the agent as it was once the text went in.
  program.answer(['agent', 'prompt', 'w1:p1', 'x', '--wait'], {
    result: { type: 'agent_prompted', agent: { ...reviewer, agent_status: 'working', state_change_seq: 7 } },
  });
  program.answer(['agent', 'prompt', 'w1:p1'], {
    result: { type: 'agent_prompted', agent: { ...reviewer, agent_status: 'idle', state_change_seq: 6 } },
  });
  program.answer(['api', 'snapshot'], {
    result: {
      type: 'session_snapshot',
      snapshot: {
        agents: [{ ...reviewer, agent_status: 'idle', state_change_seq: 7 }],
        panes: [],
        tabs: [],
        workspaces: [],
      },
    },
  });
  const prompted = await runtime.prompt({ agent: 'w1:p1', text: 'x' });
  const [listed] = await runtime.list();
  assert.equal(listed.status, 'idle');
  assert.ok(prompted.stateSeq < listed.stateSeq, `${prompted.stateSeq} < ${listed.stateSeq}`);
});

test('replies and tool calls are read after a cursor, or all that herdr keeps without one, and map onto norn names', async (t) => {
  const { runtime, program, commands } = fixture(t);
  program.answer(['agent', 'replies'], {
    result: {
      type: 'agent_replies',
      replies: [
        { seq: 4, text: 'done', truncated: false },
        { seq: 5, text: 'long…', truncated: true },
      ],
    },
  });
  program.answer(['agent', 'tool-calls'], {
    result: {
      type: 'agent_tool_calls',
      tool_calls: [
        { seq: 12, tool_call_id: 'c1', phase: 'start', tool_name: 'Bash', title: 'npm test' },
        { seq: 13, tool_call_id: 'c1', phase: 'end', tool_name: 'Bash', failed: true },
        { seq: 14, tool_call_id: 'c2', phase: 'start', tool_name: 'Read' },
      ],
    },
  });
  assert.deepEqual(await runtime.replies({ agent: 'w1:p1', after: 3 }), [
    { seq: 4, text: 'done', truncated: false },
    { seq: 5, text: 'long…', truncated: true },
  ]);
  await runtime.replies({ agent: 'w1:p1' });
  assert.deepEqual(await runtime.toolCalls({ agent: 'w1:p1', after: 11 }), [
    { seq: 12, callId: 'c1', phase: 'start', toolName: 'Bash', title: 'npm test', failed: false },
    { seq: 13, callId: 'c1', phase: 'end', toolName: 'Bash', failed: true },
    { seq: 14, callId: 'c2', phase: 'start', toolName: 'Read', failed: false },
  ]);
  await runtime.toolCalls({ agent: 'w1:p1' });
  assert.deepEqual(commands(), [
    ['agent', 'replies', 'w1:p1', '--after', '3'],
    ['agent', 'replies', 'w1:p1'],
    ['agent', 'tool-calls', 'w1:p1', '--after', '11'],
    ['agent', 'tool-calls', 'w1:p1'],
  ]);
});

test("requests map herdr's permission and question requests onto norn's, with the lists and flags that herdr leaves out when empty or false", async (t) => {
  const { runtime, program, commands } = fixture(t);
  program.answer(['agent', 'requests', 'w1:p1'], {
    result: {
      type: 'agent_requests',
      requests: [
        {
          id: 2,
          kind: 'permission',
          tool_name: 'Bash',
          description: 'Run the tests',
          input_preview: 'npm test',
          decisions: ['allow', 'allow_always', 'deny'],
        },
        { id: 3, kind: 'permission', tool_name: 'Write', input_preview: '{}' },
        {
          id: 4,
          kind: 'question',
          tool_name: 'AskUserQuestion',
          input_preview: '…',
          questions: [
            {
              question: 'Which?',
              header: 'Pick',
              options: [{ label: 'A', description: 'the first' }, { label: 'B' }],
              multi_select: true,
            },
            { question: 'Why?' },
          ],
        },
      ],
    },
  });
  assert.deepEqual(await runtime.requests({ agent: 'w1:p1' }), [
    {
      id: 2,
      kind: 'permission',
      toolName: 'Bash',
      description: 'Run the tests',
      inputPreview: 'npm test',
      decisions: ['allow', 'allow_always', 'deny'],
    },
    { id: 3, kind: 'permission', toolName: 'Write', inputPreview: '{}', decisions: [] },
    {
      id: 4,
      kind: 'question',
      toolName: 'AskUserQuestion',
      inputPreview: '…',
      questions: [
        {
          question: 'Which?',
          header: 'Pick',
          options: [{ label: 'A', description: 'the first' }, { label: 'B' }],
          multiSelect: true,
        },
        { question: 'Why?', options: [], multiSelect: false },
      ],
    },
  ]);
  assert.deepEqual(commands(), [['agent', 'requests', 'w1:p1']]);
});

test('answer gives herdr a decision with its message, or the answers to the questions as JSON; a request that is gone is request_not_found', async (t) => {
  const { runtime, program, commands } = fixture(t);
  program.answer(['agent', 'answer', 'w1:p1', '9'], { error: { code: 'request_not_found', message: 'no request 9' } });
  program.answer(['agent', 'answer'], { result: { type: 'agent_request_answered' } });
  await runtime.answer({ agent: 'w1:p1', request: 2, answer: { decision: 'allow' } });
  await runtime.answer({
    agent: 'w1:p1',
    request: 3,
    answer: { decision: 'deny', message: '用户在飞书中拒绝了这次操作' },
  });
  await runtime.answer({
    agent: 'w1:p1',
    request: 4,
    answer: { answers: { 'Which?': ['A', 'B'], 'Why?': ['because'] } },
  });
  await assert.rejects(
    runtime.answer({ agent: 'w1:p1', request: 9, answer: { decision: 'allow_always' } }),
    rejectsWith('request_not_found', /no request 9/),
  );
  assert.deepEqual(commands(), [
    ['agent', 'answer', 'w1:p1', '2', '--decision', 'allow'],
    ['agent', 'answer', 'w1:p1', '3', '--decision', 'deny', '--message', '用户在飞书中拒绝了这次操作'],
    ['agent', 'answer', 'w1:p1', '4', '--answers', '{"Which?":["A","B"],"Why?":["because"]}'],
    ['agent', 'answer', 'w1:p1', '9', '--decision', 'allow_always'],
  ]);
});

test("interrupt sends Esc to the agent's pane, close closes the pane, and claim and release turn the remote answers of the pane on and off", async (t) => {
  const { runtime, program, commands } = fixture(t);
  program.answer([], { result: { type: 'ok' } });
  await runtime.interrupt({ agent: 'w1:p1' });
  await runtime.close({ agent: 'w1:p1' });
  await runtime.claim({ agent: 'w1:p2' });
  await runtime.release({ agent: 'w1:p2' });
  assert.deepEqual(commands(), [
    ['agent', 'send-keys', 'w1:p1', 'esc'],
    ['pane', 'close', 'w1:p1'],
    ['pane', 'remote-answers', 'w1:p2', 'on'],
    ['pane', 'remote-answers', 'w1:p2', 'off'],
  ]);
});

const started = (paneId = 'w5:p1'): FakeAnswer => ({
  result: { type: 'agent_started', agent: { pane_id: paneId } },
});
const startParams = {
  kind: 'claude' as const,
  name: 'feishu-7',
  cwd: '/srv/topics/7',
  group: '飞书 · team',
  title: 'Fix the build',
  command: ['--model', 'opus', '--permission-mode', 'auto'],
};
const agentStart = (cwd = '/srv/topics/7') => [
  'agent',
  'start',
  'feishu-7',
  '--kind',
  'claude',
  '--cwd',
  cwd,
  '--hidden',
  '--label',
  '飞书 · team · Fix the build',
  '--timeout',
  '60000',
  '--',
  '--model',
  'opus',
  '--permission-mode',
  'auto',
];

test('start launches the agent in a hidden workspace labelled "<group> · <title>" in the directory (with ~/ expanded), passes the command after --, and resolves to its pane', async (t) => {
  const { runtime, program, commands } = fixture(t);
  program.answer(['agent', 'start'], started('w5:p1'), { times: 1 });
  program.answer(['agent', 'start'], started('w6:p1'));
  assert.equal(await runtime.start(startParams), 'w5:p1');
  assert.equal(await runtime.start({ ...startParams, cwd: '~/work/7' }), 'w6:p1');
  assert.deepEqual(commands(), [agentStart('/srv/topics/7'), agentStart(os.homedir() + '/work/7')]);
});

test('start rejects with runtime_invalid_response when herdr succeeds without reporting the agent pane', async (t) => {
  const { runtime, program } = fixture(t);
  program.answer(['agent', 'start'], { result: { type: 'agent_started' } });
  await assert.rejects(runtime.start(startParams), rejectsWith('runtime_invalid_response'));
});

test('start tries again while herdr finds the shell of the new workspace busy, and gives up after busyWaitMs', async (t) => {
  const busy: FakeAnswer = { error: { code: 'agent_pane_busy', message: 'pane w1:p7 is busy' } };
  const patient = fixture(t);
  patient.program.answer(['agent', 'start'], busy, { times: 2 });
  patient.program.answer(['agent', 'start'], started('w5:p1'));
  assert.equal(await patient.runtime.start(startParams), 'w5:p1');
  assert.deepEqual(patient.commands(), [agentStart(), agentStart(), agentStart()]);

  const hurried = fixture(t, { busyWaitMs: 300 });
  hurried.program.answer(['agent', 'start'], busy);
  await assert.rejects(hurried.runtime.start(startParams), rejectsWith('runtime_refused', /is busy/));
  assert.ok(hurried.commands().length >= 2, String(hurried.commands().length));
  assert.ok(hurried.commands().every((args) => args[0] === 'agent' && args[1] === 'start'));
});

test('start counts an agent that waits for a confirmation before it takes prompts as started; any other failure that kept a pane closes it and rejects with the code of the failure', async (t) => {
  const waiting = fixture(t);
  waiting.program.answer(['agent', 'start'], {
    error: { code: 'agent_not_ready', message: 'not ready in 60s', pane_id: 'w5:p1', workspace_id: 'w5' },
  });
  assert.equal(await waiting.runtime.start(startParams), 'w5:p1');
  assert.deepEqual(waiting.commands(), [agentStart()]);

  const failing = fixture(t);
  failing.program.answer(['agent', 'start'], {
    error: { code: 'agent_start_failed', message: 'claude exited', pane_id: 'w5:p2', workspace_id: 'w5' },
  });
  failing.program.answer(['pane', 'close'], { error: { code: 'pane_not_found', message: 'pane not found' } });
  await assert.rejects(failing.runtime.start(startParams), rejectsWith('runtime_refused', /claude exited/));
  assert.deepEqual(failing.commands(), [agentStart(), ['pane', 'close', 'w5:p2']]);
  assert.match(failing.logs.join('\n'), /w5:p2.*pane not found/);

  const refused = fixture(t);
  refused.program.answer(['agent', 'start'], {
    error: { code: 'agent_name_taken', message: 'name taken' },
  });
  await assert.rejects(refused.runtime.start(startParams), rejectsWith('runtime_refused', /name taken/));
  assert.deepEqual(refused.commands(), [agentStart()]);
});

test("start's timeoutMs covers the whole start, retries included", async (t) => {
  const { runtime, program } = fixture(t);
  program.answer(
    ['agent', 'start'],
    { error: { code: 'agent_pane_busy', message: 'pane is busy' } },
    { times: 1, sleepMs: 700 },
  );
  program.answer(['agent', 'start'], started('w5:p1'), { sleepMs: 3000 });
  const began = Date.now();
  await assert.rejects(runtime.start({ ...startParams, timeoutMs: 1400 }), rejectsWith('timed_out'));
  const took = Date.now() - began;
  assert.ok(took >= 1300 && took < 2200, String(took));
});

test('a herdr that does not run, a program that is missing, output that is not JSON, a failure without herdr’s error line, a code that norn does not know and a command past its timeout reject with norn’s codes', async (t) => {
  const { runtime, program } = fixture(t);
  program.answer(['agent', 'prompt', 'w1:p1'], {
    error: { code: 'server_not_running', message: 'no herdr server is running at /x/herdr.sock' },
  });
  program.answer(['agent', 'prompt', 'w1:p2'], { stdout: 'not json\n' });
  program.answer(['agent', 'prompt', 'w1:p3'], { stderr: 'agent prompt requires text\n', exit: 2 });
  program.answer(['agent', 'prompt', 'w1:p4'], { error: { code: 'agent_name_taken', message: 'name taken' } });
  program.answer(['agent', 'prompt', 'w1:p5'], { error: { code: 'timeout', message: 'submission timed out' } });
  program.answer(['agent', 'prompt', 'w1:p6'], { result: { type: 'ok' } }, { sleepMs: 2000 });
  const prompt = (agent: string, timeoutMs?: number) => runtime.prompt({ agent, text: 'x', timeoutMs });
  await assert.rejects(prompt('w1:p1'), rejectsWith('runtime_unreachable', /no herdr server/));
  await assert.rejects(prompt('w1:p2'), rejectsWith('runtime_invalid_response'));
  await assert.rejects(prompt('w1:p3'), rejectsWith('runtime_refused', /requires text/));
  await assert.rejects(prompt('w1:p4'), rejectsWith('runtime_refused', /^name taken$/));
  await assert.rejects(prompt('w1:p5'), rejectsWith('timed_out', /submission timed out/));
  await assert.rejects(prompt('w1:p6', 300), rejectsWith('timed_out', /0\.3 秒内没有结束/));
  const missing = herdrRuntime({ bin: '/nonexistent/herdr', session: 'work', env: {}, log: () => {} });
  await assert.rejects(missing.list(), rejectsWith('runtime_unreachable', /nonexistent/));
});

test('herdr runs without the HERDR_* variables of the environment that the client gives, which would point it at another pane or server, and with the rest of it', async (t) => {
  const { program, env } = fixture(t);
  const leaky = herdrRuntime({
    bin: program.bin,
    session: 'work',
    env: { ...env, HERDR_PANE_ID: 'w9:p9', HERDR_SOCKET_PATH: '/x.sock', HERDR_SESSION: 'other', KEEP: '1' },
    log: () => {},
  });
  program.answer([], { result: { type: 'ok' } });
  await leaky.claim({ agent: 'w1:p1' });
  const seen = program.calls()[0].env;
  assert.equal(seen.KEEP, '1');
  assert.equal(seen.HOME, env.HOME);
  assert.deepEqual(
    Object.keys(seen).filter((key) => key.startsWith('HERDR_')),
    [],
  );
});

test('params that are not as the interface has them are refused as invalid_params before herdr runs', async (t) => {
  const { runtime, program, commands } = fixture(t);
  program.answer([], { result: { type: 'ok' } });
  const refusals = [
    () => runtime.prompt({ agent: '', text: 'x' }),
    () => runtime.prompt({ agent: 'w1:p1', text: 3 as unknown as string }),
    () => runtime.replies({ agent: 'w1:p1', after: -1 }),
    () => runtime.toolCalls({ agent: 'w1:p1', after: 1.5 }),
    () => runtime.answer({ agent: 'w1:p1', request: 2, answer: { decision: 'maybe' as 'allow' } }),
    () => runtime.answer({ agent: 'w1:p1', request: 2, answer: { answers: { q: 'A' as unknown as string[] } } }),
    () => runtime.answer({ agent: 'w1:p1', request: 'x' as unknown as number, answer: { decision: 'allow' } }),
    () => runtime.start({ ...startParams, cwd: 'relative/dir' }),
    () => runtime.start({ ...startParams, command: 'claude' as unknown as string[] }),
    () => runtime.start({ ...startParams, group: '' }),
  ];
  for (const refusal of refusals) await assert.rejects(refusal, rejectsWith('invalid_params'));
  assert.deepEqual(commands(), []);
});

test("caller finds the agent of a process in herdr's pane of the session of the runtime, and says why there is none in another session or outside herdr", (t) => {
  const { runtime } = fixture(t);
  const inDefault = herdrRuntime({ ...herdrSettings({}), env: {}, log: () => {} });
  assert.deepEqual(runtime.caller({ HERDR_PANE_ID: 'w1:p2', HERDR_SESSION: 'work' }), { agent: 'w1:p2' });
  assert.deepEqual(inDefault.caller({ HERDR_PANE_ID: 'w1:p2' }), { agent: 'w1:p2' });
  const other = runtime.caller({ HERDR_PANE_ID: 'w1:p2' });
  assert.ok('reason' in other && /session default/.test(other.reason) && /session work/.test(other.reason));
  const outside = inDefault.caller({ HOME: '/home/me' });
  assert.ok('reason' in outside && /HERDR_PANE_ID/.test(outside.reason));
});

test('the network lists the agents of the session as herdr prints them, for the agents of other machines', async (t) => {
  const { runtime, program, commands } = fixture(t);
  const listed = { result: { type: 'agent_list', agents: [reviewer, older] } };
  program.answer(['agent', 'list'], listed, { times: 1 });
  program.answer(['agent', 'list'], { error: { code: 'server_not_running', message: 'no server' } });
  assert.deepEqual(await runtime.network!.agents({ timeoutMs: 3000 }), [reviewer, older]);
  assert.deepEqual(commands(), [['agent', 'list']]);
  await assert.rejects(runtime.network!.agents(), rejectsWith('runtime_unreachable'));
});

test('the network registers the relay with the herdr of the session under the machine name it joins as, runs requests and delivers notices on that herdr, leaves when asked, and rejects with norn’s codes', async (t) => {
  const { runtime, env } = fixture(t);
  const network = runtime.network!;
  t.after(() => network.leave());
  let answer: object | string | null = { result: { type: 'agent_info' } };
  const socket = await fakeHerdrApi(herdrSocket('work', env), { answer: () => answer });
  t.after(() => socket.close());
  network.join('machine-a', () => null);
  await until(() => socket.relay, 'the relay registers');
  assert.deepEqual(socket.registrations, ['machine-a']);
  network.join('machine-a', () => null);
  await later(100);
  assert.deepEqual(socket.registrations, ['machine-a']);

  const request = { id: 'cli:agent:get', method: 'agent.get', params: { target: 'reviewer' } };
  assert.deepEqual(await network.run({ request }), { id: 'cli:agent:get', result: { type: 'agent_info' } });
  const notice = { pane_id: 'w1:p1', agent: 'claude', call_id: 3, text: 'call 3 finished' };
  await network.deliver({ notice });
  assert.deepEqual(socket.requests.at(-1), {
    id: 'relay:notice',
    method: 'agent.deliver_call_notice',
    params: notice,
  });

  answer = 'not json';
  await assert.rejects(network.run({ request }), rejectsWith('runtime_invalid_response'));
  answer = null;
  await assert.rejects(network.deliver({ notice }), rejectsWith('runtime_unreachable'));
  await assert.rejects(network.run({ request: 'x' as unknown as object }), rejectsWith('invalid_params'));
  await assert.rejects(network.deliver({ notice: { text: 'x' } as typeof notice }), rejectsWith('invalid_params'));

  network.leave();
  await until(() => !socket.relay, 'the relay leaves');
  const elsewhere = herdrRuntime({ bin: '/x', session: 'gone', env, log: () => {} });
  await assert.rejects(elsewhere.network!.run({ request }), rejectsWith('runtime_unreachable'));
});
