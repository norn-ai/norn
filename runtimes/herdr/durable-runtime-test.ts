import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { machineRuntime } from '../../machines/machine-runtime.ts';
import { runtimeMethods } from '../../machines/runtime-client.ts';
import herdr from './herdr.ts';
import { protocol } from '../../machines/link.ts';
import { agent, journalServer, reply, end, fact, progress } from './fake-herdr-events.ts';
import { DurableRuntime } from './durable-runtime.ts';
import { databasePath } from './runtime-store.ts';

async function setup(t: test.TestContext, automatic = false, changed?: (error?: string) => void) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'events-'));
  const env = { HOME: root, XDG_CONFIG_HOME: root, CLAUDE_CONFIG_DIR: root };
  const { state, api } = await journalServer(env);
  const logs: string[] = [];
  const options = {
    root,
    env,
    address: 'https://example.org',
    machine: 'm',
    session: 'default',
    automatic,
    changed,
    log: (line: string) => logs.push(line),
  };
  const file = databasePath(options);
  let runtime = await DurableRuntime.open(options, true);
  const spec = { cwd: root, kind: 'codex' as const, title: 'example' };
  t.after(async () => {
    await runtime.stop();
    await api.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return {
    state,
    api,
    logs,
    spec,
    file,
    options,
    get runtime() {
      return runtime;
    },
    async restart() {
      await runtime.stop();
      runtime = await DurableRuntime.open(options);
    },
    async rows() {
      await runtime.stop();
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        return db
          .prepare('select body from events order by seq')
          .all()
          .map((row) => JSON.parse(String(row.body)));
      } finally {
        db.close();
      }
    },
  };
}
async function select(runtime: DurableRuntime, pane: string) {
  const row = (await runtime.processes()).find((x) => x.displayRef === pane);
  assert.ok(row && !row.attached);
  return row.ref;
}
const input = { id: 'one', text: 'example' };
const log = 'log-term1';
test('link 23 loads the durable runtime and removes the polling loop', () => {
  assert.equal(protocol, 23);
  const source = (file: string) => fs.readFileSync(path.join(import.meta.dirname, '../..', file), 'utf8');
  assert.doesNotMatch(source('server/server.ts'), /PolledRuntimes|setInterval\(.*refresh/);
  assert.match(source('runtimes/herdr/herdr.ts'), /DurableRuntime.open/);
});
test('private exclusive store requires explicit initialization and detects loss', async (t) => {
  const f = await setup(t);
  for (const key of ['machine', 'session', 'address'])
    assert.notEqual(databasePath({ ...f.options, [key]: 'other' }), f.file);
  assert.equal(fs.statSync(f.file).mode & 511, 384);
  assert.equal(fs.statSync(path.dirname(f.file)).mode & 511, 448);
  await assert.rejects(DurableRuntime.open(f.options));
  const p = await f.runtime.start(f.spec, 'create');
  fs.unlinkSync(f.file);
  await assert.rejects(f.runtime.deliver(p.process, input));
  assert.deepEqual(f.state.inputs, []);
  await f.runtime.stop();
  await assert.rejects(DurableRuntime.open(f.options), /runtime.db/);
  assert.equal(fs.existsSync(f.file), false);
});
test('a returned EXTRA transaction survives SIGKILL before close', async (t) => {
  const f = await setup(t);
  await f.runtime.stop();
  const script = `
 import {RuntimeStore} from './runtime-store.ts';
 const s=new RuntimeStore(${JSON.stringify(f.options)});
 if(s.db.prepare('pragma synchronous').get().synchronous!==3)throw Error('unsafe');
 s.tx(()=>s.db.prepare("insert into deliveries values('p','i','sending')").run());
 process.kill(process.pid,'SIGKILL');`;
  const killed = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: import.meta.dirname });
  assert.equal(killed.signal, 'SIGKILL', killed.stderr.toString());
  const db = new DatabaseSync(f.file);
  assert.equal(db.prepare('select status from deliveries').get()?.status, 'sending');
  db.close();
});
for (const point of ['before', 'after'] as const)
  test('lost prompt ' + point + ' typing freezes the input across restart', async (t) => {
    const f = await setup(t);
    const { process: p } = await f.runtime.start(f.spec, 'create');
    f.state[point] = (method) => (method === 'agent.prompt' ? null : undefined);
    await assert.rejects(f.runtime.deliver(p, input), { code: 'timed_out' });
    f.state[point] = () => undefined;
    await f.restart();
    await assert.rejects(f.runtime.deliver(p, input), { code: 'timed_out' });
    assert.equal(f.state.inputs.length, point === 'before' ? 0 : 1);
    assert.deepEqual(
      (await f.rows()).map((e) => e.type),
      ['started', 'resume'],
    );
    const db = new DatabaseSync(f.file);
    assert.equal(db.prepare('select status from deliveries').get()?.status, 'unknown');
    db.close();
  });
test('start and attach recover the exact operation after losing their answers', async (t) => {
  const f = await setup(t);
  f.state.after = (m) => (m === 'agent.start_in_new_workspace' ? null : undefined);
  await assert.rejects(f.runtime.start(f.spec, 'create'));
  f.state.agents.unshift(agent(9, f.state.agents[0].name + 'x'));
  await f.restart();
  const p = await f.runtime.start(f.spec, 'create');
  assert.deepEqual(await f.runtime.caller({}, 'w1:p1'), { process: p.process });
  assert.equal(f.state.agents.length, 2);
  f.state.after = (m) => (m === 'pane.set_remote_answers' ? null : undefined);
  const chosen = await select(f.runtime, 'w9:p1');
  await assert.rejects(f.runtime.attach(chosen, 'adopt'));
  f.state.after = () => undefined;
  await f.restart();
  const q = await f.runtime.attach(chosen, 'adopt');
  assert.deepEqual(await f.runtime.caller({}, 'w9:p1'), { process: q.process });
  assert.ok(f.api.requests.some((r) => r.method === 'agent.events.open' && r.params.start === 'takeover'));
  assert.deepEqual(f.state.closed, []);
});
test('cancel closes only the created instance and failed takeover releases only its own claim', async (t) => {
  const f = await setup(t);
  await f.runtime.start(f.spec, 'create');
  f.state.agents.push(agent(2));
  f.state.before = (m) => (m === 'agent.events.open' ? { error: { code: 'invalid_target' } } : undefined);
  await assert.rejects(f.runtime.attach(await select(f.runtime, 'w2:p1'), 'take'));
  assert.equal(f.state.agents[1].remote_answers, false);
  assert.equal(f.state.agents[0].remote_answers, true);
  f.state.before = () => undefined;
  await f.runtime.cancel('create');
  assert.deepEqual(f.state.closed, ['term1']);
  assert.deepEqual(
    (await f.runtime.processes()).map((a) => a.attached),
    [false],
  );
});
test('missing completion blocks that kind before creating anything', async (t) => {
  const f = await setup(t);
  Object.assign(f.state.info.integrations.agy, progress);
  await assert.rejects(f.runtime.start({ ...f.spec, kind: 'agy' }, 'x'), /complete/);
  assert.equal(f.state.agents.length, 0);
});
test('a handoff preserves identity and a reused pane never inherits a claim', async (t) => {
  const f = await setup(t);
  const p = await f.runtime.start(f.spec, 'op');
  f.state.info.server_instance = 'b';
  await f.restart();
  assert.deepEqual(await f.runtime.caller({}, 'w1:p1'), { process: p.process });
  f.state.agents[0].terminal_id = 'other';
  f.state.info.server_instance = 'c';
  await f.restart();
  await assert.rejects(f.runtime.caller({}, 'w1:p1'));
  await f.runtime.close(p.process);
  assert.deepEqual(f.state.closed, []);
  assert.equal((await f.rows()).at(-1).reason, 'gone');
});
for (const fault of [
  'cursor_expired',
  'cursor_not_delivered',
  'journal_gap',
  'identity',
  'sequence',
  'private',
  'database',
  'full',
]) {
  test('stop without skipping or typing on ' + fault, async (t) => {
    const f = await setup(t);
    const p = await f.runtime.start(f.spec, 'op');
    f.state.pages.set(log, [reply(1)]);
    if (fault === 'database') f.state.info.log_id = f.state.info.journal.journal_id = 'other';
    else if (fault === 'full')
      f.runtime.store.db.exec(
        'pragma max_page_count=' + f.runtime.store.db.prepare('pragma page_count').get()!.page_count,
      );
    if (fault === 'full')
      f.state.pages.set(log, [fact(1, { type: 'reply', phase: 'progress', text: 'x'.repeat(64000), id: 'big' })]);
    f.state.after = (m, r) => {
      if (m !== 'agent.events') return;
      const page = r.result.stream;
      if (!page.events.length) return;
      if (fault === 'identity') page.log_id = 'other';
      else if (fault === 'sequence') page.events[0].seq = 2;
      else if (fault === 'private') page.events[0].event.phase = 'reasoning';
      else if (fault !== 'full' && fault !== 'database') return { error: { code: fault, message: 'private content' } };
    };
    await assert.rejects(f.runtime.collect());
    // Recovering free space alone must not silently resume a failed writer.
    if (fault === 'full') f.runtime.store.db.exec('pragma max_page_count=10000');
    f.state.after = () => undefined;
    await assert.rejects(f.runtime.deliver(p.process, input));
    assert.deepEqual(f.state.inputs, []);
    assert.equal(f.state.acks.size, 0);
    assert.ok(f.logs.length);
    assert.doesNotMatch(f.logs.join(' '), /hello|private content/);
    assert.equal((await f.rows()).length, 2);
  });
}
test('a failed page rolls back position, turn, source keys and derived events together', async (t) => {
  const f = await setup(t);
  const { process: p } = await f.runtime.start(f.spec, 'op');
  await f.runtime.deliver(p, input);
  f.state.pages.set(log, [reply(1), end(2)]);
  const db = f.runtime.store.db;
  db.exec(
    "create trigger stop before insert on events when json_extract(new.body,'$.type')='turn.ended' begin select raise(abort,'stop'); end",
  );
  await assert.rejects(f.runtime.collect());
  assert.equal(db.prepare('select count(*) n from sources').get()?.n, 0);
  assert.equal(db.prepare('select count(*) n from events').get()?.n, 3);
  assert.equal(f.state.acks.size, 0);
  db.exec('drop trigger stop');
  await f.restart();
  assert.equal((await f.rows()).at(-1).input, 'one');
});
for (const point of ['baseline', 'before', 'after', 'afterCommit', 'early']) {
  test('ordered replay and final acknowledgement: ' + point, async (t) => {
    const f = await setup(t);
    const page = [reply(1), reply(2), reply(3, 'other'), end(4)];
    if (point === 'early') f.state.pages.set(log, page);
    const started = f.runtime.start(f.spec, 'op');
    if (point === 'early') {
      for await (const e of f.runtime.events()) {
        assert.equal(e.type, 'started');
        assert.equal(e.operationId, 'op');
        break;
      }
    }
    const p = await started;
    f.state.pages.set(log, page);
    if (point === 'before' || point === 'after') f.state[point] = (m) => (m === 'agent.ack' ? null : undefined);
    if (point === 'afterCommit')
      f.state.before = (m) => {
        if (m === 'agent.ack') {
          assert.equal(f.runtime.store.db.prepare('select count(*) n from sources').get()?.n, 4);
          return null;
        }
      };
    if (point === 'baseline' || point === 'early') await f.runtime.collect();
    else await assert.rejects(f.runtime.collect());
    f.state.before = f.state.after = () => undefined;
    await f.restart();
    assert.deepEqual(await f.runtime.start(f.spec, 'op'), p);
    assert.equal(f.state.acks.get(log), 4);
    assert.equal(f.state.agents.length, 1);
    assert.deepEqual(f.state.closed, []);
    const rows = await f.rows();
    assert.deepEqual(
      rows.map((e) => e.type),
      ['started', 'resume', 'turn.started', 'reply', 'reply', 'turn.ended'],
    );
    assert.deepEqual(rows.at(-1).final, page[0].source_id);
  });
}
test('delivery and joins are durable, collection runs without readers', async (t) => {
  const f = await setup(t, true);
  const { process: p } = await f.runtime.start(f.spec, 'op');
  await Promise.all([f.runtime.deliver(p, input), f.runtime.deliver(p, input)]);
  await f.runtime.deliver(p, { ...input, id: 'two' }, { intoRunningTurn: true });
  f.state.pages.set(log, [reply(1), end(2)]);
  for (let i = 0; i < 100 && !f.state.acks.size; i++) await delay(20);
  assert.equal(f.state.acks.get(log), 2);
  await f.restart();
  assert.deepEqual(await f.runtime.deliver(p, input), { delivered: true });
  assert.equal(f.state.inputs.length, 2);
  const rows = await f.rows();
  assert.deepEqual(rows.at(-1).joined, ['two']);
  assert.deepEqual(rows.at(-2).deliveries, ['one', 'two']);
});

// The fake lives in the parent, so its terminal and journal outlive an abrupt client exit.
for (const point of [
  'before typing',
  'after typing',
  'before commit',
  'after commit',
  'before ack',
  'after ack',
  'before start returns',
]) {
  test('SIGKILL ' + point, async (t) => {
    const f = await setup(t);
    await f.runtime.stop();
    const typing = point.endsWith('typing');
    const early = point === 'before start returns';
    const child = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
 import {DurableRuntime} from './durable-runtime.ts';
 const runtime=await DurableRuntime.open({... ${JSON.stringify(f.options)},log:()=>{}});
 const db=runtime.store.db;
 const exec=db.exec.bind(db);
 db.exec=sql=>{
 const page=sql==='commit'&&db.prepare('select count(*) n from sources').get().n>0;
 if(page&&'${point}'==='before commit')process.kill(process.pid,'SIGKILL');
 exec(sql);
 if(page&&'${point}'==='after commit')process.kill(process.pid,'SIGKILL');
 };
 const p=await runtime.start(${JSON.stringify(f.spec)},'op');
 await runtime.deliver(p.process,${JSON.stringify(input)});
 await runtime.collect();
 `,
      ],
      { cwd: import.meta.dirname, stdio: 'inherit' },
    );
    const kill = () => {
      child.kill('SIGKILL');
      return null;
    };
    f.state.before = (m) => {
      if ((point === 'before typing' && m === 'agent.prompt') || (point === 'before ack' && m === 'agent.ack'))
        return kill();
    };
    f.state.after = (m) => {
      if (m === 'agent.prompt' && !typing) f.state.pages.set(log, [reply(1), end(2)]);
      if (early && m === 'agent.start_in_new_workspace') f.state.pages.set(log, [reply(1), end(2)]);
      if (
        (point === 'after typing' && m === 'agent.prompt') ||
        (point === 'after ack' && m === 'agent.ack') ||
        (early && m === 'agent.events')
      )
        return kill();
    };
    const signal = await new Promise((resolve) => child.once('exit', (_, s) => resolve(s)));
    assert.equal(signal, 'SIGKILL');
    f.state.before = f.state.after = () => undefined;
    if (point === 'before commit') assert.equal(f.state.acks.size, 0);
    await f.restart();
    const p = await f.runtime.start(f.spec, 'op');
    if (typing) {
      await assert.rejects(f.runtime.deliver(p.process, input), { code: 'timed_out' });
      assert.equal(f.runtime.store.db.prepare('select status from deliveries').get()?.status, 'unknown');
    } else {
      if (!early) assert.deepEqual(await f.runtime.deliver(p.process, input), { delivered: true });
      assert.equal(f.state.acks.get(log), 2);
    }
    assert.equal(f.state.agents.length, 1);
    assert.equal(f.state.inputs.length, point === 'before typing' || early ? 0 : 1);
    assert.deepEqual(f.state.closed, []);
    const rows = await f.rows();
    assert.deepEqual(
      rows.map((e) => e.type),
      ['started', 'resume', ...(typing ? [] : ['turn.started', 'reply', 'turn.ended'])],
    );
  });
}

const hook = (seq: number, action: string) => ({
  seq,
  source_id: ['hook', 'session-1', 'turn', 'call', action],
  event: {
    type: 'integration',
    session_id: 'session-1',
    turn_id: 'turn',
    id: 'call',
    action,
    request_id: 4,
    text: 'private',
  },
});
test('only durable public replies, tool observations and real requests reach the stream', async (t) => {
  const f = await setup(t);
  const { process: p } = await f.runtime.start(f.spec, 'op');
  f.state.requests.push({
    kind: 'question',
    id: 4,
    tool_name: 'Ask',
    input_preview: '',
    questions: [{ question: 'choose', multi_select: true }],
  });
  const events = [
    hook(1, 'request_open'),
    hook(2, 'completed'),
    fact(3, { type: 'tool', id: 'command', phase: 'end', name: 'CommandExecution', result: 'failed', ended_at_ms: 10 }),
    fact(4, {
      type: 'reply',
      phase: 'final',
      text: 'result',
      id: 'message',
      source_at_ms: 8,
      truncated: true,
      display_truncated: true,
    }),
  ];
  f.state.pages.set(log, events);
  await f.runtime.collect();
  await f.runtime.answer(p, '4', { answers: { choose: ['yes'] } });
  await assert.rejects(f.runtime.answer(p, '4', { answers: {} }), { code: 'request_not_found' });
  await f.runtime.interrupt(p);
  assert.equal(
    f.runtime.store.read().some((e) => e.type === 'turn.ended'),
    false,
  );
  events.push(end(5), fact(6, { type: 'exited', drain_complete: true }));
  await f.runtime.collect();
  const rows = await f.rows();
  assert.doesNotMatch(JSON.stringify(rows), /private/);
  assert.equal(rows.find((e) => e.type === 'request.opened').request.questions[0].multiple, true);
  assert.equal(rows.find((e) => e.type === 'request.closed').how, 'answered');
  const tool = rows.find((e) => e.type === 'tool');
  assert.equal(tool.result, 'failed');
  assert.equal(tool.startedAt, undefined);
  assert.equal(tool.endedAt, 10);
  const response = rows.find((e) => e.type === 'reply');
  assert.equal(response.sourceAt, 8);
  assert.equal(response.displayTruncated, true);
  assert.equal(response.phase, 'final');
  assert.equal(rows.at(-1).type, 'exited');
  assert.equal(rows.at(-1).reason, undefined);
});

test('cancel after lost start finds only the persisted random name', async (t) => {
  const f = await setup(t);
  f.state.after = (m) => (m === 'agent.start_in_new_workspace' ? null : undefined);
  await assert.rejects(f.runtime.start(f.spec, 'op'));
  f.state.agents.unshift(agent(9, f.state.agents[0].name + 'x'));
  await f.runtime.cancel('op');
  assert.deepEqual(f.state.closed, ['term1']);
});
test('lost claim followed by pane reuse cannot release a successor', async (t) => {
  const f = await setup(t);
  f.state.agents.push(agent(1));
  f.state.after = (m) => (m === 'pane.set_remote_answers' ? null : undefined);
  await assert.rejects(f.runtime.attach(await select(f.runtime, 'w1:p1'), 'op'));
  f.state.agents[0].terminal_id = 'replacement';
  await f.runtime.cancel('op');
  assert.equal(f.state.agents[0].remote_answers, true);
  assert.deepEqual(f.state.closed, []);
});
test('a changed binding freezes the stream even if pane and native session match', async (t) => {
  const f = await setup(t);
  const { process: p } = await f.runtime.start(f.spec, 'op');
  f.state.after = (m, result) => {
    if (m === 'agent.events.open') result.result.stream.binding.pid++;
  };
  await assert.rejects(f.runtime.deliver(p, input), { code: 'runtime_unreachable' });
  f.state.after = () => undefined;
  f.state.pages.set(log, [reply(1)]);
  await f.runtime.collect();
  assert.equal(f.state.acks.size, 0);
});
test('revoked public classification prevents reading or delivering', async (t) => {
  const f = await setup(t);
  const { process: p } = await f.runtime.start(f.spec, 'op');
  f.state.info.integrations.codex.public_messages = false;
  f.state.pages.set(log, [reply(1)]);
  await assert.rejects(f.runtime.collect());
  await assert.rejects(f.runtime.deliver(p, input));
  assert.equal(f.state.acks.size, 0);
});
test('replay precedes a cold exit and a new stream rejects the previous cursor', async (t) => {
  const f = await setup(t);
  const p = await f.runtime.start(f.spec, 'op');
  const first = f.runtime.store.read()[0];
  f.state.pages.set(log, [reply(1), end(2)]);
  f.state.agents = [];
  await f.restart();
  assert.deepEqual(await f.runtime.deliver(p.process, input), { delivered: false, reason: 'gone' });
  assert.deepEqual(
    f.runtime.store.read(first.cursor).map((e) => e.type),
    ['resume', 'turn.started', 'reply', 'turn.ended', 'exited'],
  );
  assert.throws(() => f.runtime.store.read('other:1'), { code: 'invalid_params' });
});
test('the first journal can be opened only before a local journal identity is pinned', async (t) => {
  const f = await setup(t);
  let initialized = false;
  f.state.before = (m) => {
    if (!initialized && m === 'agent.events.info')
      return {
        result: {
          type: 'agent_events_info',
          info: {
            ...f.state.info,
            generation: 1,
            log_id: null,
            journal: { error: 'journal_not_open' },
            durable_accept: false,
            continuous_replay: false,
            ack: false,
            handoff: false,
            ready: false,
          },
        },
      };
    if (m === 'agent.events.open') initialized = true;
  };
  await f.runtime.start(f.spec, 'op');
  initialized = false;
  await assert.rejects(f.runtime.start(f.spec, 'other'));
  assert.equal(f.state.agents.length, 1);
});
test('each side effect observes a committed operation or position', async (t) => {
  const f = await setup(t);
  const observed: string[] = [];
  const db = f.runtime.store.db;
  f.state.before = (method, params) => {
    if (db.isTransaction) return;
    if (method === 'agent.start_in_new_workspace' && f.runtime.store.get('operation', 'start')?.name === params.name)
      observed.push('start');
    if (
      method === 'pane.set_remote_answers' &&
      params.pane_id === 'w2:p1' &&
      f.runtime.store.get('operation', 'attach')?.state === 'claiming'
    )
      observed.push('attach');
    if (method === 'agent.ack') {
      const p = f.runtime.store.get('operation', 'start')!;
      if (p.position === params.through && db.prepare('select count(*) n from sources').get()?.n === params.through)
        observed.push('ack');
    }
  };
  const p = await f.runtime.start(f.spec, 'start');
  f.state.agents.push(agent(2));
  await f.runtime.attach(await select(f.runtime, 'w2:p1'), 'attach');
  f.state.pages.set(log, [...Array.from({ length: 65 }, (_, i) => reply(i + 1, 'item' + i)), end(66)]);
  f.state.pages.get(log)![65].event.final = null;
  await f.runtime.collect();
  assert.deepEqual(observed, ['start', 'attach', 'ack', 'ack']);
  assert.equal(f.runtime.store.read().filter((e) => e.process === p.process && e.type === 'reply').length, 65);
});

test('an unavailable snapshot during recovery never invents an exit or accepts work', async (t) => {
  const f = await setup(t);
  const p = await f.runtime.start(f.spec, 'op');
  f.state.before = (m) => (m === 'session.snapshot' ? null : undefined);
  await assert.rejects(f.restart());
  f.state.before = () => undefined;
  await f.restart();
  assert.deepEqual(await f.runtime.caller({}, 'w1:p1'), { process: p.process });
  assert.equal(
    f.runtime.store.read().some((e) => e.type === 'exited'),
    false,
  );
});

test('journal stream faults block only that log and never skip its position', async (t) => {
  const f = await setup(t);
  const first = await f.runtime.start(f.spec, 'one');
  await f.runtime.start(f.spec, 'two');
  f.state.after = (m, result) => {
    if (m === 'agent.events.info') {
      result.result.info.journal.streams = [{ log_id: log, cli: 'codex', paused: 'file_truncated', gap_from_byte: 0 }];
      result.result.info.integrations.codex.failures = [{ log_id: log, reason: 'file_truncated' }];
    }
  };
  f.state.pages.set(log, [reply(1)]);
  f.state.pages.set('log-term2', [fact(1, { type: 'reply', phase: 'progress', text: 'ok', id: 'item' }, 'session-2')]);
  await assert.rejects(f.runtime.collect());
  assert.equal(f.state.acks.get('log-term2'), 1);
  f.state.after = () => undefined;
  await assert.rejects(f.runtime.deliver(first.process, input));
  assert.equal(f.state.acks.has(log), false);
});
test('cancellation, uncertain claims and stale requests leave other terminals alone', async (t) => {
  const f = await setup(t);
  const a = { ...agent(1), request_ids: [3], agent_status: 'working' };
  f.state.agents.push(a);
  f.state.requests.push({ kind: 'permission', id: 3, tool_name: 'Run', input_preview: '', decisions: ['allow'] });
  const p = await f.runtime.attach(await select(f.runtime, a.pane_id), 'takeover');
  assert.deepEqual(await f.runtime.deliver(p.process, input), { delivered: false, reason: 'waiting' });
  f.state.requests = [];
  a.request_ids = [];
  await f.restart();
  assert.equal(f.runtime.store.read().at(-1)?.type, 'request.closed');
  await f.runtime.detach(p.process);
  assert.equal(a.remote_answers, false);
  assert.equal(f.state.closed.length, 0);
});
test('a stale cursor or changed native identity cannot settle another turn', async (t) => {
  const f = await setup(t);
  await f.runtime.start(f.spec, 'op');
  f.state.pages.set(log, [
    reply(1),
    end(2),
    {
      seq: 3,
      source_id: ['file', 'codex', 'session-1', 'turn.ended', 'second', null, null],
      event: {
        session_id: 'session-1',
        source: 'codex',
        type: 'turn.ended',
        turn_id: 'second',
        evidence: 'task_complete',
        reason: 'completed',
        final: reply(1).source_id,
      },
    },
  ]);
  await assert.rejects(f.runtime.collect());
  assert.equal(f.state.acks.size, 0);
});
test('the same input remains retryable after a definite refusal, while cancellation needs a source event', async (t) => {
  const f = await setup(t);
  const { process: p } = await f.runtime.start(f.spec, 'op');
  f.state.before = (m) => (m === 'agent.prompt' ? { error: { code: 'agent_blocked' } } : undefined);
  assert.deepEqual(await f.runtime.deliver(p, input), { delivered: false, reason: 'waiting' });
  f.state.before = () => undefined;
  assert.deepEqual(await f.runtime.deliver(p, input), { delivered: true });
  assert.deepEqual(await f.runtime.deliver(p, { ...input, id: 'later' }), { delivered: false, reason: 'busy' });
  await f.runtime.interrupt(p);
  assert.equal(f.runtime.store.read().at(-1)?.type, 'turn.started');
  f.state.pages.set(log, [fact(1, { type: 'turn.ended', reason: 'cancelled', evidence: 'turn_aborted', final: null })]);
  await f.runtime.collect();
  const last = (await f.rows()).at(-1);
  assert.equal(last.reason, 'cancelled');
  assert.equal(last.final, null);
  assert.equal(last.input, input.id);
});
test('a renamed agent cannot receive another agent’s prompt by name', async (t) => {
  const f = await setup(t);
  const { process: p } = await f.runtime.start(f.spec, 'op');
  const original = f.state.agents[0];
  f.state.agents.push(agent(2, original.name));
  original.name = 'renamed';
  await f.runtime.deliver(p, input);
  assert.equal(
    f.api.requests.find((r) => r.params.operation === 'agent.prompt')?.params.params.target,
    original.pane_id,
  );
});

for (const kind of ['claude', 'agy'] as const) {
  test(
    kind + ' status settlement references acknowledged progress across restart and distinguishes turns',
    async (t) => {
      const f = await setup(t);
      await f.runtime.start({ ...f.spec, kind }, 'create');
      const block = kind === 'claude' ? 2 : null;
      const source = ['file', kind, 'session-1', 'reply', null, '42', block];
      const first = {
        seq: 1,
        source_id: source,
        event: {
          session_id: 'session-1',
          source: kind,
          turn_id: 'first',
          type: 'reply',
          phase: 'progress',
          id: '42',
          ...(block !== null && { apiBlockIndex: block }),
          text: 'visible now',
        },
      };
      f.state.pages.set(log, [first]);
      await f.runtime.collect();
      assert.equal(f.state.acks.get(log), 1);
      const reply = f.runtime.store.read().at(-1);
      assert.ok(reply?.type === 'reply');
      assert.equal(reply.phase, 'progress');
      assert.deepEqual(reply.sourceId, source);
      function ended(seq: number, turn: string, reason: string, final: typeof source | null) {
        return {
          seq,
          source_id: ['file', kind, 'session-1', 'turn.ended', turn, null, null],
          event: {
            session_id: 'session-1',
            source: kind,
            turn_id: turn,
            type: 'turn.ended',
            evidence: 'status_idle',
            reason,
            final,
          },
        };
      }
      f.state.pages.set(log, [
        first,
        ended(2, 'first', 'completed', source),
        ended(3, 'second', 'cancelled', null),
        ended(4, 'third', 'completed', null),
      ]);
      await f.restart();
      assert.equal(f.state.acks.get(log), 4);
      const rows = f.runtime.store.read();
      assert.equal(rows.filter((e) => e.type === 'reply').length, 1);
      assert.deepEqual(
        rows.filter((e) => e.type === 'turn.ended').map((e) => [e.turnId, e.evidence, e.reason, e.final]),
        [
          ['first', 'status_idle', 'completed', source],
          ['second', 'status_idle', 'cancelled', null],
          ['third', 'status_idle', 'completed', null],
        ],
      );
    },
  );
}
for (const [reason, evidence] of [
  ['completed', 'status_idle'],
  ['cancelled', 'task_complete'],
  ['completed', 'turn_aborted'],
]) {
  test('Codex rejects mismatched settlement ' + reason + ' ' + evidence, async (t) => {
    const f = await setup(t);
    await f.runtime.start(f.spec, 'create');
    f.state.pages.set(log, [fact(1, { type: 'turn.ended', reason, evidence, final: null })]);
    await assert.rejects(f.runtime.collect());
    assert.equal(f.state.acks.size, 0);
  });
}

for (const [name, change] of [
  ['Codex evidence', { evidence: 'task_complete' }],
  ['missing final', { final: undefined }],
  ['wrong reply block', { final: ['file', 'claude', 'session-1', 'reply', null, '42', 1] }],
] as const) {
  test('Claude rejects status settlement with ' + name + ' before acknowledgement', async (t) => {
    const f = await setup(t);
    await f.runtime.start({ ...f.spec, kind: 'claude' }, 'create');
    const common = { session_id: 'session-1', source: 'claude', turn_id: 'first' };
    f.state.pages.set(log, [
      {
        seq: 1,
        source_id: ['file', 'claude', 'session-1', 'reply', null, '42', 0],
        event: { ...common, type: 'reply', phase: 'progress', id: '42', apiBlockIndex: 0, text: 'progress' },
      },
      {
        seq: 2,
        source_id: ['file', 'claude', 'session-1', 'turn.ended', 'first', null, null],
        event: { ...common, type: 'turn.ended', reason: 'completed', evidence: 'status_idle', final: null, ...change },
      },
    ]);
    await assert.rejects(f.runtime.collect());
    assert.equal(f.state.acks.size, 0);
    assert.ok(!f.runtime.store.read().some((e) => e.type === 'reply' || e.type === 'turn.ended'));
  });
}
test('caller rejects reused, ambiguous, unconfirmed and unavailable panes without disclosing the environment', async (t) => {
  const f = await setup(t);
  const a = agent(1);
  f.state.agents.push(a);
  const env = { HERDR_PANE_ID: a.pane_id, OTHER: 'sensitive' };
  const ref = await select(f.runtime, a.pane_id);
  assert.deepEqual(await f.runtime.caller(env), { agent: ref });
  await assert.rejects(f.runtime.caller({ ...env, HERDR_SESSION: 'other' }), /session/);
  f.state.agents.push({ ...a });
  await assert.rejects(f.runtime.caller(env), /冲突/);
  f.state.agents.pop();
  a.remote_answers = true;
  await assert.rejects(f.runtime.caller(env), /认领冲突/);
  a.remote_answers = false;
  a.terminal_id = 'successor';
  await assert.rejects(f.runtime.attach(ref, 'stale'), /unavailable/);
  const next = await select(f.runtime, a.pane_id);
  f.state.after = (m) => (m === 'pane.set_remote_answers' ? null : undefined);
  await assert.rejects(f.runtime.attach(next, 'takeover'));
  await assert.rejects(f.runtime.caller(env), /接管/);
  f.state.after = () => undefined;
  const { process } = await f.runtime.attach(next, 'takeover');
  assert.deepEqual(await f.runtime.caller(env), { process });
  a.terminal_id = 'again';
  a.remote_answers = false;
  await assert.rejects(f.runtime.caller({}, a.pane_id), /更换/);
  f.state.before = (m) => (m === 'session.snapshot' ? { error: { code: 'unavailable' } } : undefined);
  await assert.rejects(f.runtime.caller(env));
  assert.ok(!JSON.stringify(f.logs).includes('sensitive'));
});

for (const kind of ['codex', 'agy', 'claude'] as const) {
  test(kind + ' commits a fresh registration before the first prompt and binds once', async (t) => {
    const f = await setup(t);
    const delayed = kind !== 'claude';
    f.state.after = (m) => {
      if (delayed && m === 'agent.start_in_new_workspace') f.state.agents[0].agent_session.value = '';
    };
    const { process: p } = await f.runtime.start({ ...f.spec, kind }, 'new');
    const first = f.api.requests.find((r) => r.method === 'agent.events.open');
    assert.ok(first && !('session_id' in first.params));
    if (delayed) await f.restart();
    const db = f.runtime.store.db;
    let committed = false;
    f.state.before = (m) => {
      if (m === 'agent.prompt') {
        const row = db.prepare("select record from processes where operation='new'").get();
        const stored = JSON.parse(String(row?.record));
        committed =
          !db.isTransaction &&
          stored.state === 'live' &&
          stored.log === log &&
          stored.binding.cli === kind &&
          db.prepare("select count(*) n from events where json_extract(body,'$.type')='started'").get()?.n === 1;
      }
    };
    assert.deepEqual(await f.runtime.deliver(p, input), { delivered: true });
    assert.ok(committed);
    if (delayed)
      assert.equal(
        f.runtime.store.read().some((e) => e.type === 'resume'),
        false,
      );
    f.state.agents[0].agent_session.value = 'session-1';
    Object.assign(f.state.info.journal, {
      streams: [{ log_id: log, cli: kind, session_id: 'session-1', paused: null }],
    });
    await f.runtime.collect();
    await f.restart();
    assert.deepEqual(
      f.runtime.store
        .read()
        .filter((e) => e.type === 'resume')
        .map((e) => e.resume),
      ['session-1'],
    );
    assert.deepEqual(await f.runtime.caller({}, 'w1:p1'), { process: p });
  });
}
test('takeover requires a native session before claiming', async (t) => {
  const f = await setup(t);
  const a = agent(1);
  a.agent_session.value = '';
  f.state.agents.push(a);
  await assert.rejects(f.runtime.attach(await select(f.runtime, a.pane_id), 'op'), /session_required/);
  assert.equal(f.runtime.store.get('operation', 'op'), undefined);
  assert.equal(
    f.api.requests.some((r) => r.method === 'agent.control'),
    false,
  );
});
test('only the unready kind is blocked before launch', async (t) => {
  const f = await setup(t);
  f.state.info.ready = f.state.info.integrations.codex.ready = false;
  await assert.rejects(f.runtime.start(f.spec, 'one'), /codex.*ready/);
  assert.equal(f.state.agents.length, 0);
  assert.deepEqual(f.runtime.unavailable, { codex: 'ready' });
  await f.runtime.start({ ...f.spec, kind: 'claude' }, 'two');
  f.state.info.integrations.claude.ready = false;
  f.state.pages.set(log, [fact(1, { type: 'exited', drain_complete: true })]);
  await f.runtime.collect();
  assert.equal(f.state.acks.get(log), 1);
});
for (const where of ['open', 'info', 'page']) {
  test('history_conflict at ' + where + ' persists without input', async (t) => {
    const f = await setup(t);
    if (where === 'open')
      f.state.before = (m) => (m === 'agent.events.open' ? { error: { code: 'history_conflict' } } : undefined);
    else await f.runtime.start(f.spec, 'op');
    if (where === 'info')
      Object.assign(f.state.info.journal, { streams: [{ log_id: log, paused: 'history_conflict' }] });
    if (where === 'page')
      f.state.after = (m, r) => {
        if (m === 'agent.events') r.result.stream.paused = 'history_conflict';
      };
    const proc = () => f.runtime.store.get('operation', 'op')!;
    await assert.rejects(
      where === 'open' ? f.runtime.start(f.spec, 'op') : f.runtime.deliver(proc().process, input),
      /history_conflict/,
    );
    assert.equal(proc().paused, 'history_conflict');
    assert.ok(f.logs.some((l) => l.includes('history_conflict')));
    f.state.after = f.state.before = () => undefined;
    await f.restart();
    await assert.rejects(f.runtime.start(f.spec, 'op'), /history_conflict/);
    assert.deepEqual(f.state.inputs, []);
  });
}
test('timestamps are nullable and never change source identity or sequence', async (t) => {
  const f = await setup(t);
  await f.runtime.start(f.spec, 'op');
  const a = reply(1);
  const b = reply(2);
  Object.assign(b.event, { source_at_ms: 1, observed_at_ms: 2, committed_at_ms: 3 });
  const c = reply(3, 'next');
  Object.assign(c.event, { source_at_ms: 9, observed_at_ms: 0, committed_at_ms: 4 });
  f.state.pages.set(log, [a, b, c]);
  await f.runtime.collect();
  assert.deepEqual(
    f.runtime.store
      .read()
      .filter((e) => e.type === 'reply')
      .map((e) => [e.sourceAt, e.observedAt, e.committedAt]),
    [
      [null, null, null],
      [9, 0, 4],
    ],
  );
});
test('long waits renew empty cursors independently and drain exit without a reader', async (t) => {
  const f = await setup(t, true);
  const p = await f.runtime.start(f.spec, 'a');
  await f.runtime.start(f.spec, 'b');
  const waits = () => f.api.requests.filter((r) => r.params.wait_ms === 25000 && r.params.log_id === log);
  for (let i = 0; i < 100 && f.state.waits.size < 2; i++) await delay(5);
  assert.equal(f.state.waits.size, 2);
  f.state.waits.get(log)!();
  for (let i = 0; i < 100 && waits().length < 2; i++) await delay(5);
  assert.deepEqual(
    waits().map((r) => r.params.after_seq),
    [0, 0],
  );
  await f.runtime.deliver(p.process, input);
  f.state.pages.set(log, [reply(1), fact(2, { type: 'exited', drain_complete: true })]);
  for (let i = 0; i < 100 && !f.state.acks.size; i++) await delay(10);
  assert.equal(f.state.acks.get(log), 2);
  await f.restart();
  assert.deepEqual(
    f.runtime.store
      .read()
      .filter((e) => e.process === p.process)
      .map((e) => e.type),
    ['started', 'resume', 'turn.started', 'reply', 'exited'],
  );
});
for (const operation of ['agent.prompt', 'agent.send_keys', 'agent.answer', 'pane.close', 'pane.set_remote_answers']) {
  test('instance mismatch never retries ' + operation + ' unconditionally', async (t) => {
    const f = await setup(t);
    const { process: p } = await f.runtime.start(f.spec, 'op');
    if (operation === 'agent.answer') {
      f.state.requests.push({ kind: 'permission', id: 4, tool_name: 'Run', input_preview: '', decisions: ['allow'] });
      f.state.pages.set(log, [hook(1, 'request_open')]);
      await f.runtime.collect();
    }
    f.state.before = (m, r) => {
      if (m === 'agent.control' && r.operation === operation) f.state.agents[0].terminal_id = 'other';
    };
    if (operation === 'agent.prompt')
      assert.deepEqual(await f.runtime.deliver(p, input), { delivered: false, reason: 'gone' });
    if (operation === 'agent.answer')
      await assert.rejects(f.runtime.answer(p, '4', { decision: 'allow' }), { code: 'process_not_found' });
    if (operation === 'agent.send_keys') await assert.rejects(f.runtime.interrupt(p), { code: 'process_not_found' });
    if (operation === 'pane.close') await f.runtime.close(p);
    if (operation === 'pane.set_remote_answers') await f.runtime.detach(p);
    assert.equal(
      (await f.runtime.processes()).some((x) => x.attached && x.process === p),
      false,
    );
    assert.equal(f.runtime.store.read().at(-1)?.type, 'exited');
    assert.equal(
      f.api.requests.some((r) =>
        ['agent.prompt', 'agent.send_keys', 'agent.answer', 'pane.close', 'pane.set_remote_answers'].includes(r.method),
      ),
      false,
    );
    assert.deepEqual(f.state.inputs, []);
    assert.deepEqual(f.state.closed, []);
    assert.equal(f.state.agents[0].remote_answers, true);
  });
}

test('an incomplete local registration cannot be rebuilt by the first prompt', async (t) => {
  const f = await setup(t);
  const { process: p } = await f.runtime.start(f.spec, 'new');
  f.runtime.store.db.exec("update processes set record=json_remove(record,'$.log','$.binding')");
  await assert.rejects(f.runtime.deliver(p, input), /registration missing/);
  assert.equal(f.state.inputs.length, 0);
});
test('a resumed process opens with the requested session even before detection', async (t) => {
  const f = await setup(t);
  const resume = '00000000-0000-4000-8000-000000000001';
  const dir = path.join(f.spec.cwd, '.codex', 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'rollout-' + resume + '.jsonl'),
    JSON.stringify({ payload: { cwd: f.spec.cwd } }) + '\n',
  );
  f.state.after = (m) => {
    if (m === 'agent.start_in_new_workspace') f.state.agents[0].agent_session.value = '';
  };
  f.state.before = (m) => (m === 'agent.events.open' ? null : undefined);
  await assert.rejects(f.runtime.start({ ...f.spec, resume }, 'resume'));
  f.state.before = () => undefined;
  await f.restart();
  await f.runtime.start({ ...f.spec, resume }, 'resume');
  assert.equal(f.api.requests.find((r) => r.method === 'agent.events.open')?.params.session_id, resume);
  assert.equal(f.runtime.store.get('operation', 'resume')?.session, resume);
  assert.equal(f.state.agents.length, 1);
});
test('a successful fresh open followed by a failed local commit cannot deliver', async (t) => {
  const f = await setup(t);
  const db = f.runtime.store.db;
  db.exec(
    "create trigger reject_registration before insert on events when json_extract(new.body,'$.type')='started' begin select raise(abort,'full'); end",
  );
  await assert.rejects(f.runtime.start(f.spec, 'op'));
  const p = f.runtime.store.get('operation', 'op')!;
  assert.equal(p.state, 'claimed');
  await assert.rejects(f.runtime.deliver(p.process, input));
  assert.equal(f.state.inputs.length, 0);
  db.exec('drop trigger reject_registration');
  await f.restart();
  assert.deepEqual(await f.runtime.deliver(p.process, input), { delivered: true });
  assert.equal(f.state.agents.length, 1);
});
test('delayed binding survives retirement with only the journal available', async (t) => {
  const f = await setup(t);
  f.state.after = (m) => {
    if (m === 'agent.start_in_new_workspace') f.state.agents[0].agent_session.value = '';
  };
  await f.runtime.start(f.spec, 'new');
  f.state.agents = [];
  f.state.pages.set(log, [reply(1), fact(2, { type: 'exited', drain_complete: true, committed_at_ms: 99 })]);
  await f.restart();
  assert.deepEqual(
    f.runtime.store.read().map((e) => e.type),
    ['started', 'resume', 'turn.started', 'reply', 'exited'],
  );
  assert.equal(f.runtime.store.read().at(-1)?.committedAt, 99);
  assert.equal(f.state.acks.get(log), 2);
});
test('a replacement during initial claim is never enabled or closed', async (t) => {
  const f = await setup(t);
  f.state.before = (m) => {
    if (m === 'agent.control') f.state.agents[0].terminal_id = 'other';
  };
  await assert.rejects(f.runtime.start(f.spec, 'op'), { code: 'start_failed' });
  assert.equal(f.state.agents[0].remote_answers, false);
  assert.equal(f.api.requests.filter((r) => r.method === 'agent.control').length, 1);
  assert.deepEqual(f.state.closed, []);
});
test('an empty long wait does not reopen a verified instance', async (t) => {
  const f = await setup(t, true);
  await f.runtime.start(f.spec, 'new');
  for (let i = 0; i < 100 && !f.state.waits.size; i++) await delay(5);
  f.state.waits.get(log)!();
  for (let i = 0; i < 100 && !f.state.waits.size; i++) await delay(5);
  assert.equal(f.api.requests.filter((r) => r.method === 'agent.events.open').length, 1);
  await f.runtime.stop();
  for (let i = 0; i < 100 && f.state.waits.size; i++) await delay(5);
  assert.equal(f.state.waits.size, 0);
});

test('a foreground drain invalidates an older long wait page', async (t) => {
  const f = await setup(t, true);
  await f.runtime.start(f.spec, 'op');
  for (let i = 0; i < 100 && !f.state.waits.size; i++) await delay(5);
  assert.equal(f.state.waits.size, 1);
  // Make the next commit visible to the immediate read before waking its older waiter.
  Map.prototype.set.call(f.state.pages, log, [reply(1)]);
  await f.runtime.collect();
  f.state.waits.get(log)!();
  for (let i = 0; i < 100 && !f.state.waits.size; i++) await delay(5);
  assert.equal(f.state.waits.size, 1);
  assert.equal(f.runtime.store.get('operation', 'op')?.paused, undefined);
  assert.equal(f.api.requests.at(-1)?.params.after_seq, 1);
  assert.equal(f.runtime.store.read().filter((e) => e.type === 'reply').length, 1);
});
test('stream session changes pause before delivery', async (t) => {
  const f = await setup(t);
  const p = await f.runtime.start(f.spec, 'op');
  Object.assign(f.state.info.journal, { streams: [{ log_id: log, session_id: 'another' }] });
  await assert.rejects(f.runtime.deliver(p.process, input), /binding_changed/);
  assert.equal(f.state.inputs.length, 0);
});
test('a long wait history conflict stops that reader and persists the reason', async (t) => {
  const f = await setup(t, true);
  const p = await f.runtime.start(f.spec, 'op');
  for (let i = 0; i < 100 && !f.state.waits.size; i++) await delay(5);
  f.state.before = (m) => (m === 'agent.events' ? { error: { code: 'history_conflict' } } : undefined);
  f.state.waits.get(log)!();
  for (let i = 0; i < 100 && !f.runtime.store.get('operation', 'op')?.paused; i++) await delay(5);
  assert.equal(f.runtime.store.get('operation', 'op')?.paused, 'history_conflict');
  assert.equal(f.state.waits.size, 0);
  await assert.rejects(f.runtime.deliver(p.process, input), /history_conflict/);
  assert.deepEqual(f.state.inputs, []);
});
test('an exit page with a request can drain after the pane has disappeared', async (t) => {
  const f = await setup(t);
  await f.runtime.start(f.spec, 'op');
  f.state.agents = [];
  f.state.before = (m) => (m === 'agent.requests' ? { error: { code: 'agent_not_found' } } : undefined);
  f.state.pages.set(log, [hook(1, 'request_open'), fact(2, { type: 'exited', drain_complete: true })]);
  await f.restart();
  assert.equal(f.state.acks.get(log), 2);
  assert.equal(f.runtime.store.read().at(-1)?.type, 'exited');
});
test('a pending takeover cannot be recovered without its persisted session', async (t) => {
  const f = await setup(t);
  f.state.agents.push(agent(1));
  f.state.before = (m) => (m === 'pane.set_remote_answers' ? null : undefined);
  const pending = await select(f.runtime, 'w1:p1');
  await assert.rejects(f.runtime.attach(pending, 'pending'));
  f.state.before = () => undefined;
  f.runtime.store.db.exec("update processes set record=json_remove(record,'$.session')");
  await assert.rejects(f.runtime.attach(pending, 'pending'), /session_required/);
  assert.equal(f.state.agents[0].remote_answers, false);
});

test('local status publishes readiness changes without polling the journal or waiting for a managed pane', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const changes: (string | undefined)[] = [];
  const f = await setup(t, true, (e) => changes.push(e));
  const check = async (n: number) => {
    t.mock.timers.tick(2000);
    for (let i = 0; i < 100 && changes.length < n; i++) await delay(5);
    assert.equal(changes.length, n);
  };
  f.state.info.ready = f.state.info.integrations.codex.ready = false;
  await check(1);
  assert.deepEqual(f.runtime.unavailable, { codex: 'ready' });
  f.state.info.ready = f.state.info.integrations.codex.ready = true;
  await check(2);
  assert.deepEqual(f.runtime.unavailable, {});
  f.state.before = (m) => (m === 'agent.events.info' ? null : undefined);
  await check(3);
  assert.equal(changes[2], 'agent.events.info');
  f.state.before = () => undefined;
  await check(4);
  assert.equal(changes[3], undefined);
  assert.equal(
    f.api.requests.some((r) => r.method === 'agent.events'),
    false,
  );
});

test('link 23 sends managed operations through instance-conditional control and streams committed replies', async (t) => {
  const f = await setup(t);
  const controller = new AbortController();
  const methods = runtimeMethods(herdr({}, f.options), () => f.runtime, new AbortController().signal);
  const remote = machineRuntime(async (_m, method, params) =>
    (methods[method as keyof typeof methods] as Function)(params),
  ).of({ id: 'm', name: 'm', enabled: true });
  const { process: p } = await remote.start(f.spec, 'one');
  const start = f.api.requests.find((r) => r.method === 'agent.start_in_new_workspace').params;
  assert.equal(start.hidden, true);
  assert.equal(start.label, 'norn · example');
  assert.equal(start.cwd, f.spec.cwd);
  assert.equal(f.api.requests.find((r) => r.method === 'agent.events.open').params.session_id, undefined);
  const cursor = f.runtime.head();
  await remote.deliver(p, input);
  f.state.requests.push({ kind: 'permission', id: 4, tool_name: 'Run', input_preview: '', decisions: ['allow'] });
  const page = reply(1);
  Object.assign(page.event, { source_at_ms: null, observed_at_ms: 0, committed_at_ms: 42 });
  f.state.pages.set(log, [page, hook(2, 'request_open')]);
  await f.runtime.collect();
  const stream = remote.events(cursor, { signal: controller.signal })[Symbol.asyncIterator]();
  assert.equal((await stream.next()).value.type, 'turn.started');
  const event = (await stream.next()).value;
  controller.abort();
  assert.equal(event.type, 'reply');
  assert.deepEqual([event.sourceAt, event.observedAt, event.committedAt], [null, 0, 42]);
  await remote.answer(p, '4', { decision: 'allow', message: 'ok' });
  await remote.interrupt(p);
  await remote.detach(p);
  const second = await remote.start(f.spec, 'two');
  await remote.close(second.process);
  const controls = f.api.requests.filter((r) => r.method === 'agent.control').map((r) => r.params);
  assert.deepEqual(
    controls.map((c) => [c.terminal_id, c.operation, c.params]),
    [
      ['term1', 'pane.set_remote_answers', { pane_id: 'w1:p1', enabled: true }],
      ['term1', 'agent.prompt', { target: 'w1:p1', text: input.text }],
      ['term1', 'agent.answer', { target: 'w1:p1', request_id: 4, decision: 'allow', message: 'ok' }],
      ['term1', 'agent.send_keys', { target: 'w1:p1', keys: ['esc'] }],
      ['term1', 'pane.set_remote_answers', { pane_id: 'w1:p1', enabled: false }],
      ['term2', 'pane.set_remote_answers', { pane_id: 'w2:p1', enabled: true }],
      ['term2', 'pane.close', { pane_id: 'w2:p1' }],
    ],
  );
  assert.equal(
    f.api.requests.some((r) => controls.some((c) => c.operation === r.method)),
    false,
  );
});
