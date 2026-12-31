import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { launchArgs } from './launch.ts';
const methods = ({ env }: { env: NodeJS.ProcessEnv }) => env;
import { denial } from './command-guard.ts';
import { hasAgyConversation } from '../../machines/transcript.ts';
import type { Kind, PermissionMode } from '../../machines/contracts.ts';
// The launch preparation of the client (see launch.ts) and the hook that restricts the commands of Claude (see command-guard.ts). The client
// reads the home directory from the environment of the process, so the tests set HOME once, before any of them runs. The environment of
// the client has none of the developer's CLAUDE_CONFIG_DIR and CODEX_HOME, which would lead it past that home to their Claude and Codex.
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-launch-'))),
  home = path.join(root, 'home');
fs.mkdirSync(home);
process.env.HOME = home;
// The client asks agy for its conversations before it resumes one (see hasAgyConversation in transcript.ts), and it finds agy on the PATH
// of its environment. The agy of the developer's machine must never run here, so every environment of this file puts a fake agy in front
// of the inherited PATH: it appends its arguments as one line to agyCalls, prints agyListing and exits with the status in agyStatus, which
// fakeAgy sets for a test.
const fakeBin = path.join(root, 'bin'),
  agyCalls = path.join(root, 'agy-calls'),
  agyListing = path.join(root, 'agy-listing'),
  agyStatus = path.join(root, 'agy-status');
fs.mkdirSync(fakeBin);
fs.writeFileSync(
  path.join(fakeBin, 'agy'),
  [
    '#!/bin/sh',
    `printf '%s\\n' "$*" >> '${agyCalls}'`,
    `cat '${agyListing}' 2>/dev/null`,
    `exit "$(cat '${agyStatus}' 2>/dev/null || echo 0)"`,
  ].join('\n') + '\n',
  { mode: 0o755 },
);
function fakeAgy(listing: string, status = 0) {
  fs.writeFileSync(agyListing, listing);
  fs.writeFileSync(agyStatus, String(status));
  fs.rmSync(agyCalls, { force: true });
}
const agyCallsMade = () =>
  fs.existsSync(agyCalls) ? fs.readFileSync(agyCalls, 'utf8').split('\n').filter(Boolean) : [];
const { CLAUDE_CONFIG_DIR: _claude, CODEX_HOME: _codex, ...inherited } = process.env;
const env = {
  ...inherited,
  PATH: `${fakeBin}:${inherited.PATH}`,
  LC_ALL: 'C',
  GIT_CONFIG_GLOBAL: path.join(root, 'gitconfig'),
  GIT_CONFIG_SYSTEM: '/dev/null',
};
fs.writeFileSync(env.GIT_CONFIG_GLOBAL, '[user]\n name = t\n email = t@example.com\n[init]\n defaultBranch = main\n');
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
const client = methods({ env });
type Launch = {
  kind: Kind;
  model?: string;
  permissionMode?: PermissionMode;
  allowedCommands?: string[];
  dir: string;
  resume?: string;
  prompt?: string;
  commandHook?: boolean;
};
const prepare = (p: Launch, c = client) => launchArgs(c, { ...p, timeoutMs: 20000 });
const launch = async (p: Launch, c = client) => (await prepare(p, c)).args;
const claudeJson = path.join(home, '.claude.json'),
  readJson = (f = claudeJson) => JSON.parse(fs.readFileSync(f, 'utf8'));
const dir = (name: string) => {
  const d = path.join(root, name);
  fs.mkdirSync(d, { recursive: true });
  return d;
};
// A repository with one commit and a linked worktree of it, both in a directory of this test.
function repo(name: string) {
  const main = dir(name + '/main');
  git(main, 'init', '-q');
  git(main, 'commit', '-q', '--allow-empty', '-m', 'x');
  const tree = path.join(root, name, 'tree');
  git(main, 'worktree', 'add', '-q', '-b', 'topic', tree);
  return { main, tree };
}
// The settings of a restricted Claude, which the launch arguments name as a file: the file is the content of the settings.
const settingsOf = (args: string[]) => JSON.parse(fs.readFileSync(args[args.indexOf('--settings') + 1], 'utf8'));
const guard = path.join(home, '.local/share/herdr-bridge/hooks/command-guard.ts');

test('the hook lets through exactly the commands that are an allowed command with arguments that have no shell metacharacter, and says why for the others', () => {
  for (const c of [
    'helper --help',
    'helper messages --since 1d',
    'helper',
    'helper  search "a b" --limit 5',
    'helper a-b_c/d.e=f',
    'helper\tx',
  ])
    assert.equal(denial(c, ['helper']), null, c);
  for (const c of [
    'rm -rf /',
    'helper x; rm y',
    'helper $(id)',
    'helper `id`',
    'helper x | sh',
    'helper x && y',
    'helper x & y',
    'helper >f',
    'helper <f',
    'helper (x)',
    'helper x\\\ny',
    'echo helper',
    'helperx',
    'helper-x --help',
    ' helper',
    'helper\nrm -rf /',
    'helper x\nrm y',
    'helper\r\nrm',
    '',
    '/usr/bin/helper x',
    'sudo helper x',
  ])
    assert.equal(typeof denial(c, ['helper']), 'string', JSON.stringify(c));
  assert.equal(denial(5, ['helper']) !== null, true);
  assert.equal(denial(undefined, ['helper']) !== null, true);
  // Several allowed commands, a command with a dot in its name that is not a pattern, and none allowed.
  assert.equal(denial('lark.cli x', ['helper', 'lark.cli']), null);
  assert.equal(typeof denial('larkXcli x', ['lark.cli']), 'string');
  assert.equal(typeof denial('helper x', []), 'string');
});
test('the hook program answers a PreToolUse event of Bash with the decision on stdout, and says nothing for another tool', () => {
  const commandsFile = path.join(root, 'guard-commands.json');
  fs.writeFileSync(commandsFile, JSON.stringify(['helper']));
  const run = (input: object | string) =>
    spawnSync(process.execPath, [path.join(import.meta.dirname, 'command-guard.ts'), commandsFile], {
      input: typeof input === 'string' ? input : JSON.stringify(input),
      encoding: 'utf8',
    });
  const decide = (command: string) => {
    const r = run({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout).hookSpecificOutput;
  };
  for (const c of ['helper --help', 'helper messages --since 1d'])
    assert.deepEqual(
      Object.assign({}, decide(c), { permissionDecisionReason: '' }),
      { hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: '' },
      c,
    );
  for (const c of ['rm -rf /', 'helper x; rm y', 'helper $(id)', 'echo helper', 'helperx']) {
    const d = decide(c);
    assert.equal(d.permissionDecision, 'deny', c);
    assert.match(d.permissionDecisionReason, /helper/, c);
  }
  const other = run({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: '/etc/passwd' } });
  assert.equal(other.status, 0);
  assert.equal(other.stdout, '');
  // An event that is not JSON blocks the tool by the exit status, which Claude reads as a refusal.
  const bad = run('not json');
  assert.equal(bad.status, 2);
  assert.notEqual(bad.stderr, '');
});
test('Claude gets its permission mode, which defaults, and its model with the setting that makes the model available; nothing else without a restriction', async () => {
  const d = dir('plain');
  assert.deepEqual(await launch({ kind: 'claude', dir: d }), ['--permission-mode', 'default']);
  assert.deepEqual(await launch({ kind: 'claude', permissionMode: 'auto', dir: d }), ['--permission-mode', 'auto']);
  assert.deepEqual(await launch({ kind: 'claude', permissionMode: 'auto', model: 'Seed-2.0', dir: d }), [
    '--permission-mode',
    'auto',
    '--model',
    'Seed-2.0',
    '--settings',
    '{"availableModels":["Seed-2.0"]}',
  ]);
});
test('bypassPermissions is passed as it is, and a hook that denies a command still holds under it, since the hook runs before the permission mode is looked at', async () => {
  const d = dir('bypass');
  assert.deepEqual(await launch({ kind: 'claude', permissionMode: 'bypassPermissions', dir: d }), [
    '--permission-mode',
    'bypassPermissions',
  ]);
  const args = await launch({
    kind: 'claude',
    permissionMode: 'bypassPermissions',
    allowedCommands: ['helper'],
    dir: d,
  });
  assert.deepEqual(args.slice(0, 2), ['--permission-mode', 'bypassPermissions']);
  assert.equal(args[args.indexOf('--tools') + 1], 'Bash,Skill,Read');
  const hook = settingsOf(args).hooks.PreToolUse[0].hooks[0].command;
  const r = spawnSync('sh', ['-c', hook], {
    input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'rm -rf x' } }),
    encoding: 'utf8',
  });
  assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, 'deny');
});
test('Claude with commands to run is limited to Bash, Skill and Read, allowed only those commands, without MCP servers, and a hook installed on the machine denies every other command; settings are one JSON', async () => {
  const d = dir('restricted'),
    args = await launch({
      kind: 'claude',
      permissionMode: 'default',
      model: 'sonnet',
      allowedCommands: ['helper'],
      dir: d,
    });
  const at = (flag: string) => args[args.indexOf(flag) + 1];
  assert.deepEqual(args.slice(0, 4), ['--permission-mode', 'default', '--model', 'sonnet']);
  assert.equal(at('--tools'), 'Bash,Skill,Read');
  assert.deepEqual(settingsOf(args).permissions.allow, ['Bash(helper *)']);
  assert.equal(args.includes('--allowedTools'), false);
  // --disable-slash-commands would take the Skill tool and every skill away (checked with claude 2.1.311: tools Bash,Read and no skills), and with them the skill the restricted agent is started for.
  assert.ok(args.includes('--strict-mcp-config'));
  assert.ok(!args.includes('--disable-slash-commands'));
  assert.equal(args.filter((a) => a === '--settings').length, 1);
  const settings = settingsOf(args);
  assert.deepEqual(settings.availableModels, ['sonnet']);
  const [entry] = settings.hooks.PreToolUse;
  assert.equal(entry.matcher, 'Bash');
  assert.equal(entry.hooks.length, 1);
  assert.equal(entry.hooks[0].type, 'command');
  // The program of the hook is installed and is the one in the source; running its command as Claude does decides.
  assert.equal(
    fs.readFileSync(guard, 'utf8'),
    fs.readFileSync(path.join(import.meta.dirname, 'command-guard.ts'), 'utf8'),
  );
  const decide = (command: string, hook = entry.hooks[0].command) => {
    const r = spawnSync('sh', ['-c', hook], {
      input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } }),
      encoding: 'utf8',
    });
    return { status: r.status, decision: r.stdout && JSON.parse(r.stdout).hookSpecificOutput.permissionDecision };
  };
  assert.deepEqual(decide('helper --help'), { status: 0, decision: 'allow' });
  assert.deepEqual(decide('helper x; rm y'), { status: 0, decision: 'deny' });
  assert.deepEqual(decide('ls'), { status: 0, decision: 'deny' });
  // A hook that cannot run blocks the tool: the installed program is gone.
  fs.rmSync(guard);
  assert.equal(decide('helper --help').status, 2);
  // The next launch installs it again, once, and several commands are several patterns and several arguments of the hook.
  const two = await launch({ kind: 'claude', allowedCommands: ['helper', 'lark-cli'], dir: d });
  assert.deepEqual(settingsOf(two).permissions.allow, ['Bash(helper *)', 'Bash(lark-cli *)']);
  const hook = settingsOf(two).hooks.PreToolUse[0].hooks[0].command;
  assert.deepEqual(decide('lark-cli docs', hook), { status: 0, decision: 'allow' });
  assert.deepEqual(decide('helper x', hook), { status: 0, decision: 'allow' });
  assert.deepEqual(decide('rm x', hook), { status: 0, decision: 'deny' });
  assert.deepEqual(await launch({ kind: 'claude', allowedCommands: [], dir: d }), ['--permission-mode', 'default']);
});
test('Codex runs without a sandbox and never stops to ask for approval or at its update prompt, and trusts the real path of the directory, with the model when there is one; Antigravity trusts the path as it is given and the real path', async () => {
  const real = dir('real'),
    link = path.join(root, 'link');
  fs.symlinkSync(real, link);
  fs.rmSync(claudeJson, { force: true });
  const base = [
    '--no-daemon',
    '--dangerously-bypass-approvals-and-sandbox',
    '--dangerously-bypass-hook-trust',
    '-c',
    'check_for_update_on_startup=false',
    '-c',
    'tools.experimental_request_user_input.enabled=false',
  ];
  assert.deepEqual(await launch({ kind: 'codex', dir: link }), [
    ...base,
    '-c',
    `projects={${JSON.stringify(real)}={trust_level="trusted"}}`,
  ]);
  assert.deepEqual(await launch({ kind: 'codex', model: 'gpt-5.5', dir: real }), [
    ...base,
    '-m',
    'gpt-5.5',
    '-c',
    `projects={${JSON.stringify(real)}={trust_level="trusted"}}`,
  ]);
  assert.deepEqual(await launch({ kind: 'agy', dir: link }), [
    '--settings',
    JSON.stringify({ trustedWorkspaces: [link, real], toolPermission: 'always-proceed' }),
  ]);
  assert.deepEqual(await launch({ kind: 'agy', model: 'gemini-3', dir: real }), [
    '--model',
    'gemini-3',
    '--settings',
    JSON.stringify({ trustedWorkspaces: [real], toolPermission: 'always-proceed' }),
  ]);
  // The path is a TOML string: a quote or a backslash in it stays in it.
  const odd = dir('odd "dir"\\x');
  assert.equal(
    (await launch({ kind: 'codex', dir: odd })).at(-1),
    `projects={${JSON.stringify(odd)}={trust_level="trusted"}}`,
  );
  // Neither touches the trust file of Claude.
  assert.equal(fs.existsSync(claudeJson), false);
});
test("Claude's trust is that of the main checkout of the directory: registered in ~/.claude.json before the start, with every other key kept, and the same for a worktree as for its main checkout", async () => {
  const { main, tree } = repo('trusted');
  fs.writeFileSync(
    claudeJson,
    JSON.stringify({
      numStartups: 3,
      projects: { '/other': { hasTrustDialogAccepted: false, allowedTools: ['x'] }, [main]: { lastCost: 1 } },
      oauthAccount: { id: 'keep' },
    }),
    { mode: 0o600 },
  );
  await launch({ kind: 'claude', dir: tree });
  assert.deepEqual(readJson(), {
    numStartups: 3,
    projects: {
      '/other': { hasTrustDialogAccepted: false, allowedTools: ['x'] },
      [main]: { lastCost: 1, hasTrustDialogAccepted: true },
    },
    oauthAccount: { id: 'keep' },
  });
  assert.equal(fs.statSync(claudeJson).mode & 0o777, 0o600);
  assert.deepEqual(
    fs.readdirSync(home).filter((f) => f.includes('.claude.json')),
    ['.claude.json'],
  );
  // Trusted already: the file is not written again, which another Claude process may be doing.
  const before = fs.statSync(claudeJson).ino;
  await launch({ kind: 'claude', dir: main });
  await launch({ kind: 'claude', dir: path.join(tree) });
  assert.equal(fs.statSync(claudeJson).ino, before);
  // A directory in a repository starts under the trust of the repository; a link to the directory is its real path.
  fs.mkdirSync(path.join(tree, 'src'));
  fs.symlinkSync(main, path.join(root, 'trusted/alias'));
  await launch({ kind: 'claude', dir: path.join(root, 'trusted/alias') });
  await launch({ kind: 'claude', dir: path.join(tree, 'src') });
  assert.deepEqual(Object.keys(readJson().projects).sort(), ['/other', main].sort());
});
test('a directory outside Git inherits the trust of an ancestor, and is registered itself only when no ancestor is trusted; a file that does not exist is made, one that cannot be read is left alone, and a link to the file stays a link', async () => {
  const d = dir('nogit/deep/er');
  fs.rmSync(claudeJson, { force: true });
  await launch({ kind: 'claude', dir: d });
  assert.deepEqual(readJson(), { projects: { [d]: { hasTrustDialogAccepted: true } } });
  // Home is trusted: a directory below it is not registered.
  const under = path.join(home, 'work/area');
  fs.mkdirSync(under, { recursive: true });
  fs.writeFileSync(
    claudeJson,
    JSON.stringify({ projects: { [fs.realpathSync(home)]: { hasTrustDialogAccepted: true } } }),
  );
  await launch({ kind: 'claude', dir: under });
  assert.deepEqual(Object.keys(readJson().projects), [fs.realpathSync(home)]);
  // A trust that is false, or an entry that is none, does not count.
  fs.writeFileSync(
    claudeJson,
    JSON.stringify({
      projects: { [fs.realpathSync(home)]: { hasTrustDialogAccepted: false }, [path.join(home, 'work')]: 5 },
    }),
  );
  await launch({ kind: 'claude', dir: under });
  assert.equal(readJson().projects[under].hasTrustDialogAccepted, true);
  fs.writeFileSync(claudeJson, '{not json');
  await assert.rejects(launch({ kind: 'claude', dir: under }), /\.claude\.json/);
  assert.equal(fs.readFileSync(claudeJson, 'utf8'), '{not json');
  fs.writeFileSync(claudeJson, '[]');
  await assert.rejects(launch({ kind: 'claude', dir: under }), /\.claude\.json/);
  // A link to the file is written through.
  const store = path.join(root, 'dotfiles-claude.json');
  fs.writeFileSync(store, '{}');
  fs.rmSync(claudeJson);
  fs.symlinkSync(store, claudeJson);
  await launch({ kind: 'claude', dir: d });
  assert.equal(fs.lstatSync(claudeJson).isSymbolicLink(), true);
  assert.equal(readJson(store).projects[d].hasTrustDialogAccepted, true);
  // Where the configuration directory of Claude is set, the file is in it.
  const config = dir('claude-config'),
    elsewhere = methods({ env: { ...env, CLAUDE_CONFIG_DIR: config } });
  await launch({ kind: 'claude', dir: d }, elsewhere);
  assert.equal(readJson(path.join(config, '.claude.json')).projects[d].hasTrustDialogAccepted, true);
  await assert.rejects(
    launch({ kind: 'claude', dir: path.join(root, 'missing') }),
    (e: { code?: string }) => e.code === 'invalid_params' || /ENOENT|不存在/.test(String(e)),
  );
});
test('the params are checked: the kind, a model or a command that could be taken for an option or a shell word, commands for an agent that cannot be limited, a relative directory', async () => {
  const d = dir('checked');
  const bad: [Partial<Launch>, string][] = [
    [{ kind: 'bash' as Kind }, 'kind'],
    [{ model: '-x' }, 'model'],
    [{ model: 'a b' }, 'model'],
    [{ model: '' }, 'model'],
    [{ permissionMode: 'yolo' as PermissionMode }, 'permissionMode'],
    [{ kind: 'codex', permissionMode: 'dontAsk' }, 'dontAsk of codex'],
    [{ kind: 'agy', permissionMode: 'dontAsk' }, 'dontAsk of agy'],
    [{ allowedCommands: ['but  ler'] }, 'two spaces'],
    [{ allowedCommands: ['butler $x'] }, 'command'],
    [{ allowedCommands: ['butler *'] }, 'glob'],
    [{ allowedCommands: ['butler route;x'] }, 'command'],
    [{ allowedCommands: ['butler route '] }, 'trailing space'],
    [{ allowedCommands: ['helper;x'] }, 'command'],
    [{ allowedCommands: ['-x'] }, 'command'],
    [{ allowedCommands: [''] }, 'command'],
    [{ allowedCommands: 'helper' as unknown as string[] }, 'commands'],
    [{ kind: 'codex', allowedCommands: ['helper'] }, 'codex'],
    [{ kind: 'agy', allowedCommands: ['helper'] }, 'agy'],
    [{ dir: 'relative/dir' }, 'dir'],
  ];
  for (const [p, what] of bad)
    await assert.rejects(
      launch({ kind: 'claude', dir: d, ...p } as Launch),
      (e: { code?: string }) => e.code === 'invalid_params',
      what + ' ' + JSON.stringify(p),
    );
});
// The transcript of Claude session id that ran in directory real, where Claude keeps it under config (see claudeHas in launch.ts).
const claudeKey = (real: string) => real.replace(/[^a-zA-Z0-9]/g, '-');
function claudeSession(real: string, id: string, { config = path.join(home, '.claude'), key = claudeKey(real) } = {}) {
  const d = path.join(config, 'projects', key);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, id + '.jsonl'), JSON.stringify({ type: 'user', sessionId: id, cwd: real }) + '\n');
}
// The rollout of Codex session id that ran in directory cwd, as Codex keeps it under its home (see codexHas in launch.ts): its first line is
// the session's meta, long like that of Codex (about 29 KB of base instructions), and more lines follow.
function codexSession(cwd: string, id: string, { codexHome = path.join(home, '.codex'), day = '2026/11/23' } = {}) {
  const d = path.join(codexHome, 'sessions', day);
  fs.mkdirSync(d, { recursive: true });
  const meta = {
    timestamp: '2026-11-23T09:36:15.349Z',
    type: 'session_meta',
    payload: { session_id: id, id, cwd, originator: 'codex-tui', base_instructions: { text: '说明 '.repeat(10000) } },
  };
  fs.writeFileSync(
    path.join(d, `rollout-2026-11-23T17-36-12-${id}.jsonl`),
    JSON.stringify(meta) + '\n' + JSON.stringify({ type: 'response_item', payload: { cwd: '/elsewhere' } }) + '\n',
  );
}
const sessionId = (n: number) => `0b1c2d3e-0000-4000-8000-${String(n).padStart(12, '0')}`;
test('Claude resumes the session to resume when its transcript is under the key of the real path of the directory, with the permission mode and the rest of the configuration as they are now; otherwise it starts as without one, and says so', async () => {
  const real = dir('resume-claude'),
    link = path.join(root, 'resume-claude-link');
  fs.symlinkSync(real, link);
  const id = sessionId(1);
  claudeSession(real, id);
  assert.deepEqual(
    await prepare({ kind: 'claude', permissionMode: 'bypassPermissions', model: 'sonnet', dir: link, resume: id }),
    {
      args: [
        '--permission-mode',
        'bypassPermissions',
        '--model',
        'sonnet',
        '--settings',
        '{"availableModels":["sonnet"]}',
        '--system-prompt-snapshot',
        'off',
        '--resume',
        id,
      ],
      resumed: true,
    },
  );
  // Nothing to resume, a session that is not there, and one that ran in another directory, which Claude would resume here all the same.
  assert.deepEqual(await prepare({ kind: 'claude', permissionMode: 'auto', dir: real }), {
    args: ['--permission-mode', 'auto'],
    resumed: false,
  });
  assert.deepEqual(await prepare({ kind: 'claude', permissionMode: 'auto', dir: real, resume: sessionId(2) }), {
    args: ['--permission-mode', 'auto'],
    resumed: false,
  });
  const other = dir('resume-claude-other');
  claudeSession(other, sessionId(3));
  assert.deepEqual(await prepare({ kind: 'claude', dir: real, resume: sessionId(3) }), {
    args: ['--permission-mode', 'default'],
    resumed: false,
  });
  // Past 200 characters Claude keeps the first 200 of the key and a hash of the path.
  const long = dir('l'.repeat(120) + '/' + 'o'.repeat(120)),
    key = claudeKey(long);
  assert.ok(key.length > 200);
  claudeSession(long, sessionId(4), { key: key.slice(0, 200) + '-1x2y3z' });
  claudeSession(long, sessionId(5), { key: key.slice(0, 200) });
  assert.equal((await prepare({ kind: 'claude', dir: long, resume: sessionId(4) })).resumed, true);
  assert.equal((await prepare({ kind: 'claude', dir: long, resume: sessionId(5) })).resumed, false);
  // Where the configuration directory of Claude is set, its projects are in it.
  const config = dir('resume-claude-config'),
    elsewhere = methods({ env: { ...env, CLAUDE_CONFIG_DIR: config } });
  claudeSession(real, sessionId(6), { config });
  assert.equal((await prepare({ kind: 'claude', dir: real, resume: sessionId(6) }, elsewhere)).resumed, true);
  assert.equal((await prepare({ kind: 'claude', dir: real, resume: id }, elsewhere)).resumed, false);
});
test('Codex resumes the session to resume with its resume command before its options when its rollout says it ran in the real path of the directory; otherwise it starts as without one', async () => {
  const real = dir('resume-codex'),
    link = path.join(root, 'resume-codex-link');
  fs.symlinkSync(real, link);
  const base = [
    '--no-daemon',
    '--dangerously-bypass-approvals-and-sandbox',
    '--dangerously-bypass-hook-trust',
    '-c',
    'check_for_update_on_startup=false',
    '-c',
    'tools.experimental_request_user_input.enabled=false',
    '-m',
    'gpt-5.5',
    '-c',
    `projects={${JSON.stringify(real)}={trust_level="trusted"}}`,
  ];
  const id = sessionId(11);
  codexSession(real, id);
  assert.deepEqual(await prepare({ kind: 'codex', model: 'gpt-5.5', dir: link, resume: id }), {
    args: ['resume', ...base, id],
    resumed: true,
  });
  assert.deepEqual(await prepare({ kind: 'codex', model: 'gpt-5.5', dir: real }), { args: base, resumed: false });
  // A session that is not there, one of another directory (the directory of a later line does not count), and one in another day's folder.
  codexSession(dir('resume-codex-other'), sessionId(12));
  codexSession(real, sessionId(13), { day: '2026/10/01' });
  for (const [resume, resumed] of [
    [sessionId(14), false],
    [sessionId(12), false],
    [sessionId(13), true],
  ] as const)
    assert.equal((await prepare({ kind: 'codex', model: 'gpt-5.5', dir: real, resume })).resumed, resumed, resume);
  // Where the home of Codex is set, its sessions are in it.
  const codexHome = dir('resume-codex-home'),
    elsewhere = methods({ env: { ...env, CODEX_HOME: codexHome } });
  codexSession(real, sessionId(15), { codexHome });
  assert.equal((await prepare({ kind: 'codex', dir: real, resume: sessionId(15) }, elsewhere)).resumed, true);
  assert.equal((await prepare({ kind: 'codex', dir: real, resume: id }, elsewhere)).resumed, false);
});
// A listing of agy conversations in the layout of agy 1.5.26 (see agyConversations in transcript.ts), of the given ids, each with its status:
// idle or active as agy prints them, or another word that a test makes up.
const agyListingOf = (conversations: [string, string][]) =>
  [
    `Saved conversations: ${conversations.length} (total 1.0 MB)`,
    '',
    'ID                                    SIZE      MODIFIED          STATUS  TITLE',
    ...conversations.map(([id, status]) => `${id}  116.0 KB  2026-12-08 15:26  ${status.padEnd(6)}  修复登录页`),
  ].join('\n') + '\n';
test('Antigravity resumes the conversation to resume with --conversation after its other arguments when agy on this machine lists it as idle; otherwise it starts as without one, and says so', async () => {
  assert.equal(
    execFileSync('sh', ['-c', 'command -v agy'], { env, encoding: 'utf8' }).trim(),
    path.join(fakeBin, 'agy'),
    'the tests reach the fake agy, never the real one',
  );
  const real = dir('resume-agy'),
    link = path.join(root, 'resume-agy-link');
  fs.symlinkSync(real, link);
  const base = [
    '--model',
    'gemini-3',
    '--settings',
    JSON.stringify({ trustedWorkspaces: [link, real], toolPermission: 'always-proceed' }),
  ];
  const idle = sessionId(16),
    active = sessionId(17),
    missing = sessionId(18),
    paused = sessionId(20);
  const listing = agyListingOf([
    [idle, 'idle'],
    [active, 'active'],
    [paused, 'paused'],
  ]);
  fakeAgy(listing);
  assert.deepEqual(await prepare({ kind: 'agy', model: 'gemini-3', dir: link, resume: idle }), {
    args: [...base, '--conversation', idle],
    resumed: true,
  });
  assert.deepEqual(agyCallsMade(), ['conversations list --limit 0']);
  // A conversation that agy does not list; one that an agy runs, which agy would let a second agy resume as well; and one whose status is
  // not one that agy 1.5.26 prints, which does not say that no agy runs it.
  for (const resume of [missing, active, paused])
    assert.deepEqual(
      await prepare({ kind: 'agy', model: 'gemini-3', dir: link, resume }),
      { args: base, resumed: false },
      resume,
    );
  // An agy that fails says nothing about its conversations, even when it printed them.
  fakeAgy(listing, 1);
  assert.deepEqual(await prepare({ kind: 'agy', model: 'gemini-3', dir: link, resume: idle }), {
    args: base,
    resumed: false,
  });
  // With nothing to resume, agy is not asked.
  fakeAgy(listing);
  assert.deepEqual(await prepare({ kind: 'agy', model: 'gemini-3', dir: link }), { args: base, resumed: false });
  assert.deepEqual(agyCallsMade(), []);
});
test('a machine without agy on its PATH starts Antigravity without resuming a conversation that agy would resume, and the launch goes on', async () => {
  const d = dir('resume-agy-missing'),
    id = sessionId(19),
    noAgy = methods({ env: { ...env, PATH: dir('bin-without-agy') } }),
    args = ['--settings', JSON.stringify({ trustedWorkspaces: [d], toolPermission: 'always-proceed' })];
  fakeAgy(agyListingOf([[id, 'idle']]));
  assert.deepEqual(await prepare({ kind: 'agy', dir: d, resume: id }), {
    args: [...args, '--conversation', id],
    resumed: true,
  });
  assert.deepEqual(await prepare({ kind: 'agy', dir: d, resume: id }, noAgy), { args, resumed: false });
});
test('an agy that does not list its conversations within the time given counts as one without the conversation', async () => {
  // An agy that hangs, alone on its PATH: the path of sleep is written into it, as nothing else is on that PATH.
  const slowBin = dir('bin-slow-agy'),
    sleep = execFileSync('sh', ['-c', 'command -v sleep'], { env, encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(slowBin, 'agy'), `#!/bin/sh\nexec '${sleep}' 5\n`, { mode: 0o755 });
  const started = Date.now();
  assert.equal(await hasAgyConversation({ ...env, PATH: slowBin }, sessionId(21), 300), false);
  const took = Date.now() - started;
  assert.ok(took < 2000, `the check took ${took} ms`);
});
test('a session to resume is looked up only as a UUID, which no option and no path can be taken for: another string is a session this machine does not have, which Herdr may report as an agent likes; anything else is refused', async () => {
  const d = dir('resume-checked'),
    escape = dir('resume-checked-escape');
  claudeSession(d, '../x');
  claudeSession(d, '-x');
  fakeAgy('-x  1.0 KB  2026-12-08 15:26  idle    x\n' + 'x'.repeat(36) + '  1.0 KB  2026-12-08 15:26  idle    x\n');
  for (const resume of ['-x', '../x', 'a b', '', '0b1c2d3e-0000-4000-8000-00000000001/', 'x'.repeat(36)]) {
    assert.deepEqual(
      await prepare({ kind: 'claude', dir: d, resume }),
      { args: ['--permission-mode', 'default'], resumed: false },
      JSON.stringify(resume),
    );
    assert.deepEqual((await prepare({ kind: 'codex', dir: escape, resume })).resumed, false, JSON.stringify(resume));
    assert.deepEqual((await prepare({ kind: 'agy', dir: escape, resume })).resumed, false, JSON.stringify(resume));
  }
  // agy is not even asked about such a session, which its listing could not hold anyway.
  assert.deepEqual(agyCallsMade(), []);
  for (const resume of [5, null, {}] as unknown as string[])
    await assert.rejects(
      async () => prepare({ kind: 'claude', dir: d, resume }),
      (e: { code?: string }) => e.code === 'invalid_params',
      JSON.stringify(resume),
    );
});
test('two launches in one process that write the same prompt at the same time both succeed and leave the whole file', async () => {
  const dirs = [dir('prompt-race-a'), dir('prompt-race-b')];
  const prompt = '并发启动共用的说明。\n'.repeat(2000);
  const results = await Promise.all(dirs.map((d) => launch({ kind: 'claude', dir: d, prompt })));
  const files = results.map((args) => args[args.indexOf('--append-system-prompt-file') + 1]);
  assert.equal(files[0], files[1]);
  assert.equal(fs.readFileSync(files[0], 'utf8'), prompt.trim() + '\n');
  assert.deepEqual(
    fs.readdirSync(path.dirname(files[0])).filter((n) => n.endsWith('.tmp')),
    [],
  );
});
test('Claude writes a project prompt to a Bridge-owned file outside the working directory and passes snapshot off on prompt starts and every resume; a new start without a prompt adds neither flag', async () => {
  const d = dir('prompt-claude');
  const complex = '第一行：只读，不改代码。\n第二行：保留 "引号"、\'单引号\'、\\反斜杠 和 $HOME。';
  const args = await launch({ kind: 'claude', dir: d, prompt: `  ${complex}  ` });
  assert.ok(args.every((a) => !a.includes('\n') && !a.includes('\r')));
  const fileIndex = args.indexOf('--append-system-prompt-file');
  assert.ok(fileIndex >= 0);
  const file = args[fileIndex + 1];
  assert.ok(file.startsWith(path.join(home, '.local/share/herdr-bridge/prompts/')));
  assert.ok(!file.startsWith(d));
  assert.equal(fs.readFileSync(file, 'utf8'), complex + '\n');
  assert.equal(args[args.indexOf('--system-prompt-snapshot') + 1], 'off');

  // Resuming with an edited prompt writes a file with the new content and keeps snapshot off.
  const id = sessionId(21);
  claudeSession(d, id);
  const edited = '另外，每次回复最后加上 ZEBRA-8';
  const resumed = await prepare({ kind: 'claude', dir: d, resume: id, prompt: edited });
  assert.equal(resumed.resumed, true);
  const nextFile = resumed.args[resumed.args.indexOf('--append-system-prompt-file') + 1];
  assert.notEqual(nextFile, file);
  assert.equal(fs.readFileSync(nextFile, 'utf8'), edited + '\n');
  assert.equal(resumed.args[resumed.args.indexOf('--system-prompt-snapshot') + 1], 'off');
  assert.equal(resumed.args[resumed.args.indexOf('--resume') + 1], id);

  // Resuming without a prompt still turns snapshot off so a cleared prompt is not replayed; a new start without a prompt passes neither flag.
  for (const prompt of [undefined, '', '   \n\t  ']) {
    const plainResume = await prepare({ kind: 'claude', dir: d, resume: id, prompt });
    assert.deepEqual(plainResume, {
      args: ['--permission-mode', 'default', '--system-prompt-snapshot', 'off', '--resume', id],
      resumed: true,
    });
    const plainStart = await prepare({ kind: 'claude', dir: d, prompt });
    assert.deepEqual(plainStart, { args: ['--permission-mode', 'default'], resumed: false });
  }
});
// Codex gets the project prompt from `<dir>/.codex/config.toml`, which it reads for a trusted directory. The file starts with a comment that
// marks it as Bridge's, and the prompt is one TOML basic string.
const codexMarker = '# Bridge 写的文件：每次启动时按项目的「给 Agent 的说明」重写，请不要手工修改。\n';
const codexConfig = (d: string) => path.join(d, '.codex', 'config.toml');
const codexBody = (prompt: string) => `${codexMarker}developer_instructions = ${JSON.stringify(prompt)}\n`;
test('Codex gets a project prompt from .codex/config.toml, not from the command line, on new starts and resumes', async () => {
  const d = dir('prompt-codex');
  const complex = 'Rule 1: "double" and \'single\' quotes.\nRule 2: $HOME and \\path\\to\\file.';
  const args = await launch({ kind: 'codex', dir: d, prompt: ` ${complex} ` });
  assert.ok(args.every((a) => !a.includes('\n') && !a.includes('\r')));
  assert.equal(
    args.some((a) => a.includes('developer_instructions')),
    false,
  );
  assert.equal(fs.readFileSync(codexConfig(d), 'utf8'), codexBody(complex));

  // A resumed session gets the edited prompt from the same file, and the arguments still resume it.
  const id = sessionId(22);
  codexSession(d, id);
  const edited = '改过的说明，ZEBRA-9';
  const resumed = await prepare({ kind: 'codex', dir: d, resume: id, prompt: edited });
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.args[0], 'resume');
  assert.equal(resumed.args.at(-1), id);
  assert.equal(
    resumed.args.some((a) => a.includes('developer_instructions')),
    false,
  );
  assert.equal(fs.readFileSync(codexConfig(d), 'utf8'), codexBody(edited));
});
test('Codex does not rewrite an unchanged .codex/config.toml, and removes Bridge file when the prompt is empty', async () => {
  const d = dir('prompt-codex-sync');
  await launch({ kind: 'codex', dir: d, prompt: '说明一' });
  const old = new Date(2020, 0, 1);
  fs.utimesSync(codexConfig(d), old, old);
  await launch({ kind: 'codex', dir: d, prompt: '说明一' });
  assert.equal(fs.statSync(codexConfig(d)).mtimeMs, old.getTime());
  assert.deepEqual(fs.readdirSync(path.join(d, '.codex')), ['config.toml']);

  for (const prompt of [undefined, '', '  \n  ']) {
    await launch({ kind: 'codex', dir: d, prompt: '说明二' });
    assert.ok(fs.existsSync(codexConfig(d)));
    await launch({ kind: 'codex', dir: d, prompt });
    assert.equal(fs.existsSync(codexConfig(d)), false);
  }

  // A directory that never had a prompt does not get .codex created.
  const clean = dir('prompt-codex-clean');
  await launch({ kind: 'codex', dir: clean });
  assert.equal(fs.existsSync(path.join(clean, '.codex')), false);
});
test('Codex refuses a prompt when .codex/config.toml is not Bridge file, leaves it untouched, and ignores it when there is no prompt', async () => {
  const d = dir('prompt-codex-foreign');
  fs.mkdirSync(path.join(d, '.codex'));
  const foreign = '# written by the repository\n[features]\nhooks = true\n';
  fs.writeFileSync(codexConfig(d), foreign);
  await assert.rejects(
    async () => prepare({ kind: 'codex', dir: d, prompt: '说明' }),
    (e: Error) => e.message.includes(codexConfig(d)) && e.message.includes('不是 Bridge 写的'),
  );
  assert.equal(fs.readFileSync(codexConfig(d), 'utf8'), foreign);
  for (const prompt of [undefined, '', '  ']) {
    const result = await prepare({ kind: 'codex', dir: d, prompt });
    assert.equal(result.resumed, false);
    assert.equal(fs.readFileSync(codexConfig(d), 'utf8'), foreign);
  }
});
test('Codex keeps .codex/config.toml out of git in a worktree', async () => {
  const { main, tree } = repo('prompt-codex-git');
  await launch({ kind: 'codex', dir: tree, prompt: '说明' });
  await launch({ kind: 'codex', dir: tree, prompt: '说明' });
  assert.equal(git(tree, 'status', '--porcelain'), '');
  const lines = fs
    .readFileSync(path.join(main, '.git', 'info', 'exclude'), 'utf8')
    .split('\n')
    .filter((l) => l === '/.codex/config.toml');
  assert.equal(lines.length, 1);
});
test('a long Codex prompt keeps the command line under the 4095 bytes that a terminal line holds', async () => {
  // Herdr starts an agent by typing the whole command line into the new shell while the terminal is still in canonical mode, which keeps at
  // most 4095 bytes of a line: a longer command is cut, the closing quote is lost, and the shell waits at its quote prompt. So a long prompt
  // must not travel on the command line.
  const d = dir('prompt-codex-long');
  const args = await launch({ kind: 'codex', dir: d, prompt: '长'.repeat(16000), model: 'gpt-5' });
  assert.ok(Buffer.byteLength(args.join(' '), 'utf8') < 4095);
  assert.ok(fs.readFileSync(codexConfig(d), 'utf8').includes('长'.repeat(16000)));
});
test('Antigravity writes a project prompt as an always_on rule file excluded from git, updates it on edit, and removes it when the prompt is cleared', async () => {
  const { main, tree } = repo('prompt-agy');
  const complex = '第一行：只读，"引号" 和 $HOME。\n第二行：另外，每次回复最后加上 ZEBRA-7。';
  const ruleFile = path.join(tree, '.agents', 'rules', 'herdr-bridge-project.md');
  const args = await launch({ kind: 'agy', dir: tree, prompt: `  ${complex}  ` });
  assert.deepEqual(args, [
    '--settings',
    JSON.stringify({ trustedWorkspaces: [tree], toolPermission: 'always-proceed' }),
  ]);
  const content = fs.readFileSync(ruleFile, 'utf8');
  assert.match(content, /^---\ndescription: .+\ntrigger: always_on\n---\n/);
  assert.ok(content.endsWith(complex + '\n'));
  // Excluded from git so the worktree stays clean; repeat launches do not duplicate the exclude line.
  assert.equal(git(tree, 'status', '--porcelain'), '');
  const excludeFile = path.join(main, '.git', 'info', 'exclude');
  const lines = () =>
    fs
      .readFileSync(excludeFile, 'utf8')
      .split('\n')
      .filter((l) => l === '/.agents/rules/herdr-bridge-project.md');
  assert.equal(lines().length, 1);

  // Editing updates the file and keeps a single exclude line.
  await launch({ kind: 'agy', dir: tree, prompt: '新的规则' });
  assert.ok(fs.readFileSync(ruleFile, 'utf8').endsWith('新的规则\n'));
  assert.equal(lines().length, 1);

  // Clearing the prompt removes the stale rule file.
  await launch({ kind: 'agy', dir: tree });
  assert.equal(fs.existsSync(ruleFile), false);

  // A directory that never had a prompt does not get .agents/rules created.
  const clean = dir('prompt-agy-clean');
  await launch({ kind: 'agy', dir: clean });
  assert.equal(fs.existsSync(path.join(clean, '.agents')), false);
});
test('launchArgs refuses a non-string prompt', async () => {
  const d = dir('prompt-invalid');
  for (const prompt of [5, null, {}] as unknown as string[])
    await assert.rejects(
      async () => prepare({ kind: 'claude', dir: d, prompt }),
      (e: { code?: string }) => e.code === 'invalid_params',
      JSON.stringify(prompt),
    );
});

test('dontAsk with commands that carry fixed words: the permission rule is the whole prefix, and the hook allows the prefix alone or with arguments, never a chained or substituted command, and denies every other command without asking', async () => {
  const d = dir('dont-ask');
  const args = await launch({
    kind: 'claude',
    permissionMode: 'dontAsk',
    allowedCommands: ['butler route messages', 'mkdir -p images'],
    dir: d,
  });
  const at = (flag: string) => args[args.indexOf(flag) + 1];
  assert.deepEqual(args.slice(0, 2), ['--permission-mode', 'dontAsk']);
  assert.equal(at('--tools'), 'Bash,Skill,Read');
  assert.deepEqual(settingsOf(args).permissions.allow, ['Bash(butler route messages *)', 'Bash(mkdir -p images *)']);
  const hook = settingsOf(args).hooks.PreToolUse[0].hooks[0].command;
  const decide = (command: string) => {
    const r = spawnSync('sh', ['-c', hook], {
      input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } }),
      encoding: 'utf8',
    });
    return { status: r.status, decision: JSON.parse(r.stdout).hookSpecificOutput.permissionDecision };
  };
  for (const allowed of [
    'mkdir -p images',
    'mkdir -p images a',
    'butler route messages',
    'butler route messages --json x',
  ])
    assert.deepEqual(decide(allowed), { status: 0, decision: 'allow' }, allowed);
  for (const denied of [
    'mkdir -p',
    'mkdir -p imagesX',
    'mkdir -p images/a',
    'mkdir images',
    'butler route',
    'butler route messagesX',
    'butler routes messages',
    'mkdir -p images; rm x',
    'mkdir -p images && ls',
    'butler route messages $(id)',
    'butler route messages > f',
    'ls',
  ])
    assert.deepEqual(decide(denied), { status: 0, decision: 'deny' }, denied);
});

test('a configuration with the most commands, each as long as one may be, still starts: the arguments stay short because settings and commands are files, and the hook and the rules cover every command', async () => {
  const d = dir('sixty');
  const commands = Array.from(
    { length: 60 },
    (_, i) => `tool${i} ${'sub-'.repeat(7)}${'x'.repeat(200 - 5 - 28 - String(i).length)}`,
  );
  for (const c of commands) assert.equal(c.length, 200, c);
  const args = await launch({ kind: 'claude', permissionMode: 'dontAsk', allowedCommands: commands, dir: d });
  // herdr types the command line into a terminal that keeps 4095 bytes of it, with the program and its quoting.
  assert.ok(`claude ${args.map((a) => `'${a}'`).join(' ')}`.length < 1000, args.join(' ').length + ' bytes');
  const settings = settingsOf(args);
  assert.equal(settings.permissions.allow.length, 60);
  const hook = settings.hooks.PreToolUse[0].hooks[0].command;
  const decide = (command: string) => {
    const r = spawnSync('sh', ['-c', hook], {
      input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } }),
      encoding: 'utf8',
    });
    return { status: r.status, decision: JSON.parse(r.stdout).hookSpecificOutput.permissionDecision };
  };
  for (const c of [commands[0], commands[59] + ' --json', commands[30] + ' a b'])
    assert.deepEqual(decide(c), { status: 0, decision: 'allow' }, c.slice(0, 20));
  for (const c of [commands[59] + '; ls', 'tool60 ' + commands[0].slice(7), commands[1].slice(0, 100)])
    assert.deepEqual(decide(c), { status: 0, decision: 'deny' }, c.slice(0, 20));
});

// The hook that reports each shell command before it runs (see command-hook.ts). What it does when it runs is in before-command-test.ts.
const hookProgram = path.join(home, '.local/share/herdr-bridge/hooks/before-command.sh');
const reports = (command: string, kind: Kind) => {
  assert.ok(command.includes(`before-command.sh ${kind}`), command);
};
const agyPlugin = (d: string) => path.join(d, '.agents/plugins/norn-before-command');

test('an agent that reports its commands gets the hook through what Bridge starts it with, installed on the machine, on new starts and resumes; without it nothing of the hook is there', async () => {
  const d = dir('hook-claude');
  fs.rmSync(hookProgram, { force: true });
  assert.deepEqual(await launch({ kind: 'claude', dir: d }), ['--permission-mode', 'default']);
  assert.ok(!(await launch({ kind: 'codex', dir: d })).some((a) => a.includes('hooks.')));
  assert.equal(fs.existsSync(hookProgram), false);

  const { hooks, availableModels } = settingsOf(
    await launch({ kind: 'claude', model: 'sonnet', dir: d, commandHook: true }),
  );
  assert.deepEqual(availableModels, ['sonnet']);
  assert.equal(
    fs.readFileSync(hookProgram, 'utf8'),
    fs.readFileSync(path.join(import.meta.dirname, 'before-command.sh'), 'utf8'),
  );
  const [before] = hooks.PreToolUse;
  const matches = (matcher: string, name: string) => new RegExp(`^(?:${matcher})$`).test(name);
  assert.ok(matches(before.matcher, 'Bash') && !matches(before.matcher, 'Read'));
  reports(before.hooks[0].command, 'claude');
  assert.equal(hooks.SessionStart[0].matcher, 'compact');
  reports(hooks.SessionStart[0].hooks[0].command, 'claude');

  const args = await launch({ kind: 'codex', dir: d, commandHook: true });
  const overrides = args.filter((_, i) => args[i - 1] === '-c' && args[i].startsWith('hooks.'));
  assert.deepEqual(
    overrides.map((o) => o.slice(0, o.indexOf('='))),
    ['hooks.PreToolUse', 'hooks.SessionStart'],
  );
  for (const override of overrides) reports(override, 'codex');
});

test('a Claude that is limited to some commands keeps the hook that limits it next to the one that reports its commands', async () => {
  const args = await launch({
    kind: 'claude',
    allowedCommands: ['helper'],
    dir: dir('hook-restricted'),
    commandHook: true,
  });
  const commands = settingsOf(args).hooks.PreToolUse.flatMap((x: any) => x.hooks.map((h: any) => h.command));
  assert.equal(commands.length, 2);
  assert.ok(commands.some((c: string) => c.includes(guard) && c.endsWith('|| exit 2')));
  assert.ok(commands.some((c: string) => c.includes('before-command.sh claude')));
});

test('Antigravity gets the hook as a plugin of its working directory, which git does not show; the hooks of the repository stay, and the plugin goes with the next start without the hook', async () => {
  const { tree } = repo('hook-agy');
  fakeAgy('1.6.7\n');
  const own = path.join(tree, '.agents/hooks.json');
  fs.mkdirSync(path.dirname(own));
  fs.writeFileSync(own, '{"own":{}}');
  git(tree, 'add', '.');
  git(tree, 'commit', '-q', '-m', 'hooks');

  const args = await launch({ kind: 'agy', dir: tree, commandHook: true });
  assert.deepEqual(args, await launch({ kind: 'agy', dir: tree, commandHook: true }));
  const { hooks } = Object.values(readJson(path.join(agyPlugin(tree), 'hooks.json')) as Record<string, any>)[0]
    .PreToolUse[0];
  reports(hooks[0].command, 'agy');
  assert.ok(readJson(path.join(agyPlugin(tree), 'plugin.json')).name);
  assert.equal(git(tree, 'status', '--porcelain'), '');

  await launch({ kind: 'agy', dir: tree });
  assert.equal(fs.existsSync(path.join(tree, '.agents/plugins')), false);
  assert.equal(fs.readFileSync(own, 'utf8'), '{"own":{}}');

  // A plugin of the repository stays when that of Bridge goes.
  const theirs = path.join(tree, '.agents/plugins/theirs/plugin.json');
  await launch({ kind: 'agy', dir: tree, commandHook: true });
  fs.mkdirSync(path.dirname(theirs));
  fs.writeFileSync(theirs, '{}');
  await launch({ kind: 'agy', dir: tree });
  assert.deepEqual([fs.existsSync(theirs), fs.existsSync(agyPlugin(tree))], [true, false]);
});

test('taking the plugin of Bridge away leaves every other file in its directory, and a directory that holds none of the plugin as it is', async () => {
  fakeAgy('1.6.7\n');
  const d = dir('hook-agy-foreign');
  const plugin = agyPlugin(d);
  // Whatever is there when Bridge has no plugin to take away stays, empty directories too.
  fs.mkdirSync(plugin, { recursive: true });
  await launch({ kind: 'agy', dir: d });
  assert.deepEqual(fs.readdirSync(path.dirname(plugin)), [path.basename(plugin)]);

  await launch({ kind: 'agy', dir: d, commandHook: true });
  fs.mkdirSync(path.join(plugin, 'skills'));
  fs.writeFileSync(path.join(plugin, 'skills', 'notes.md'), '自己的');
  await launch({ kind: 'agy', dir: d });
  assert.deepEqual(fs.readdirSync(plugin), ['skills']);
  assert.equal(fs.readFileSync(path.join(plugin, 'skills', 'notes.md'), 'utf8'), '自己的');
});

test('an Antigravity whose version refuses commands that a hook has nothing against, or whose version is unknown, starts without the hook', async () => {
  for (const [name, version, status] of [
    ['old', '1.5.29\n', 0],
    ['older', '1.4.99\n', 0],
    ['silent', '', 0],
    ['failing', '1.6.7\n', 1],
  ] as const) {
    fakeAgy(version, status);
    const d = dir('hook-agy-' + name);
    await launch({ kind: 'agy', dir: d, commandHook: true });
    assert.equal(fs.existsSync(agyPlugin(d)), false, name);
  }
  for (const version of ['1.5.30', '1.6.0', '2.0.0']) {
    fakeAgy(version + '\n');
    const d = dir('hook-agy-' + version);
    await launch({ kind: 'agy', dir: d, commandHook: true });
    assert.equal(fs.existsSync(agyPlugin(d)), true, version);
  }
});

test('an agent starts without the hook when it cannot be installed', async () => {
  fakeAgy('1.6.7\n');
  const d = dir('hook-refused');
  fs.mkdirSync(path.join(d, '.agents'));
  fs.writeFileSync(path.join(d, '.agents/plugins'), 'a file where the plugin would go');
  assert.ok((await launch({ kind: 'agy', dir: d, commandHook: true })).includes('--settings'));

  const hooks = path.dirname(hookProgram);
  fs.rmSync(hooks, { recursive: true, force: true });
  fs.writeFileSync(hooks, 'a file where the program would go');
  try {
    assert.deepEqual(await launch({ kind: 'claude', dir: d, commandHook: true }), ['--permission-mode', 'default']);
    assert.ok(!(await launch({ kind: 'codex', dir: d, commandHook: true })).some((a) => a.includes('hooks.')));
  } finally {
    fs.rmSync(hooks);
  }
});

test('a Claude starts without the hook when its settings cannot be written, and one that is limited to some commands starts only with the hook that limits it', async () => {
  const d = dir('hook-no-settings');
  const files = path.join(home, '.local/share/herdr-bridge/settings');
  const limited: Launch = { kind: 'claude', dir: d, allowedCommands: ['helper'] };
  const withoutHook = await launch(limited);
  const { base } = path.parse(withoutHook[withoutHook.indexOf('--settings') + 1]);
  const whole = await launch({ ...limited, commandHook: true });
  const wholeFile = whole[whole.indexOf('--settings') + 1];
  fs.rmSync(files, { recursive: true });
  try {
    // Only the file with both hooks cannot be written.
    fs.mkdirSync(wholeFile, { recursive: true });
    assert.deepEqual(await launch({ ...limited, commandHook: true }), withoutHook);
    assert.ok(fs.existsSync(path.join(files, base)));

    fs.rmSync(files, { recursive: true });
    fs.writeFileSync(files, 'a file where the settings would go');
    const plain: Launch = { kind: 'claude', dir: d, model: 'sonnet' };
    assert.deepEqual(await launch({ ...plain, commandHook: true }), await launch(plain));
    await assert.rejects(launch({ ...limited, commandHook: true }));
    await assert.rejects(launch(limited));
  } finally {
    fs.rmSync(files, { recursive: true });
  }
});

test('the hook leaves the command line short enough for the terminal that Herdr types it into', async () => {
  const d = dir('hook-short');
  for (const kind of ['claude', 'codex'] as const) {
    const bytes = async (commandHook: boolean) =>
      Buffer.byteLength((await launch({ kind, model: 'some-model', dir: d, commandHook })).join(' '));
    assert.ok((await bytes(true)) - (await bytes(false)) < 400, kind);
  }
});
