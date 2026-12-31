import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate, setTimeout } from 'node:timers/promises';
import { CommandWatch } from './command-watch.ts';
import type { WatchedCommand } from './command-watch.ts';
import type { ControlApi, Peer } from './link.ts';
import type { Kind } from './contracts.ts';

// What the client of a machine does with the hook of an agent that is about to run a command: which commands it asks the control plane
// about, and that whatever goes wrong lets the command run.

const release: WatchedCommand = { id: 'e1', words: ['deployctl', 'release'] };
const failure = (code: string) => Object.assign(Error(code), { code });

// A control plane that watches watched and stops every command that it is asked about, until a test puts something else in the place of what
// its functions do; asked holds what it was asked about commands, and stopped what it was told of those that agents read about instead.
function fixture({ watched = [release], waitMs = 200 }: { watched?: WatchedCommand[] | null; waitMs?: number } = {}) {
  const f = {
    watched,
    watch: async (): Promise<WatchedCommand[] | null> => f.watched,
    before: async (): Promise<string | null> => '先看条目',
    record: async (): Promise<boolean> => true,
    connected: true,
    asked: [] as { ids: string[]; context: string }[],
    stopped: [] as { ids: string[]; context: string }[],
  };
  const peer: Peer<ControlApi> = {
    call: (async (method: string, params: any) => {
      if (method === 'commandWatch') return { watched: await f.watch() };
      assert.ok(method === 'beforeCommand' || method === 'commandStopped', method);
      // The caller and the entries go to the control plane, and nothing of the command.
      assert.deepEqual(Object.keys(params).sort(), ['caller', 'context', 'entries']);
      assert.deepEqual(params.caller, { process: 'p1' });
      const about = { ids: params.entries, context: params.context };
      if (method === 'commandStopped') {
        f.stopped.push(about);
        return { recorded: await f.record() };
      }
      f.asked.push(about);
      return { stop: await f.before() };
    }) as Peer<ControlApi>['call'],
  };
  const watch_ = new CommandWatch({ peer: () => (f.connected ? peer : null), waitMs });
  const claude = (command: unknown, more: object = {}) => ({
    session_id: 's1',
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_input: { command },
    ...more,
  });
  const run = (kind: Kind, event: unknown, caller = async (): Promise<any> => ({ process: 'p1' })) =>
    watch_.answer(kind, typeof event === 'string' ? event : JSON.stringify(event), caller);
  return Object.assign(f, {
    watch_,
    claude,
    run,
    // Whether the control plane is asked when an agent runs command.
    async asks(command: string) {
      const before = f.asked.length;
      await run('claude', claude(command));
      return f.asked.length > before;
    },
  });
}

test('a command matches where the words of an entry stand next to each other in it, whatever stands before or after them', async () => {
  const f = fixture();
  assert.equal(await f.watch_.refresh(), true);
  for (const command of [
    'deployctl release',
    'deployctl release --zone a api',
    '  deployctl \t release api',
    'cd /srv && deployctl release api; echo done',
    'cd /srv\ndeployctl release api',
    'deployctl \\\n  release api',
    'sudo env REGION=a deployctl release api 2>&1 | tee log',
    'deployctl release api &',
    'deployctl release api -h db1',
  ])
    assert.equal(await f.asks(command), true, command);
  for (const command of [
    'ls',
    '',
    'deployctl',
    'deployctl list',
    'deployctl --zone a release',
    'deployctl releases',
    'mydeployctl release',
    'deployctl; release',
    'deployctl && release',
    'deployctl\nrelease',
    'Deployctl Release',
  ])
    assert.equal(await f.asks(command), false, command);
});

test('a command that only reads help is never asked about, but one beside it on the same line is', async () => {
  const f = fixture({ watched: [release, { id: 'e2', words: ['deployctl'] }] });
  await f.watch_.refresh();
  for (const command of [
    'deployctl release --help',
    'deployctl release api --help | less',
    'deployctl release -h',
    'deployctl release -h 2>&1 | head',
    'deployctl help release',
    'deployctl help',
  ])
    assert.equal(await f.asks(command), false, command);
  for (const command of ['deployctl release --help && deployctl release api', 'deployctl release api\nman --help'])
    assert.equal(await f.asks(command), true, command);
});

test('every entry that a command matches is asked about at once, each once', async () => {
  const f = fixture({
    watched: [release, { id: 'e1', words: ['deployctl', 'ship'] }, { id: 'e2', words: ['tee'] }],
  });
  await f.watch_.refresh();
  await f.run('claude', f.claude('deployctl release && deployctl ship | tee log'));
  assert.deepEqual(
    f.asked.map((x) => x.ids.sort()),
    [['e1', 'e2']],
  );
});

test('each kind of agent gives its event and takes a refusal in its own format', async () => {
  const f = fixture();
  await f.watch_.refresh();
  const denied = {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: '先看条目',
    },
  };
  // Claude Code: https://code.claude.com/docs/en/hooks.
  const claude = {
    session_id: 'c-1',
    transcript_path: '/home/u/.claude/projects/x/c-1.jsonl',
    cwd: '/work',
    permission_mode: 'bypassPermissions',
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'deployctl release api', description: '发布' },
    tool_use_id: 'toolu_1',
  };
  assert.deepEqual(JSON.parse((await f.run('claude', claude))!), denied);
  // Codex: the JSON schema of its PreToolUse input.
  const codex = {
    cwd: '/work',
    hook_event_name: 'PreToolUse',
    model: 'm',
    permission_mode: 'bypassPermissions',
    session_id: 'x-1',
    tool_input: { command: 'deployctl release api' },
    tool_name: 'Bash',
    tool_use_id: 'call_1',
    transcript_path: null,
    turn_id: 't',
  };
  assert.deepEqual(JSON.parse((await f.run('codex', codex))!), denied);
  // Antigravity: the guide to hooks that it carries.
  const agy = {
    conversationId: 'a-1',
    workspacePaths: ['/work'],
    transcriptPath: '/home/u/x.jsonl',
    hookEventName: 'PreToolUse',
    cwd: '/work',
    toolCall: { id: 'toolu_1', name: 'run_command', args: { CommandLine: 'deployctl release api', Cwd: '/work' } },
    stepIdx: 7,
  };
  assert.deepEqual(JSON.parse((await f.run('agy', agy))!), { decision: 'deny', reason: '先看条目' });
  assert.deepEqual(
    f.asked.map((x) => x.context),
    ['c-1', 'x-1', 'a-1'],
  );
});

test('a subagent is a context of its own, and so is a conversation once it was compacted', async () => {
  const f = fixture();
  await f.watch_.refresh();
  const contextOf = async (kind: Kind, event: object) => {
    await f.run(kind, event);
    return f.asked.at(-1)!.context;
  };
  for (const kind of ['claude', 'codex'] as const) {
    const main = f.claude('deployctl release'),
      sub = f.claude('deployctl release', { agent_id: 'sub-1', agent_type: 'worker' });
    const [mainContext, subContext] = [await contextOf(kind, main), await contextOf(kind, sub)];
    assert.notEqual(mainContext, subContext);
    assert.equal(await contextOf(kind, main), mainContext);

    // The agent reads nothing of the hook when its conversation is compacted.
    assert.equal(
      await f.run(kind, { session_id: 's1', hook_event_name: 'SessionStart', source: 'compact', cwd: '/work' }),
      null,
    );
    const compacted = await contextOf(kind, main);
    assert.notEqual(compacted, mainContext);
    assert.equal(await contextOf(kind, main), compacted);
    assert.equal(await contextOf(kind, sub), subContext);
  }
});

test('each compaction of a conversation makes a new context, also after the client started anew', async () => {
  const contexts: string[] = [];
  for (let client = 0; client < 2; client++) {
    const f = fixture();
    await f.watch_.refresh();
    for (let i = 0; i < 2; i++) {
      await f.run('claude', { session_id: 's1', hook_event_name: 'SessionStart', source: 'compact' });
      await f.run('claude', f.claude('deployctl release'));
    }
    contexts.push(...f.asked.map((x) => x.context));
  }
  assert.equal(contexts.length, 4);
  assert.equal(new Set(contexts).size, 4);
});

// How many elements the searches through arrays look at while work runs.
function searched(work: () => void) {
  const { includes, indexOf } = Array.prototype;
  let count = 0;
  const counting = (search: (...args: any[]) => any) =>
    function (this: unknown[], ...args: unknown[]) {
      count += this.length;
      return search.apply(this, args);
    };
  Object.assign(Array.prototype, { includes: counting(includes), indexOf: counting(indexOf) });
  try {
    work();
  } finally {
    Object.assign(Array.prototype, { includes, indexOf });
  }
  return count;
}

test('a command twice as long takes about twice the work to match, also when it is full of what is watched', async () => {
  const f = fixture();
  await f.watch_.refresh();
  // One command, as a long text in quotes is.
  const work = (times: number) => searched(() => void f.run('claude', f.claude('deployctl release '.repeat(times))));
  const [once, twice] = [work(1000), work(2000)];
  assert.ok(once > 0, '数到了查找的次数');
  assert.ok(twice <= 2.5 * once, `${once} → ${twice}`);
});

test('whatever goes wrong lets the command run: an event of an unknown format, no connection, a control plane that fails or does not answer in time, an agent that cannot be told', async () => {
  const f = fixture({ waitMs: 50 });
  await f.watch_.refresh();
  const match = f.claude('deployctl release');
  assert.ok(await f.run('claude', match));

  for (const event of [
    '',
    'not JSON',
    'null',
    '[]',
    '7',
    {},
    f.claude(undefined),
    f.claude(['deployctl', 'release']),
    { ...match, session_id: undefined },
    { ...match, review_only: true },
  ])
    for (const kind of ['claude', 'codex', 'agy'] as const)
      assert.equal(await f.run(kind, event), null, kind + JSON.stringify(event));

  const never = () => new Promise<never>(() => {});
  assert.equal(await f.run('claude', match, never), null);
  assert.equal(await f.run('claude', match, async () => Promise.reject(Error('没有这个 Agent'))), null);
  f.before = never;
  assert.equal(await f.run('claude', match), null);
  f.before = async () => Promise.reject(Error('数据库坏了'));
  assert.equal(await f.run('claude', match), null);
  f.before = async () => '先看条目';
  f.record = never;
  assert.equal(await f.run('claude', match), null);
  f.record = async () => Promise.reject(Error('数据库坏了'));
  assert.equal(await f.run('claude', match), null);
  f.record = async () => false;
  assert.equal(await f.run('claude', match), null);
  f.connected = false;
  assert.equal(await f.run('claude', match), null);
});

test('the control plane learns that an agent reads something instead of running its command only when that is so: not when nothing is against the command, and not when the time was up before, whatever still arrives then', async () => {
  const f = fixture({ waitMs: 100 });
  await f.watch_.refresh();
  const match = f.claude('deployctl release');
  assert.ok(await f.run('claude', match));
  assert.deepEqual(f.stopped, f.asked);
  assert.equal(f.stopped.length, 1);

  f.before = async () => null;
  assert.equal(await f.run('claude', match), null);
  assert.equal(f.stopped.length, 1);

  // The control plane answers after the command went on.
  const answer = Promise.withResolvers<string>();
  f.before = () => answer.promise;
  assert.equal(await f.run('claude', match), null);
  answer.resolve('先看条目');
  await setImmediate();
  assert.equal(f.stopped.length, 1);

  // The runtime finds the agent after the command went on, and then nobody is asked.
  const asked = f.asked.length;
  const caller = Promise.withResolvers<object>();
  assert.equal(await f.run('claude', match, () => caller.promise), null);
  caller.resolve({ process: 'p1' });
  await setImmediate();
  assert.deepEqual([f.asked.length, f.stopped.length], [asked, 1]);

  // Each step is in time by itself, but all of them share one limit.
  f.before = () => setTimeout(60, '先看条目');
  assert.equal(await f.run('claude', match, () => setTimeout(60, { process: 'p1' })), null);
  await setTimeout(60);
  assert.equal(f.stopped.length, 1);
});

test('what is watched follows the control plane: a new command counts from the next refresh on, turning the feature off ends it, and a refresh that fails keeps what was known', async () => {
  const f = fixture({ watched: null });
  assert.equal(await f.asks('deployctl release'), false);
  assert.equal(await f.watch_.refresh(), false);
  assert.equal(await f.asks('deployctl release'), false);

  // On without any command to watch yet, agents that start get the hook, for the commands to come.
  f.watched = [];
  assert.equal(await f.watch_.refresh(), true);
  assert.equal(await f.asks('deployctl release'), false);
  f.watched = [release];
  assert.equal(await f.watch_.refresh(), true);
  assert.equal(await f.asks('deployctl release'), true);

  f.connected = false;
  assert.equal(await f.watch_.refresh(), true);
  f.connected = true;
  assert.equal(await f.asks('deployctl release'), true);
  f.watched = null;
  assert.equal(await f.watch_.refresh(), false);
  assert.equal(await f.asks('deployctl release'), false);

  // A control plane from before the feature does not know the question.
  f.watched = [release];
  await f.watch_.refresh();
  f.watch = async () => Promise.reject(failure('unknown_method'));
  assert.equal(await f.watch_.refresh(), false);
});

test('while the client is connected it asks for the watched commands again and again, until the connection ends', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const f = fixture();
  let reads = 0;
  f.watch = async () => {
    reads++;
    return f.watched;
  };
  const connection = new AbortController();
  f.watch_.follow(connection.signal);
  assert.equal(reads, 1);
  t.mock.timers.tick(60_000);
  assert.ok(reads >= 2, '一分钟内至少再问一次');
  connection.abort();
  const before = reads;
  t.mock.timers.tick(600_000);
  assert.equal(reads, before);
});
