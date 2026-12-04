// The fake herdr program of fake-herdr-program.ts, run as `node fake-herdr-main.ts <dir> <arguments of herdr>`: it records the call
// in <dir>/herdr-calls.jsonl and answers it by the first rule of <dir>/herdr-rules.json that matches (see FakeRule).
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { FakeAnswer, FakeRule } from './fake-herdr-program.ts';

const [dir, ...args] = process.argv.slice(2);
const rulesFile = path.join(dir, 'herdr-rules.json');
fs.appendFileSync(path.join(dir, 'herdr-calls.jsonl'), JSON.stringify({ args, env: process.env }) + '\n');

const command = args[0] === '--session' ? args.slice(2) : args;
const rules: FakeRule[] = JSON.parse(fs.readFileSync(rulesFile, 'utf8'));
const rule = rules.find((r) => r.times !== 0 && r.args.every((arg, i) => command[i] === arg));
// Replaced as a whole, so that a call at the same time never reads half of it.
if (rule?.times) {
  rule.times -= 1;
  fs.writeFileSync(rulesFile + '.tmp', JSON.stringify(rules));
  fs.renameSync(rulesFile + '.tmp', rulesFile);
}
const unanswered = { stderr: `fake herdr: no answer for ${command.join(' ')}\n`, exit: 2 };
setTimeout(() => respond(rule?.answer ?? unanswered), rule?.sleepMs ?? 0);

function respond(answer: FakeAnswer) {
  if ('hang' in answer) return hang();
  if ('result' in answer) {
    process.stdout.write(JSON.stringify({ id: 'fake', result: answer.result }) + '\n');
    return;
  }
  if ('error' in answer) {
    process.stderr.write(JSON.stringify({ id: 'fake', error: answer.error }) + '\n');
    process.exitCode = 1;
    return;
  }
  process.stdout.write(answer.stdout ?? '');
  process.stderr.write(answer.stderr ?? '');
  process.exitCode = answer.exit ?? 0;
}

// Node waits for the child, which shares this process group, before it exits.
function hang() {
  const child = spawn('sleep', ['30'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'child'), String(child.pid));
  fs.writeFileSync(path.join(dir, 'pid'), String(process.pid));
}
