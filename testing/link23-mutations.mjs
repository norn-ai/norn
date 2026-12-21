// Run from the repository root with node testing/link23-mutations.mjs [row ...].
// Each row has a guarantee number, source, exact original, replacement, test title prefix and optional suite.
// Only a failure of that named test counts. Timeouts, unmatched edits and crashes fail the audit.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const run = promisify(execFile);
const proxy = 'machines/machine-runtime.ts',
  local = 'machines/runtime-client.ts',
  client = 'machines/client.ts',
  clients = 'machines/clients.ts',
  server = 'server/server.ts',
  sessions = 'sessions/sessions.ts',
  commands = 'capabilities/commands.ts',
  herdr = 'runtimes/herdr/durable-runtime.ts',
  network = 'machines/network.ts';
const idle = 'one minute idle',
  big = 'oversized first events',
  transaction = 'a transaction ignores',
  socket = 'socket rejects missing',
  identity = 'protocol 23 ignores',
  stale = 'stale process identities',
  notice = 'notice retries back off',
  adopt = 'takeover preserves all replies';
const wire = (n, file, from, to = '') => [
  n,
  file,
  from,
  to,
  'server and client stay idle',
  'server/link23-server-test.ts',
];
const runtime = (n, from, to, title) => [n, herdr, from, to, title, 'runtimes/herdr/durable-runtime-test.ts'];
const clientTest = 'machines/client-test.ts',
  clientsTest = 'machines/clients-test.ts';
const rows = [
  [
    1,
    proxy,
    "if (after !== undefined && batch.previous !== after) throw Error('runtime predecessor mismatch');",
    '',
    'a wrong batch predecessor',
  ],
  [1, local, 'if (after) r.acknowledge(after);', '', idle],
  [1, sessions, 'if (next.seq <= previous.seq) return;', '', transaction],
  [1, sessions, "if (next.seq !== previous.seq + 1) throw Error('runtime stream gap');", '', transaction],
  [1, sessions, "if (next.stream !== previous.stream) throw Error('runtime stream changed');", '', transaction],
  [1, local, 'events.length && bytes + size', 'bytes + size', big],
  [1, local, 'bytes + size + 1024 > 100', 'bytes + size + 1024 > 200', big],
  [2, local, 'waiting?.controller.abort();', '', big],
  [2, proxy, "if (readers.has(m.id)) throw Error('runtime reader already active');", '', idle],
  [2, clients, 'superseded: this.live.has(m.id)', 'superseded: false', 'replacement ignores', clientsTest],
  [2, sessions, 'if (e.superseded) return false;', '', 'superseded delivery'],
  [
    2,
    sessions,
    'if (signal.aborted) return;\n      this.unavailable(machine,',
    'this.unavailable(machine,',
    'aborted readers cannot',
  ],
  wire(2, server, 'left: offline,'),
  wire(2, server, '    offline(m.id);\n    if (m.enabled)', '    if (m.enabled)'),
  wire(
    3,
    server,
    'network.start();',
    'network.start(); setInterval(()=>{for(const m of store.data.machines) if(clients.online(m.id)) void refresh(m)},5000);',
  ),
  [4, client, 'void report(error, elapsed)', 'void report(error)', 'the client loads the runtime module', clientTest],
  [3, client, 'if (key === last) return;', '', 'the client loads the runtime module', clientTest],
  runtime(
    3,
    'return this.#processes(await this.#snapshot(), health.server);',
    'setTimeout(()=>void this.processes(),2000);return this.#processes(await this.#snapshot(), health.server);',
    'idle display makes',
  ),
  wire(4, server, 'for (const m of store.data.machines) offline(m.id);'),
  wire(4, server, "sessions.unavailable(m.id, 'runtime_unreachable', message, elapsed);"),
  wire(4, server, 'live.set(id, state);'),
  wire(4, server, "live.set(m.id, { state: 'connecting', ...snapshot });"),
  wire(
    4,
    client,
    "await center.call('runtimeStatus', { generation, error: e.message, unavailableMs }).catch(() => {});",
  ),
  [
    4,
    sessions,
    "if (!s.inTurn && !this.#store.inputs(s.id, ['queued', 'delivering', 'current']).length) continue;",
    '',
    'an operation timeout never',
  ],
  [
    8,
    'topics/topics.ts',
    "if (text.startsWith('/'))",
    'if(false)',
    'a resident command explains',
    'topics/resident-test.ts',
  ],
  [4, sessions, " && s.journalReason !== 'agent_busy'", '', 'retryable prompt refusal'],
  [4, sessions, 'if (x.journalSince !== undefined) return;', '', 'journal retry grace'],
  [4, sessions, 's.journalSince ??= this.#now()', 's.journalSince = this.#now()', 'journal retry grace'],
  [4, sessions, 'Number.isFinite(unavailableMs)', 'false', 'herdr outage includes'],
  [4, sessions, "this.#emit(s, { type: 'journal.rebound', reason: event.reason });", '', 'replaced journal reports'],
  [4, sessions, 'Math.max(wait.since, this.#boot)', 'wait.since', 'outage clock and one'],
  [
    4,
    sessions,
    'if (!current || current.head !== this.cursor(machine)) return;',
    'if (!current) return;',
    'outage clock and one',
  ],
  [4, sessions, 'await this.#deps.runtime(s.spec.agent.machine).retry(s.process);', '', 'journal waits survive'],
  [
    4,
    sessions,
    "'runtime_unreachable', 'kind_unavailable', 'timed_out'].includes(e.code)) {",
    "'runtime_unreachable', 'timed_out'].includes(e.code)) {",
    'a blocked kind preserves',
  ],
  [
    5,
    commands,
    'this.#caller(machine, command, identity)',
    'this.#caller(machine, command, body.caller ?? identity)',
    identity,
  ],
  [
    5,
    commands,
    'this.#caller(machine, command, identity)',
    'this.#caller(machine, command, body.process ? {process:body.process}:identity)',
    identity,
  ],
  [
    5,
    client,
    "if ('reason' in caller && !optional)",
    "caller=body.caller??caller;if ('reason' in caller && !optional)",
    socket,
    clientTest,
  ],
  [
    5,
    commands,
    'const found = sessions.caller(machine.id, identity.process);',
    'let found;try{found=sessions.caller(machine.id,identity.process)}catch{return {machine,agent:identity.process}}',
    stale,
  ],
  [
    5,
    commands,
    'const found = sessions.caller(machine.id, identity.process);',
    'let found;try{found=sessions.caller(machine.id,identity.process)}catch{return {machine}}',
    stale,
  ],
  [
    5,
    client,
    '} finally {\n          clearTimeout(timer);',
    "} catch {caller={reason:'none'}} finally {clearTimeout(timer);",
    socket,
    clientTest,
  ],
  [
    5,
    client,
    "if (typeof header !== 'string') throw Error('缺少调用方定位信息');",
    "if (typeof header !== 'string') return answer(res,200,await p.call(method,{op,body}));",
    socket,
    clientTest,
  ],
  [5, 'machines/command-agent.ts', 'env: fields, optional', 'env, optional', 'locator includes only'],
  [6, 'machines/link.ts', 'version: 4002', 'version: 4009', 'the control plane takes a client', clientsTest],
  [
    6,
    'releases/follow.ts',
    'await this.follow(await announcedRelease(this.deps.base, this.deps.token), { refused: true });',
    '',
    'a client refused for another protocol',
    'releases/follow-test.ts',
  ],
  [
    6,
    client,
    "await import('../runtimes/herdr/durable-runtime.ts');",
    '',
    'release check loads',
    'server/link23-upgrade-test.ts',
  ],
  [
    6,
    server,
    'refuseOlderState(dir, true);',
    'refuseOlderState(dir);',
    'link 23 refuses nonempty',
    'server/preflight-test.ts',
  ],
  [
    6,
    'server/preflight.ts',
    "report.missing.some((key) => key !== 'ready')",
    'report.missing.length',
    'global readiness cannot',
    'server/preflight-test.ts',
  ],
  [6, 'server/migration.ts', 'position(String(cursor));', '', 'old numeric cursors', 'server/link23-upgrade-test.ts'],
  wire(7, server, '            void network.flush(m);'),
  wire(7, server, 'if (m.enabled) void network.flush(m);'),
  wire(7, server, '      void network.flush(m);\n      void skills.align(m);', '      void skills.align(m);'),
  [7, network, 'Math.min(delay * 2, 60000)', 'delay', notice, 'machines/network-test.ts'],
  [
    7,
    network,
    'Math.min(delay, remaining) : remaining',
    'Math.min(delay, remaining) : remaining+1000',
    notice,
    'machines/network-test.ts',
  ],
  [
    8,
    sessions,
    "if (e.code === 'runtime_unreachable') {\n        this.#waitForRuntime(s.id);",
    "if(e.code==='runtime_unreachable'){if(!s.process){this.#store.tx(()=>this.#queueAgain(s.id,delivery));return true;}this.#waitForRuntime(s.id);",
    'exit reconciliation waits',
  ],
  runtime(8, "instance(a) + ':' + (a.reply_seq ?? 0)", "instance(a) + ':0'", adopt),
  runtime(8, 'if (through > after) {', "if(through>after)throw Error('changed');if (through > after) {", adopt),
  runtime(
    8,
    "if (!current || after === undefined) throw Error('Agent 已更换');\n        const through = current.reply_seq",
    'const through = current?.reply_seq',
    'takeover refuses an instance',
  ),
  [
    9,
    'machines/agent-runtime.ts',
    'export type ProcessId = string;',
    "import '../topics/topics.ts';export type ProcessId = string;",
    'dependencies point downwards',
    'capabilities/layers-test.ts',
  ],
  [8, 'topics/adoption.ts', '{ ...x, ref: v.agent },', 'x,', 'the picker keeps the preview', 'topics/adopt-test.ts'],
  [
    8,
    'topics/topic-events.ts',
    'turnEnded(t, event.inputs, event.unconfirmed)',
    'turnEnded(t, event.inputs)',
    'an unconfirmed turn tells',
    'topics/resident-test.ts',
  ],
  [4, sessions, "if (e.code === 'runtime_unreachable') {", 'if (false) {', 'a journal pause arriving'],
  [
    8,
    'sessions/handoff.ts',
    "if (event.unconfirmed) return '结束了这一轮，无法确认是否完成。';",
    '',
    'continuation replies stay',
  ],
  [4, proxy, "notSent: e.code === 'client_offline'", 'notSent: false', 'machine proxy distinguishes'],
  [8, sessions, 'this.#gone(s, event.deliveries);', 'this.#gone(s);', 'exit settles confirmed inputs'],
  [8, sessions, 'if (event.metadataTruncated) {', 'if (false) {', 'truncated metadata cannot'],
  [8, sessions, "event = { process, at, cursor, type: 'exited' };", '', 'truncated metadata cannot'],
  [
    2,
    sessions,
    'if (this.#session(s.id).process !== s.process && !this.#delivering(s.id, delivery).length) return true;',
    '',
    'exit settles confirmed inputs',
  ],
  [
    1,
    sessions,
    'if (s.process) s.exitedProcess = s.process;',
    'if (s.process && deliveries?.length) s.exitedProcess = s.process;',
    'exit replay reconciles all unsettled deliveries',
  ],
  [
    1,
    sessions,
    "if (adopted(s) && !this.#store.inputs(s.id, ['delivering']).length)",
    'if (adopted(s))',
    'exit replay reconciles all unsettled deliveries',
  ],
  [
    1,
    sessions,
    'if (this.#stopped || this.#heads.has(s.spec.agent.machine)) return;',
    'if (this.#stopped) return;',
    'exit replay reconciles all unsettled deliveries',
  ],
  [
    1,
    sessions,
    "if (result.reason !== 'gone') return false;",
    "if (result.reason !== 'gone' || !s.process) return false;",
    'exit replay reconciles all unsettled deliveries',
  ],
  [1, local, 'bytes + size + 1024 > 100', 'bytes + size > 100', big],
  [1, local, '{ ...gap, turnId: event.turnId, deliveries: event.deliveries }', 'gap', big],
  [2, proxy, 'if (signal.aborted) return;\n            if (after', 'if (after', 'aborting a proxy reader'],
  [2, proxy, 'if (signal.aborted) return;\n              yield', 'yield', 'aborting a proxy reader'],
  [2, sessions, 'if (signal.aborted) return;\n        this.#take', 'this.#take', 'a replaced session reader'],
  [2, local, '(owner && reader !== owner) ||', '', 'reader ownership'],
  [2, local, 'if (owner === reader)', 'if(true)', 'reader ownership'],
  [2, local, '[signal, controller.signal]', '[controller.signal]', 'reader ownership'],
  [2, local, '|| (waiting && !waiting.controller.signal.aborted)', '', 'reader ownership'],
  [2, sessions, 'old.stream !== target.stream ||', '', 'reconnect rejects'],
  [2, sessions, '|| old.seq > target.seq', '', 'reconnect rejects'],
  [
    2,
    sessions,
    "!e.superseded && e.code === 'machine_offline') this.unavailable(agent.machine",
    "e.code === 'machine_offline') this.unavailable(agent.machine",
    'superseded starts',
  ],
  [
    2,
    sessions,
    "!e.superseded && e.code === 'machine_offline') this.unavailable(s.spec",
    "e.code === 'machine_offline') this.unavailable(s.spec",
    'superseded starts',
  ],
  wire(
    3,
    server,
    'network.start();',
    'network.start(); setInterval(()=>{for(const m of store.data.machines) if(clients.online(m.id)) void refresh(m)},30000);',
  ),
  wire(
    3,
    server,
    'network.start();',
    'network.start(); setTimeout(function poll(){for(const m of store.data.machines) if(clients.online(m.id)) void refresh(m);setTimeout(poll,5000)},5000);',
  ),
  wire(4, server, '}, 10000).unref();', '}, 11000).unref();'),
  wire(4, client, 'retry = setTimeout(() => void report(), 5000);', 'retry=undefined;'),
  [
    5,
    client,
    "locator = JSON.parse(Buffer.from(header, 'base64').toString());",
    "try{locator=JSON.parse(Buffer.from(header,'base64').toString())}catch{return answer(res,200,await p.call(method,{op,body}))}",
    socket,
    clientTest,
  ],
  [5, client, "reject(Error('识别调用方超时'))", 'undefined', socket, clientTest],
  [
    5,
    client,
    'resolve({ env: locator.env, ref: locator.ref, optional }),',
    "resolve({env:locator.env,ref:locator.ref,optional}).catch(e=>{if(optional)return {reason:'none'};throw e}),",
    socket,
    clientTest,
  ],
  runtime(5, '&& snapshot.panes.some((p) => p.pane_id === pane)', '', 'caller checks a live'),
  runtime(5, '!matches.length && !rows.length && optional', '!matches.length && optional', 'caller checks a live'),
  runtime(
    5,
    "if (!p || p.state !== 'live' || p.ending",
    "if(optional && p?.state==='claiming')return {reason:'shell'}; if (!p || p.state !== 'live' || p.ending",
    'caller checks a live',
  ),
  runtime(8, 'agents.find((a) => boundary(target, a) !== undefined)', 'agents[0]', 'takeover refuses an instance'),
  [6, client, '.then(checked)', '', 'client rejects an incomplete', clientTest],
  [
    8,
    proxy,
    "run(m, 'interrupt', { process })",
    "run(m,'interrupt',{process},{timeoutMs:1})",
    'a command that runs past',
    'machines/machine-runtime-test.ts',
  ],
  runtime(8, 'allowedCommands: target.allowedCommands,', '', 'launch maps StartSpec'),
  runtime(8, 'prompt: target.instructions,', '', 'launch maps StartSpec'),
  runtime(8, 'changed || through < after', 'through < after', 'takeover reports potentially'),
  runtime(8, 'replies.length >= 8 ||', '', 'takeover reports potentially'),
  [8, sessions, 's.process ?? s.exitedProcess', 's.process', 'lost joined delivery'],
  [8, sessions, '!deliveries || (i.delivery && deliveries.includes(i.delivery))', 'true', 'only attributed deliveries'],
  [4, sessions, 'if (first && e.notSent)', 'if(e.notSent)', 'lost joined delivery'],
  [4, sessions, 'if (s.journal || s.renew ||', 'if (s.renew ||', 'a paused journal retries'],
  [4, sessions, "s.stuck === 'kind_unavailable' ||\n        !wait", '!wait', 'integration and transport'],
  [
    8,
    sessions,
    "this.#fail(lost, this.#delivering(s.id, delivery), lost.process ? 'not_delivered' : 'exited');",
    'this.#queueAgain(s.id,delivery);',
    'exit reconciliation waits',
  ],
  runtime(
    4,
    "this.#options.changed?.('Herdr 暂时无法连接', Date.now() - this.#lastContact);",
    '',
    'a transport loss during',
  ),
  runtime(
    3,
    'if (!records.length) return;',
    'if (!records.length && !this.#options.changed) return;',
    'idle display makes',
  ),
  runtime(
    4,
    'else if (p.paused) continue;',
    'else if(p.paused)throw unreachable(p.paused);',
    'paused processes retain',
  ),
  [
    8,
    sessions,
    "s.turnInterrupted === true || event.reason === 'unconfirmed'",
    "s.turnInterrupted === true || event.reason === 'unconfirmed' || event.reason==='cancelled'",
    'terminal cancellation',
  ],
  [
    8,
    sessions,
    "if (['machine_offline', 'runtime_unreachable', 'kind_unavailable', 'timed_out'].includes(e.code)) throw e;",
    "if(e.code!=='timed_out')throw e;",
    'a timed out resume',
  ],
  [8, sessions, 'this.#session(s.id).exitedProcess === target', '!s.process', 'an exit during a delivery'],
  [
    4,
    sessions,
    's.retryJournal = { at: 0, delay: 0 };\n        if (s.lastOutage',
    'if (s.lastOutage',
    'reconnect retries a paused',
  ],
  [
    4,
    sessions,
    '// The committed resumed event travels independently of the successful RPC.\n          return;',
    '',
    'a successful retry waits',
  ],
  [4, sessions, '(s.journal && s.stuck === s.journal) ||', 's.journal ||', 'a paused idle stream'],
  [4, sessions, 'previous?.since ??', '', 'brief reconnects preserve'],
  [
    8,
    sessions,
    'if (first) this.#queueAgain(s.id, delivery);',
    'if (false) this.#queueAgain(s.id, delivery);',
    'only an initial missing',
  ],
  runtime(4, "if (code === 'journal_failed' && 'log_id' in params)", 'if(false)', 'one failed journal'),
  runtime(
    4,
    "['server_unavailable', 'journal_failed', 'writer_lock_stalled', 'journal_checking'].includes(String(code))",
    'false',
    'global failures suspend',
  ),
  runtime(
    4,
    "this.#lostConnection();\n        throw unreachable('journal handoff');",
    "throw unreachable('journal handoff');",
    'global failures suspend',
  ),
  runtime(
    4,
    '!this.#reportedFailure && this.head() !== this.#published',
    'this.head() !== this.#published',
    'global failures suspend',
  ),
  runtime(8, '...(p.repliesIncomplete && { repliesIncomplete: true as const })', 'repliesIncomplete:true', adopt),
  [
    8,
    'topics/adoption.ts',
    'previewMissing = true;',
    'previewMissing = false;',
    'preview read failure',
    'topics/adopt-test.ts',
  ],
  [
    5,
    client,
    'return local().caller(fields, ref, optional);',
    'console.error(env);return local().caller(fields, ref, optional);',
    'the client loads the runtime module',
    clientTest,
  ],
];
const root = path.resolve(import.meta.dirname, '..');
const requested = process.argv.slice(2).map(Number);
if (requested.some((n) => !Number.isInteger(n) || !rows[n - 1])) throw Error('unknown row');
const pending = rows.map((_, i) => i + 1).filter((n) => !requested.length || requested.includes(n));
const count = pending.length;
let caught = 0;
async function worker(baseline) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'l23-'));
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
