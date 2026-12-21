import { fixtureCommands } from '../testing/fixtures.ts';
import test from 'node:test';
import { Commands } from './commands.ts';
import { assert } from '../testing/fixtures.ts';
import type { Caller } from './commands.ts';
import type { Machine } from '../machines/contracts.ts';

// The registry of the norn commands: what an agent reads when it runs a command that is not there, one that needs an agent or a session
// it does not have, and one that a plugin's guard refuses. The session layer is a stand-in that holds the agent a1 of machine m in the
// session s1 and no other agent, so that each test names the caller it needs.

const machine: Machine = { id: 'm', name: 'machine-a', enabled: true, runtime: 'herdr' } as Machine;
const sessions = {
  caller: (machineId: string, ref: string) =>
    machineId === 'm' && ref === 'a1'
      ? { session: 's1', labels: { plugin: 'topics', topic: 't1' } }
      : (() => {
          throw Error('Agent 进程已失效');
        })(),
};

// A registry with one command of each need, each answering with the caller it was given.
function registry() {
  const commands = fixtureCommands(new Commands({ sessions }), sessions, (_, ref) => ref === 'w9:p9');
  const answer = (caller: Caller) => ({
    agent: caller.agent ?? caller.process ?? null,
    session: caller.session ?? null,
  });
  commands.register('tasks', 'end', { needs: 'session', words: 'norn task', run: answer });
  commands.register('tasks', 'bind', { needs: 'agent', words: 'norn task', run: answer });
  commands.register('reports', 'end', { needs: 'session', words: 'norn report', run: answer });
  commands.register('skills', 'list', { needs: 'machine', words: 'norn skill', run: answer });
  commands.register('services', 'list', { needs: 'nothing', words: 'norn call', run: answer });
  return commands;
}

// The message that a command is refused with.
async function refusal(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (e) {
    return (e as Error).message;
  }
  assert.fail('the command was not refused');
}

test('a command that no module registered is refused with its operation, whoever runs it', async () => {
  const commands = registry();
  assert.equal(await refusal(commands.run(machine, 'tasks', 'nope', { agent: 'a1' })), '未知的操作：nope');
  assert.equal(await refusal(commands.run(machine, 'notes', 'end', { agent: 'a1' })), '未知的操作：end');
});

test('a command that needs a session, run by an agent that no session holds, is refused with the one text for that, which states only the fact and names the command in the words that its module registered; the agent of a session runs it', async () => {
  const commands = registry();
  assert.equal(
    await refusal(commands.run(machine, 'tasks', 'end', { agent: 'w9:p9' })),
    '这个 Agent 不属于 Bridge 的任何会话：norn task 要由会话里的 Agent 运行',
  );
  assert.equal(
    await refusal(commands.run(machine, 'reports', 'end', { agent: 'w9:p9' })),
    '这个 Agent 不属于 Bridge 的任何会话：norn report 要由会话里的 Agent 运行',
  );
  assert.deepEqual(await commands.run(machine, 'tasks', 'end', { agent: 'a1' }), { agent: 'a1', session: 's1' });
  assert.deepEqual(await commands.run(machine, 'tasks', 'bind', { agent: 'w9:p9' }), { agent: 'w9:p9', session: null });
});

test('a command that needs nothing runs without the reference of an agent, also from a machine that Bridge disconnected; one that needs the machine runs without a reference, but not from such a machine; one that needs an agent does not run without one', async () => {
  const commands = registry();
  const disconnected = { ...machine, enabled: false };
  assert.deepEqual(await commands.run(machine, 'services', 'list', {}), { agent: null, session: null });
  assert.deepEqual(await commands.run(disconnected, 'services', 'list', {}), { agent: null, session: null });
  assert.deepEqual(await commands.run(machine, 'skills', 'list', {}), { agent: null, session: null });
  assert.equal(await refusal(commands.run(disconnected, 'skills', 'list', {})), 'Bridge 已断开机器 machine-a 的桥接');
  assert.equal(
    await refusal(commands.run(machine, 'tasks', 'bind', {})),
    '缺少 Agent 的引用：norn task 要由运行时里的 Agent 运行',
  );
  assert.equal(
    await refusal(commands.run(disconnected, 'tasks', 'bind', { agent: 'a1' })),
    'Bridge 已断开机器 machine-a 的桥接',
  );
});

test('a guard that a plugin adds to a command refuses it with the guard’s text before the command runs; a guard that finds nothing to refuse lets it run', async () => {
  const commands = fixtureCommands(new Commands({ sessions }), sessions, (_, ref) => ref === 'w9:p9');
  const ran: string[] = [];
  commands.register('messages', 'send', {
    needs: 'session',
    words: 'norn message',
    run: (caller) => {
      ran.push(caller.process!);
      return { sent: true };
    },
  });
  commands.guard('messages', (caller) =>
    caller.labels?.plugin === 'topics' ? '后台会话里的 Agent 不能起草消息' : undefined,
  );
  assert.equal(
    await refusal(commands.run(machine, 'messages', 'send', { agent: 'a1' })),
    '后台会话里的 Agent 不能起草消息',
  );
  assert.deepEqual(ran, []);

  const open = fixtureCommands(new Commands({ sessions }), sessions, (_, ref) => ref === 'w9:p9');
  open.register('messages', 'send', {
    needs: 'session',
    words: 'norn message',
    run: (caller) => {
      ran.push(caller.process!);
      return { sent: true };
    },
  });
  open.guard('messages', () => undefined);
  assert.deepEqual(await open.run(machine, 'messages', 'send', { agent: 'a1' }), { sent: true });
  assert.deepEqual(ran, ['a1']);
});
