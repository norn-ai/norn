// Running the herdr program: the one place that knows its command line (--session first), how it takes paths, which variables of the
// environment it must not see, and how it prints a result or a failure. The herdr module runs it for its operations (see herdr.ts).
import os from 'node:os';
import { local, run } from '../../machines/machine-tools.ts';
import type { Ran } from '../../machines/link.ts';

// An argument of the herdr CLI: a string passed as it is, or {path} for a path of the machine.
export type HerdrArg = string | { path: string };

const coded = (code: string, message: string) => Object.assign(Error(message), { code });

// env without herdr's own variables. With HERDR_PANE_ID, HERDR_SOCKET_PATH and the like, the herdr program would act for the pane and
// the server of whoever started the client instead of the session it is given, and the hooks of agents would report there.
export function withoutHerdrVariables(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith('HERDR_')));
}

// Runs the herdr program at program (a leading ~/ is the home directory) in session session with args, each a string passed as it is or
// {path} for a path of this machine, absolute or under the home directory with ~/ (herdr itself does not expand ~ in --cwd). It runs
// with env without herdr's variables and resolves to {code, stdout, stderr} whatever its exit status, like run in machine-tools.ts,
// which also says how it rejects.
export function runHerdr(
  program: string,
  session: string,
  args: readonly HerdrArg[],
  { env, timeoutMs }: { env: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<Ran> {
  const executable = program.replace(/^~\//, os.homedir() + '/');
  const argv = args.map((arg) => (typeof arg === 'string' ? arg : local(arg?.path, '路径参数')));
  return run(executable, ['--session', session, ...argv], { env: withoutHerdrVariables(env), timeoutMs });
}

// What a run of herdr printed: the result of the JSON on its stdout. herdr reports a failed request as one {"id","error":{"code",
// "message"}} line on stderr, after whatever else it printed there, and exits non-zero; that rejects with herdr's code and message. A
// failure without that line rejects without a code, and output that is not JSON with herdr_invalid_response.
export function herdrResult(ran: Ran): unknown {
  if (ran.code !== 0) throw herdrFailure(ran.stderr || ran.stdout);
  try {
    return JSON.parse(ran.stdout).result;
  } catch {
    throw coded('herdr_invalid_response', '远程服务未返回有效 JSON');
  }
}

function herdrFailure(output: string) {
  const lastLine = output.trim().split('\n').at(-1) ?? '';
  try {
    const { error } = JSON.parse(lastLine);
    if (error?.code) {
      const err = coded(error.code, error.message);
      if (typeof error.pane_id === 'string' && error.pane_id) {
        return Object.assign(err, { paneId: error.pane_id });
      }
      return err;
    }
  } catch {}
  return Error((output || '远程命令失败').slice(-1000));
}
