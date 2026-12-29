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
