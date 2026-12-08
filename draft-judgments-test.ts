// Tests of draft-judgments.ts (see package.json); run with node --test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Judgments } from './messages/draft-judgments.ts';

test('a held draft is judging until its judgment or a change of state, and holding it again changes nothing', () => {
  const j = new Judgments(':memory:');
  j.hold('d1', 'task-1', 100);
  j.hold('d1', 'task-1', 999);
  assert.deepEqual(j.get('d1'), {
    delivery: 'd1',
    task: 'task-1',
    createdAt: 100,
    state: 'judging',
    judgment: null,
    correctedAt: null,
  });
  assert.equal(j.get('unknown'), undefined);
});

test('a judgment is kept with its reason, whether it was a dry run and when, and moves the draft to the state given', () => {
  const j = new Judgments(':memory:');
  j.hold('d1', 'task-1', 100);
  j.judge('d1', { send: false, reason: '所有者常改这类消息', dryRun: true, at: 150 }, 'asking');
  assert.deepEqual(j.get('d1')?.judgment, { send: false, reason: '所有者常改这类消息', dryRun: true, at: 150 });
  assert.equal(j.get('d1')?.state, 'asking');
  j.setState('d1', 'asked');
  assert.equal(j.get('d1')?.state, 'asked');
});

test('a correction is recorded once, with the time of the first click', () => {
  const j = new Judgments(':memory:');
  j.hold('d1', 'task-1', 100);
  j.correct('d1', 200);
  j.correct('d1', 300);
  assert.equal(j.get('d1')?.correctedAt, 200);
});

test('the drafts in some states come oldest first', () => {
  const j = new Judgments(':memory:');
  j.hold('late', 't', 300);
  j.hold('early', 't', 100);
  j.hold('done', 't', 200);
  j.setState('done', 'asked');
  assert.deepEqual(
    j.inStates('judging', 'asking').map((r) => r.delivery),
    ['early', 'late'],
  );
});

test('everything survives opening the database again', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-judgments-')),
    file = path.join(dir, 'tasks.db');
  try {
    const first = new Judgments(file);
    first.hold('d1', 'task-1', 100);
    first.judge('d1', { send: true, reason: '通知', dryRun: false, at: 120 }, 'sent');
    first.correct('d1', 130);
    const second = new Judgments(file);
    assert.deepEqual(second.get('d1'), {
      delivery: 'd1',
      task: 'task-1',
      createdAt: 100,
      state: 'sent',
      judgment: { send: true, reason: '通知', dryRun: false, at: 120 },
      correctedAt: 130,
    });
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});
