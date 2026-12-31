import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { serve } from '../../machines/client.ts';
import { CommandWatch } from '../../machines/command-watch.ts';
import type { ControlApi, Peer } from '../../machines/link.ts';
import type { Kind } from '../../machines/contracts.ts';
import { removeDir } from '../../testing/fixtures.ts';
import { launchArgs } from './launch.ts';

// The hook that Bridge gives each kind of agent (see command-hook.ts), run as the agent runs it, with the events that the agents write (see
// agent-hooks.ts for where their formats come from), against the socket of a client. No agent runs here.

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'norn-hook-')));
const home = path.join(root, 'home');
const bin = path.join(root, 'bin');
for (const dir of [home, bin]) fs.mkdirSync(dir);
process.env.HOME = home;
fs.writeFileSync(path.join(bin, 'agy'), '#!/bin/sh\necho 1.6.7\n', { mode: 0o755 });
test.after(() => removeDir(root));

const kinds = ['claude', 'codex', 'agy'] as const;
const events: Record<Kind, (command: string) => object> = {
  claude: (command) => ({
    session_id: 's-claude',
    transcript_path: '/home/u/.claude/projects/x/s-claude.jsonl',
    cwd: '/work',
    permission_mode: 'bypassPermissions',
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_input: { command, description: '发布' },
    tool_use_id: 'toolu_1',
  }),
  codex: (command) => ({
    cwd: '/work',
    hook_event_name: 'PreToolUse',
    model: 'm',
    permission_mode: 'bypassPermissions',
    session_id: 's-codex',
    tool_input: { command },
    tool_name: 'Bash',
    tool_use_id: 'call_1',
    transcript_path: null,
    turn_id: 't',
  }),
  agy: (command) => ({
    conversationId: 's-agy',
    workspacePaths: ['/work'],
    hookEventName: 'PreToolUse',
    cwd: '/work',
    toolCall: { id: 'toolu_1', name: 'run_command', args: { CommandLine: command, Cwd: '/work' } },
    stepIdx: 7,
  }),
};
// What the agent of each kind reads when nothing is against its command: nothing, or for Antigravity an object without a decision.
const nothing: Record<Kind, string> = { claude: '', codex: '', agy: '{}\n' };

// The command of the hook that kind runs before a shell command, out of what Bridge starts the agent with.
async function hookOf(kind: Kind) {
  const dir = path.join(root, 'work-' + kind);
  fs.mkdirSync(dir, { recursive: true });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
  const { args } = await launchArgs(env, { kind, dir, commandHook: true, timeoutMs: 20000 });
  const json = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));
  if (kind === 'claude') return json(args[args.indexOf('--settings') + 1]).hooks.PreToolUse[0].hooks[0].command;
  if (kind === 'agy') {
    const [plugin]: any[] = Object.values(json(path.join(dir, '.agents/plugins/norn-before-command/hooks.json')));
    return plugin.PreToolUse[0].hooks[0].command;
  }
  const override = args.find((x) => x.startsWith('hooks.PreToolUse='))!;
  return JSON.parse(/command=("(?:[^"\\]|\\.)*")/.exec(override)![1]);
}

async function runHook(kind: Kind, input: string, env: NodeJS.ProcessEnv = {}, command?: string) {
  const p = spawn('/bin/sh', ['-c', command ?? (await hookOf(kind))], {
    env: { PATH: process.env.PATH, HOME: home, HERDR_PANE_ID: 'w1:p1', HERDR_SESSION: 'team', ...env },
  });
  let out = '',
    err = '';
  p.stdout.setEncoding('utf8').on('data', (d) => (out += d));
  p.stderr.setEncoding('utf8').on('data', (d) => (err += d));
  p.stdin.on('error', () => {});
  p.stdin.end(input);
  const code = await new Promise((r) => p.once('close', r));
  return { code, out, err };
}

// The socket of a client whose control plane watches deployctl release and stops each command that matches.
async function client(t: test.TestContext) {
  const socket = path.join(fs.mkdtempSync(path.join(root, 's-')), 'client.sock');
  const f = { socket, stop: '先看「合并发布」："一次" 发完\n不要逐个机房', found: [] as NodeJS.ProcessEnv[] };
  const peer = {
    call: async (method: string) =>
      method === 'commandWatch' ? { watched: [{ id: 'e1', words: ['deployctl', 'release'] }] } : { stop: f.stop },
  } as unknown as Peer<ControlApi>;
  const watch = new CommandWatch({ peer: () => peer });
  await watch.refresh();
  const server = await serve(
    socket,
    () => peer,
    async ({ env }) => {
      f.found.push(env);
      return { process: 'p1' };
    },
    { answerHook: (...event) => watch.answer(...event) },
  );
  t.after(() => server.close());
  return Object.assign(f, { server });
}

test('the hook of each kind of agent refuses a command that matches, in the format of the agent, with the reason whole', async (t) => {
  const f = await client(t);
  for (const kind of kinds) {
    const { code, out, err } = await runHook(kind, JSON.stringify(events[kind]('deployctl release api')), {
      BRIDGE_CLIENT_SOCKET: f.socket,
    });
    assert.deepEqual([code, err], [0, ''], kind);
    const refusal = JSON.parse(out);
    if (kind === 'agy') assert.deepEqual(refusal, { decision: 'deny', reason: f.stop });
    else
      assert.deepEqual(refusal.hookSpecificOutput, {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: f.stop,
      });
  }
  // The runtime finds the agent by its pane and its session of Herdr.
  assert.deepEqual(
    f.found,
    kinds.map(() => ({ HERDR_PANE_ID: 'w1:p1', HERDR_SESSION: 'team' })),
  );
});

test('the hook has nothing to say of any other command, however long, nor of an event of a format that nobody knows', async (t) => {
  const f = await client(t);
  for (const kind of kinds)
    for (const input of [
      JSON.stringify(events[kind]('ls')),
      JSON.stringify(events[kind]("cat > notes <<'E'\n" + '第一行\n'.repeat(200000) + 'E')),
      'not JSON',
      '',
    ])
      assert.deepEqual(
        await runHook(kind, input, { BRIDGE_CLIENT_SOCKET: f.socket }),
        { code: 0, out: nothing[kind], err: '' },
        kind + input.slice(0, 200),
      );
  assert.deepEqual(f.found, []);
});

test('the hook lets every command run without a word when it cannot reach the client: no client, one that is gone or fails, an agent outside Herdr, a machine without curl, and a hook whose program is gone', async (t) => {
  const f = await client(t);
  const gone = path.join(root, 'gone.sock');
  // The socket of a client that was killed: the file is there and nobody listens.
  const killed = spawn(process.execPath, [
    '-e',
    `require('node:net').createServer().listen(${JSON.stringify(gone)}, () => process.kill(process.pid, 'SIGKILL'))`,
  ]);
  await new Promise((r) => killed.once('close', r));
  assert.ok(fs.existsSync(gone));
  const failing = path.join(root, 'failing.sock');
  const broken = net.createServer((c) => c.on('error', () => {}).end('HTTP/1.1 500 no\r\n\r\nstack trace'));
  await new Promise<void>((r) => broken.listen(failing, r));
  t.after(() => broken.close());
  const without = path.join(root, 'without-curl');
  fs.mkdirSync(without);
  for (const program of ['sh', 'cat']) fs.symlinkSync('/bin/' + program, path.join(without, program));

  for (const kind of kinds) {
    const input = JSON.stringify(events[kind]('deployctl release api'));
    const passed = { code: 0, out: nothing[kind], err: '' };
    for (const env of [
      { BRIDGE_CLIENT_SOCKET: path.join(root, 'nothing.sock') },
      { BRIDGE_CLIENT_SOCKET: gone },
      { BRIDGE_CLIENT_SOCKET: failing },
      { BRIDGE_CLIENT_SOCKET: f.socket, HERDR_PANE_ID: undefined },
      { BRIDGE_CLIENT_SOCKET: f.socket, PATH: without },
      // Without the variable the client is where it is without it, and none is there.
      {},
    ])
      assert.deepEqual(await runHook(kind, input, env), passed, kind + JSON.stringify(env));
    const command = await hookOf(kind);
    fs.rmSync(path.join(home, '.local/share/herdr-bridge/hooks/before-command.sh'));
    const { code, out, err } = await runHook(kind, input, { BRIDGE_CLIENT_SOCKET: f.socket }, command);
    assert.deepEqual([code, out, err], [0, '', '']);
  }
});

test('a client that takes the event and never answers keeps a command waiting for a few seconds only', async (t) => {
  const socket = path.join(root, 'silent.sock');
  const silent = net.createServer((c) => c.on('error', () => {}).resume());
  await new Promise<void>((r) => silent.listen(socket, r));
  t.after(() => silent.close());
  const before = Date.now();
  const input = JSON.stringify(events.claude('deployctl release api'));
  assert.deepEqual(await runHook('claude', input, { BRIDGE_CLIENT_SOCKET: socket }), { code: 0, out: '', err: '' });
  assert.ok(Date.now() - before < 9000, '在 Agent 自己的 10 秒时限之前放行');
});
