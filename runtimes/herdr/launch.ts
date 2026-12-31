import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  invalid,
  refused,
  local,
  gitRunner,
  excludeFromGit,
  replaceFile,
  shellQuoted,
} from '../../machines/machine-tools.ts';
import type { Git } from '../../machines/machine-tools.ts';
import { agyTakesHook, claudeHooks, codexHookArguments, installCommandHook, syncAgyHook } from './command-hook.ts';
import type { Kind } from '../../machines/contracts.ts';
// These integrations can resume a conversation on the local machine.
const resumableKinds: readonly Kind[] = ['claude', 'codex', 'agy'];
import type { PermissionMode } from '../../machines/contracts.ts';
import type { Timed } from '../../machines/owner-channel.ts';
export type LaunchOptions = Timed<{
  kind: Kind;
  model?: string;
  permissionMode?: PermissionMode;
  allowedCommands?: string[];
  dir: string;
  resume?: string;
  prompt?: string;
  // Whether the agent gets the hook that reports each of its shell commands before it runs (see command-hook.ts).
  commandHook?: boolean;
}>;
import { agentKinds, permissionModes, isAllowedCommand } from '../../machines/contracts.ts';
import { hasAgyConversation, hasClaudeSession, hasCodexSession, isSessionUuid } from '../../machines/transcript.ts';
// Launch arguments cover what an agent needs on this machine before the runtime starts it in a directory, and the arguments
// that make it use the model, the permission mode, the limits and the trust of the directory that its configuration names, and resume the
// session to resume when this machine can resume it there. The trust is
// what keeps the agent from asking whoever is on the other side of a Feishu topic to confirm a folder, which no one there could answer.
// Verified on the real CLIs on 2026-11-09. It uses only Node's built-in modules, like the client.

// What goes after --model and in a settings file: a name, never an option or something a shell would split.
const modelName = /^[A-Za-z0-9][\w.:/@+[\]-]*$/;
// Claude reads the folder trust from here. A running Claude rewrites the file whenever it likes, so this changes it in one step that
// reads it and replaces it, and writes nothing when the trust is there.
const claudeFile = (env: NodeJS.ProcessEnv) => path.join(env.CLAUDE_CONFIG_DIR || os.homedir(), '.claude.json');
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
function trust(file: string, at: (projects: Record<string, unknown>) => string | null) {
  // A link to the file is written through, as the editor of a dotfiles repository leaves it.
  let target = file;
  try {
    target = fs.realpathSync(file);
  } catch {}
  let text: string | null = null;
  try {
    text = fs.readFileSync(target, 'utf8');
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  let config: unknown = {};
  if (text !== null)
    try {
      config = JSON.parse(text);
    } catch {
      throw Error(`${file} 不是有效的 JSON，没有改动它`);
    }
  if (!isRecord(config) || (config.projects !== undefined && !isRecord(config.projects)))
    throw Error(`${file} 的内容不是预期的格式，没有改动它`);
  const projects = config.projects ?? {},
    dir = at(projects);
  if (dir === null) return;
  const entry = isRecord(projects[dir]) ? projects[dir] : {};
  const next = { ...config, projects: { ...projects, [dir]: { ...entry, hasTrustDialogAccepted: true } } };
  const mode = text === null ? 0o600 : fs.statSync(target).mode & 0o777;
  replaceFile(target, JSON.stringify(next, null, 2) + '\n', mode);
}
const trusted = (projects: Record<string, unknown>, dir: string) =>
  isRecord(projects[dir]) && projects[dir].hasTrustDialogAccepted === true;
// The main checkout of the repository that holds dir, which a linked worktree follows in Claude's trust; null outside Git.
async function mainCheckout(git: Git, dir: string, timeoutMs?: number) {
  const common = await git(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir'], timeoutMs);
  if (common.code !== 0) return null;
  const at = common.stdout.trim();
  if (path.basename(at) === '.git') return fs.promises.realpath(path.dirname(at));
  const top = await git(dir, ['rev-parse', '--show-toplevel'], timeoutMs);
  return top.code === 0 ? fs.promises.realpath(top.stdout.trim()) : null;
}
// Installs the hook program (command-guard.ts, which is copied whole) where Claude can run it, replacing what is there only when it differs,
// and resolves to the command that runs it for these commands. The command ends in exit 2, which blocks the tool: a hook that cannot run
// (the program gone, Node moved) would otherwise let the call through as if there were no hook.
const guardSource = fileURLToPath(new URL('./command-guard.ts', import.meta.url));
async function installGuard(commandsFile: string) {
  const body = await fs.promises.readFile(guardSource),
    dir = path.join(os.homedir(), '.local', 'share', 'herdr-bridge', 'hooks'),
    file = path.join(dir, 'command-guard.ts');
  if (!(await fs.promises.readFile(file).catch(() => null))?.equals(body)) {
    await fs.promises.mkdir(dir, { recursive: true });
    replaceFile(file, body);
  }
  return `${[process.execPath, file, commandsFile].map(shellQuoted).join(' ')} || exit 2`;
}
// Encodes text as a single-line TOML basic string for the `developer_instructions` of Codex's config file: JSON.stringify matches TOML
// basic string escaping except U+007F (DEL).
const tomlString = (text: string) => JSON.stringify(text).replaceAll('\x7f', '\\u007f');
// Writes body to a Bridge-owned file named by its content in the directory `kind` of Bridge's data directory, outside the working directory,
// so that the agent reads it from there without long text in its launch arguments or a change to the repository. Content-addressed so
// concurrent launches of different projects never overwrite each other. Resolves to the path.
async function writeContentAddressed(kind: string, extension: string, body: string) {
  const dir = path.join(os.homedir(), '.local', 'share', 'herdr-bridge', kind);
  const hash = crypto.createHash('sha256').update(body).digest('hex');
  const file = path.join(dir, `${hash}.${extension}`);
  if ((await fs.promises.readFile(file, 'utf8').catch(() => null)) !== body) {
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
    replaceFile(file, body, 0o600);
  }
  return file;
}
// A project's standing prompt, which Claude reads with `--append-system-prompt-file`.
const writeClaudePrompt = (instructions: string) => writeContentAddressed('prompts', 'txt', instructions + '\n');
// Writes body to file, creating its directory, through a temporary file and a rename so that a reader never sees half a file. A file that
// already has this content is left alone, which keeps its modification time and avoids needless writes at every start.
async function writeIfChanged(file: string, body: string) {
  if ((await fs.promises.readFile(file, 'utf8').catch(() => null)) === body) return;
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  replaceFile(file, body);
}
// Antigravity has no system-prompt flag, so a project's standing prompt goes into an always-on rule file under `.agents/rules/` in the
// working directory and is added to the repository's info/exclude. Clearing the prompt removes the stale rule file without creating the directory.
const agyRuleName = 'herdr-bridge-project.md';
async function syncAgyPrompt(git: Git, real: string, instructions: string, timeoutMs?: number) {
  const rulesDir = path.join(real, '.agents', 'rules');
  const ruleFile = path.join(rulesDir, agyRuleName);
  if (!instructions) {
    await fs.promises.rm(ruleFile, { force: true });
    return;
  }
  const body = `---\ndescription: Project standing instructions from Bridge\ntrigger: always_on\n---\n${instructions}\n`;
  await writeIfChanged(ruleFile, body);
  await excludeFromGit(git, rulesDir, [agyRuleName], timeoutMs);
}
// Codex reads `developer_instructions` from `.codex/config.toml` of a trusted directory. The prompt cannot go on the command line: herdr
// types the whole command into the new shell while the terminal is still in canonical mode, which keeps at most 4095 bytes of a line, so a
// long prompt cuts the command, loses the closing quote and leaves the shell waiting. The first line of the file marks it as Bridge's;
// that is how Bridge tells its own file from one that the repository has, which it never overwrites because it cannot merge TOML.
const codexConfigMarker = '# Bridge 写的文件：每次启动时按项目的「给 Agent 的说明」重写，请不要手工修改。\n';
async function syncCodexPrompt(git: Git, real: string, instructions: string, timeoutMs?: number) {
  const codexDir = path.join(real, '.codex');
  const configFile = path.join(codexDir, 'config.toml');
  const existing = await fs.promises.readFile(configFile, 'utf8').catch((e) => {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;
    throw e;
  });
  const isBridgeFile = existing !== null && existing.startsWith(codexConfigMarker);
  if (!instructions) {
    if (isBridgeFile) await fs.promises.rm(configFile, { force: true });
    return;
  }
  if (existing !== null && !isBridgeFile)
    throw refused(
      `${configFile} 已经存在，不是 Bridge 写的：项目说明没法交给 Codex。请清空项目的「给 Agent 的说明」，或者换用别的 Agent 配置`,
    );
  await writeIfChanged(configFile, `${codexConfigMarker}developer_instructions = ${tomlString(instructions)}\n`);
  await excludeFromGit(git, codexDir, ['config.toml'], timeoutMs);
}
export async function launchArgs(
  env: NodeJS.ProcessEnv,
  { kind, model, permissionMode, allowedCommands, dir: given, resume, prompt, commandHook, timeoutMs }: LaunchOptions,
) {
  const git = gitRunner(env);
  if (!agentKinds.includes(kind)) throw invalid('kind');
  if (model !== undefined && (typeof model !== 'string' || !modelName.test(model))) throw invalid('model');
  if (permissionMode !== undefined && !(permissionModes as readonly string[]).includes(permissionMode))
    throw invalid('permissionMode');
  if (permissionMode === 'dontAsk' && kind !== 'claude') throw invalid('permissionMode：只有 Claude 可以用 dontAsk');
  if (allowedCommands !== undefined && (!Array.isArray(allowedCommands) || !allowedCommands.every(isAllowedCommand)))
    throw invalid('allowedCommands');
  const commands = allowedCommands ?? [];
  if (commands.length && kind !== 'claude') throw invalid('allowedCommands：只有 Claude 可以限制可执行的命令');
  // A runtime passes on whatever session id an agent reports; one that is no UUID is a session that this machine does not have.
  if (resume !== undefined && typeof resume !== 'string') throw invalid('resume');
  if (prompt !== undefined && typeof prompt !== 'string') throw invalid('prompt');
  const instructions = prompt?.trim() ?? '';
  const session = resume !== undefined && resumableKinds.includes(kind) && isSessionUuid(resume) ? resume : undefined;
  const dir = local(given, 'dir'),
    real = await fs.promises.realpath(dir).catch(() => {
      throw invalid(`dir 不存在：${dir}`);
    });
  // The command of the hook for this agent. An agent without it works as it does while nobody wants to hear of its commands, so a hook that
  // cannot be installed is left out rather than holding up the start.
  const hook = commandHook ? await installCommandHook(kind).catch(() => undefined) : undefined;
  if (kind === 'codex') {
    // An approval that Codex asks for while Bridge started it can only be answered from a Feishu card, and Codex gives up on an
    // unanswered one after a few minutes, so it runs unsandboxed and never asks instead: the same choice as Antigravity's
    // always-proceed below. For the same reason, its in-terminal question tool is off: when the model calls it, Codex opens a
    // question panel in the terminal and keeps working, so the runtime reports the agent as blocked with no request Bridge can
    // turn into a card, and the question itself never reaches the chat. Without the tool the model puts its questions in its
    // reply instead, which Bridge forwards like any other reply. The one-way notice tool (send_message_to_user_async) is unaffected
    // and stays on. The dotted key form of -c does not work for a path, only a table. A path is a TOML string, which
    // JSON.stringify writes the same way. Codex asks whether to update before it takes a prompt when a new version is out (seen
    // with 0.166.0 on 2026-11-09), which no one in a Feishu topic can answer, so it does not check. `codex resume [OPTIONS]
    // [SESSION_ID]` takes the same options (codex resume --help).
    const options = [
      '--no-daemon',
      '--dangerously-bypass-approvals-and-sandbox',
      '--dangerously-bypass-hook-trust',
      '-c',
      'check_for_update_on_startup=false',
      '-c',
      'tools.experimental_request_user_input.enabled=false',
      ...(model ? ['-m', model] : []),
      '-c',
      `projects={${JSON.stringify(real)}={trust_level="trusted"}}`,
      ...(hook ? codexHookArguments(hook) : []),
    ];
    await syncCodexPrompt(git, real, instructions, timeoutMs);
    const resumed = session !== undefined && (await hasCodexSession(env, real, session));
    return { args: resumed ? ['resume', ...options, session] : options, resumed };
  }
  // Antigravity compares the path with $PWD, which holds either the path as it is given or the real one, depending on how the terminal
  // was started (seen on 2026-12-04 with a home directory that is a link), so both are trusted. Its default toolPermission asks before the
  // first shell command, and that prompt cannot reach Feishu (no permission hook), so always-proceed runs actions without asking while
  // deny and ask rules in the settings still apply.
  // `agy --conversation <id>` after the other arguments resumes a conversation. It is resumed only when agy on this machine lists it as
  // idle, which no agy runs (see hasAgyConversation), because agy does not tell Bridge in a usable way that it lacks the id: interactive
  // agy 1.5.15 only warned and started a new conversation, and agy 1.5.26 in print mode exits with an error, which `herdr agent start`
  // would only see as its 60 s timeout, as it would for Claude and Codex; interactive mode, which Herdr starts, was not checked again on
  // 1.5.26. The check is what keeps resumed true only for a conversation that resumes. Unlike for Claude and Codex, the directory is not
  // checked here: where a conversation ran is only in agy's own database, which the client cannot read. agy resumes a conversation in
  // the directory where it first ran (agy 1.5.26, 2026-12-08), not in dir. The session layer asks to resume the conversation of a session
  // in the directory of the session's start spec, which a session keeps; a topic that opens a new session on its conversation prepares
  // the same workspace again, though the directory of a topic can still change between its sessions, as when its project becomes shared
  // or gets other repositories.
  if (kind === 'agy') {
    await syncAgyPrompt(git, real, instructions, timeoutMs);
    const taken = hook !== undefined && (await agyTakesHook(env));
    await syncAgyHook(git, real, taken ? hook : undefined, timeoutMs).catch(() => {});
    const options = [
      ...(model ? ['--model', model] : []),
      '--settings',
      JSON.stringify({
        trustedWorkspaces: dir === real ? [dir] : [dir, real],
        toolPermission: 'always-proceed',
      }),
    ];
    const resumed = session !== undefined && (await hasAgyConversation(env, session, timeoutMs));
    return { args: resumed ? [...options, '--conversation', session] : options, resumed };
  }
  const main = await mainCheckout(git, real, timeoutMs);
  // Outside Git a directory inherits the trust of an ancestor, such as the home directory; it is registered itself only when none has it.
  trust(claudeFile(env), (projects) => {
    if (main !== null) return trusted(projects, main) ? null : main;
    for (let d = real; ; d = path.dirname(d)) {
      if (trusted(projects, d)) return null;
      if (d === path.dirname(d)) return real;
    }
  });
  // No --disable-slash-commands: it takes the Skill tool and every skill with it, and the skill is what a restricted agent is started for.
  // The commands go to the hook and to the permission rules through files: herdr types the whole command line into a terminal that keeps
  // at most 4095 bytes of it (see syncCodexPrompt), and a configuration may have 60 commands of 200 characters, which as arguments, twice,
  // would not fit. Settings with hooks are a file for the same reason; the hook that limits the commands reads them from another.
  const guards = commands.length
    ? [
        {
          matcher: 'Bash',
          hooks: [
            {
              type: 'command',
              command: await installGuard(
                await writeContentAddressed('commands', 'json', JSON.stringify(commands) + '\n'),
              ),
            },
          ],
        },
      ]
    : [];
  const settings = {
    ...(model && { availableModels: [model] }),
    ...(commands.length && { permissions: { allow: commands.map((c) => `Bash(${c} *)`) } }),
    ...(guards.length && { hooks: { PreToolUse: guards } }),
  };
  const writeSettings = (body: object) => writeContentAddressed('settings', 'json', JSON.stringify(body) + '\n');
  const reporting = hook ? claudeHooks(hook) : undefined;
  // Settings that cannot be written with the hook that reports the commands are taken without it, as when the hook cannot be installed. The
  // hook that limits the commands is in both, and the start fails when it cannot be written.
  const reportingSettings =
    reporting &&
    (await writeSettings({
      ...settings,
      hooks: { ...reporting, PreToolUse: [...guards, ...reporting.PreToolUse] },
    }).catch(() => undefined));
  const settingsArgument =
    reportingSettings ?? (guards.length ? await writeSettings(settings) : model && JSON.stringify(settings));
  // Turning off the system-prompt snapshot ensures an edited prompt file reaches a resumed Claude session instead of replaying the
  // first start. Every Claude resume also passes it even when no prompt is set now, so clearing a project's prompt stops a resumed
  // session from replaying the old prompt that was recorded when it started; a new start without a prompt stays unchanged.
  const promptFile = instructions ? await writeClaudePrompt(instructions) : undefined;
  // A resumed session keeps its id (--fork-session would give it another), and takes the permission mode and the rest of these arguments.
  const resumed = session !== undefined && (await hasClaudeSession(env, real, session));
  return {
    args: [
      '--permission-mode',
      permissionMode ?? 'default',
      ...(model ? ['--model', model] : []),
      ...(commands.length ? ['--tools', 'Bash,Skill,Read', '--strict-mcp-config'] : []),
      ...(settingsArgument ? ['--settings', settingsArgument] : []),
      ...(promptFile ? ['--append-system-prompt-file', promptFile] : []),
      ...(promptFile || resumed ? ['--system-prompt-snapshot', 'off'] : []),
      ...(resumed ? ['--resume', session] : []),
    ],
    resumed,
  };
}
