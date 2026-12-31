import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve } from '../machines/client.ts';
import type { ControlApi, Peer } from '../machines/link.ts';
import { fakeCaller } from '../testing/fake-runtime.ts';
import { main } from './command.ts';

test('goal arguments reach the goals socket with repeated options and caller identity outside the body', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'goal-cli-')),
    socket = join(dir, 'client.sock');
  const calls: any[] = [];
  const peer = {
    call: async (method: string, params: unknown) => {
      calls.push({ method, params });
      return { goals: [] };
    },
  } as unknown as Peer<ControlApi>;
  const client = await serve(socket, () => peer, fakeCaller);
  t.after(() => {
    client.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const run = (...args: string[]) =>
    main([...args, '--agent', 'a1'], {
      env: { BRIDGE_CLIENT_SOCKET: socket },
      stdout: { write: () => {} },
      stderr: { write: () => {} },
    });
  assert.equal(await run(), 0);
  assert.equal(
    await run('todo', '--who', 'owner', '--text', '是否继续', '--option', '继续', '--option=暂停', '--id', 'g'),
    0,
  );
  assert.deepEqual(
    calls.map((c) => c.method),
    ['goals', 'goals'],
  );
  assert.equal(calls[0].params.op, 'show');
  assert.deepEqual(calls[1].params, {
    op: 'todo',
    body: { id: 'g', who: 'owner', text: '是否继续', options: ['继续', '暂停'] },
    caller: { agent: 'a1' },
  });
  for (const args of [
    ['head'],
    ['list', '--id', 'x'],
    ['end', '--reason', 'x'],
    ['end', '--achieved', '--dropped', '--reason', 'x'],
    ['done', '--todo', 'x', '--extra'],
  ])
    assert.equal(await run(...args), 2);
  assert.equal(calls.length, 2);
  assert.equal(await run('lead', '--id', 'g'), 0);
  assert.equal(await run('unlead'), 0);
  assert.deepEqual(
    calls.slice(-2).map((c) => c.params.op),
    ['lead', 'unlead'],
  );
});

test('a decision by convention names the convention, and the output tells it from an answer of the owner', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'goal-cli-')),
    socket = join(dir, 'client.sock');
  const calls: any[] = [];
  const todo = (id: string, done: object) => ({ id, who: { kind: 'owner' }, text: '先发哪台', askedAt: 0, done });
  const decided = { by: 'resident', convention: '发布先灰度一台' };
  const goal = {
    id: 'g',
    name: '发布',
    goal: '交付',
    head: '',
    group: 'in_progress',
    todos: [todo('q1', { at: 1, answer: '先发一台', decided }), todo('q2', { at: 1, answer: '全部一起发' })],
    links: [],
    places: [],
  };
  const peer = {
    call: async (_method: string, params: any) => {
      calls.push([params.op, params.body]);
      return { goals: [goal] };
    },
  } as unknown as Peer<ControlApi>;
  const client = await serve(socket, () => peer, fakeCaller);
  t.after(() => {
    client.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let output = '';
  const args = ['done', '--todo', 'q1', '--answer', '先发一台', '--convention', '发布先灰度一台', '--agent', 'a1'];
  const code = await main(args, {
    env: { BRIDGE_CLIENT_SOCKET: socket },
    stdout: { write: (text: string) => void (output += text) },
    stderr: { write: () => {} },
  });
  assert.equal(code, 0);
  assert.deepEqual(calls, [['done', { todo: 'q1', answer: '先发一台', convention: '发布先灰度一台' }]]);
  const [first, second] = output.split('\n').filter((line) => line.includes('先发哪台'));
  assert.match(first, /先发一台.*常驻 Agent.*发布先灰度一台/);
  assert.doesNotMatch(second, /约定/);
});

test('names are passed through, and the output marks sessions that still lack one', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'goal-cli-')),
    socket = join(dir, 'client.sock');
  const calls: any[] = [];
  const goal = {
    id: 'g',
    name: '发布',
    goal: '交付',
    head: '',
    group: 'in_progress',
    todos: [],
    links: [],
    places: [
      { topicId: 't1', title: '看看为啥', label: '主要开发' },
      { topicId: 't2', title: '再看看' },
    ],
  };
  const peer = {
    call: async (_method: string, params: unknown) => {
      calls.push(params);
      return { goals: [goal] };
    },
  } as unknown as Peer<ControlApi>;
  const client = await serve(socket, () => peer, fakeCaller);
  t.after(() => {
    client.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let output = '';
  const run = (...args: string[]) => {
    output = '';
    return main([...args, '--agent', 'a1'], {
      env: { BRIDGE_CLIENT_SOCKET: socket },
      stdout: { write: (text: string) => void (output += text) },
      stderr: { write: () => {} },
    });
  };
  assert.equal(await run('label', '--text', '评审 !310', '--topic', 't2', '--id', 'g'), 0);
  assert.equal(await run('join', '--topic', 't2', '--id', 'g', '--label=主要开发'), 0);
  assert.deepEqual(
    calls.map((c) => [c.op, c.body]),
    [
      ['label', { text: '评审 !310', topic: 't2', id: 'g' }],
      ['join', { topic: 't2', id: 'g', label: '主要开发' }],
    ],
  );
  assert.equal(await run('label', '--id', 'g'), 2);
  assert.equal(await run(), 0);
  assert.match(output, /t1 看看为啥.*主要开发/);
  assert.match(output, /t2 再看看.*未命名/);
  assert.equal(await run('show', '--json'), 0);
  assert.deepEqual(
    JSON.parse(output).goals[0].places.map((p: any) => p.label),
    ['主要开发', undefined],
  );
});
