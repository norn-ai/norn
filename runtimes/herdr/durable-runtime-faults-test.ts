// Faults of the journal and of herdr: what pauses, what is reported, and how reading goes on.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { askHerdr } from './relay.ts';
import { assess } from './admission.ts';
import { agent, reply, end, fact } from './fake-herdr-events.ts';
import {
  setup,
  select,
  shortenBackoff,
  input,
  log,
  hook,
  eventually,
  type Setup,
  unreadable,
} from '../../testing/durable-runtime-fixtures.ts';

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
    assert.equal((await f.rows()).filter((e) => e.type !== 'journal').length, 2);
  });
}
test('an unavailable snapshot during recovery never invents an exit or accepts work', async (t) => {
  const f = await setup(t);
  const p = await f.runtime.start(f.spec, 'op');
  f.state.before = (m) => (m === 'session.snapshot' ? null : undefined);
  await f.restart();
  await assert.rejects(f.runtime.deliver(p.process, input));
  f.state.before = () => undefined;
  await f.restart();
  assert.deepEqual(await f.runtime.caller({}, 'w1:p1'), { process: p.process });
  assert.equal(
    f.runtime.store.read().some((e) => e.type === 'exited'),
    false,
  );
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
  await assert.rejects(f.runtime.collect(), /binding_changed/);
  await assert.rejects(f.runtime.deliver(p.process, input));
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
for (const action of ['close', 'detach', 'retry'] as const)
  test('paused stream can ' + action, async (t) => {
    const f = await setup(t);
    const p = await f.runtime.start(f.spec, 'p');
    f.state.before = (m) =>
      m === 'agent.events' ? { error: { code: 'cursor_expired', message: 'rejected' } } : undefined;
    await assert.rejects(f.runtime.collect());
    const row = f.runtime.store.read().at(-1);
    assert.ok(row?.type === 'journal' && row.status === 'paused' && row.reason === 'cursor_expired');
    if (action === 'retry') f.state.before = () => undefined;
    await f.runtime[action](p.process);
    if (action === 'close') assert.deepEqual(f.state.closed, ['term1']);
    if (action === 'detach') assert.equal(f.state.agents[0].remote_answers, false);
    if (action === 'retry') assert.deepEqual(await f.runtime.deliver(p.process, input), { delivered: true });
  });
test('isolation allows fresh input and a new native turn', async (t) => {
  const f = await setup(t);
  const p = await f.runtime.start(f.spec, 'op');
  await f.runtime.deliver(p.process, { id: 'isolated', text: 'previous' });
  f.state.pages.set(log, [reply(1)]);
  await f.runtime.collect();
  await f.runtime.deliver(p.process, { id: 'joined', text: 'more' });
  const isolated = fact(2, {
    type: 'turn.ended',
    reason: 'unconfirmed',
    evidence: 'isolated',
    inputs: ['native', 'joined'],
  });
  f.state.pause(log, 'waiting_for_clean_turn');
  f.state.pages.set(log, [reply(1), isolated]);
  f.state.before = (m) => (m === 'agent.ack' ? null : undefined);
  await assert.rejects(f.runtime.collect());
  f.state.before = () => undefined;
  await f.restart();
  assert.equal(f.state.acks.get(log), 2);
  assert.deepEqual(await f.runtime.deliver(p.process, input), { delivered: true });
  await f.runtime.collect();
  assert.equal(
    f.runtime.store.read().some((e) => e.type === 'journal'),
    false,
  );
  const ends = f.runtime.store.read().filter((e) => e.type === 'turn.ended');
  assert.deepEqual(
    ends.map((e) => [e.reason, e.evidence, e.final, e.deliveries]),
    [['unconfirmed', 'isolated', null, ['isolated']]],
  );
  f.state.pause(log, null);
  const next = reply(3, 'next');
  next.event.turn_id = 'new';
  next.event.inputs = ['next'];
  next.source_id[4] = 'new';
  const completed = fact(4, {
    type: 'turn.ended',
    reason: 'completed',
    turn_id: 'new',
    inputs: ['next'],
    evidence: 'task_complete',
    final: null,
  });
  completed.source_id[4] = 'new';
  f.state.pages.set(log, [reply(1), isolated, next, completed]);
  await f.runtime.collect();
  assert.equal(f.state.acks.get(log), 4);
  // joined was typed after the last reply of the isolated turn, so the turn that starts next takes it.
  assert.deepEqual(f.runtime.store.read().at(-1)?.deliveries, ['joined', 'one']);
});
test('exit timeout reports a gap before ending', async (t) => {
  const f = await setup(t);
  const p = await f.runtime.start(f.spec, 'op');
  await f.runtime.deliver(p.process, input);
  f.state.agents = [];
  await f.restart();
  const since = f.runtime.store.get('operation', 'op')!.ending!;
  let now = since + 24999;
  t.mock.method(Date, 'now', () => now);
  await f.runtime.collect();
  assert.equal(f.runtime.store.get('operation', 'op')!.state, 'live');
  now++;
  await f.runtime.collect();
  const gap = f.runtime.store.read().at(-2);
  assert.ok(gap?.type === 'journal' && gap.reason === 'exit_timeout');
  assert.deepEqual(f.runtime.store.read().at(-1)?.deliveries, ['one']);
  assert.equal(f.runtime.store.read().at(-1)?.type, 'exited');
});
test('transient page status preserves already verified replies and permits retry', async (t) => {
  const f = await setup(t);
  await f.runtime.start(f.spec, 'op');
  f.state.pages.set(log, [reply(1)]);
  f.state.after = (m, r) => {
    if (m === 'agent.events') r.result.stream.paused = 'writer_conflict';
  };
  await assert.rejects(f.runtime.collect());
  assert.equal(f.state.acks.get(log), 1);
  assert.equal(f.runtime.store.get('operation', 'op')?.paused, undefined);
  f.state.after = () => undefined;
  f.state.pages.set(log, [reply(1), end(2)]);
  await f.runtime.collect();
  assert.equal(f.state.acks.get(log), 2);
});
test('an unrelated registered terminal does not block new or existing streams', async (t) => {
  const f = await setup(t);
  Object.assign(f.state.info, {
    registered: ['other'],
    active: [{ terminal_id: 'other', cli: 'codex', paused: 'file_truncated' }],
  });
  Object.assign(f.state.info.integrations.codex, { failures: [{ terminal_id: 'other', reason: 'file_truncated' }] });
  await f.runtime.start(f.spec, 'op');
  f.state.pages.set(log, [reply(1)]);
  await f.runtime.collect();
  assert.equal(f.state.acks.get(log), 1);
});
test('lost journal publication pauses existing logs rather than using cached identity', async (t) => {
  const f = await setup(t);
  const p = await f.runtime.start(f.spec, 'one');
  f.state.initialized = false;
  f.state.pages.set(log, [reply(1)]);
  await assert.rejects(f.runtime.collect());
  assert.equal(f.state.acks.size, 0);
  await assert.rejects(f.runtime.deliver(p.process, input));
  assert.equal(f.state.inputs.length, 0);
});
test('a page refusal must obey the explicit recovery category', async (t) => {
  const f = await setup(t);
  await f.runtime.start(f.spec, 'one');
  f.state.before = (m) => (m === 'agent.events' ? { error: { code: 'journal_busy', message: 'review' } } : undefined);
  await assert.rejects(f.runtime.collect());
  assert.equal(f.runtime.store.get('operation', 'one')?.paused, 'journal_busy');
});
test('vanished request during replay cannot discard the last reply', async (t) => {
  const f = await setup(t);
  await f.runtime.start(f.spec, 'one');
  f.state.pages.set(log, [hook(1, 'request_open'), reply(2), fact(3, { type: 'exited', drain_complete: true })]);
  f.state.before = (m) => (m === 'agent.requests' ? { error: { code: 'agent_not_found' } } : undefined);
  await f.runtime.collect();
  assert.equal(f.state.acks.get(log), 3);
  assert.equal(f.runtime.store.read().at(-2)?.type, 'reply');
});
test('paused sessions are notified once and resume at the same place', async (t) => {
  const f = await setup(t);
  const p = await f.runtime.start(f.spec, 'op');
  f.state.pages.set(log, [reply(1)]);
  await f.runtime.collect();
  f.state.before = (m) => (m === 'agent.events' ? { error: { code: 'cursor_expired' } } : undefined);
  await assert.rejects(f.runtime.collect());
  await f.restart();
  await assert.rejects(f.runtime.retry(p.process));
  f.state.before = () => undefined;
  await f.runtime.retry(p.process);
  assert.deepEqual(
    f.runtime.store
      .read()
      .filter((e) => e.type === 'journal')
      .map((e) => e.status),
    ['paused', 'resumed'],
  );
  assert.equal(f.runtime.store.get('operation', 'op')?.position, 1);
});
test('a recovering journal failure does not gate reads or acknowledgement', async (t) => {
  const f = await setup(t);
  await f.runtime.start(f.spec, 'op');
  f.state.before = (m) =>
    m === 'agent.events.info' ? { error: { code: 'journal_failed', message: 'unavailable' } } : undefined;
  f.state.pages.set(log, [reply(1)]);
  await f.runtime.collect();
  assert.equal(f.state.acks.get(log), 1);
});
test('paused processes retain their owners and do not block other kinds', async (t) => {
  const f = await setup(t, false, () => {});
  const { process } = await f.runtime.start(f.spec, 'first');
  const p = f.runtime.store.get('process', process)!;
  p.paused = 'history_conflict';
  f.runtime.store.tx(() => f.runtime.store.save(p));
  await f.runtime.collect();
  assert.deepEqual(await f.runtime.caller({}, 'w1:p1'), { process });
  assert.ok((await f.runtime.processes())[0].attached);
  await f.runtime.start({ ...f.spec, kind: 'claude' }, 'second');
});
test('healthy retry never fabricates recovery', async (t) => {
  const f = await setup(t);
  const p = await f.runtime.start(f.spec, 'op');
  await f.runtime.retry(p.process);
  assert.deepEqual(
    f.runtime.store
      .read()
      .filter((e) => e.type === 'journal')
      .map((e) => e.status),
    [],
  );
});
test('permanent unavailable pauses and close terminates the outstanding delivery', async (t) => {
  const f = await setup(t);
  const p = await f.runtime.start(f.spec, 'op');
  await f.runtime.deliver(p.process, input);
  f.state.before = (m) =>
    m === 'agent.events' ? { error: { code: 'sequence_exhausted', message: 'unavailable' } } : undefined;
  await assert.rejects(f.runtime.collect());
  assert.equal(f.runtime.store.get('operation', 'op')?.paused, 'sequence_exhausted');
  await f.runtime.close(p.process);
  assert.deepEqual(f.runtime.store.read().at(-1)?.deliveries, ['one']);
});
test('single request journal error cannot pause healthy logs or block admission', async (t) => {
  const f = await setup(t);
  await f.runtime.start(f.spec, 'op');
  Object.assign(f.state.info.journal, { error: 'history_conflict' });
  f.state.pages.set(log, [reply(1)]);
  await f.restart();
  assert.equal(f.state.acks.get(log), 1);
  await f.runtime.start(f.spec, 'other');
});
for (const problem of ['journal_missing', 'journal_invalid', 'journal_changed', 'journal_not_open']) {
  test('lost journal identity ' + problem + ' still blocks recovery', async (t) => {
    const f = await setup(t);
    await f.runtime.start(f.spec, 'op');
    Object.assign(f.state.info.journal, { error: problem });
    await f.restart();
    assert.equal(f.runtime.store.get('operation', 'op')?.paused, 'journal_changed');
  });
}
test('historical handoff_error allows reads, admission and snapshots after recovery', async (t) => {
  const f = await setup(t);
  await f.runtime.start(f.spec, 'op');
  Object.assign(f.state.info.journal, { transfer: 'verified', error: null, handoff_error: 'barrier_timeout' });
  f.state.pages.set(log, [reply(1)]);
  await f.restart();
  assert.equal(f.state.acks.get(log), 1);
  await f.runtime.start(f.spec, 'second');
  await f.runtime.processes();
  assert.equal(f.state.agents.length, 2);
});
for (const key of ['transfer']) {
  test('transient handoff ' + key + ' blocks new work and retries recovery', async (t) => {
    const f = await setup(t);
    await f.runtime.start(f.spec, 'op');
    Object.assign(f.state.info.journal, { [key]: 'in_progress' });
    f.state.pages.set(log, [reply(1)]);
    await f.restart();
    assert.equal(f.state.acks.size, 0);
    assert.equal(f.runtime.store.get('operation', 'op')?.paused, undefined);
    await assert.rejects(f.runtime.start(f.spec, 'second'), { code: 'runtime_unreachable' });
    assert.equal(f.state.agents.length, 1);
    Object.assign(f.state.info.journal, { transfer: 'recovered', handoff_error: null });
    await f.runtime.collect();
    assert.equal(f.state.acks.get(log), 1);
    Object.assign(f.state.info.journal, { transfer: 'verified' });
    await f.runtime.start(f.spec, 'second');
  });
}
test('paused wait backs off instead of immediately requesting another page', async (t) => {
  const f = await setup(t, true);
  f.state.pause(log, 'awaiting_records');
  await f.runtime.start(f.spec, 'op');
  await delay(160);
  const requests = f.api.requests.filter((r) => r.method === 'agent.events' && r.params.wait_ms);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].params.wait_while_paused, 'awaiting_records');
});
test('missing log backs off before checking an uncertain launch', async (t) => {
  const f = await setup(t, true);
  f.state.before = (m) => (m === 'agent.start_in_new_workspace' ? null : undefined);
  await assert.rejects(f.runtime.start(f.spec, 'op'));
  await delay(160);
  // One for the start and one, once for each server of herdr, to look for panes that herdr restored. None checks on the launch yet.
  assert.equal(f.api.requests.filter((r) => r.method === 'session.snapshot').length, 2);
});
for (const reason of ['invalid_record', 'oversized_record', 'session_mismatch']) {
  test('sampled fault ' + reason + ' blocks only that process and wakes on a clean empty page', async (t) => {
    const f = await setup(t, true);
    const p = await f.runtime.start(f.spec, 'op');
    const healthy = await f.runtime.start(f.spec, 'other');
    await eventually(() => f.state.waits.size === 2);
    const n = f.api.requests.length;
    f.state.pause(log, reason);
    const last = () => f.api.requests.filter((r) => r.params.wait_ms && r.params.log_id === log).at(-1)!.params;
    await eventually(() => f.state.waits.has(log) && last().wait_while_paused === reason);
    assert.equal(last().after_seq, 0);
    await assert.rejects(f.runtime.deliver(p.process, input), { code: 'runtime_unreachable' });
    assert.deepEqual(await f.runtime.deliver(healthy.process, input), { delivered: true });
    f.state.pause(log, null);
    await eventually(() => f.state.waits.has(log) && !('wait_while_paused' in last()));
    assert.equal(last().after_seq, 0);
    assert.ok(!f.api.requests.slice(n).some((r) => r.method === 'agent.events.info'));
    assert.deepEqual(
      f.runtime.store
        .read()
        .filter((e) => e.type === 'journal')
        .map((e) => [e.status, e.reason]),
      [
        ['paused', reason],
        ['resumed', reason],
      ],
    );
    assert.deepEqual(await f.runtime.deliver(p.process, input), { delivered: true });
  });
}
test('sample changes while paused and events and gaps all wake the same cursor', async (t) => {
  const f = await setup(t, true);
  await f.runtime.start(f.spec, 'op');
  const waits = () => f.api.requests.filter((r) => r.params.wait_ms);
  await eventually(() => f.state.waits.has(log));
  f.state.pause(log, 'awaiting_records');
  await eventually(() => f.state.waits.has(log) && waits().at(-1)?.params.wait_while_paused === 'awaiting_records');
  f.state.pause(log, 'waiting_for_clean_turn');
  await eventually(
    () => f.state.waits.has(log) && waits().at(-1)?.params.wait_while_paused === 'waiting_for_clean_turn',
  );
  f.state.pages.set(log, [reply(1)]);
  await eventually(() => f.state.waits.has(log) && f.state.acks.get(log) === 1);
  assert.deepEqual(
    waits().map((r) => r.params.after_seq),
    [0, 0, 0, 1],
  );
  assert.equal(waits().at(-1)?.params.wait_while_paused, 'waiting_for_clean_turn');
  f.state.gap(log, 0);
  await eventually(() => f.runtime.store.get('operation', 'op')?.paused === 'journal_gap');
  assert.equal(f.runtime.store.read().filter((e) => e.type === 'reply').length, 1);
});
test('wait request arriving after recovery returns immediately without reading info', async (t) => {
  const f = await setup(t);
  await f.runtime.start(f.spec, 'op');
  Object.assign(f.state.info.journal, { streams: [{ log_id: log, paused: 'invalid_record' }] });
  const params = {
    log_id: log,
    reader: f.runtime.store.stream,
    after_seq: 0,
    wait_ms: 25000,
    wait_while_paused: 'invalid_record',
  };
  const r = (await askHerdr(f.api.socket, { id: 'test', method: 'agent.events', params }, 1000)) as any;
  assert.equal(r.result.stream.paused, null);
  assert.deepEqual(r.result.stream.events, []);
});
test('a fault on the first page remains observable and resumes without a new process', async (t) => {
  const f = await setup(t, true);
  f.state.pause(log, 'invalid_record');
  const p = await f.runtime.start(f.spec, 'op');
  await eventually(() => f.state.waits.has(log));
  await f.restart();
  await eventually(() => f.state.waits.has(log));
  f.state.pause(log, 'oversized_record');
  await eventually(
    () => f.state.waits.has(log) && f.api.requests.at(-1)?.params.wait_while_paused === 'oversized_record',
  );
  f.state.pause(log, null);
  await eventually(() => f.runtime.store.read().some((e) => e.type === 'journal' && e.status === 'resumed'));
  assert.deepEqual(
    f.runtime.store
      .read()
      .filter((e) => e.type === 'journal')
      .map((e) => [e.status, e.reason]),
    [
      ['paused', 'invalid_record'],
      ['paused', 'oversized_record'],
      ['resumed', 'oversized_record'],
    ],
  );
  assert.deepEqual(await f.runtime.deliver(p.process, input), { delivered: true });
});
test('sampled wait shares info status and wakes on timeout or reader loss', async (t) => {
  const f = await setup(t);
  await f.runtime.start(f.spec, 'op');
  f.state.pause(log, 'awaiting_records');
  const call = async (method: string, params: object = {}) =>
    (await askHerdr(f.api.socket, { id: 'id', method, params }, 1500)) as any;
  const info = (await call('agent.events.info')).result.info;
  assert.equal(info.wait_while_paused, true);
  assert.equal(info.journal.streams[0].paused, 'awaiting_records');
  const params = {
    log_id: log,
    reader: f.runtime.store.stream,
    after_seq: 0,
    wait_ms: 100,
    wait_while_paused: 'awaiting_records',
  };
  const timed = call('agent.events', params);
  await eventually(() => f.state.waits.has(log));
  const page = (await timed).result.stream;
  assert.equal(page.through, 0);
  assert.equal(page.paused, 'awaiting_records');
  const waiting = call('agent.events', { ...params, wait_ms: 25000 });
  await eventually(() => f.state.waits.has(log));
  f.state.loseReader(log, params.reader);
  assert.equal((await waiting).error.code, 'unknown_reader');
});
test('an empty foreground sample supersedes a wait at the same cursor', async (t) => {
  const f = await setup(t, true);
  await f.runtime.start(f.spec, 'op');
  await eventually(() => f.state.waits.has(log));
  // The old wait and the foreground read use the same position. The
  // foreground read observes the fault first, before the waiter is notified.
  f.state.after = (m, r) => {
    if (m === 'agent.events') Object.assign(r.result.stream, { paused: 'invalid_record', recovery: 'new_binding' });
  };
  await assert.rejects(f.runtime.collect());
  f.state.after = () => undefined;
  f.state.waits.get(log)!();
  await eventually(() => f.runtime.store.read().some((e) => e.type === 'journal' && e.status === 'resumed'));
  assert.equal(f.runtime.store.get('operation', 'op')?.position, 0);
  assert.ok(f.api.requests.some((r) => r.params.wait_while_paused === 'invalid_record'));
});
test('a transport loss during an idle journal wait reports failure and recovery without another event', async (t) => {
  const status: (string | undefined)[] = [];
  const f = await setup(t, true, (e) => status.push(e));
  await f.runtime.start(f.spec, 'op');
  await eventually(() => f.state.waits.has(log));
  status.length = 0;
  f.state.before = () => null;
  f.state.waits.get(log)!();
  await eventually(() => status.some(Boolean));
  await assert.rejects(f.runtime.processes());
  assert.equal(status.length, 1);
  f.state.before = () => undefined;
  await f.runtime.processes();
  await eventually(() => status.length === 2);
  assert.equal(status[1], undefined);
});
test('fault pages with replies notify only once', async (t) => {
  const f = await setup(t);
  await f.runtime.start(f.spec, 'op');
  f.state.pause(log, 'invalid_record');
  await assert.rejects(f.runtime.collect());
  f.state.pages.set(log, [reply(1)]);
  await assert.rejects(f.runtime.collect());
  assert.equal(f.state.acks.get(log), 1);
  f.state.pause(log, null);
  await f.runtime.collect();
  assert.deepEqual(
    f.runtime.store
      .read()
      .filter((e) => e.type === 'journal')
      .map((e) => e.status),
    ['paused', 'resumed'],
  );
});
test('handoff background reader backs off', async (t) => {
  const f = await setup(t, true);
  await f.runtime.start(f.spec, 'op');
  await eventually(() => f.state.waits.has(log));
  Object.assign(f.state.info.journal, { transfer: 'release_unconfirmed' });
  f.state.unverified.add(log);
  const n = f.api.requests.length;
  await f.restart();
  await delay(150);
  // Each is asked once, in no order: the reader and the look for panes that herdr restored, which is the snapshot and comes once for each
  // server of herdr that the runtime meets, run side by side.
  assert.deepEqual(
    f.api.requests
      .slice(n)
      .map((r) => r.method)
      .sort(),
    ['agent.events', 'agent.events.info', 'session.snapshot'],
  );
});
test('per log failures and raw isolation reasons', async (t) => {
  const f = await setup(t);
  await f.runtime.start(f.spec, 'op');
  for (const reason of [
    'missing_block',
    'unknown_phase',
    'missing_identity',
    'awaiting_records',
    'awaiting_metadata',
  ]) {
    f.state.pause(log, reason);
    const read = async (method: string, params = {}) =>
      ((await askHerdr(f.api.socket, { id: 'test', method, params }, 1000)) as any).result;
    const page = await read('agent.events', { log_id: log, reader: f.runtime.store.stream, after_seq: 0 });
    assert.equal(page.stream.paused, reason);
    const { info } = await read('agent.events.info');
    const failed = !reason.startsWith('awaiting');
    assert.deepEqual(info.integrations.codex.failures, failed ? [{ log_id: log, reason }] : []);
    assert.deepEqual(info.integrations.agy.failures, []);
    assert.deepEqual(assess(info).kinds.codex, []);
  }
});
test('unique waiter per log', async (t) => {
  const f = await setup(t);
  await f.runtime.start(f.spec, 'op');
  const wait = async (id: string) =>
    (await askHerdr(
      f.api.socket,
      {
        id,
        method: 'agent.events',
        params: { log_id: log, reader: f.runtime.store.stream, after_seq: 0, wait_ms: 300 },
      },
      1000,
    )) as any;
  const first = wait('first');
  await eventually(() => f.state.waits.has(log));
  const next = await wait('second');
  f.state.pause(log, 'missing_block');
  assert.equal((await first).result.stream.paused, 'missing_block');
  assert.equal(next.error.code, 'journal_busy');
});
test('transient journal checking does not imply an outdated Herdr version', async (t) => {
  const f = await setup(t);
  f.state.initialized = false;
  f.state.after = (m, r) => {
    if (m === 'agent.events.info') r.result.info.journal.error = 'journal_checking';
  };
  await assert.rejects(f.runtime.start(f.spec, 'op'), { code: 'runtime_unreachable' });
  assert.deepEqual(f.state.agents, []);
  f.state.after = () => undefined;
  await f.runtime.start(f.spec, 'op');
  assert.equal(f.state.agents.length, 1);
});
for (const reason of ['missing_block', 'unknown_phase', 'missing_identity']) {
  test('recovery category releases ' + reason, async (t) => {
    const f = await setup(t);
    const p = await f.runtime.start(f.spec, 'op');
    await f.runtime.deliver(p.process, input);
    f.state.pause(log, reason);
    f.state.pages.set(log, [fact(1, { type: 'turn.ended', reason: 'unconfirmed', evidence: 'isolated' })]);
    await f.runtime.collect();
    assert.deepEqual(await f.runtime.deliver(p.process, { id: 'two', text: 'go' }), { delivered: true });
    assert.deepEqual(
      f.runtime.store
        .read()
        .filter((e) => e.type === 'turn.ended')
        .map((e) => e.deliveries),
      [['one']],
    );
  });
}
test('unknown recovery waits once and recovers at the same pause', async (t) => {
  const f = await setup(t);
  const p = await f.runtime.start(f.spec, 'op');
  f.state.pause(log, 'missing_block');
  let recovery = 'future';
  f.state.after = (m, r) => {
    if (m === 'agent.events') r.result.stream.recovery = recovery;
  };
  for (let i = 0; i < 2; i++)
    await assert.rejects(f.runtime.deliver(p.process, input), { code: 'runtime_unreachable' });
  assert.equal(f.state.inputs.length, 0);
  recovery = 'next_turn';
  assert.deepEqual(await f.runtime.deliver(p.process, input), { delivered: true });
  assert.deepEqual(
    f.runtime.store
      .read()
      .filter((e) => e.type === 'journal')
      .map((e) => e.status),
    ['paused', 'resumed'],
  );
});
test('continuity guard blocks one log during interrupted handoff', async (t) => {
  const f = await setup(t, true);
  const p = await f.runtime.start(f.spec, 'op');
  await f.runtime.start(f.spec, 'other');
  await eventually(() => f.state.waits.size === 2);
  Object.assign(f.state.info.journal, { transfer: 'handoff_interrupted' });
  f.state.info.server_instance = 'successor';
  let verified = false;
  f.state.after = (m, r) => {
    if (m === 'agent.events' && r.result.stream.log_id === log) r.result.stream.continuity_verified = verified;
  };
  f.state.pages.set(log, [reply(1)]);
  f.state.pages.set('log-term2', [fact(1, { type: 'reply', id: 'msg', phase: 'progress', text: 'kept' }, 'session-2')]);
  await f.restart();
  await assert.rejects(f.runtime.deliver(p.process, input));
  assert.equal(f.state.acks.get('log-term2'), 1);
  assert.equal(f.state.acks.get(log), undefined);
  await f.runtime.start(f.spec, 'new');
  verified = true;
  await f.runtime.collect();
  assert.equal(f.state.acks.get(log), 1);
  assert.deepEqual(await f.runtime.deliver(p.process, input), { delivered: true });
  assert.equal(f.runtime.store.read().filter((e) => e.type === 'reply').length, 2);
});
test('journal publication after first open waits for stream inventory', async (t) => {
  const f = await setup(t);
  f.state.initialized = false;
  let partial = true;
  f.state.after = (m, r) => {
    if (m === 'agent.events.info' && f.state.initialized && partial) {
      delete r.result.info.journal.streams;
      partial = false;
    }
  };
  await f.runtime.start(f.spec, 'op');
  assert.equal(f.state.agents.length, 1);
});
test('handoff verification resumes an independent reader after backoff', async (t) => {
  shortenBackoff(t);
  const f = await setup(t, true);
  const p = await f.runtime.start(f.spec, 'op');
  await eventually(() => f.state.waits.has(log));
  f.state.unverified.add(log);
  Object.assign(f.state.info.journal, { transfer: 'release_unconfirmed' });
  f.state.info.server_instance = 'after';
  f.state.pages.set(log, [reply(1)]);
  await f.restart();
  assert.equal(f.state.acks.size, 0);
  assert.equal(f.runtime.store.get('process', p.process)?.unverified, true);
  f.state.unverified.clear();
  await delay(1100);
  await eventually(() => f.state.acks.get(log) === 1);
  assert.equal(f.runtime.store.read().filter((e) => e.type === 'reply').length, 1);
  assert.deepEqual(
    f.runtime.store
      .read()
      .filter((e) => e.type === 'journal')
      .map((e) => e.status),
    ['paused', 'resumed'],
  );
});
test('an unverified stream still retries the final ack on a binding change', async (t) => {
  const f = await setup(t);
  const p = await f.runtime.start(f.spec, 'op');

  f.state.unverified.add(log);
  await assert.rejects(f.runtime.collect());
  assert.equal(f.runtime.store.get('process', p.process)?.unverified, true);
  let rejected = false;
  f.state.before = (m) => {
    if (m === 'agent.ack' && !rejected) {
      rejected = true;
      return null;
    }
  };
  f.state.pause(log, 'binding_changed');
  f.state.gap(log, 20);
  f.state.pages.set(log, [
    fact(1, {
      type: 'exited',
      turn_id: null,
      reason: 'binding_changed',
      drain_complete: false,
      inputs: [],
    }),
  ]);
  await f.runtime.collect().catch(() => {});
  assert.ok(rejected);
  assert.equal(f.runtime.store.get('process', p.process)?.unverified, undefined);
  await f.restart();
  assert.equal(f.state.acks.get(log), 1);
  assert.equal(f.runtime.store.read().filter((e) => e.type === 'exited').length, 0);
  assert.notEqual(f.runtime.store.get('process', p.process)?.log, log);
});
const lostHerdr = 'norn 客户端与 herdr 断开连接';
// herdr answers each of these itself, so its server is there: one of them is not an outage. Only when they go on for a minute and the server
// does not answer a ping either is the runtime out of reach, and the head waits until it answers again.
for (const code of ['server_unavailable', 'journal_failed', 'writer_lock_stalled', 'journal_checking']) {
  test(
    'global failures report the runtime unavailable only once they last and herdr stops answering ' + code,
    async (t) => {
      const status: (string | undefined)[] = [];
      const f = await setup(t, false, (e) => status.push(e));
      await f.runtime.start(f.spec, 'first');
      status.length = 0;
      let now = Date.now();
      t.mock.method(Date, 'now', () => now);
      f.state.before = (m) =>
        m === 'agent.events.info' ? { error: { code, message: 'unavailable' } } : m === 'ping' ? null : undefined;
      await assert.rejects(f.runtime.processes());
      assert.deepEqual(status, []);
      now += 61000;
      await assert.rejects(f.runtime.processes());
      assert.deepEqual(status, [lostHerdr]);
      const p = f.runtime.store.get('operation', 'first')!;
      f.runtime.store.tx(() => f.runtime.store.append(p, { type: 'reply', text: 'new' }));
      await assert.rejects(f.runtime.processes());
      assert.equal(status.length, 1);
      f.state.before = () => undefined;
      await f.runtime.processes();
      assert.deepEqual(status, [lostHerdr, undefined]);
    },
  );
}
test('a journal handoff of herdr suspends head publication at once until it is done', async (t) => {
  const status: (string | undefined)[] = [];
  const f = await setup(t, false, (e) => status.push(e));
  await f.runtime.start(f.spec, 'first');
  status.length = 0;
  Object.assign(f.state.info.journal, { transfer: 'in_progress' });
  await assert.rejects(f.runtime.processes());
  assert.deepEqual(status, [lostHerdr]);
  const p = f.runtime.store.get('operation', 'first')!;
  f.runtime.store.tx(() => f.runtime.store.append(p, { type: 'reply', text: 'new' }));
  await assert.rejects(f.runtime.processes());
  assert.equal(status.length, 1);
  Object.assign(f.state.info.journal, { transfer: 'verified' });
  await f.runtime.processes();
  assert.deepEqual(status, [lostHerdr, undefined]);
});
// 2026-12-23 a test run saturated the disk of a machine: herdr's journal reads took longer than the 5 seconds that herdr gives its own
// answers, and it answered them server_unavailable, while its server answered and the agents worked on. The runtime took each such answer
// for a lost connection, and the control plane told every topic of the machine that its runtime was unavailable. herdr that answers a ping
// is there, whatever it answers to the reads of its journal.
for (const code of ['server_unavailable', 'writer_lock_stalled', 'journal_checking'])
  test(
    'journal reads that herdr answers with ' +
      code +
      ' for minutes report nothing unavailable while its server answers a ping, and lose no events',
    async (t) => {
      const status: (string | undefined)[] = [];
      const f = await setup(t, false, (e) => status.push(e));
      await f.runtime.start(f.spec, 'op');
      status.length = 0;
      let now = Date.now();
      t.mock.method(Date, 'now', () => now);
      f.state.pages.set(log, [reply(1)]);
      f.state.before = (m) => (m === 'ping' ? undefined : { error: { code, message: 'journal unavailable' } });
      for (let minute = 0; minute < 5; minute++) {
        await assert.rejects(f.runtime.collect());
        now += 60000;
      }
      assert.ok(f.api.requests.some((r) => r.method === 'ping'));
      assert.deepEqual(status, []);
      f.state.before = () => undefined;
      await f.runtime.collect();
      assert.ok(f.runtime.store.read().some((e) => e.type === 'reply' && e.text === 'hello'));
      assert.ok(!status.some(Boolean));
    },
  );
test('herdr that answered with a failure of its own is asked again which server it is before its next journal page is taken', async (t) => {
  const f = await setup(t, true);
  await f.runtime.start(f.spec, 'op');
  await eventually(() => f.state.waits.has(log));
  const infos = () => f.api.requests.filter((r) => r.method === 'agent.events.info').length;
  f.state.before = (m) =>
    m === 'agent.events.info' ? { error: { code: 'server_unavailable', message: 'unavailable' } } : undefined;
  await assert.rejects(f.runtime.processes());
  f.state.before = () => undefined;
  const before = infos();
  f.state.waits.get(log)!();
  await eventually(() => infos() > before);
});
test('herdr that stops answering at all is reported unavailable at once', async (t) => {
  const status: (string | undefined)[] = [];
  const f = await setup(t, false, (e) => status.push(e));
  await f.runtime.start(f.spec, 'op');
  status.length = 0;
  await f.api.close();
  await assert.rejects(f.runtime.processes());
  assert.deepEqual(status, [lostHerdr]);
});
test('one failed journal cannot take a healthy stream offline', async (t) => {
  const status: (string | undefined)[] = [];
  const f = await setup(t, true, (e) => status.push(e));
  const p = await f.runtime.start(f.spec, 'one'),
    q = await f.runtime.start(f.spec, 'two');
  await eventually(() => f.state.waits.has(log));
  status.length = 0;
  f.state.before = (m, args) =>
    m === 'agent.events' && args.log_id === log
      ? { error: { code: 'journal_failed', message: 'unavailable' } }
      : undefined;
  f.state.waits.get(log)!();
  await eventually(() => status.length > 0);
  assert.ok(!status.some(Boolean));
  assert.ok(
    f.runtime.store
      .read()
      .some(
        (e) =>
          e.type === 'journal' && e.status === 'paused' && e.process === p.process && e.reason === 'journal_failed',
      ),
  );
  await f.runtime.processes();
  assert.deepEqual(await f.runtime.deliver(q.process, input), { delivered: true });
  assert.ok(!status.some(Boolean));
  f.state.before = () => undefined;
  await f.runtime.retry(p.process);
  assert.ok(
    f.runtime.store.read().some((e) => e.type === 'journal' && e.status === 'resumed' && e.process === p.process),
  );
});
for (const fault of ['missing', 'refused'])
  test('handoff before connect ' + fault + ' releases the prompt across restart', async (t) => {
    const f = await setup(t);
    const { process } = await f.runtime.start(f.spec, 'op');
    const socket = f.api.socket;
    f.state.after = (method) => {
      if (method === 'agent.events.open') {
        fs.renameSync(socket, socket + '.old');
        if (fault === 'refused') fs.writeFileSync(socket, '');
      }
    };
    try {
      await assert.rejects(f.runtime.deliver(process, input), { code: 'runtime_unreachable' });
    } finally {
      f.state.after = () => undefined;
      fs.renameSync(socket + '.old', socket);
    }
    assert.equal(f.runtime.store.db.prepare('select status from deliveries').get(), undefined);
    assert.equal(f.runtime.store.get('process', process)?.pending?.length, 0);
    await f.restart();
    assert.deepEqual(await f.runtime.deliver(process, input), { delivered: true });
    assert.equal(f.state.inputs.length, 1);
  });
test('a temporary stream retry is not a permanent failure or a fabricated resume', async (t) => {
  const f = await setup(t);
  const p = await f.runtime.start(f.spec, 'one');
  f.state.pause(log, 'writer_conflict');
  await f.runtime.retry(p.process);
  await f.runtime.retry(p.process);
  assert.deepEqual(
    f.runtime.store
      .read()
      .filter((e) => e.type === 'journal')
      .map((e) => [e.status, e.recovery]),
    [['paused', 'retry']],
  );
  f.state.pause(log, null);
  await f.runtime.retry(p.process);
  await f.runtime.retry(p.process);
  assert.deepEqual(
    f.runtime.store
      .read()
      .filter((e) => e.type === 'journal')
      .map((e) => e.status),
    ['paused', 'resumed'],
  );
});
// Silence during a long read counts from the start of the read, before its transport timeout: a server that hangs is found once it has been
// silent for a minute and does not answer a ping, and silence for less is no outage.
test('herdr that goes silent during a long read is reported once it stayed silent for a minute and does not answer a ping', async (t) => {
  const alerts: string[] = [];
  const f = await setup(t, true, (error) => {
    if (error) alerts.push(error);
  });
  await f.runtime.start(f.spec, 'op');
  await eventually(() => f.state.waits.has(log));
  const schedule = globalThis.setTimeout;
  let fire: (() => void) | undefined;
  t.mock.method(globalThis, 'setTimeout', (cb: () => void, ms: number, ...args: unknown[]) => {
    if (ms === 30000) fire = cb;
    return Reflect.apply(schedule, globalThis, [cb, ms, ...args]);
  });
  f.state.waits.get(log)!();
  await eventually(() => f.state.waits.has(log));
  assert.ok(fire);
  fire();
  assert.deepEqual(alerts, []);
  const now = Date.now() + 61000;
  t.mock.method(Date, 'now', () => now);
  f.state.before = (m) => (m === 'ping' ? null : undefined);
  fire();
  await eventually(() => alerts.length > 0);
  assert.deepEqual(alerts, ['norn 客户端与 herdr 断开连接']);
});
for (const gap of [false, true])
  test('new binding persists and releases the old stream before reopening ' + gap, async (t) => {
    const f = await setup(t);
    const { process } = await f.runtime.start(f.spec, 'op');
    await f.runtime.deliver(process, input);
    f.state.pause(log, 'invalid_record');
    if (gap) f.state.gap(log, 32);
    await f.runtime.collect().catch(() => {});
    assert.equal(f.runtime.store.get('process', process)?.recovery, 'new_binding');
    let lost = true;
    f.state.after = (method, res) => {
      if (method === 'agent.events.open' && lost) {
        lost = false;
        return null;
      }
    };
    await assert.rejects(f.runtime.retry(process));
    await f.restart();
    await f.runtime.retry(process);
    const p = f.runtime.store.get('process', process)!;
    assert.notEqual(p.log, log);
    const attempts = f.api.requests.filter((r) => r.method === 'agent.events.open' && r.params.instance !== process);
    assert.ok(attempts.length >= 2);
    assert.equal(new Set(attempts.map((r) => r.params.instance)).size, 1);
    assert.equal(attempts[0].params.start, 'process');
    assert.equal(attempts[0].params.session_id, 'session-1');
    assert.ok(f.api.requests.findIndex((r) => r.method === 'agent.events.close') < f.api.requests.indexOf(attempts[0]));
    assert.equal(f.runtime.store.read().filter((r) => r.type === 'journal' && r.status === 'gap').length, 1);
    assert.deepEqual(
      f.runtime.store
        .read()
        .filter((e) => e.type === 'turn.ended')
        .map((e) => [e.reason, e.deliveries]),
      [['unconfirmed', ['one']]],
    );
    assert.deepEqual(await f.runtime.deliver(process, { ...input, id: 'next' }), { delivered: true });
    await f.runtime.detach(process);
    assert.equal(
      f.api.requests.filter((r) => r.method === 'agent.events.close').at(-1)?.params.instance,
      attempts[0].params.instance,
    );
  });
test('permanent replacement rejection stops reopening but observes disappearance', async (t) => {
  const f = await setup(t);
  const { process } = await f.runtime.start(f.spec, 'op');
  await f.runtime.deliver(process, input);
  f.state.pause(log, 'file_truncated');
  await f.runtime.collect().catch(() => {});
  f.state.before = (m) => (m === 'agent.events.open' ? { error: { code: 'history_conflict' } } : undefined);
  await assert.rejects(f.runtime.retry(process));
  await assert.rejects(f.runtime.retry(process));
  assert.equal(f.api.requests.filter((r) => r.method === 'agent.events.close').length, 1);
  assert.equal(f.state.agents[0].remote_answers, false);
  assert.equal(f.runtime.store.read().filter((e) => e.type === 'journal' && e.reason === 'history_conflict').length, 1);
  f.state.agents.length = 0;
  await f.runtime.retry(process);
  assert.deepEqual(
    f.runtime.store
      .read()
      .filter((e) => e.type === 'exited')
      .map((e) => e.deliveries),
    [['one']],
  );
});
test('journal peer wakes on initial sampling, handoff verification and hook lifecycle', async (t) => {
  const f = await setup(t);
  f.state.holdSamples = true;
  const { process } = await f.runtime.start(f.spec, 'op');
  const sample = () => f.runtime.store.get('process', process)!;
  assert.equal(sample().streamPause, 'not_sampled');
  f.state.pause(log, null);
  await f.runtime.collect();
  f.state.info.server_instance = 'new';
  await f.runtime.collect().catch(() => {});
  assert.equal(sample().streamPause, 'not_sampled');
  f.state.pause(log, null);
  f.state.interrupt(log);
  await f.runtime.collect().catch(() => {});
  assert.equal(sample().unverified, true);
  f.state.verify(log);
  await f.runtime.collect();
  const detail = { kind: 'permission', id: 4, tool_name: 'Run', input_preview: 'hello', decisions: ['allow'] };
  f.state.report(log, detail);
  f.state.report(log, detail);
  await f.runtime.collect();
  assert.equal(f.api.requests.find((r) => r.method === 'agent.requests')?.params.target, f.state.agents[0].pane_id);
  assert.deepEqual(sample().requests, ['4']);
  await f.runtime.answer(process, '4', { decision: 'allow' });
  await f.runtime.collect();
  assert.deepEqual(
    f.state.pages.get(log)?.map((e) => e.event.action),
    ['request_open', 'request_withdraw'],
  );
  assert.deepEqual(
    f.runtime.store
      .read()
      .filter((e) => e.type.startsWith('request.'))
      .map((e) => e.type),
    ['request.opened', 'request.closed'],
  );
});
test('a repeated corrupt boundary stops replacing streams and still detects exit', async (t) => {
  const f = await setup(t);
  const { process } = await f.runtime.start(f.spec, 'op');
  const fail = async (id: string) => {
    f.state.pause(id, 'invalid_record');
    f.state.gap(id, 32);
    await f.runtime.collect().catch(() => {});
    assert.equal(f.runtime.store.get('process', process)?.recovery, 'new_binding');
  };
  await fail(log);
  await f.runtime.retry(process);
  const next = f.runtime.store.get('process', process)!.log!;
  assert.notEqual(next, log);
  await fail(next);
  await f.restart();
  await assert.rejects(f.runtime.retry(process), /invalid_record/);
  await assert.rejects(f.runtime.retry(process), /invalid_record/);
  assert.equal(f.runtime.store.get('process', process)?.log, next);
  assert.equal(f.runtime.store.read().filter((e) => e.type === 'journal' && e.status === 'gap').length, 1);
  f.state.agents.length = 0;
  await f.runtime.retry(process);
  assert.equal(f.runtime.store.read().filter((e) => e.type === 'exited').length, 1);
});
function repliesOf(f: Setup) {
  return f.runtime.store.read().flatMap((e) => (e.type === 'reply' ? [[e.phase, e.text]] : []));
}
test('the records of another conversation of the agent that cannot be read either are reported too', async (t) => {
  const { f, a, look, record, breakStreams, told } = await unreadable(t);
  await breakStreams();
  assert.equal(told(), 1);
  a.agent_session.value = 'session-2';
  for (let i = 0; i < 6; i++) await look();
  assert.equal(record().session, 'session-2');
  assert.equal(told(), 2);
});
test('a stream that an earlier release left with the same fault is reported too', async (t) => {
  const { f, look, record, breakStreams, told } = await unreadable(t);
  await breakStreams();
  // That release did not keep whether it reported the fault, since it never did.
  const p = record();
  f.runtime.store.tx(() => {
    p.replacedFault = { reason: p.replacedFault!.reason };
    f.runtime.store.save(p);
  });
  await f.restart();
  await look();
  await look();
  assert.equal(told(), 2);
});
for (const how of ['a herdr handoff', 'a restart of both'])
  test('unreadable records give all their replies once a herdr that reads them took over with ' + how, async (t) => {
    const { f, process, look, record, breakStreams, told } = await unreadable(t);
    await breakStreams();
    const { log: stuck } = record();
    await assert.rejects(f.runtime.deliver(process, input), { code: 'runtime_unreachable' });
    f.state.after = () => undefined;
    if (how === 'a restart of both') await f.restart();
    f.state.info.server_instance = 'next';
    // It publishes what the agent said since the CLI started, in the stream that was open all the time.
    f.state.pages.set(stuck!, [reply(1), end(2)]);
    f.state.pause(stuck!, null);
    await look();
    assert.equal(record().log, stuck);
    assert.deepEqual(repliesOf(f), [['progress', 'hello']]);
    assert.deepEqual(await f.runtime.deliver(process, input), { delivered: true });
    // Another fault after that is another one to tell.
    assert.equal(told(), 1);
    await breakStreams();
    assert.equal(told(), 2);
  });
test('a reader that recovers by itself once the records are readable', async (t) => {
  const f = await setup(t, true);
  const a = agent(1);
  f.state.agents.push(a);
  const { process } = await f.runtime.attach(await select(f.runtime, a.pane_id), 'op');
  const record = () => f.runtime.store.get('process', process)!;
  // The state that a repeated fault leaves (see above), without the waits between the looks of the reader.
  await f.runtime.stop();
  const db = new DatabaseSync(f.file);
  const saved = JSON.parse(String(db.prepare('select record from processes').get()!.record));
  Object.assign(saved, {
    recovery: 'new_binding',
    streamPause: 'unverified_thread',
    replacedFault: { reason: 'unverified_thread', told: true },
  });
  db.prepare('update processes set record=?').run(JSON.stringify(saved));
  db.close();
  f.state.pause(log, 'unverified_thread');
  await f.restart();
  await eventually(() => f.state.waits.has(log));
  f.state.pages.set(log, [reply(1), end(2)]);
  f.state.pause(log, null);
  await eventually(() => repliesOf(f).length > 0 && !record().recovery);
  assert.deepEqual(await f.runtime.deliver(process, input), { delivered: true });
});
test('the log of a client gets one line for a fault that goes on, and another for another fault', async (t) => {
  const { f, record, breakStreams } = await unreadable(t);
  await breakStreams();
  const lines = f.logs.length;
  for (let i = 0; i < 5; i++) await f.runtime.collect().catch(() => {});
  assert.equal(f.logs.length, lines);
  f.state.pause(record().log!, 'invalid_record');
  for (let i = 0; i < 5; i++) await f.runtime.collect().catch(() => {});
  assert.equal(f.logs.length, lines + 1);
});
