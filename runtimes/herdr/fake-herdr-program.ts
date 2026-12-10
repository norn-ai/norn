// A fake herdr program for tests: an executable named herdr in a directory of the test, which records every call there and answers
// it as the test told it to. It runs fake-herdr-main.ts with Node, so it needs no herdr and touches nothing outside that directory.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// How the fake answers a command:
// - result: prints {"id","result"} on stdout and exits 0, as herdr does for a request that succeeded;
// - error: prints {"id","error":{"code","message"}} on stderr and exits 1, as herdr does for a request that failed;
// - stdout, stderr and exit: prints them as they are and exits with exit, 0 when not given;
// - hang: starts a child that sleeps for 30 s and waits for it, after writing the child's pid to <dir>/child and its own to <dir>/pid.
// - prompted: answers `agent prompt` as herdr does once the text is in the terminal of agent, herdr's JSON of the agent as it is then.
//   Without --wait herdr answers at once with that agent, whatever the agent does next. With --wait it answers once the agent starts on
//   the text (starts), with the agent working at the next state_change_seq; an agent that does not start gets agent_prompt_stalled, which
//   herdr gives after waiting 5 s for a start (the fake does not wait).
export type FakeAnswer =
  | { result: unknown }
  | { error: { code: string; message: string; pane_id?: string; workspace_id?: string } }
  | { stdout?: string; stderr?: string; exit?: number }
  | { hang: true }
  | { prompted: { agent_status: string; state_change_seq: number; [field: string]: unknown }; starts: boolean };
// An answer for the commands whose arguments after --session <name> start with args. times, when given, is how many calls it answers
// before the next rule that matches takes over; sleepMs delays the answer.
export type FakeRule = { args: string[]; answer: FakeAnswer; times?: number; sleepMs?: number };
// A call of the fake: all its arguments, --session <name> included, and the environment it ran with.
export type FakeCall = { args: string[]; env: Record<string, string> };

const main = fileURLToPath(new URL('./fake-herdr-main.ts', import.meta.url));
const quoted = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";

// Writes the fake into dir, without any answer yet: a command that no rule answers fails with exit status 2.
export function fakeHerdrProgram(dir: string) {
  const bin = path.join(dir, 'herdr');
  const rulesFile = path.join(dir, 'herdr-rules.json');
  const callsFile = path.join(dir, 'herdr-calls.jsonl');
  fs.writeFileSync(rulesFile, '[]');
  fs.writeFileSync(callsFile, '');
  const script = `#!/bin/sh\nexec ${quoted(process.execPath)} ${quoted(main)} ${quoted(dir)} "$@"\n`;
  fs.writeFileSync(bin, script, { mode: 0o700 });
  return {
    bin,
    // Adds a rule after those given before: the first rule that matches a command answers it.
    answer(args: string[], answer: FakeAnswer, options: { times?: number; sleepMs?: number } = {}) {
      const rules: FakeRule[] = JSON.parse(fs.readFileSync(rulesFile, 'utf8'));
      rules.push({ args, answer, ...options });
      fs.writeFileSync(rulesFile, JSON.stringify(rules));
    },
    calls(): FakeCall[] {
      const lines = fs.readFileSync(callsFile, 'utf8').split('\n');
      return lines.filter((line) => line).map((line) => JSON.parse(line));
    },
  };
}
export type FakeHerdrProgram = ReturnType<typeof fakeHerdrProgram>;
