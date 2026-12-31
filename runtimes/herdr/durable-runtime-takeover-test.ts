// Starting and attaching: claims, admission, takeover of a running agent, and what may be cleaned up.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { conversationUnreadable } from '../../machines/agent-runtime.ts';
import { askHerdr } from './relay.ts';
import { assess } from './admission.ts';
import { statusExit, statusFact, agent, reply, fact, progress } from './fake-herdr-events.ts';
import { DurableRuntime } from './durable-runtime.ts';
import {
  setup,
  select,
  input,
  log,
  hook,
  statusEnd,
  eventually,
  unreadable,
} from '../../testing/durable-runtime-fixtures.ts';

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
  assert.deepEqual(f.state.closed, []);
  assert.ok(!f.api.requests.some((r) => r.method === 'agent.start_in_new_workspace' || r.method === 'agent.control'));
  assert.equal(f.runtime.store.get('operation', 'x'), undefined);
});
test('a handoff preserves identity and a reused pane never inherits a claim', async (t) => {
  const f = await setup(t);
  const p = await f.runtime.start(f.spec, 'op');
  f.state.info.server_instance = 'b';
  await f.restart();
  assert.deepEqual(await f.runtime.caller({}, 'w1:p1'), { process: p.process });
  f.state.agents[0].terminal_id = 'other';
  f.state.info.server_instance = 'c';
  f.state.pages.set(log, [fact(1, { type: 'exited', drain_complete: true })]);
  await f.restart();
  await assert.rejects(f.runtime.caller({}, 'w1:p1'));
  await f.runtime.close(p.process);
  assert.deepEqual(f.state.closed, []);
  assert.equal((await f.rows()).at(-1).type, 'exited');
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
  await assert.rejects(f.runtime.attach(ref, 'stale'), /已更换/);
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
  // The list shows the agent without a conversation, so that nothing offers what attach refuses.
  const row = (await f.runtime.processes()).find((x) => x.displayRef === a.pane_id);
  assert.ok(row && !row.resume);
  await assert.rejects(f.runtime.attach(await select(f.runtime, a.pane_id), 'op'), {
    code: 'start_failed',
    message: 'session_required',
  });
  assert.equal(f.runtime.store.get('operation', 'op'), undefined);
  assert.equal(
    f.api.requests.some((r) => r.method === 'agent.control'),
    false,
  );
});
test('unverified and awaiting records do not block admission but class failures do', async (t) => {
  const f = await setup(t);
  f.state.info.ready = f.state.info.integrations.codex.ready = false;
  await f.runtime.start(f.spec, 'one');
  Object.assign(f.state.info.journal, { streams: [{ log_id: log, cli: 'codex', paused: 'awaiting_records' }] });
  await f.runtime.start(f.spec, 'two');
  Object.assign(f.state.info.integrations.codex, { failures: [{ reason: 'broken' }] });
  await assert.rejects(f.runtime.start(f.spec, 'three'), { code: 'kind_unavailable' });
  assert.equal(f.state.agents.length, 2);
  assert.equal(f.api.requests.filter((r) => r.method === 'agent.start_in_new_workspace').length, 2);
  assert.deepEqual(f.state.closed, []);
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
      where === 'open'
        ? f.runtime.start(f.spec, 'op')
        : where === 'info'
          ? f.runtime.collect()
          : f.runtime.deliver(proc().process, input),
      /history_conflict/,
    );
    if (where === 'open') {
      await assert.rejects(f.runtime.start(f.spec, 'op'), { code: 'start_failed' });
      assert.deepEqual(f.state.closed, ['term1']);
      return;
    }
    assert.equal(proc().paused, 'history_conflict');
    assert.ok(f.logs.some((l) => l.includes('history_conflict')));
    f.state.after = f.state.before = () => undefined;
    await f.restart();
    await assert.rejects(f.runtime.start(f.spec, 'op'), /history_conflict/);
    assert.deepEqual(f.state.inputs, []);
  });
}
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
      if (m === 'agent.control' && r.operation === operation) {
        f.state.agents[0].terminal_id = 'other';
        const old = f.state.pages.get(log) ?? [];
        f.state.pages.set(log, [
          ...old,
          reply(old.length + 1),
          fact(old.length + 2, { type: 'exited', drain_complete: true }),
        ]);
      }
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
    if (operation === 'agent.prompt') assert.ok(!f.runtime.store.read().at(-1)?.deliveries?.includes(input.id));
    assert.equal(f.runtime.store.read().at(-1)?.type, 'exited');
    assert.ok(f.runtime.store.read().some((e) => e.type === 'reply'));
    assert.equal(f.state.acks.get(log), f.state.pages.get(log)?.length);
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
test('a lost open response cannot authorize the first prompt', async (t) => {
  const f = await setup(t);
  f.state.after = (m) => (m === 'agent.events.open' ? null : undefined);
  await assert.rejects(f.runtime.start(f.spec, 'new'));
  const p = f.runtime.store.get('operation', 'new')!;
  assert.equal(p.state, 'claimed');
  assert.deepEqual(await f.runtime.deliver(p.process, input), { delivered: false, reason: 'gone' });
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
test('takeover recovery keeps its original session and refuses a replacement', async (t) => {
  const f = await setup(t);
  f.state.agents.push(agent(1));
  f.state.before = (m) => (m === 'pane.set_remote_answers' ? null : undefined);
  const pending = await select(f.runtime, 'w1:p1');
  await assert.rejects(f.runtime.attach(pending, 'pending'));
  f.state.before = () => undefined;
  f.state.agents[0].agent_session.value = 'other';
  await assert.rejects(f.runtime.attach(pending, 'pending'));
  assert.equal(f.state.agents[0].remote_answers, false);
});
test('offline reopen checks ownership and allows explicit migration', async (t) => {
  const f = await setup(t);
  await f.runtime.start(f.spec, 'op');
  await f.runtime.stop();
  for (const key of ['address', 'machine'])
    await assert.rejects(DurableRuntime.open({ ...f.options, [key]: 'next' }), /identity/);
  f.state.pages.set(log, [reply(1)]);
  const offline = await DurableRuntime.open({ ...f.options, address: undefined, machine: undefined });
  try {
    assert.equal(f.state.acks.get(log), 1);
    assert.throws(
      () => offline.store.rebind({ address: 'wrong', machine: 'm' }, { address: 'wrong', machine: 'm' }),
      /mismatch/,
    );
    offline.store.rebind(
      { address: f.options.address, machine: 'm' },
      { address: 'https://next.example', machine: 'next' },
    );
  } finally {
    await offline.stop();
  }
  await assert.rejects(f.restart(), /identity/);
  const r = await DurableRuntime.open({ ...f.options, address: 'https://next.example', machine: 'next' });
  assert.equal(r.store.file, f.file);
  await r.stop();
});
for (const code of [
  'retry_storage',
  'checkpoint_changed',
  'journal_busy',
  'journal_checking',
  'writer_busy',
  'journal_failed',
  'writer_lock_stalled',
  'server_unavailable',
  'writer_conflict',
  'new_code',
]) {
  test('retryable ' + code + ' on read and reopen never pauses', async (t) => {
    const f = await setup(t);
    const p = await f.runtime.start(f.spec, 'one');
    for (const method of ['agent.events', 'agent.events.open']) {
      f.state.before = (m) =>
        m === method
          ? {
              error: {
                code,
                message:
                  code === 'new_code'
                    ? 'retry'
                    : code === 'journal_failed' || code === 'writer_lock_stalled'
                      ? 'unavailable'
                      : undefined,
              },
            }
          : undefined;
      await assert.rejects(f.runtime.deliver(p.process, input), { code: 'runtime_unreachable' });
      assert.equal(f.runtime.store.get('operation', 'one')?.paused, undefined);
    }
    f.state.before = () => undefined;
    assert.deepEqual(await f.runtime.deliver(p.process, input), { delivered: true });
  });
}
test('recovery isolates lost launch and vanished claim from a healthy stream', async (t) => {
  const f = await setup(t);
  await f.runtime.start(f.spec, 'healthy');
  f.state.before = (m) => (m === 'agent.start_in_new_workspace' ? null : undefined);
  await assert.rejects(f.runtime.start(f.spec, 'lost'));
  f.state.before = (m) => (m === 'agent.events.open' ? null : undefined);
  await assert.rejects(f.runtime.start(f.spec, 'vanished'));
  f.state.agents.pop();
  f.state.before = () => undefined;
  f.state.pages.set(log, [reply(1)]);
  await f.restart();
  await assert.rejects(f.runtime.start(f.spec, 'lost'), { code: 'runtime_unreachable' });
  assert.equal(f.runtime.store.get('operation', 'vanished')?.state, 'failed');
  assert.ok(!f.runtime.store.read().some((e) => e.type === 'exited'));
  await assert.rejects(f.runtime.start(f.spec, 'vanished'), {
    code: 'start_failed',
    message: 'gone_before_registration',
  });
  assert.equal(f.state.acks.get(log), 1);
  assert.equal(f.state.agents.length, 1);
});
test('moved terminal uses its current pane with the original terminal guard', async (t) => {
  const f = await setup(t);
  const p = await f.runtime.start(f.spec, 'op');
  f.state.agents[0].pane_id = 'new';
  assert.deepEqual(await f.runtime.deliver(p.process, input), { delivered: true });
  assert.deepEqual(await f.runtime.caller({}, 'new'), p);
  await f.runtime.close(p.process);
  assert.deepEqual(f.state.closed, ['term1']);
});
test('startup history conflict on a takeover page immediately releases the claim', async (t) => {
  const f = await setup(t);
  const a = agent(1);
  f.state.agents.push(a);
  f.state.after = (m, r) => {
    if (m === 'agent.events') r.result.stream.paused = 'history_conflict';
  };
  await assert.rejects(f.runtime.attach(await select(f.runtime, a.pane_id), 'op'), {
    code: 'start_failed',
    message: 'history_conflict',
  });
  assert.equal(a.remote_answers, false);
  assert.deepEqual(f.state.closed, []);
  assert.equal(f.runtime.store.read().length, 0);
});
test('a failed pending takeover can be cancelled before runtime recovery', async (t) => {
  const f = await setup(t);
  const a = agent(1);
  f.state.agents.push(a);
  f.state.before = (m) =>
    m === 'agent.events.open' ? { error: { code: 'retry_storage', message: 'retry' } } : undefined;
  await assert.rejects(f.runtime.attach(await select(f.runtime, a.pane_id), 'op'));
  await f.restart();
  assert.equal(a.remote_answers, true);
  await f.runtime.cancel('op');
  assert.equal(a.remote_answers, false);
});
test('a first open rejects an unverified settlement declaration and cleans up', async (t) => {
  const f = await setup(t);
  f.state.initialized = false;
  Object.assign(f.state.info.integrations.agy, progress);
  await assert.rejects(f.runtime.start({ ...f.spec, kind: 'agy' }, 'op'), {
    code: 'kind_unsupported',
    message: /complete/,
  });
  await assert.rejects(f.runtime.start({ ...f.spec, kind: 'agy' }, 'op'), {
    code: 'kind_unsupported',
    message: /complete/,
  });
  assert.deepEqual(f.state.closed, ['term1']);
});
test('a paused process can close even when the terminal changes during cleanup', async (t) => {
  const f = await setup(t);
  const p = await f.runtime.start(f.spec, 'op');
  f.state.before = (m) => (m === 'agent.events' ? { error: { code: 'cursor_expired' } } : undefined);
  await assert.rejects(f.runtime.collect());
  f.state.before = (m) => {
    if (m === 'agent.control') f.state.agents[0].terminal_id = 'replacement';
  };
  await f.runtime.close(p.process);
  assert.deepEqual(f.state.closed, []);
  assert.equal(f.runtime.store.get('operation', 'op')?.state, 'exited');
});
test('startup history conflict remains definitive if cleanup loses its answer', async (t) => {
  const f = await setup(t);
  f.state.before = (m) => (m === 'agent.events.open' ? { error: { code: 'history_conflict' } } : undefined);
  f.state.after = (m) => (m === 'pane.close' ? null : undefined);
  await assert.rejects(f.runtime.start(f.spec, 'op'), { code: 'start_failed', message: 'history_conflict' });
  await f.restart();
  assert.equal(f.runtime.store.get('operation', 'op')?.state, 'failed');
  assert.deepEqual(f.state.closed, ['term1']);
});
test('caller checks a live pane outside the launch queue and distinguishes ordinary shells', async (t) => {
  const f = await setup(t, false, undefined, 'work');
  const a = agent(1);
  f.state.agents.push(a);
  assert.match(((await f.runtime.caller({})) as { reason: string }).reason, /HERDR_PANE_ID/);

  assert.deepEqual(await f.runtime.caller({ HERDR_SESSION: 'work', HERDR_PANE_ID: a.pane_id }), {
    agent: await select(f.runtime, a.pane_id),
  });
  f.state.after = (m, r) => {
    if (m === 'session.snapshot') r.result.snapshot.panes.push({ pane_id: 'shell', terminal_id: 'term-shell' });
  };
  assert.ok('reason' in (await f.runtime.caller({ HERDR_SESSION: 'work', HERDR_PANE_ID: 'shell' }, undefined, true)));
  assert.ok('reason' in (await f.runtime.caller({ HERDR_SESSION: 'other', HERDR_PANE_ID: 'shell' }, undefined, true)));
  await assert.rejects(f.runtime.caller({}, 'gone', true), /失效/);
  await assert.rejects(f.runtime.caller({}, 'shell'), /失效/);

  await assert.rejects(f.runtime.caller({ HERDR_SESSION: 'work', HERDR_PANE_ID: 'missing' }, undefined, true), {
    code: 'invalid_params',
  });
  await assert.rejects(f.runtime.caller({ HERDR_SESSION: 'other', HERDR_PANE_ID: a.pane_id }), {
    code: 'invalid_params',
    message: 'Herdr session 不匹配',
  });
  const pending = f.runtime.start(f.spec, 'slow');
  const order: string[] = [];
  const launched = pending.then(() => order.push('launch'));
  await f.runtime.caller({}, a.pane_id);
  order.push('caller');
  await launched;
  assert.deepEqual(order, ['caller', 'launch']);
  const row = f.runtime.store.get('operation', 'slow')!;
  const env = { HERDR_SESSION: 'work', HERDR_PANE_ID: row.ref };
  assert.ok('process' in (await f.runtime.caller(env, undefined, true)));
  row.state = 'claiming';
  f.runtime.store.tx(() => f.runtime.store.save(row));
  await assert.rejects(f.runtime.caller(env, undefined, true), { code: 'invalid_params' });
  f.state.after = (m, r) => {
    if (m === 'session.snapshot') {
      r.result.snapshot.agents = [];
      r.result.snapshot.panes = [{ pane_id: row.ref }];
    }
  };
  await assert.rejects(f.runtime.caller(env, undefined, true), { code: 'invalid_params' });
});
for (const kind of ['claude', 'agy'] as const) {
  test(kind + ' pending exit terminates primary and queued deliveries once after verified replies', async (t) => {
    const f = await setup(t);
    const p = await f.runtime.start({ ...f.spec, kind }, 'op');
    await f.runtime.deliver(p.process, input);
    const first = statusFact(kind, 1, 'native', {
      type: 'reply',
      id: 'msg',
      phase: 'progress',
      text: 'last',
      inputs: ['native'],
    });
    f.state.pages.set(log, [first]);
    await f.runtime.deliver(p.process, { id: 'two', text: 'more' });
    f.state.pages.set(log, [first, statusExit(kind, 2, { turn_id: 'native', inputs: ['native', 'joined'] })]);
    f.state.before = (m) => (m === 'agent.ack' ? null : undefined);
    await assert.rejects(f.runtime.collect());
    f.state.before = () => undefined;
    await f.restart();
    assert.equal(f.state.acks.get(log), 2);
    f.state.info.server_instance = 'new';
    await f.runtime.collect();
    assert.deepEqual(await f.runtime.deliver(p.process, { id: 'two', text: 'more' }), { delivered: true });
    assert.equal(f.state.inputs.length, 2);
    assert.deepEqual(
      f.runtime.store
        .read()
        .filter((e) => e.type === 'reply' || e.type === 'turn.ended' || e.type === 'exited')
        .map((e) => [e.type, e.turnId, e.deliveries]),
      [
        ['reply', 'native', ['one']],
        ['exited', 'native', ['one', 'two']],
      ],
    );
  });
  test(kind + ' settled deliveries never terminate again on exit', async (t) => {
    const f = await setup(t);
    const p = await f.runtime.start({ ...f.spec, kind }, 'op');
    await f.runtime.deliver(p.process, input);
    f.state.pages.set(log, [statusEnd(kind, 1, 'old', 'unconfirmed', 'next_input'), statusExit(kind, 2)]);
    await f.runtime.collect();
    assert.deepEqual(
      f.runtime.store
        .read()
        .filter((e) => e.type === 'turn.ended' || e.type === 'exited')
        .map((e) => [e.type, e.turnId, e.deliveries]),
      [
        ['turn.ended', 'old', ['one']],
        ['exited', undefined, undefined],
      ],
    );
  });
}
test('takeover preserves all replies after the picker boundary despite a changing title and sequence', async (t) => {
  const f = await setup(t);
  const a = { ...agent(1), title: 'ttl 5', reply_seq: 1 };
  f.state.agents.push(a);
  const ref = await select(f.runtime, a.pane_id);
  a.title = 'ttl 4';
  a.reply_seq = 2;
  f.state.after = (m) => {
    if (m === 'pane.set_remote_answers') a.reply_seq = 3;
  };
  f.state.before = (m, p) => {
    if (m === 'agent.replies')
      return {
        result: {
          type: 'agent_replies',
          agent: a,
          replies: [1, 2, 3]
            .filter((seq) => seq > p.after_seq && seq <= a.reply_seq)
            .map((seq) => ({ seq, text: 'reply ' + seq, truncated: false })),
        },
      };
  };
  const proc = await f.runtime.attach(ref, 'adopt');
  assert.equal(f.api.requests.find((r) => r.method === 'agent.replies')?.params.target, a.pane_id);
  assert.equal(proc.repliesIncomplete, undefined);
  assert.deepEqual(await f.runtime.attach(ref, 'adopt'), proc);
  assert.deepEqual(
    f.runtime.store
      .read()
      .filter((e) => e.type === 'reply')
      .map((e) => e.text),
    ['reply 2', 'reply 3'],
  );
});
test('takeover refuses an instance replaced after preview, including after claim', async (t) => {
  const f = await setup(t),
    a = agent(1);
  f.state.agents.push(a);
  const ref = await select(f.runtime, a.pane_id);
  const original = a.terminal_id;
  a.terminal_id = 'replacement';
  await assert.rejects(f.runtime.attach(ref, 'before'));
  assert.equal(f.api.requests.filter((r) => r.method === 'agent.control').length, 0);
  a.terminal_id = original;
  f.state.after = (m) => {
    if (m === 'agent.events.open') a.terminal_id = 'successor';
  };
  await assert.rejects(f.runtime.attach(ref, 'op'), /已更换/);
  assert.equal(f.api.requests.filter((r) => r.method === 'agent.control').length, 1);
});
test('launch maps StartSpec by kind and invalid answers never reach control', async (t) => {
  const f = await setup(t);
  const { process } = await f.runtime.start(
    { ...f.spec, group: 'team', permissionMode: 'dontAsk', model: 'gpt-5' },
    'one',
  );
  t.mock.method(os, 'homedir', () => f.spec.cwd);
  await f.runtime.start(
    { ...f.spec, kind: 'claude', permissionMode: 'dontAsk', allowedCommands: ['helper'], instructions: 'review this' },
    'two',
  );
  const [first, second] = f.api.requests
    .filter((r) => r.method === 'agent.start_in_new_workspace')
    .map((r) => r.params);
  assert.equal(first.label, 'team · example');
  assert.ok(first.args.includes('gpt-5'));
  assert.ok(!first.args.includes('dontAsk'));
  assert.ok(second.args.includes('dontAsk'));
  const value = (key: string) => {
    assert.ok(second.args.includes(key));
    return second.args[second.args.indexOf(key) + 1];
  };
  assert.deepEqual(JSON.parse(fs.readFileSync(value('--settings'), 'utf8')).permissions.allow, ['Bash(helper *)']);
  assert.equal(fs.readFileSync(value('--append-system-prompt-file'), 'utf8'), 'review this\n');
  f.state.requests.push({ kind: 'permission', id: 4, tool_name: 'Run', input_preview: '', decisions: ['allow'] });
  f.state.pages.set(log, [hook(1, 'request_open')]);
  await f.runtime.collect();
  for (const answer of [{ decision: 'maybe' }, { answers: { x: 2 } }, { decision: 'allow', message: 4 }]) {
    await assert.rejects(f.runtime.answer(process, '4', answer as any), { code: 'invalid_params' });
  }
  assert.equal(
    f.api.requests.some((r) => r.params.operation === 'agent.answer'),
    false,
  );
});
for (const outcome of ['arrives', 'timeout', 'cancel'] as const)
  test('uncertain launch ' + outcome + ' reconciles by exact name without a second launch', async (t) => {
    const f = await setup(t);
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    f.state.before = (m) => (m === 'agent.start_in_new_workspace' ? null : undefined);
    await assert.rejects(f.runtime.start(f.spec, 'op'));
    f.state.before = () => undefined;
    const pending = f.runtime.store.get('operation', 'op')!;
    now += 89999;
    await f.restart();
    await assert.rejects(f.runtime.start(f.spec, 'op'), { code: 'runtime_unreachable' });
    assert.equal(f.runtime.store.get('operation', 'op')?.state, 'creating');
    if (outcome === 'cancel') await f.runtime.cancel('op');
    if (outcome === 'timeout') now++;
    if (outcome !== 'arrives') await assert.rejects(f.runtime.start(f.spec, 'op'), { code: 'start_failed' });
    await f.restart();
    f.state.agents.push(agent(1, pending.name + 'x'), agent(2, pending.name));
    await f.runtime.collect();
    if (outcome === 'arrives') {
      assert.deepEqual(await f.runtime.start(f.spec, 'op'), { process: pending.process });
      assert.equal(f.state.agents[1].remote_answers, true);
    } else {
      await assert.rejects(f.runtime.start(f.spec, 'op'), { code: 'start_failed' });
      assert.deepEqual(f.state.closed, ['term2']);
      assert.equal(f.state.agents[0].remote_answers, false);
    }
    assert.equal(f.api.requests.filter((r) => r.method === 'agent.start_in_new_workspace').length, 1);
  });
test('vanished registration fails consistently without unmatched events', async (t) => {
  const f = await setup(t);
  f.state.before = (m) => (m === 'agent.events.open' ? null : undefined);
  await assert.rejects(f.runtime.start(f.spec, 'op'));
  f.state.agents = [];
  f.state.before = () => undefined;
  for (let i = 0; i < 2; i++) {
    await assert.rejects(f.runtime.start(f.spec, 'op'), { code: 'start_failed', message: 'gone_before_registration' });
    await f.restart();
  }
  assert.deepEqual(f.runtime.store.read(), []);
});
test('handoff blocks repeated registration before claiming a recovered instance', async (t) => {
  const f = await setup(t);
  f.state.after = (m) => (m === 'agent.start_in_new_workspace' ? null : undefined);
  await assert.rejects(f.runtime.start(f.spec, 'op'));
  f.state.after = () => undefined;
  Object.assign(f.state.info.journal, { transfer: 'in_progress' });
  await f.restart();
  await assert.rejects(f.runtime.start(f.spec, 'op'), { code: 'runtime_unreachable' });
  assert.equal(f.state.agents[0].remote_answers, false);
  Object.assign(f.state.info.journal, { transfer: 'verified' });
  await f.runtime.start(f.spec, 'op');
  assert.equal(f.state.agents[0].remote_answers, true);
});
test('working takeover waits on the stream across restart without a phantom turn', async (t) => {
  const f = await setup(t, true);
  const a = agent(1);
  a.agent_status = 'working';
  f.state.agents.push(a);
  const p = await f.runtime.attach(await select(f.runtime, a.pane_id), 'op');
  assert.ok(!f.runtime.store.read().some((e) => e.type === 'turn.started'));
  await eventually(() => f.state.waits.has(log));
  const lastWait = () => f.api.requests.filter((r) => r.params.wait_ms).at(-1)!.params;
  assert.equal(lastWait().wait_while_paused, 'waiting_for_idle');
  a.agent_status = 'idle';
  await f.restart();
  assert.deepEqual(await f.runtime.deliver(p.process, input), {
    delivered: false,
    reason: 'busy',
  });
  assert.ok(!f.api.requests.some((r) => r.params.operation === 'agent.prompt'));
  await eventually(() => f.state.waits.has(log));
  const n = f.api.requests.length;
  f.state.pause(log, null);
  await eventually(() => f.state.waits.has(log) && !('wait_while_paused' in lastWait()));
  assert.equal(lastWait().after_seq, 0);
  assert.equal(
    f.api.requests.slice(n).some((r) => r.method === 'agent.events.info'),
    false,
  );
  assert.deepEqual(await f.runtime.deliver(p.process, input), { delivered: true });
  assert.deepEqual(f.state.inputs, ['example']);
  assert.equal(f.runtime.store.read().filter((e) => e.type === 'turn.started').length, 0);
});
test('takeover requires an actual null even when the reason changes', async (t) => {
  const f = await setup(t);
  const a = agent(1);
  f.state.agents.push(a);
  const p = await f.runtime.attach(await select(f.runtime, a.pane_id), 'op');
  f.state.pause(log, 'awaiting_metadata');
  assert.deepEqual(await f.runtime.deliver(p.process, input), { delivered: false, reason: 'busy' });
  assert.ok(!f.api.requests.some((r) => r.params.operation === 'agent.prompt'));
  f.state.pause(log, null);
  let race = true;
  f.state.before = (m, params) => {
    if (m === 'agent.control' && params.operation === 'agent.prompt' && race) {
      race = false;
      f.state.pause(log, 'waiting_for_idle');
    }
  };
  assert.deepEqual(await f.runtime.deliver(p.process, input), { delivered: false, reason: 'busy' });
  assert.equal(race, false);
  assert.deepEqual(f.state.inputs, []);
  f.state.pause(log, 'awaiting_metadata');
  assert.deepEqual(await f.runtime.deliver(p.process, input), { delivered: false, reason: 'busy' });
  assert.equal(f.api.requests.filter((r) => r.params.operation === 'agent.prompt').length, 1);
  f.state.pause(log, null);
  assert.deepEqual(await f.runtime.deliver(p.process, input), { delivered: true });
  assert.deepEqual(f.state.inputs, ['example']);
});
test('takeover exit and gap cannot authorize a prompt', async (t) => {
  for (const gap of [true, false]) {
    const f = await setup(t);
    const a = agent(1);
    f.state.agents.push(a);
    const p = await f.runtime.attach(await select(f.runtime, a.pane_id), 'op');
    f.state.pause(log, null);
    if (gap) f.state.gap(log, 0);
    else f.state.pages.set(log, [fact(1, { type: 'exited', drain_complete: true })]);
    if (gap) await assert.rejects(f.runtime.deliver(p.process, input));
    else assert.deepEqual(await f.runtime.deliver(p.process, input), { delivered: false, reason: 'gone' });
    assert.ok(!f.api.requests.some((r) => r.params.operation === 'agent.prompt'));
  }
});
test('missing sampled status cannot release a takeover', async (t) => {
  const f = await setup(t);
  const a = agent(1);
  f.state.agents.push(a);
  const p = await f.runtime.attach(await select(f.runtime, a.pane_id), 'op');
  f.state.after = (m, r) => {
    if (m === 'agent.events') delete r.result.stream.paused;
  };
  await assert.rejects(f.runtime.deliver(p.process, input));
  assert.equal(f.runtime.store.get('operation', 'op')?.paused, 'invalid_event');
  assert.ok(!f.api.requests.some((r) => r.params.operation === 'agent.prompt'));
});
test('a missing integration is unsupported and fails before launch', async (t) => {
  const f = await setup(t);
  f.state.after = (method, r) => {
    if (method === 'agent.events.info') delete r.result.info.integrations.codex;
  };
  await assert.rejects(f.runtime.start(f.spec, 'unsupported'), { code: 'kind_unsupported', message: /不支持.*codex/ });
  assert.deepEqual(f.state.agents, []);
});
for (const scenario of ['handoff', 'rollback', 'limit', 'missing tail']) {
  test('takeover reports potentially missing replies after ' + scenario, async (t) => {
    const f = await setup(t);
    const a = { ...agent(1), reply_seq: 2 };
    f.state.agents.push(a);
    const ref = await select(f.runtime, a.pane_id);
    if (scenario === 'handoff') f.state.info.server_instance = 'next';
    if (scenario === 'rollback') a.reply_seq = 0;
    if (scenario === 'limit' || scenario === 'missing tail') {
      a.reply_seq = 10;
      f.state.before = (m) =>
        m === 'agent.replies'
          ? {
              result: {
                type: 'agent_replies',
                agent: a,
                replies: Array.from({ length: scenario === 'limit' ? 8 : 3 }, (_, i) => ({
                  seq: i + 3,
                  text: 'reply',
                })),
              },
            }
          : undefined;
    }
    const attached = await f.runtime.attach(ref, 'op');
    assert.deepEqual(attached, { process: attached.process, repliesIncomplete: true });
    assert.deepEqual(await f.runtime.attach(ref, 'op'), attached);
  });
}
test('cleanup expires after a second launch window', async (t) => {
  const f = await setup(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  f.state.before = (m) => (m === 'agent.start_in_new_workspace' ? null : undefined);
  await assert.rejects(f.runtime.start(f.spec, 'op'));
  f.state.before = () => undefined;
  const timeout = { code: 'start_failed', message: /等待 Agent.*超时.*launch_timeout/ };
  now += 90000;
  await assert.rejects(f.runtime.start(f.spec, 'op'), timeout);
  now += 89999;
  await f.restart();
  assert.equal(f.runtime.store.get('operation', 'op')?.state, 'cleanup');
  now++;
  await f.runtime.collect();
  const p = f.runtime.store.get('operation', 'op')!;
  assert.equal(p.state, 'failed');
  assert.equal(p.cleanupAbandonedAt, now);
  f.state.agents.push(agent(1, p.name));
  const n = f.api.requests.length;
  await f.restart();
  await f.runtime.collect();
  await assert.rejects(f.runtime.start(f.spec, 'op'), timeout);
  assert.deepEqual(f.api.requests.slice(n), []);
});
test('loading waits on first open', async (t) => {
  const f = await setup(t);
  f.state.initialized = false;
  let reads = 0;
  f.state.after = (m, r) => {
    if (m === 'agent.events.info' && f.state.initialized) r.result.info.journal.loading = ++reads <= 2;
  };
  await f.runtime.start(f.spec, 'op');
  assert.equal(reads, 3);
  const opens = f.api.requests.filter((r) => r.method === 'agent.events.open');
  assert.equal(new Set(opens.map((r) => r.params.instance)).size, 1);
  assert.equal(f.state.bindings.size, 1);
  for (const m of ['agent.start_in_new_workspace', 'agent.events'])
    assert.equal(f.api.requests.filter((r) => r.method === m).length, 1);
});
for (const key of [
  'control',
  'max_wait_ms',
  'wait_while_paused',
  'ack',
  'handoff',
  'durable_accept',
  'continuous_replay',
]) {
  test('admission ' + key, async (t) => {
    const f = await setup(t);
    Object.assign(f.state.info, { [key]: key === 'max_wait_ms' ? 24999 : undefined });
    assert.ok(assess(f.state.info).missing.includes(key));
    const expected = { code: 'kind_unsupported', message: new RegExp('Herdr.*版本.*' + key) };
    await assert.rejects(f.runtime.start(f.spec, 'op'), expected);
    const a = agent(1);
    f.state.agents.push(a);
    if (['control', 'max_wait_ms', 'wait_while_paused'].includes(key)) f.state.initialized = false;
    await assert.rejects(f.runtime.attach(a.pane_id, 'claim'), expected);
    assert.ok(f.api.requests.every((r) => r.method === 'agent.events.info'));
  });
}
test('idle sequence changes after a clean takeover sample', async (t) => {
  const f = await setup(t);
  const a = agent(1);
  f.state.agents.push(a);
  const p = await f.runtime.attach(await select(f.runtime, a.pane_id), 'op');
  f.state.pause(log, null);
  f.state.invalidateIdle(log);
  assert.deepEqual(await f.runtime.deliver(p.process, input), { delivered: false, reason: 'busy' });
  assert.deepEqual(f.state.inputs, []);
  assert.equal(f.api.requests.filter((r) => r.params.operation === 'agent.prompt').length, 1);
  f.state.pause(log, null);
  assert.deepEqual(await f.runtime.deliver(p.process, input), { delivered: true });
  assert.deepEqual(f.state.inputs, ['example']);
});
test('cancellation during admission loading prevents a late launch', async (t) => {
  const f = await setup(t);
  Object.assign(f.state.info.journal, { loading: true });
  const started = f.runtime.start(f.spec, 'op');
  await eventually(() => f.api.requests.some((r) => r.method === 'agent.events.info'));
  await f.runtime.cancel('op');
  Object.assign(f.state.info.journal, { loading: false });
  await assert.rejects(started, { code: 'start_failed' });
  assert.deepEqual(f.state.agents, []);
});
test('cleanup transport loss preserves timeout', async (t) => {
  const f = await setup(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  f.state.before = (m) => (m === 'agent.start_in_new_workspace' ? null : undefined);
  await assert.rejects(f.runtime.start(f.spec, 'op'));
  now += 90000;
  // The first snapshot says that the agent is not there, the second one is for the cleanup.
  let snapshots = 0;
  f.state.before = (m) => (m === 'session.snapshot' && ++snapshots > 1 ? null : undefined);
  await assert.rejects(f.runtime.start(f.spec, 'op'), {
    code: 'start_failed',
    message: /等待 Agent.*超时.*launch_timeout/,
  });
  assert.equal(f.runtime.store.get('operation', 'op')?.state, 'cleanup');
});
test('takeover conflict after runtime.db loss preserves the old stream without retry', async (t) => {
  const f = await setup(t);
  const a = agent(1);
  f.state.agents.push(a);
  const ref = await select(f.runtime, a.pane_id);
  const original = await f.runtime.attach(ref, 'first');
  const reader = f.runtime.store.stream;
  await f.runtime.stop();
  // The owner has disabled remote answers while the CLI and its journal remain live.
  a.remote_answers = false;
  fs.renameSync(path.dirname(f.file), path.dirname(f.file) + '.lost');
  let fresh = await DurableRuntime.open(f.options, true);
  t.after(() => fresh.stop());
  assert.notEqual(fresh.store.stream, reader);
  const n = f.api.requests.length;
  const expected = { code: 'start_failed', message: /instance_conflict.*本机.*runtime\.db.*丢失/ };
  await assert.rejects(fresh.attach(ref, 'again'), expected);
  assert.equal(a.remote_answers, false);
  assert.equal(fresh.store.get('operation', 'again')?.state, 'failed');
  assert.deepEqual(fresh.store.read(), []);
  await fresh.stop();
  fresh = await DurableRuntime.open(f.options);
  await fresh.collect();
  await assert.rejects(fresh.attach(ref, 'again'), expected);
  const calls = f.api.requests.slice(n);
  const opens = calls.filter((r) => r.method === 'agent.events.open');
  assert.equal(opens.length, 1);
  assert.notEqual(opens[0].params.instance, original.process);
  assert.deepEqual(
    calls.filter((r) => r.method === 'agent.control').map((r) => [r.params.operation, r.params.params.enabled]),
    [
      ['pane.set_remote_answers', true],
      ['pane.set_remote_answers', false],
    ],
  );
  assert.deepEqual([...f.state.bindings.keys()], [original.process]);
  assert.equal(f.state.readers.size, 1);
  assert.deepEqual(f.state.closed, []);
  assert.deepEqual(f.state.inputs, []);
});
test('takeover conflict survives lost release reply', async (t) => {
  const f = await setup(t);
  const a = agent(1);
  f.state.agents.push(a);
  f.state.before = (m) =>
    m === 'agent.events.open' ? { error: { code: 'instance_conflict', message: 'rejected' } } : undefined;
  f.state.after = (m) => (m === 'pane.set_remote_answers' && !a.remote_answers ? null : undefined);
  const expected = { code: 'start_failed', message: /instance_conflict.*本机.*runtime\.db.*丢失/ };
  const ref = await select(f.runtime, a.pane_id);
  await assert.rejects(f.runtime.attach(ref, 'op'), expected);
  assert.equal(a.remote_answers, false);
  await f.restart();
  await assert.rejects(f.runtime.attach(ref, 'op'), expected);
  assert.equal(f.api.requests.filter((r) => r.method === 'agent.events.open').length, 1);
  assert.equal(f.runtime.store.get('operation', 'op')?.state, 'failed');
});
test('Herdr instance conflict only guards a live CLI with matching session', async (t) => {
  const f = await setup(t);
  const a = agent(1);
  f.state.agents.push(a);
  const open = async (instance: string) =>
    (await askHerdr(
      f.api.socket,
      {
        id: 'test',
        method: 'agent.events.open',
        params: {
          target: a.terminal_id,
          instance,
          reader: 'reader',
          start: 'takeover',
          session_id: a.agent_session.value,
        },
      },
      1000,
    )) as any;
  const stream = (await open('first')).result.stream;
  assert.equal((await open('first')).result.stream.log_id, stream.log_id);
  assert.equal((await open('duplicate')).error.code, 'instance_conflict');
  a.agent_session.value = 'next';
  const next = (await open('next')).result.stream;
  f.state.pages.set(next.log_id, [fact(1, { type: 'exited', drain_complete: true }, 'next')]);
  assert.ok((await open('after-exit')).result.stream);
  f.state.agents[0] = { ...agent(1), agent_session: { value: 'next' } };
  assert.ok((await open('new-process')).result.stream);
});
test('fixed integration limitations reject starts before launching', async (t) => {
  for (const kind of ['codex', 'agy', 'claude'] as const) {
    const f = await setup(t);
    Object.assign(f.state.info.integrations[kind], kind === 'codex' ? { ownership: false } : progress);
    await assert.rejects(f.runtime.start({ ...f.spec, kind }, 'op'), {
      code: 'kind_unsupported',
      message: kind === 'codex' ? /ownership/ : /complete/,
    });
    assert.equal(f.state.agents.length, 0);
  }
});
for (const code of ['instance_conflict', 'binding_mismatch'])
  test('foreground reopen ' + code + ' resamples the original stream', async (t) => {
    const f = await setup(t);
    const { process } = await f.runtime.start(f.spec, 'op');
    f.state.before = (m) => {
      if (m === 'agent.events.open') {
        f.state.pause(log, 'agent_suspended');
        return { error: { code, message: 'rejected' } };
      }
    };
    await assert.rejects(f.runtime.deliver(process, input), { code: 'runtime_unreachable' });
    const saved = f.runtime.store.get('process', process);
    assert.equal(saved?.paused, undefined);
    assert.equal(saved?.recovery, 'retry');
    assert.equal(f.state.inputs.length, 0);
    f.state.before = () => undefined;
    f.state.pause(log, null);
    assert.deepEqual(await f.runtime.deliver(process, input), { delivered: true });
  });
test('foreground reopen observes new_binding without freezing the reader', async (t) => {
  const f = await setup(t);
  const { process } = await f.runtime.start(f.spec, 'op');
  f.state.before = (m) => {
    if (m === 'agent.events.open') {
      f.state.pause(log, 'source_changed');
      return { error: { code: 'instance_conflict', message: 'rejected' } };
    }
  };
  await assert.rejects(f.runtime.deliver(process, input), { code: 'runtime_unreachable' });
  assert.equal(f.runtime.store.get('process', process)?.recovery, 'new_binding');
  assert.equal(f.runtime.store.get('process', process)?.paused, undefined);
  assert.equal(f.state.inputs.length, 0);
});
test('foreground epoch advances only for the same identity and cannot regress', async (t) => {
  const f = await setup(t);
  const { process } = await f.runtime.start(f.spec, 'op');
  f.state.after = (m, r) => {
    if (m === 'agent.events.open') r.result.stream.binding.epoch++;
  };
  f.state.info.server_instance = 'new-server';
  await f.runtime.collect();
  assert.equal(Reflect.get(f.runtime.store.get('process', process)!.binding!, 'epoch'), 2);
  assert.deepEqual(await f.runtime.deliver(process, input), { delivered: true });
  f.state.after = () => undefined;
  await assert.rejects(f.runtime.deliver(process, { ...input, id: 'next' }), /binding_changed/);
  assert.equal(f.state.inputs.length, 1);
});
test('foreground return restores remote answers only after verified epoch advancement', async (t) => {
  const f = await setup(t);
  const { process } = await f.runtime.start(f.spec, 'op');
  const a = f.state.agents[0];
  a.remote_answers = false;
  f.state.after = (m, r) => {
    if (m === 'agent.events.open') r.result.stream.binding.epoch++;
  };
  assert.deepEqual(await f.runtime.deliver(process, input), { delivered: true });
  assert.equal(a.remote_answers, true);
  a.remote_answers = false;
  assert.deepEqual(await f.runtime.deliver(process, { ...input, id: 'later' }), {
    delivered: false,
    reason: 'gone',
  });
  assert.equal(a.remote_answers, false);
});
test('foreground return never reclaims another process with a higher epoch', async (t) => {
  const f = await setup(t);
  const { process } = await f.runtime.start(f.spec, 'op');
  const a = f.state.agents[0];
  a.remote_answers = false;
  f.state.after = (m, r) => {
    if (m === 'agent.events.open') {
      r.result.stream.binding.epoch++;
      r.result.stream.binding.pid++;
    }
  };
  await assert.rejects(f.runtime.deliver(process, input), /binding_changed/);
  assert.equal(a.remote_answers, false);
  assert.equal(f.state.inputs.length, 0);
});
test('foreground suspension during handoff keeps the original reader alive', async (t) => {
  const f = await setup(t, true);
  const { process } = await f.runtime.start(f.spec, 'op');
  for (let i = 0; i < 100 && !f.state.waits.size; i++) await delay(5);
  f.state.agents.pop();
  f.state.info.server_instance = 'b';
  f.state.pause(log, 'agent_suspended');
  await f.restart();
  for (let i = 0; i < 100 && !f.state.waits.size; i++) await delay(5);
  f.state.waits.get(log)!();
  for (let i = 0; i < 100 && !f.state.waits.size; i++) await delay(5);
  assert.equal(f.runtime.store.get('process', process)?.recovery, 'retry');
  assert.equal(f.runtime.store.get('process', process)?.ending, undefined);
});
test('foreground conflict before the next sample never authorizes a prompt', async (t) => {
  const f = await setup(t);
  const { process } = await f.runtime.start(f.spec, 'op');
  f.state.before = (m) =>
    m === 'agent.events.open' ? { error: { code: 'instance_conflict', message: 'rejected' } } : undefined;
  await assert.rejects(f.runtime.deliver(process, input), { code: 'runtime_unreachable' });
  assert.equal(f.runtime.store.get('process', process)?.paused, undefined);
  assert.equal(f.state.inputs.length, 0);
  f.state.before = () => undefined;
  assert.deepEqual(await f.runtime.deliver(process, input), { delivered: true });
});
// A manual agent whose takeover stream the journal has not sampled yet. attach takes it over; sampleAt samples the stream at the nth look
// at the health of the journal from then on, as its next poll does, and finds it paused for reason.
async function unsampledTakeover(t: test.TestContext) {
  const f = await setup(t);
  const a = { ...agent(1), agent_status: 'working' };
  f.state.agents.push(a);
  f.state.holdSamples = true;
  const attach = async (operation: string) => f.runtime.attach(await select(f.runtime, a.pane_id), operation);
  const sampleAt = (n: number, reason: string | null) => {
    let looks = 0;
    f.state.after = (m) => {
      if (m === 'agent.events.open') looks = 0;
      if (m === 'agent.events.info' && ++looks === n) f.state.sample(log, reason);
    };
  };
  return { f, a, attach, sampleAt };
}
test('an agent whose records the journal cannot read is not taken over, and can be once they are readable', async (t) => {
  const { f, a, attach } = await unsampledTakeover(t);
  let looks = 0;
  f.state.after = (m) => {
    if (m === 'agent.events.info' && f.state.bindings.size && ++looks === 3) f.state.sample(log, 'unverified_thread');
  };
  await assert.rejects(attach('op'), { code: 'start_failed', message: conversationUnreadable });
  assert.equal(a.remote_answers, false);
  assert.deepEqual(f.runtime.store.read(), []);
  // The same operation gives the same answer.
  await f.restart();
  const chosen = f.runtime.store.get('operation', 'op')!.selector!;
  await assert.rejects(f.runtime.attach(chosen, 'op'), { code: 'start_failed', message: conversationUnreadable });
  // A herdr that can read the records finds the stream closed, so it is not in the way of another takeover.
  f.state.after = () => undefined;
  f.state.holdSamples = false;
  f.state.pause(log, null);
  const { process } = await attach('again');
  assert.deepEqual(await f.runtime.caller({}, a.pane_id), { process });
});
for (const point of ['before', 'after'] as const)
  test('a refused takeover closes its stream although the answer is lost ' + point + ' the close', async (t) => {
    const { f, a, attach } = await unsampledTakeover(t);
    f.state.holdSamples = false;
    f.state.after = (m) => {
      if (m === 'agent.events.open') f.state.pause(log, 'unverified_thread');
    };
    const sampled = f.state.after;
    f.state[point] = (m: string, value: unknown) =>
      m === 'agent.events.close' ? null : point === 'after' ? sampled(m, value) : undefined;
    await assert.rejects(attach('op'), { code: 'start_failed', message: conversationUnreadable });
    f.state.before = f.state.after = () => undefined;
    await f.restart();
    f.state.pause(log, null);
    await attach('again');
    assert.equal(a.remote_answers, true);
  });
// The rest of what a first sample can find gets better by itself, or with a new stream.
for (const reason of [
  null,
  'waiting_for_idle',
  'writer_conflict',
  'unknown_phase',
  'source_changed',
  'binding_changed',
])
  test('a takeover goes on when the first sample finds ' + reason, async (t) => {
    const { f, a, attach, sampleAt } = await unsampledTakeover(t);
    sampleAt(2, reason);
    const { process } = await attach('op');
    assert.equal(a.remote_answers, true);
    assert.equal(f.runtime.store.get('process', process)?.state, 'live');
    assert.equal(f.runtime.store.read()[0].type, 'started');
  });
test('a takeover does not wait for a first sample that does not come', async (t) => {
  const { f, a, attach } = await unsampledTakeover(t);
  const clock = { now: Date.now() };
  t.mock.method(Date, 'now', () => clock.now);
  f.state.after = (m) => {
    if (m === 'agent.events.info') clock.now += 1000;
  };
  await attach('op');
  assert.equal(a.remote_answers, true);
  assert.equal(f.runtime.store.read()[0].type, 'started');
});
test('records that a new stream cannot read either are reported once, across restarts of the client and of herdr', async (t) => {
  const { f, look, record, breakStreams, told } = await unreadable(t);
  await breakStreams();
  assert.equal(told(), 1);
  await f.restart();
  await look();
  // A herdr that restarted samples the stream again, and finds the same.
  f.state.pause(record().log!, 'not_sampled');
  await look();
  f.state.pause(record().log!, 'unverified_thread');
  await look();
  await look();
  assert.equal(told(), 1);
});
