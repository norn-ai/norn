// Run from the repository root with node testing/sessions-mutations.mjs [row ...].
// Each row has a guarantee number, source, exact original, replacement, test title prefix and optional suite.
// Only a failure of that named test counts. Timeouts, unmatched edits and crashes fail the audit.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { durableSuite } from './mutation-runner.mjs';
const run = promisify(execFile);
const sessions = 'sessions/sessions.ts',
  runs = 'topics/independent-run.ts',
  herdr = 'runtimes/herdr/durable-runtime.ts';
const check = (n, from, to, title, file = sessions) => [n, file, from, to, title, 'sessions/sessions-test.ts'];
const fixture = (from, to) => check(6, from, to, 'the machine fixture starts a turn', 'testing/fake-agent-runtime.ts');
const local = (n, from, to, title) => [n, herdr, from, to, title, durableSuite(title)];
const continuation = 'a continuation hands its final reply';
const rows = [
  [
    6,
    runs,
    "backgroundFallback(run.background, 'blocked')",
    "backgroundFallback(run.background, 'timeout')",
    'API conclusion from settlement permission',
    'topics/api-runs-test.ts',
  ],
  [
    6,
    runs,
    "backgroundFallback(run.background, 'blocked')",
    "backgroundFallback(run.background, 'timeout')",
    'scheduled conclusion from settlement question',
    'schedules/schedule-runs-test.ts',
  ],
  [
    5,
    'topics/lifecycle.ts',
    'this.#topics.now() - wait.since < 30_000',
    'false',
    'start waits for runtime before routing with fixed=true duration=11000',
    'topics/start-test.ts',
  ],
  [
    4,
    'topics/lifecycle.ts',
    '!t.routed || this.#machineOnline(t)',
    'this.#machineOnline(t)',
    'start waits for runtime before routing with fixed=false duration=30000',
    'topics/start-test.ts',
  ],
  [
    3,
    'topics/adoption.ts',
    'if (!this.#deps.online(this.#topics.machineOf(t)))',
    'if (false)',
    '/release while disconnected keeps',
    'topics/adopt-test.ts',
  ],
  fixture(
    "this.emit(process, { type: 'turn.started', input: input.id, deliveries: [input.id] });",
    "this.emit(process, { type: 'turn.started', deliveries: [input.id] });",
  ),
  check(
    3,
    '(await this.#closeProcess(id))) return exit;',
    '(await this.#closeProcess(id))) return;',
    'a release waits for the exit that follows',
  ),
  check(
    3,
    'this.#track(this.close(s.id, s.closeReason))',
    'this.#schedule(s.id)',
    'a release whose first detach request did not arrive',
  ),
  [
    4,
    'topics/topic-events.ts',
    "this.#topics.tasks.get(this.#topics.task(t)).state !== 'open' ||",
    '',
    'continuation respects the asking task state achieved',
    'tasks/ask-test.ts',
  ],
  check(1, '...(event.joined ?? [])];', ' ];', continuation),
  [
    1,
    sessions,
    "if (result.reason !== 'gone') return false;",
    "if (result.reason !== 'gone' || !s.process) return false;",
    'exit replay reconciles all unsettled deliveries',
  ],
  check(2, 'if (final?.progress)', 'if (false)', 'each consumer of the inputs of a turn gets its final reply once'),
  check(2, 'replied: Boolean(final),', 'replied: true,', 'an asker gets one hand-over for each turn'),
  check(
    2,
    'if (concludes(event) && types.includes(event.type))',
    'if (types.includes(event.type))',
    'a session that subscribed to the ends of the turns of another',
  ),
  check(
    2,
    'final && !event.continuesTurnId ? this.#store.replyText(s.id, final.seq)',
    'final ? this.#store.replyText(s.id, final.seq)',
    'a renew whose handoff a continuation settles',
  ),
  [
    3,
    runs,
    'if (event.at >= context.deadline)',
    'if (event.at > context.deadline)',
    'API conclusion from settlement late',
    'topics/api-runs-test.ts',
  ],
  [
    3,
    runs,
    'return reply ? { conclusion: { reply } } : undefined;',
    'return { conclusion: { reply } };',
    'scheduled conclusion from settlement arrives',
    'schedules/schedule-runs-test.ts',
  ],
  [
    4,
    'topics/api-runs.ts',
    "this.#log('清理过期运行记录失败",
    "throw e; this.#log('清理过期运行记录失败",
    'locked run records',
    'topics/api-runs-test.ts',
  ],
  [3, runs, "'这一轮没有最终回复'", "''", 'API conclusion from settlement empty', 'topics/api-runs-test.ts'],
  [
    3,
    runs,
    'reply: original',
    'reply: undefined',
    'scheduled conclusion from settlement timeout',
    'schedules/schedule-runs-test.ts',
  ],
  [
    4,
    'asks/asks.ts',
    '{ id: ask.id, ...(!ask.delegation && ask.asker && { defaultConsumer: ask.asker }) }',
    '{ id: ask.id }',
    'the final reply of a turn that someone typed into the terminal of a background ask reaches its asker',
    'asks/asks-test.ts',
  ],
  [
    4,
    'asks/asks.ts',
    'this.#track(this.#queue(ask.id, () => this.#keepAsker(ask)));',
    '',
    'when the asks start, the asker of each open background ask gets what its session concludes',
    'asks/asks-test.ts',
  ],
  [
    4,
    sessions,
    '...(defaultConsumer && { defaultConsumer }),',
    "...(defaultConsumer && { defaultConsumer: 'session' in defaultConsumer ? (this.#openConsumer(defaultConsumer.session), defaultConsumer) : defaultConsumer }),",
    'a background ask whose asker is a session that ended before the ask started',
    'asks/asks-test.ts',
  ],
  [
    4,
    sessions,
    'if (defaultConsumer) s.defaultConsumer = defaultConsumer;',
    '',
    'when the asks start, the asker of each open',
    'asks/asks-test.ts',
  ],
  check(4, 'else unnamed = true;', '', 'the default consumer of a session gets'),
  check(
    4,
    'if (unnamed && s.defaultConsumer && concludes(event, true))',
    'if (unnamed && s.defaultConsumer)',
    'the default consumer of a session gets',
  ),
  [
    4,
    sessions,
    'if (unnamed && s.defaultConsumer && concludes(event, true))',
    'if (s.defaultConsumer && concludes(event, true))',
    'norn task ask --topic with the id of a background ask gives its agent the text',
    'asks/asks-test.ts',
  ],
  check(
    4,
    '...(answers && answers.length > 0 && { for: answers }),',
    '...(answers && { for: answers }),',
    'the default consumer of a session gets',
    'sessions/session-store.ts',
  ),
  [5, sessions, 's.process ?? s.exitedProcess', 's.process', 'lost joined delivery'],
  local(5, "if (earlier?.status === 'delivered') return { delivered: true };", '', 'delivery and joins are durable'),
  fixture('sourceId, turnId: turn?.id, deliveries,', 'sourceId, turnId: turn?.id, deliveries: [],'),
  fixture('), ...turn.joined] : [];', ')] : [];'),
  [
    7,
    'server/server.ts',
    'network.start();',
    'network.start(); setInterval(()=>{for(const m of store.data.machines) if(clients.online(m.id)) void refresh(m)},30000);',
    'server and client stay idle',
    'server/link23-server-test.ts',
  ],
  local(
    7,
    'if (!records.length) return;',
    'if (!records.length && !this.#options.changed) return;',
    'idle display makes',
  ),
  [
    2,
    'tasks/agent-tasks.ts',
    "subscribers: [{ consumer: replyTo, types: ['turn.ended'] }],",
    "subscribers: [{ consumer: replyTo, types: ['reply'] }],",
    'the final replies of the asked topic reach the asking topic whoever started the turn',
    'tasks/ask-test.ts',
  ],
  [
    2,
    'topics/topic-events.ts',
    "if (event.type === 'turn.ended' && opened && !event.replied && !defaultError) return;",
    '',
    'the asker of ask --chat gets the final reply of each turn',
    'tasks/ask-test.ts',
  ],
  [
    2,
    'topics/resident-sessions.ts',
    'const messages = inputs.filter((id) => !t.residentCommands?.includes(id));',
    'const messages = inputs;',
    'a turn that takes a command of the owner along',
    'topics/resident-test.ts',
  ],
];
const root = path.resolve(import.meta.dirname, '..');
const requested = process.argv.slice(2).map(Number);
if (requested.some((n) => !Number.isInteger(n) || !rows[n - 1])) throw Error('unknown row');
const pending = rows.map((_, i) => i + 1).filter((n) => !requested.length || requested.includes(n));
const count = pending.length;
let caught = 0;
async function worker(baseline) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's63-'));
  try {
    fs.cpSync(root, dir, {
      recursive: true,
      filter: (p) => !['.git', 'node_modules', 'dist'].includes(path.basename(p)),
    });
    fs.symlinkSync(path.join(root, 'node_modules'), path.join(dir, 'node_modules'), 'dir');
    if (baseline) {
      const suites = new Map();
      for (const n of pending) {
        const [, , , , title, suite = 'machines/link23-test.ts'] = rows[n - 1];
        if (!suites.has(suite)) suites.set(suite, new Set());
        suites.get(suite).add(title);
      }
      for (const [suite, titles] of suites) {
        const { stdout } = await run(
          process.execPath,
          [
            '--test',
            '--test-reporter=spec',
            '--test-timeout=15000',
            '--test-name-pattern=^(' + [...titles].join('|') + ')',
            suite,
          ],
          { cwd: dir, env: { ...process.env, TMPDIR: dir, HOME: dir, NO_COLOR: '1' }, timeout: 60000 },
        );
        for (const title of titles) if (!stdout.includes('✔ ' + title)) throw Error('missing baseline ' + title);
        console.log('baseline', suite);
      }
      return;
    }
    while (pending.length) {
      const n = pending.shift();
      const [rule, file, from, to, title, suite = 'machines/link23-test.ts'] = rows[n - 1];
      const target = path.join(dir, file),
        source = fs.readFileSync(target, 'utf8');
      const label = n + ' G' + rule + ' ' + file + ' ' + title;
      if (source.split(from).length !== 2) {
        console.error('unmatched', label);
        continue;
      }
      fs.writeFileSync(target, source.replace(from, to));
      try {
        await run(
          process.execPath,
          ['--test', '--test-reporter=spec', '--test-timeout=15000', '--test-name-pattern=^' + title, suite],
          { cwd: dir, env: { ...process.env, TMPDIR: dir, HOME: dir, NO_COLOR: '1' }, timeout: 25000 },
        );
        console.error('survived', label);
      } catch (e) {
        const output = e.stdout + '\n' + e.stderr;
        if (
          e.code === 1 &&
          output.includes('✖ ' + title) &&
          !/timed out after|testTimeoutFailure|cancelledByParent|Promise resolution is still pending/i.test(output)
        ) {
          caught++;
          console.log('caught', label);
        } else console.error('invalid', label, output.slice(-550));
      } finally {
        fs.writeFileSync(target, source);
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
await worker(true);
await Promise.all(Array.from({ length: Math.min(count, 4) }, () => worker(false)));
console.log(caught + '/' + count);
if (caught !== count) process.exitCode = 1;
