// Tests of the herdr runtime module (herdr.ts): the herdr command line of each operation and how herdr's JSON maps onto norn's runtime
// types (see runtime.ts), against a fake herdr program (see fake-herdr-program.ts), and the agent network against the fake herdr socket
// API (see fake-herdr-api.ts); run with node --test. Nothing here reaches a real herdr or the home directory.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import herdr, { herdrQueries, herdrSettings } from './herdr.ts';
import { fakeHerdrProgram } from './fake-herdr-program.ts';
import { fakeHerdrApi } from './fake-herdr-api.ts';
import { herdrSocket } from './relay.ts';
import type { HerdrOptions } from './herdr.ts';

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
  const runtime = herdrQueries({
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
  assert.deepEqual(herdrSettings(undefined), { bin: '~/.local/bin/herdr', session: 'default', update: false });
  assert.deepEqual(herdrSettings({}), { bin: '~/.local/bin/herdr', session: 'default', update: false });
  assert.deepEqual(herdrSettings({ bin: '/opt/herdr/bin/herdr', session: 'work_2' }), {
    bin: '/opt/herdr/bin/herdr',
    session: 'work_2',
    update: false,
  });
  assert.deepEqual(herdrSettings({ bin: '~/bin/herdr' }), { bin: '~/bin/herdr', session: 'default', update: false });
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

test('a herdr that does not run, a program that is missing, output that is not JSON, a failure without herdr’s error line, a code that norn does not know and a command past its timeout reject with norn’s codes', async (t) => {
  const { runtime, program } = fixture(t);
  program.answer(['agent', 'replies', 'w1:p1'], {
    error: { code: 'server_not_running', message: 'no herdr server is running at /x/herdr.sock' },
  });
  program.answer(['agent', 'replies', 'w1:p2'], { stdout: 'not json\n' });
  program.answer(['agent', 'replies', 'w1:p3'], { stderr: 'agent replies requires target\n', exit: 2 });
  program.answer(['agent', 'replies', 'w1:p4'], { error: { code: 'agent_name_taken', message: 'name taken' } });
  program.answer(['agent', 'replies', 'w1:p5'], { error: { code: 'timeout', message: 'submission timed out' } });
  program.answer(['agent', 'replies', 'w1:p6'], { result: { type: 'ok' } }, { sleepMs: 2000 });
  const query = (agent: string, timeoutMs?: number) => runtime.replies({ agent, timeoutMs });
  await assert.rejects(query('w1:p1'), rejectsWith('runtime_unreachable', /no herdr server/));
  await assert.rejects(query('w1:p2'), rejectsWith('runtime_invalid_response'));
  await assert.rejects(query('w1:p3'), rejectsWith('runtime_refused', /requires target/));
  await assert.rejects(query('w1:p4'), rejectsWith('runtime_refused', /^name taken$/));
  await assert.rejects(query('w1:p5'), rejectsWith('timed_out', /submission timed out/));
  await assert.rejects(query('w1:p6', 300), rejectsWith('timed_out', /0\.3 秒内没有结束/));
  const missing = herdrQueries({ bin: '/nonexistent/herdr', session: 'work', env: {}, log: () => {} });
  await assert.rejects(missing.list(), rejectsWith('runtime_unreachable', /nonexistent/));
});

test('herdr runs without the HERDR_* variables of the environment that the client gives, which would point it at another pane or server, and with the rest of it', async (t) => {
  const { program, env } = fixture(t);
  const leaky = herdrQueries({
    bin: program.bin,
    session: 'work',
    env: { ...env, HERDR_PANE_ID: 'w9:p9', HERDR_SOCKET_PATH: '/x.sock', HERDR_SESSION: 'other', KEEP: '1' },
    log: () => {},
  });
  program.answer([], { result: { replies: [] } });
  await leaky.replies({ agent: 'w1:p1' });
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
    () => runtime.replies({ agent: '' }),
    () => runtime.replies({ agent: 'w1:p1', after: -1 }),
    () => runtime.toolCalls({ agent: 'w1:p1', after: 1.5 }),
  ];
  for (const refusal of refusals) await assert.rejects(refusal, rejectsWith('invalid_params'));
  assert.deepEqual(commands(), []);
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
  const elsewhere = herdrQueries({ bin: '/x', session: 'gone', env, log: () => {} });
  await assert.rejects(elsewhere.network!.run({ request }), rejectsWith('runtime_unreachable'));
});

test('the CLI adapter has no path for unguarded pane operations', (t) => {
  const { runtime } = fixture(t);
  assert.deepEqual(Object.keys(runtime).sort(), ['list', 'network', 'replies', 'requests', 'toolCalls']);
});
