import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Kind } from '../../machines/contracts.ts';
import { excludeFromGit, replaceFile, run } from '../../machines/machine-tools.ts';
import type { Git } from '../../machines/machine-tools.ts';

// The hook that tells the client of the machine of each shell command of an agent before it runs (see command-watch.ts in machines, and
// before-command.sh, the program of the hook). launch.ts gives it to an agent through what it starts the agent with, so that no
// setting of the user changes and the hooks that the user or the repository has run beside it: Claude takes hooks in the settings of its
// arguments, Codex in its configuration overrides, and Antigravity from a plugin in the working directory.

// The seconds that an agent gives the hook, which gives up by itself before.
const timeout = 10;

const source = fileURLToPath(new URL('./before-command.sh', import.meta.url));

// Where the program of the hook is, below the home directory.
const program = '.local/share/herdr-bridge/hooks/before-command.sh';

// Installs the program of the hook where agents can run it, replacing what is there only when it differs, and resolves to the command that
// runs it for an agent of kind. When the program is gone, the command succeeds and prints what the program does with nothing to say: an
// empty object for Antigravity, nothing for the others. It finds the program from the home directory of the agent, as the program finds the
// socket of the client, which keeps the command short: Codex takes it in its arguments, twice, and the terminal that Herdr types those into
// keeps only so much of a line (see syncCodexPrompt in launch.ts), on macOS 1024 bytes (MAX_CANON).
export async function installCommandHook(kind: Kind) {
  const body = await fs.promises.readFile(source);
  const file = path.join(os.homedir(), program);
  if (!(await fs.promises.readFile(file).catch(() => null))?.equals(body)) {
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    replaceFile(file, body);
  }
  return `sh ~/${program} ${kind} 2>/dev/null || ${kind === 'agy' ? "echo '{}'" : 'true'}`;
}

const running = (command: string) => [{ type: 'command', command, timeout }];

// The hooks of the settings of a Claude, for command. Its tool Monitor runs a shell command as well, in the background. SessionStart with
// compact comes once a conversation was compacted.
export const claudeHooks = (command: string) => ({
  PreToolUse: [{ matcher: 'Bash|Monitor', hooks: running(command) }],
  SessionStart: [{ matcher: 'compact', hooks: running(command) }],
});

// The arguments that give a Codex the same hooks. Each -c is one line of its configuration, in TOML, whose basic strings JSON.stringify
// writes for a path without control characters. Hooks of the arguments run beside those of the configuration files (codex 0.180.0).
export function codexHookArguments(command: string) {
  const hooks = (matcher: string) =>
    `[{matcher=${JSON.stringify(matcher)},hooks=[{type="command",command=${JSON.stringify(command)},timeout=${timeout}}]}]`;
  return ['-c', `hooks.PreToolUse=${hooks('^Bash$')}`, '-c', `hooks.SessionStart=${hooks('^compact$')}`];
}

// The plugin of Bridge in the working directory of an Antigravity, which reads the plugins there by itself. A plugin leaves the hooks.json
// of the repository alone.
const pluginName = 'norn-before-command';
// The first version of Antigravity that goes on with a command when a hook has nothing against it; one from before refuses the command.
const minimumVersion = [1, 5, 30];

// The files of the plugin, with command as its hook.
const pluginFiles = (command: string) => ({
  'plugin.json': { name: pluginName, description: 'Bridge: what to read before a shell command runs' },
  'hooks.json': { [pluginName]: { PreToolUse: [{ matcher: 'run_command', hooks: running(command) }] } },
});

// Puts the hook with command into the plugin of directory real, or takes the plugin away without one.
export async function syncAgyHook(git: Git, real: string, command: string | undefined, timeoutMs?: number) {
  const plugins = path.join(real, '.agents', 'plugins');
  const plugin = path.join(plugins, pluginName);
  if (command === undefined) {
    // Only the files of Bridge go, whatever else someone keeps there.
    const removals = Object.keys(pluginFiles('')).map((name) =>
      fs.promises.unlink(path.join(plugin, name)).then(
        () => true,
        () => false,
      ),
    );
    // The directories go with the files when they hold nothing else, as when Bridge made them; rmdir refuses one that does.
    if ((await Promise.all(removals)).includes(true))
      await fs.promises
        .rmdir(plugin)
        .then(() => fs.promises.rmdir(plugins))
        .catch(() => {});
    return;
  }
  await fs.promises.mkdir(plugin, { recursive: true });
  for (const [name, content] of Object.entries(pluginFiles(command))) {
    const file = path.join(plugin, name);
    const body = JSON.stringify(content, null, 2) + '\n';
    if ((await fs.promises.readFile(file, 'utf8').catch(() => null)) !== body) replaceFile(file, body);
  }
  await excludeFromGit(git, plugins, [pluginName], timeoutMs);
}

// Whether the Antigravity on this machine is one whose commands the hook cannot block by having nothing to say. One that does not tell its
// version soon counts as one that is not, so that the start goes on.
export async function agyTakesHook(env: NodeJS.ProcessEnv) {
  const asked = await run('agy', ['--version'], { env, timeoutMs: 5000 }).catch(() => null);
  const version = asked?.code === 0 ? /(\d+)\.(\d+)\.(\d+)/.exec(asked.stdout)?.slice(1).map(Number) : undefined;
  if (!version) return false;
  const differs = version.findIndex((n, i) => n !== minimumVersion[i]);
  return differs === -1 || version[differs] > minimumVersion[differs];
}
