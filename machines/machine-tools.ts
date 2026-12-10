import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { Ran } from './link.ts';
// What the methods of a client (see machine.ts, workspace.ts and launch.ts) share: the checks of their params and the running of a
// program. Node's built-in modules only, like the client.

export const invalid = (what: string) => Object.assign(Error('参数无效：' + what), { code: 'invalid_params' });
export const refused = (what: string) => Object.assign(Error(what), { code: 'refused' });
export const string = (v: unknown, what: string) => {
  if (typeof v !== 'string' || !v) throw invalid(what);
  return v;
};
// A path of this machine as the control plane names it: absolute, or under the home directory with ~/.
export function local(v: unknown, what: string) {
  const p = string(v, what);
  if (p.startsWith('~/')) return os.homedir() + p.slice(1);
  if (!path.isAbsolute(p)) throw invalid(`${what} 必须是绝对路径或 ~/ 开头：${p}`);
  return p;
}
// A relative path below a directory, which never leaves it.
export function inside(v: unknown, what: string) {
  const p = string(v, what);
  if (path.isAbsolute(p) || p.split('/').some((s) => !s || s === '.' || s === '..')) throw invalid(`${what}：${p}`);
  return p;
}
export const name = (v: unknown, what: string) => {
  const s = inside(v, what);
  if (s.includes('/')) throw invalid(`${what}：${s}`);
  return s;
};
// Runs program with args and resolves to {code, stdout, stderr} whatever its exit status; stderr keeps its last 2000 characters. Rejects when
// it cannot start, prints too much, or does not finish within timeoutMs: it then gets SIGKILL with every process it started, which share its
// process group, and the error has the code timed_out. input, when given, is its stdin, which is closed otherwise.
export function run(
  program: string,
  args: string[],
  { env, cwd, input, timeoutMs = 12000 }: { env: NodeJS.ProcessEnv; cwd?: string; input?: string; timeoutMs?: number },
) {
  return new Promise<Ran>((resolve, reject) => {
    const p = spawn(program, args, { env, cwd, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '',
      err = '';
    // Only once the process has started, which gave it a pid.
    const kill = () => {
      try {
        process.kill(-p.pid!, 'SIGKILL');
      } catch {}
    };
    const timer = setTimeout(() => {
      kill();
      reject(
        Object.assign(Error(`${path.basename(program)} 在 ${timeoutMs / 1000} 秒内没有结束，已终止`), {
          code: 'timed_out',
        }),
      );
    }, timeoutMs);
    p.stdout.setEncoding('utf8');
    p.stderr.setEncoding('utf8');
    p.stdout.on('data', (d) => {
      out += d;
      if (out.length > 4e6) {
        kill();
        reject(Error(`${path.basename(program)} 的输出过大`));
      }
    });
    p.stderr.on('data', (d) => {
      err = (err + d).slice(-2000);
    });
    p.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    p.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: out, stderr: err });
    });
    p.stdin.on('error', () => {});
    p.stdin.end(input);
  });
}
// Runs the git program in directory cwd with env: it never prompts for credentials, and it speaks English, whose messages the control plane recognizes.
export const gitRunner = (env: NodeJS.ProcessEnv) => (cwd: string, args: string[], timeoutMs?: number) =>
  run('git', ['-C', cwd, ...args], { env: { ...env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' }, timeoutMs });
export type Git = ReturnType<typeof gitRunner>;

// Appends each entry name inside dir (as its path from the repository top level) to the repository's info/exclude, so Bridge-managed files
// such as placed skills and Antigravity rule files never show up as untracked in git status. Linked worktrees share the main repository's
// info/exclude, so lines are never removed. Outside a Git repository, or when git is unavailable, this does nothing.
export async function excludeFromGit(git: Git, dir: string, names: string[], timeoutMs?: number) {
  if (!names.length) return;
  const real = await fs.promises.realpath(dir);
  const ask = (args: string[]) =>
    git(real, args, timeoutMs).then(
      (r) => (r.code === 0 ? r.stdout.trim() : null),
      () => null,
    );
  const root = await ask(['rev-parse', '--show-toplevel']);
  const at = root && (await ask(['rev-parse', '--git-path', 'info/exclude']));
  if (!at || !(real + '/').startsWith(root + '/')) return;
  const exclude = path.resolve(real, at);
  for (const entry of names) {
    const line = real.slice(root.length) + '/' + entry;
    const text = await fs.promises.readFile(exclude, 'utf8').catch((e) => {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR' || e.code === 'EISDIR') return '';
      throw e;
    });
    if (text.split('\n').includes(line)) continue;
    await fs.promises.mkdir(path.dirname(exclude), { recursive: true });
    await fs.promises.appendFile(exclude, (text && !text.endsWith('\n') ? '\n' : '') + line + '\n');
  }
}
// s as one word of a POSIX shell command line, whatever characters it has: in single quotes, each single quote closed, escaped and opened again.
export const shellQuoted = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
// Replaces file with body through a temporary file and a rename, so that a reader never sees half a file. The temporary name carries random
// bytes as well as the process id: launches of one process that write the same content at the same time (two runs that share a prompt) would
// otherwise share one temporary file, and the first rename would take it from the second. Whoever renames last leaves a whole file, and all
// of them have the same content or are replacing the file as a whole.
export function replaceFile(file: string, body: string | Uint8Array, mode?: number) {
  const temporary = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(temporary, body, mode === undefined ? undefined : { mode });
    fs.renameSync(temporary, file);
  } catch (e) {
    fs.rmSync(temporary, { force: true });
    throw e;
  }
}
