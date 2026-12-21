// Run from the repository root with node testing/sessions-mutations.mjs [row ...].
// Each row has a guarantee number, source, exact original, replacement, test title prefix and optional suite.
// Only a failure of that named test counts. Timeouts, unmatched edits and crashes fail the audit.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const run = promisify(execFile);
const sessions = 'sessions/sessions.ts',
  runs = 'sessions/run-result.ts',
  herdr = 'runtimes/herdr/durable-runtime.ts';
const check = (n, from, to, title, file = sessions) => [n, file, from, to, title, 'sessions/sessions-test.ts'];
const fixture = (from, to) => check(6, from, to, 'the machine fixture binds', 'testing/fake-agent-runtime.ts');
const local = (n, from, to, title) => [n, herdr, from, to, title, 'runtimes/herdr/durable-runtime-test.ts'];
const continuation = 'a continuation follows the original consumer';
const delayed = 'delayed attribution survives restart';
const inherited = 'delayed attribution never repeats';
const rows = [
  [
    6,
    'topics/api-runs.ts',
    "backgroundFallback(run.background, 'blocked')",
    "backgroundFallback(run.background, 'timeout')",
    'API conclusion from settlement permission',
    'topics/api-runs-test.ts',
  ],
  [
    6,
    'schedules/schedules.ts',
    "backgroundFallback(active.background, 'blocked')",
    "backgroundFallback(active.background, 'timeout')",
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
  check(3, 'inputs.push(i.id);', 'continue;', 'an ordinary start without a prompt marker'),
  fixture(
    "this.emit(process, { type: 'turn.started' });",
    "this.emit(process, { type: 'turn.started', input: input.id });",
  ),
  check(
    3,
    'if (await this.#closeProcess(id)) return exit;',
    'if (await this.#closeProcess(id)) return;',
    'drain pending attribution before release',
  ),
  check(
    3,
    'this.#track(this.close(s.id, s.closeReason))',
    'this.#schedule(s.id)',
    'release intent and pending replies',
  ),
  check(3, "(reason === 'exited' || reason === 'closed')", "reason === 'exited'", 'release bounds a hanging detach'),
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
  [2, sessions, '!deliveries || (i.delivery && deliveries.includes(i.delivery))', 'true', 'only attributed deliveries'],
  check(2, 'if (final?.progress)', 'if (false)', 'an asker hears phases'),
  check(2, '!final?.deliveries.includes(input.delivery!)', '!final', 'a final pointer belongs'),
  [
    3,
    runs,
    'if (event.at >= deadline)',
    'if (event.at > deadline)',
    'API conclusion from settlement late',
    'topics/api-runs-test.ts',
  ],
  [
    3,
    runs,
    'if (pending && !reply)',
    'if (false)',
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
    'reply: background.original',
    'reply: undefined',
    'scheduled conclusion from settlement timeout',
    'schedules/schedule-runs-test.ts',
  ],
  check(4, 'this.#store.inherited(s, s.parent)', '[]', continuation),
  check(4, '...(s.inherited ?? []), ...inputs', '...inputs', continuation),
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
  check(2, 'r.pending.turnId === event.turnId', 'true', delayed),
  check(2, 'delete ref.pending;', '', delayed),
  check(1, 'ref.deliveries = event.deliveries;', '', delayed),
  check(2, 'retelling ??= this.#store.retell(seq);', 'retelling ??= seq;', delayed),
  check(2, 'this.#handOn(s, reply, ref.seq, event.deliveries, true);', '', 'delayed attribution rolls back'),
  check(2, 'if (this.#store.heard(consumer.external, s.id, seq)) continue;', '', inherited),
  check(4, 'if (!pending || s.inherited?.length)', 'if(!pending)', inherited),
  check(
    1,
    'if (s.replies?.some((r) => r.pending)) s.repliesUnattributed = true;\n    if (s.process) s.exitedProcess',
    'if (s.process) s.exitedProcess',
    'delayed attribution before exit unknown',
  ),
  check(
    1,
    'if (s.replies?.some((r) => r.pending)) s.repliesUnattributed = true;\n    if (s.process) s.exitedProcess',
    'if (s.replies?.length) s.repliesUnattributed = true;\n    if (s.process) s.exitedProcess',
    'delayed attribution before exit empty',
  ),
  check(
    2,
    'this.#store.subscriberSessions(s.id, seq)',
    'this.#store.subscriberSessions(s.id)',
    'delayed attribution excludes subscriptions',
  ),
  check(
    2,
    'this.#store.addReply(consumer.external, seq, id, []);',
    'void 0;',
    'delayed attribution remembers a reader',
  ),
  [
    2,
    'topics/lifecycle.ts',
    'relayReplies: true',
    'relayReplies: undefined',
    'a chat asker receives pending text only after managed attribution false',
    'tasks/ask-test.ts',
  ],
  check(6, 'if (event.attributionPending) delete event.deliveries;', '', delayed, 'testing/fake-agent-runtime.ts'),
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
