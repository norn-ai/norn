// Tests of network.ts, the control plane's side of the agent network (see package.json); run with node --test.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Network, noticeKeepMs } from './network.ts';
import { Store } from '../server/storage.ts';
import { forwardLimitMs } from './link.ts';
import type { Call } from './operations.ts';
import type { CallNotice } from './link.ts';
import type { Machine } from './contracts.ts';

const hour = 3600000;
// An error as an assertion reads it, with the code that Bridge puts on it.
type Thrown = Error & { code?: string };
const refusal = (code: string, message: string) => (e: Thrown) => {
  assert.equal(e.message, message);
  assert.equal(e.code, code);
  return true;
};
// One request that the control plane sent to the client of a machine: the machine's name, the method, its params and its options.
type Sent = { machine: string; method: string; params: Record<string, unknown>; options: unknown };
// What a fake client answers: a result, or an error with these fields.
type Answer = { result: unknown } | { error: object };
const ok = { result: { response: { result: { type: 'ok' } } } };
const notice = (callId: number): CallNotice => ({
  pane_id: 'w1:p1',
  agent: 'claude',
  call_id: callId,
  text: `[herdr] call ${callId} finished: codex agent reviewer@machine-a (pane w1:p2@machine-a) ended its turn with a reply.`,
});

// A Network over the state in dir (a new temporary one unless given) with the machines machine-a and machine-b, both enabled and
// with their clients in. A request to a client is recorded in sent and answered with what answers(machine name, method) gives, ok by
// default; the clients that are in are the ids in online, and the clock is now.
function fixture(dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-network-'))) {
  const store = new Store(dir);
  if (!store.data.machines.length) {
    store.data.machines.push(
      { id: 'm1', name: 'machine-a', enabled: true },
      { id: 'm2', name: 'machine-b', enabled: true },
    );
    store.save();
  }
  const sent: Sent[] = [];
  const f = {
    dir,
    store,
    sent,
    online: new Set(['m1', 'm2']),
    now: 1_000_000_000,
    answers: (_machine: string, _method: string): Answer => ok,
    machine: (name: string) => store.data.machines.find((m) => m.name === name)!,
  };
  const call = (async (m: Machine, method: string, params: Record<string, unknown>, options: unknown) => {
    sent.push({ machine: m.name, method, params, options });
    const answer = f.answers(m.name, method);
    if ('error' in answer) throw Object.assign(Error('raw'), answer.error);
    return answer.result;
  }) as unknown as Call;
  const network = new Network(store.machines, {
    call,
    online: (m) => f.online.has(m.id),
    now: () => f.now,
  });
  return Object.assign(f, { network });
}
const removeDir = (dir: string) => fs.rmSync(dir, { recursive: true, force: true });

test('a request that a Herdr hands its relay is forwarded by machine name to the client of that machine, with the time the request may take there, and resolves to the response of that Herdr', async () => {
  const f = fixture();
  try {
    const request = { id: 'cli:agent:read', method: 'agent.read', params: { target: 'reviewer', source: 'recent' } };
    const response = { id: 'cli:agent:read', result: { type: 'pane_read', read: { text: 'hi' } } };
    f.answers = () => ({ result: { response } });
    assert.deepEqual(await f.network.forward(f.machine('machine-b'), { machine: 'machine-a', request }), { response });
    const prompt = {
      id: 'x',
      method: 'agent.prompt',
      params: { target: 'reviewer', text: 'go', wait: { timeout_ms: 600000 } },
    };
    await f.network.forward(f.machine('machine-b'), { machine: 'machine-a', request: prompt });
    assert.deepEqual(f.sent, [
      {
        machine: 'machine-a',
        method: 'runRequest',
        params: { request },
        options: { timeoutMs: 300000 },
      },
      {
        machine: 'machine-a',
        method: 'runRequest',
        params: { request: prompt },
        options: { timeoutMs: 660000 },
      },
    ]);
  } finally {
    removeDir(f.dir);
  }
});

test('a forward for a machine that Bridge does not know is refused as unknown_machine, and one for a machine outside the network as offline, at once and without a request to any client', async () => {
  const f = fixture();
  try {
    const machineB = f.machine('machine-b'),
      request = { id: 'x', method: 'agent.get', params: { target: 'reviewer' } };
    await assert.rejects(
      f.network.forward(machineB, { machine: 'gpu9', request }),
      refusal('unknown_machine', 'Bridge 里没有叫 gpu9 的机器'),
    );
    f.online.delete('m1');
    await assert.rejects(
      f.network.forward(machineB, { machine: 'machine-a', request }),
      refusal('offline', '机器 machine-a 离线：它的 Bridge 客户端没有连上'),
    );
    f.online.add('m1');
    f.machine('machine-a').enabled = false;
    await assert.rejects(
      f.network.forward(machineB, { machine: 'machine-a', request }),
      refusal('offline', 'Bridge 已断开机器 machine-a 的桥接'),
    );
    // A machine that Bridge does not use is outside the network both ways.
    f.machine('machine-a').enabled = true;
    machineB.enabled = false;
    await assert.rejects(
      f.network.forward(machineB, { machine: 'machine-a', request }),
      refusal('offline', 'Bridge 已断开机器 machine-b 的桥接'),
    );
    machineB.enabled = true;
    for (const params of [
      {},
      { machine: 'machine-a' },
      { machine: 'machine-a', request: 'x' },
      { machine: 3, request },
      null,
    ])
      await assert.rejects(f.network.forward(machineB, params), refusal('invalid_params', '转发的请求无效'));
    assert.deepEqual(f.sent, []);
  } finally {
    removeDir(f.dir);
  }
});

test('a forward that the client of the target could not complete is refused as offline with why: its client left or dropped before the answer, its Herdr could not be reached or did not answer in time', async () => {
  const f = fixture();
  try {
    const machineB = f.machine('machine-b'),
      request = { id: 'x', method: 'agent.get', params: { target: 'reviewer' } };
    const fails = (error: object, message: string) => {
      f.answers = () => ({ error });
      return assert.rejects(
        f.network.forward(machineB, { machine: 'machine-a', request }),
        refusal('offline', message),
      );
    };
    await fails({ code: 'client_offline' }, '机器 machine-a 离线：它的 Bridge 客户端没有连上');
    await fails({ code: 'disconnected' }, 'machine-a 的 Bridge 客户端在回答之前断开了');
    await fails(
      { code: 'runtime_unreachable', message: '连不上 Herdr（/h/herdr.sock）：ENOENT' },
      'machine-a 的 Herdr 没有运行或者连不上：连不上 Herdr（/h/herdr.sock）：ENOENT',
    );
    await fails({ timedOut: true }, 'machine-a 的 Herdr 300 秒内没有回答');
    await fails({ code: 'timed_out' }, 'machine-a 的 Herdr 300 秒内没有回答');
    await fails(
      { code: 'herdr_invalid_response', message: 'Herdr 的回答不是 JSON 对象' },
      'machine-a：Herdr 的回答不是 JSON 对象',
    );
  } finally {
    removeDir(f.dir);
  }
});

test('the network listing holds the agents of every machine in the network as the runtime of each lists them now, each with its machine; a machine whose runtime does not answer is left out', async () => {
  const f = fixture();
  try {
    f.store.data.machines.push(
      { id: 'm3', name: 'machine-c', enabled: true },
      { id: 'm4', name: 'machine-d', enabled: false },
      { id: 'm5', name: 'machine-e', enabled: true },
    );
    f.online.add('m4');
    f.online.add('m5');
    const listed: Record<string, object[]> = {
      'machine-a': [{ pane_id: 'w1:p2', name: 'reviewer', agent: 'codex', agent_status: 'idle' }],
      'machine-b': [
        { pane_id: 'w1:p1', name: 'lead', agent: 'claude', agent_status: 'working' },
        { pane_id: 'w2:p1', agent: 'claude', agent_status: 'done' },
      ],
      'machine-c': [{ pane_id: 'w1:p1', name: 'away', agent: 'codex', agent_status: 'idle' }],
      'machine-d': [{ pane_id: 'w1:p1', name: 'off', agent: 'codex', agent_status: 'idle' }],
    };
    f.answers = (machine) =>
      machine === 'machine-e'
        ? { error: { code: 'runtime_refused', message: '运行时 other 没有 Agent 网络' } }
        : { result: { agents: listed[machine] } };
    assert.deepEqual(await f.network.listAgents(f.machine('machine-b')), {
      agents: [
        { pane_id: 'w1:p2', name: 'reviewer', agent: 'codex', agent_status: 'idle', machine: 'machine-a' },
        { pane_id: 'w1:p1', name: 'lead', agent: 'claude', agent_status: 'working', machine: 'machine-b' },
        { pane_id: 'w2:p1', agent: 'claude', agent_status: 'done', machine: 'machine-b' },
      ],
    });
    assert.deepEqual(
      f.sent.map((s) => [s.machine, s.method, s.params, s.options]),
      ['machine-a', 'machine-b', 'machine-e'].map((name) => [name, 'networkAgents', {}, { timeoutMs: 8000 }]),
    );
    f.sent.length = 0;
    f.machine('machine-b').enabled = false;
    await assert.rejects(
      async () => f.network.listAgents(f.machine('machine-b')),
      refusal('offline', 'Bridge 已断开机器 machine-b 的桥接'),
    );
    assert.deepEqual(f.sent, []);
  } finally {
    removeDir(f.dir);
  }
});

test('a notice for a machine in the network goes to its client, which hands it to its Herdr; an error of that Herdr ends the notice too, with a log line, and a machine that Bridge does not know is refused as unknown_machine', async () => {
  const f = fixture();
  try {
    const machineA = f.machine('machine-a');
    assert.deepEqual(await f.network.notice(machineA, { machine: 'machine-b', notice: notice(3) }), {});
    f.answers = () => ({
      result: { response: { id: 'relay:notice', error: { code: 'pane_not_found', message: 'pane w1:p1 not found' } } },
    });
    assert.deepEqual(await f.network.notice(machineA, { machine: 'machine-b', notice: notice(4) }), {});
    assert.deepEqual(f.sent, [
      {
        machine: 'machine-b',
        method: 'deliverNotice',
        params: { notice: notice(3) },
        options: { timeoutMs: 10000 },
      },
      {
        machine: 'machine-b',
        method: 'deliverNotice',
        params: { notice: notice(4) },
        options: { timeoutMs: 10000 },
      },
    ]);
    assert.deepEqual(f.store.data.notices, []);
    assert.deepEqual(
      f.store.data.logs.map((l) => [l.kind, l.level, l.message]),
      [
        [
          '跨机器调用',
          'error',
          'machine-b 的 Herdr 不收 pane w1:p1 的调用通知（pane_not_found：pane w1:p1 not found），通知已丢弃',
        ],
      ],
    );
    await assert.rejects(
      f.network.notice(machineA, { machine: 'gpu9', notice: notice(5) }),
      refusal('unknown_machine', 'Bridge 里没有叫 gpu9 的机器'),
    );
    for (const bad of [{}, { ...notice(6), call_id: 'x' }, { ...notice(6), text: 3 }, { ...notice(6), pane_id: '' }])
      await assert.rejects(
        f.network.notice(machineA, { machine: 'machine-b', notice: bad }),
        refusal('invalid_params', '调用通知无效'),
      );
    // Only the fields of a notice go on.
    await f.network.notice(machineA, { machine: 'machine-b', notice: { ...notice(7), extra: 'x' } });
    assert.deepEqual(f.sent.at(-1)!.params, { notice: notice(7) });
  } finally {
    removeDir(f.dir);
  }
});

test('a notice for a machine outside the network, or whose client cannot reach its Herdr, is kept in the state file; it survives a restart of the control plane and goes, oldest first, once the machine reconnects', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-network-'));
  const kept = (f: ReturnType<typeof fixture>) => f.store.data.notices.map((k) => k.notice.call_id);
  const sentIds = (f: ReturnType<typeof fixture>) => f.sent.map((s) => (s.params.notice as CallNotice).call_id);
  try {
    const before = fixture(dir);
    before.online.delete('m2');
    await before.network.notice(before.machine('machine-a'), { machine: 'machine-b', notice: notice(1) });
    await before.network.notice(before.machine('machine-a'), { machine: 'machine-b', notice: notice(2) });
    assert.deepEqual(before.sent, []);
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
    assert.deepEqual(
      saved.notices.map((k: { machineId: string; notice: CallNotice; keptAt: number }) => [
        k.machineId,
        k.notice.call_id,
        k.keptAt,
      ]),
      [
        ['m2', 1, before.now],
        ['m2', 2, before.now],
      ],
    );
    // One line when a machine starts to have notices kept, none for those that join them.
    assert.deepEqual(
      before.store.data.logs.map((l) => [l.kind, l.level, l.message]),
      [
        [
          '跨机器调用',
          'info',
          '机器 machine-b 离线：它的 Bridge 客户端没有连上；发给它的调用通知先留在 Bridge，它的 Herdr 能收时再送，最多留一天',
        ],
      ],
    );
    // A new control plane on the same state, an hour later, with the machine back. While notices are kept for it, a new one waits behind
    // them without a request of its own.
    const after = fixture(dir);
    after.now = before.now + hour;
    await after.network.notice(after.machine('machine-a'), { machine: 'machine-b', notice: notice(3) });
    assert.equal(after.sent.length, 0);
    assert.deepEqual(kept(after), [1, 2, 3]);
    // A delivery that fails stops the flush and keeps the rest.
    let deliveries = 0;
    after.answers = () => (++deliveries === 2 ? { error: { code: 'disconnected' } } : ok);
    await after.network.flush(after.machine('machine-b'));
    assert.deepEqual(sentIds(after), [1, 2]);
    assert.deepEqual(
      after.sent.map((s) => [s.machine, s.method]),
      [
        ['machine-b', 'deliverNotice'],
        ['machine-b', 'deliverNotice'],
      ],
    );
    assert.deepEqual(kept(after), [2, 3]);
    after.answers = () => ok;
    await after.network.flush(after.machine('machine-b'));
    assert.deepEqual(sentIds(after), [1, 2, 2, 3]);
    assert.deepEqual(kept(after), []);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')).notices, []);
    // A client that cannot reach its Herdr: the notice is kept, and why is logged.
    after.answers = () => ({
      error: { code: 'runtime_unreachable', message: '连不上 Herdr（/h/herdr.sock）：ENOENT' },
    });
    await after.network.notice(after.machine('machine-a'), { machine: 'machine-b', notice: notice(4) });
    assert.deepEqual(sentIds(after), [1, 2, 2, 3, 4]);
    assert.deepEqual(kept(after), [4]);
    assert.equal(
      after.store.data.logs.at(-1)!.message,
      'machine-b 的 Herdr 没有运行或者连不上：连不上 Herdr（/h/herdr.sock）：ENOENT；发给它的调用通知先留在 Bridge，它的 Herdr 能收时再送，最多留一天',
    );
    // A machine without kept notices gets no request from a flush, and one outside the network none either.
    await after.network.flush(after.machine('machine-a'));
    after.online.delete('m2');
    await after.network.flush(after.machine('machine-b'));
    assert.equal(after.sent.length, 5);
  } finally {
    removeDir(dir);
  }
});

test('a kept notice is dropped once it is a day old, before any delivery, with a log line per machine; younger ones stay', async () => {
  const f = fixture();
  try {
    const t0 = f.now;
    f.online.delete('m2');
    await f.network.notice(f.machine('machine-a'), { machine: 'machine-b', notice: notice(1) });
    await f.network.notice(f.machine('machine-a'), { machine: 'machine-b', notice: notice(2) });
    f.now = t0 + hour;
    await f.network.notice(f.machine('machine-a'), { machine: 'machine-b', notice: notice(3) });
    f.now = t0 + noticeKeepMs - 1;
    await f.network.flush(f.machine('machine-a'));
    assert.equal(f.store.data.notices.length, 3);
    // Any flush drops what is a day old, also that of another machine.
    f.now = t0 + noticeKeepMs;
    await f.network.flush(f.machine('machine-a'));
    assert.deepEqual(
      f.store.data.notices.map((k) => k.notice.call_id),
      [3],
    );
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.dir, 'state.json'), 'utf8')).notices.length, 1);
    assert.equal(f.store.data.logs.at(-1)!.message, 'machine-b 一天内没有收下 2 条调用通知，已丢弃');
    f.online.add('m2');
    f.now = t0 + hour + noticeKeepMs;
    await f.network.flush(f.machine('machine-b'));
    assert.deepEqual(f.sent, []);
    assert.deepEqual(f.store.data.notices, []);
  } finally {
    removeDir(f.dir);
  }
});

test('a forward may take the timeout that its request names plus a minute, a day when it waits without one, and five minutes otherwise, never more than a day', () => {
  const minute = 60000,
    day = 24 * 60 * minute;
  assert.equal(forwardLimitMs({ method: 'agent.read', params: { target: 'x' } }), 5 * minute);
  assert.equal(forwardLimitMs({ method: 'agent.start_in_new_workspace', params: { timeout_ms: 30000 } }), 90000);
  assert.equal(forwardLimitMs({ method: 'agent.prompt', params: { wait: { timeout_ms: 0 } } }), minute);
  assert.equal(forwardLimitMs({ method: 'agent.prompt', params: { wait: { until: ['idle'] } } }), day);
  assert.equal(forwardLimitMs({ method: 'agent.prompt', params: { wait: { timeout_ms: null } } }), day);
  assert.equal(forwardLimitMs({ method: 'agent.prompt', params: { wait: { timeout_ms: 1e15 } } }), day);
  for (const odd of [null, 'x', {}, { params: 3 }, { params: { timeout_ms: -1 } }, { params: { timeout_ms: '9' } }])
    assert.equal(forwardLimitMs(odd), 5 * minute);
});

test('a flush for a machine whose flush has not finished yet is that same flush, so that polls do not pile up behind a slow delivery', async () => {
  const f = fixture();
  try {
    f.online.delete('m2');
    await f.network.notice(f.machine('machine-a'), { machine: 'machine-b', notice: notice(1) });
    f.online.add('m2');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const call = f.network.deps.call;
    f.network.deps.call = (async (...args: Parameters<Call>) => {
      await gate;
      return call(...args);
    }) as Call;
    const first = f.network.flush(f.machine('machine-b'));
    const second = f.network.flush(f.machine('machine-b'));
    assert.equal(second, first);
    release();
    await first;
    assert.equal(f.sent.length, 1);
    assert.deepEqual(f.store.data.notices, []);
    // Once it finished, a flush is a new one.
    assert.notEqual(f.network.flush(f.machine('machine-b')), first);
  } finally {
    removeDir(f.dir);
  }
});
test('notice retries back off and expire offline after one day without another network call', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  try {
    f.answers = () => ({ error: { code: 'disconnected' } });
    const tick = async (ms: number) => {
      f.now += ms;
      t.mock.timers.tick(ms);
      await new Promise((r) => setImmediate(r));
    };
    await f.network.notice(f.machine('machine-a'), { machine: 'machine-b', notice: notice(1) });
    assert.equal(f.sent.length, 1);
    await tick(999);
    assert.equal(f.sent.length, 1);
    await tick(1);
    assert.equal(f.sent.length, 2);
    await tick(1999);
    assert.equal(f.sent.length, 2);
    await tick(1);
    assert.equal(f.sent.length, 3);
    f.online.delete('m2');
    await tick(4000);
    await tick(noticeKeepMs - 7001);
    assert.equal(f.store.data.notices.length, 1);
    await tick(1);
    assert.deepEqual(f.store.data.notices, []);
    assert.equal(f.sent.length, 3);
  } finally {
    f.network.stop();
    removeDir(f.dir);
  }
});
