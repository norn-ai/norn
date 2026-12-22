import test from 'node:test';
import assert from 'node:assert/strict';
import { assess } from './preflight.ts';

// Generation two is a fixture for the proposed capabilities, not a claim about installed services.
function info() {
  const common = { ready: true, failures: [], ownership: true, public_messages: true, answerable: [] };
  const interactive = {
    ...common,
    mode: 'interactive',
    progress: true,
    final: false,
    complete: false,
    cancel: false,
    tools: false,
    complete_paused: 'status_evidence_and_transcript_drain_pending',
  };
  return {
    server_instance: 'server',
    generation: 2,
    control: 'agent.control',
    max_wait_ms: 25000,
    wait_while_paused: true,
    log_id: 'log',
    replay_range: [1, 4],
    durable_accept: true,
    continuous_replay: true,
    ack: true,
    handoff: true,
    ready: true,
    active: [
      {
        cli: 'codex',
        session_id: 'conversation',
        instance: 'i',
        terminal_id: 't',
        generation: 'stream',
        cli_version: null,
      },
    ],
    registered: ['t'],
    retiring: [],
    exited: [],
    integrations: {
      claude: {
        ...interactive,
        format: 'assistant.text',
        owner_evidence: 'interactive_session_registry',
        identity: ['sessionId', 'uuid', 'apiBlockIndex'],
      },
      codex: {
        ...common,
        format: 'event_msg.item_completed',
        owner_evidence: 'writable_transcript',
        identity: ['thread_id', 'turn_id', 'item.id'],
        progress: ['commentary', 'delivery=async', 'final_answer before joined input'],
        final: 'final_answer + task_complete',
        complete: 'task_complete',
        cancel: 'turn_aborted',
        tools: 'CommandExecution',
      },
      agy: {
        ...interactive,
        format: 'PLANNER_RESPONSE.content',
        owner_evidence: 'writable_presence_lock',
        identity: ['session', 'step_index'],
        launch_options: ['--model', '--settings', '--conversation'],
        tool_start: false,
      },
    },
  };
}

test('a malformed replay range cannot certify a service', () => {
  assert.notEqual(assess('m', 'work', { ...info(), replay_range: [] }).status, 'ready');
});

test('exit history, empty logs and unregistered terminals do not gate a CLI', () => {
  const data = info();
  const result = assess('m', 'work', {
    ...data,
    replay_range: null,
    exited: [{ cli: 'agy', paused: 'old' }],
    active: [...data.active, { cli: 'codex', terminal_id: 'manual', cli_version: 'old', paused: 'checking' }],
  });
  assert.deepEqual(result.missing, []);
  assert.deepEqual(result.kinds, { claude: [], codex: [], agy: [] });
  assert.equal(result.status, 'ready');
  assert.equal(assess('m', 'work', { ...data, active: [], registered: [] }).status, 'ready');
  assert.deepEqual(assess('m', 'work', { ...data, retiring: data.active }).missing, ['retiring']);
});

test('missing integrations, evidence and registered failures are reported per kind', () => {
  const data = info();
  const check = (codex: unknown) => assess('m', 'work', { ...data, integrations: { ...data.integrations, codex } });
  assert.deepEqual(check(undefined).kinds.codex, ['integration']);
  assert.equal(check(undefined).status, 'partial');
  for (const key of [
    'format',
    'owner_evidence',
    'failures',
    'ownership',
    'public_messages',
    'identity',
    'progress',
    'final',
    'complete',
    'cancel',
    'tools',
    'answerable',
  ]) {
    assert.deepEqual(check({ ...data.integrations.codex, [key]: undefined }).kinds.codex, [key], key);
  }
  assert.deepEqual(
    check({
      ...data.integrations.codex,
      failures: [{ terminal_id: 't', reason: 'owner_changed', recovery: 'new_binding' }],
    }).kinds.codex,
    ['owner_changed'],
  );
  assert.deepEqual(assess('m', 'work', { ...data, generation: 1, ready: false }).kinds.claude, []);
  assert.deepEqual(assess('m', 'work', data).progressOnly, ['claude', 'agy']);
});

test('common capabilities and stream generations must be proved independently', () => {
  const data = info();
  for (const key of [
    'generation',
    'server_instance',
    'log_id',
    'durable_accept',
    'continuous_replay',
    'ack',
    'handoff',
    'ready',
    'replay_range',
    'registered',
    'active',
    'retiring',
  ]) {
    assert.deepEqual(assess('m', 'work', { ...data, [key]: undefined }).missing, [key], key);
  }
  for (const key of ['generation', 'instance', 'session_id']) {
    assert.deepEqual(
      assess('m', 'work', { ...data, active: [{ ...data.active[0], [key]: null }] }).kinds.codex,
      ['active'],
      key,
    );
  }
  for (const range of [
    [2, 1],
    [-1, 0],
    [1.2, 4],
    [1, 2, 3],
  ]) {
    assert.deepEqual(assess('m', 'work', { ...data, replay_range: range }).missing, ['replay_range']);
  }
});

test('progress mode requires interactive Claude or agy with the documented settlement gap', () => {
  const data = info();
  for (const [kind, fields] of [
    ['claude', { mode: 'batch' }],
    ['agy', { complete_paused: 'other' }],
    ['codex', {}],
  ] as const) {
    const result = assess('m', 'work', {
      ...data,
      integrations: { ...data.integrations, [kind]: { ...data.integrations.claude, ...fields } },
    });
    assert.equal(result.status, 'partial', kind);
    assert.equal(result.progressOnly.includes(kind), false);
    assert.ok(result.kinds[kind].includes('complete'));
  }
});
