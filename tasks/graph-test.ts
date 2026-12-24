import test from 'node:test';
import { assert } from '../testing/fixtures.ts';
import { graphRoots, graphTree, rootKeys as rootKeysOf } from './graph.ts';
import type { ConsoleSchedule } from '../schedules/schedules.ts';
import type { SessionStatus } from '../sessions/session-types.ts';
import type { AskFacts, GraphFacts, TopicFacts } from './graph.ts';
import type { GraphNodeKey } from './graph-types.ts';

// How the root sessions and the trees under them follow from what the records say (see graph.ts): which relation hangs a session under
// which, which session is a root, and what the console reads of each tree.

const now = 1_000_000;

// A topic that a message opened at createdAt, with what fields changes.
const topic = (id: string, createdAt: number, fields: Partial<TopicFacts> = {}): TopicFacts => ({
  id,
  title: 'topic ' + id,
  bindingId: 'group',
  state: 'ready',
  taskState: 'open',
  createdAt,
  activeAt: createdAt,
  resident: false,
  adopted: false,
  viaApi: false,
  tookOverRun: false,
  askers: [],
  ...fields,
});

// An open background ask of nobody that is there, made at createdAt, with what fields changes.
const ask = (id: string, createdAt: number, fields: Partial<AskFacts> = {}): AskFacts => ({
  id,
  title: 'ask ' + id,
  bindingId: 'direct',
  state: 'open',
  createdAt,
  lastActiveAt: createdAt,
  ...fields,
});

// An automation task as Schedules.consoleList lists it, made at createdAt, that has not run yet, with what fields changes.
const schedule = (id: string, createdAt: number, fields: Partial<ConsoleSchedule> = {}): ConsoleSchedule => ({
  id,
  bindingId: 'group',
  mode: 'run',
  name: 'schedule ' + id,
  task: 'check the build',
  paused: false,
  createdBy: { api: true },
  createdAt,
  handledUntil: createdAt,
  count: 0,
  runs: [],
  trigger: 'cron',
  phrase: '每天 09:00',
  next: null,
  active: false,
  ...fields,
});

const facts = (given: Partial<GraphFacts>): GraphFacts => ({ topics: [], asks: [], schedules: [], ...given });

const rootsOf = (given: Partial<GraphFacts>) => graphRoots(facts(given), now);
const rootKeys = (given: Partial<GraphFacts>) => rootsOf(given).map((root) => root.node.key);
const rootAt = (given: Partial<GraphFacts>, key: GraphNodeKey) => rootsOf(given).find((root) => root.node.key === key)!;
// The tree that the node with key is in. The root that rootKeys gives each of its nodes is the root of the tree, whichever rule placed them.
const treeOf = (given: Partial<GraphFacts>, key: GraphNodeKey) => {
  const tree = graphTree(facts(given), key, now)!;
  const roots = rootKeysOf(facts(given));
  for (const node of tree.nodes) assert.equal(roots.get(node.key), tree.nodes[0].key);
  return tree;
};
// The edges of a tree in short, as "from kind to", with those outside the tree in parentheses.
const edgesOf = (given: Partial<GraphFacts>, key: GraphNodeKey) =>
  treeOf(given, key).edges.map(({ from, kind, to, tree }) => {
    const words = `${from} ${kind} ${to}`;
    return tree ? words : `(${words})`;
  });

test('a topic hangs under the topic or the background ask whose agent opened it', () => {
  const given = {
    topics: [topic('a', 1), topic('b', 2, { openedBy: { topic: 'a' } }), topic('c', 4, { openedBy: { ask: 'x' } })],
    asks: [ask('x', 3, { asker: { topic: 'b' } })],
  };
  assert.deepEqual(rootKeys(given), ['topic:a']);
  assert.deepEqual(edgesOf(given, 'topic:a'), [
    'topic:a opened topic:b',
    'topic:b asked ask:x',
    'ask:x opened topic:c',
  ]);
});

test('a topic hangs under the topic or the background ask that asked it in its chat', () => {
  const given = {
    topics: [topic('a', 1), topic('b', 2, { askers: [{ topic: 'a' }] }), topic('c', 4, { askers: [{ ask: 'x' }] })],
    asks: [ask('x', 3, { asker: { topic: 'a' } })],
  };
  assert.deepEqual(rootKeys(given), ['topic:a']);
  assert.deepEqual(edgesOf(given, 'topic:a'), ['topic:a asked topic:b', 'topic:a asked ask:x', 'ask:x asked topic:c']);
});

test('a background ask hangs under the topic or the background ask that asked it, and a delegation is told apart', () => {
  const given = {
    topics: [topic('a', 1)],
    asks: [
      ask('x', 2, { asker: { topic: 'a' } }),
      ask('y', 3, { asker: { ask: 'x' } }),
      ask('z', 4, { asker: { ask: 'y' }, delegated: true }),
    ],
  };
  assert.deepEqual(edgesOf(given, 'topic:a'), ['topic:a asked ask:x', 'ask:x asked ask:y', 'ask:y delegated ask:z']);
  assert.deepEqual(
    treeOf(given, 'topic:a').nodes.map((node) => node.delegated),
    [undefined, undefined, undefined, true],
  );
});

test('topics that hold the same task form a chain, each going on from the one just before it', () => {
  // Given out of order, since the chain follows when the topics were created and not where their records are.
  const given = {
    topics: [
      topic('c', 3, { taskId: 'task' }),
      topic('a', 1, { taskId: 'task' }),
      topic('other', 2, { taskId: 'another task' }),
      topic('b', 2, { taskId: 'task' }),
      topic('none', 4),
      topic('none either', 5),
    ],
  };
  assert.deepEqual(edgesOf(given, 'topic:a'), ['topic:a continued topic:b', 'topic:b continued topic:c']);
  assert.deepEqual(rootKeys(given).sort(), ['topic:a', 'topic:none', 'topic:none either', 'topic:other']);
});

test('a topic that a run of an automation task opened hangs under the task, and one that took over the session of the run goes on from it', () => {
  const given = {
    topics: [
      topic('opened', 2, { openedBy: { schedule: 's', run: 1 } }),
      topic('bound', 3, { openedBy: { schedule: 's', run: 1 }, tookOverRun: true }),
    ],
    schedules: [schedule('s', 1)],
  };
  assert.deepEqual(rootKeys(given), ['schedule:s']);
  assert.deepEqual(edgesOf(given, 'schedule:s'), [
    'schedule:s opened topic:opened',
    'schedule:s continued topic:bound',
  ]);
});

test('an automation task is always a root: the topic that it was made in and the topic that it goes into stay apart from it', () => {
  const given = {
    topics: [topic('t', 1)],
    schedules: [schedule('s', 2, { mode: 'into', topicId: 't', createdBy: { topicId: 't' } })],
  };
  assert.deepEqual(rootKeys(given), ['schedule:s', 'topic:t']);
  for (const key of ['schedule:s', 'topic:t'] as const) {
    assert.equal(rootAt(given, key).descendants, 0);
    assert.deepEqual(edgesOf(given, key), []);
  }
});

test('the topic of the resident agent is a root that takes no upstream and has nothing under it', () => {
  const given = {
    topics: [
      topic('a', 1, { taskId: 'task' }),
      topic('home', 2, {
        resident: true,
        taskId: 'task',
        openedBy: { topic: 'a' },
        askers: [{ topic: 'a' }],
      }),
      topic('opened', 3, { openedBy: { topic: 'home' } }),
      topic('asked', 4, { askers: [{ topic: 'home' }] }),
      // The nearest earlier topic with the task is that of the resident, which is nobody's upstream, so the one before it is.
      topic('later', 5, { taskId: 'task' }),
    ],
    asks: [ask('x', 6, { asker: { topic: 'home' } }), ask('y', 7, { asker: { topic: 'home' }, delegated: true })],
  };
  assert.deepEqual(rootKeys(given).sort(), ['ask:x', 'ask:y', 'topic:a', 'topic:asked', 'topic:home', 'topic:opened']);
  assert.deepEqual(edgesOf(given, 'topic:a'), ['topic:a continued topic:later']);
  const home = rootAt(given, 'topic:home');
  assert.deepEqual([home.node.resident, home.node.origin], [true, undefined]);
  assert.deepEqual([home.descendants, home.unfinishedDescendants, home.workingDescendants], [0, 0, 0]);
  assert.deepEqual(treeOf(given, 'topic:home'), { nodes: [home.node], edges: [], omitted: 0 });
});

test('a session whose upstream is gone is a root, and keeps what is under it', () => {
  const given = {
    topics: [
      topic('of topic', 1, { openedBy: { topic: 'gone' } }),
      topic('of ask', 2, { askers: [{ ask: 'gone' }] }),
      topic('of schedule', 3, { openedBy: { schedule: 'gone', run: 1 } }),
      topic('below', 4, { openedBy: { topic: 'of topic' } }),
    ],
    asks: [ask('x', 5)],
  };
  assert.deepEqual(rootKeys(given).sort(), ['ask:x', 'topic:of ask', 'topic:of schedule', 'topic:of topic']);
  assert.equal(rootAt(given, 'topic:of topic').descendants, 1);
});

test('an upstream must have been created before, by the key within the same millisecond, so sessions that name each other make no loop', () => {
  const late = { topics: [topic('a', 1, { openedBy: { topic: 'b' } }), topic('b', 2)] };
  assert.deepEqual(rootKeys(late).sort(), ['topic:a', 'topic:b']);

  const loop = {
    topics: [
      topic('b', 1, { openedBy: { topic: 'a' } }),
      topic('a', 1, { openedBy: { topic: 'c' } }),
      topic('c', 1, { openedBy: { topic: 'b' } }),
      topic('self', 1, { openedBy: { topic: 'self' } }),
    ],
  };
  assert.deepEqual(rootKeys(loop), ['topic:a', 'topic:self']);
  assert.deepEqual(edgesOf(loop, 'topic:a'), ['topic:a opened topic:b', 'topic:b opened topic:c']);
});

test('of several upstreams the tree takes the first of opened, asked, delegated and continued, then the one created first, and draws the others of the same tree beside it', () => {
  const given = {
    topics: [
      topic('root', 1),
      topic('continued', 2, { openedBy: { topic: 'root' }, taskId: 'task' }),
      topic('asked late', 4, { openedBy: { topic: 'root' } }),
      topic('asked early', 3, { openedBy: { topic: 'root' } }),
      topic('opened', 5, { openedBy: { topic: 'root' } }),
      topic('elsewhere', 2),
      topic('all', 6, {
        openedBy: { topic: 'opened' },
        askers: [{ topic: 'asked late' }, { topic: 'elsewhere' }, { topic: 'asked early' }],
        taskId: 'task',
      }),
      topic('no opener', 7, { askers: [{ topic: 'asked late' }, { topic: 'asked early' }] }),
    ],
  };
  assert.deepEqual(rootKeys(given).sort(), ['topic:elsewhere', 'topic:root']);
  const edges = edgesOf(given, 'topic:root');
  assert.deepEqual(
    edges.filter((edge) => /topic:all\)?$/.test(edge)),
    [
      'topic:opened opened topic:all',
      '(topic:asked early asked topic:all)',
      '(topic:asked late asked topic:all)',
      '(topic:continued continued topic:all)',
    ],
  );
  assert.deepEqual(
    edges.filter((edge) => /topic:no opener\)?$/.test(edge)),
    ['topic:asked early asked topic:no opener', '(topic:asked late asked topic:no opener)'],
  );
  assert.equal(rootAt(given, 'topic:elsewhere').descendants, 0);
});

test('an upstream that two records name is drawn once, as the first of its kinds', () => {
  const given = { topics: [topic('a', 1), topic('b', 2, { openedBy: { topic: 'a' }, askers: [{ topic: 'a' }] })] };
  assert.deepEqual(edgesOf(given, 'topic:a'), ['topic:a opened topic:b']);
});

test('a root counts all that is under it, at any depth, and those of it that are not over', () => {
  const given = {
    topics: [
      topic('a', 1),
      topic('choosing', 2, { openedBy: { topic: 'a' }, state: 'choosing' }),
      topic('starting', 3, { openedBy: { topic: 'choosing' }, state: 'starting' }),
      topic('ready', 4, { openedBy: { topic: 'starting' } }),
      topic('failed', 5, { openedBy: { topic: 'ready' }, state: 'failed' }),
      topic('closed', 6, { openedBy: { topic: 'failed' }, state: 'closed' }),
    ],
    asks: [
      ask('starting', 7, { asker: { topic: 'closed' }, state: 'starting' }),
      ask('open', 8, { asker: { ask: 'starting' } }),
      ask('failed', 9, { asker: { ask: 'open' }, state: 'failed' }),
      ask('closed', 10, { asker: { ask: 'failed' }, state: 'closed' }),
    ],
  };
  const root = rootAt(given, 'topic:a');
  assert.deepEqual([root.descendants, root.unfinishedDescendants], [9, 6]);
  assert.deepEqual(
    treeOf(given, 'topic:a')
      .nodes.filter((node) => !node.live)
      .map((node) => node.key),
    ['topic:closed', 'ask:failed', 'ask:closed'],
  );
});

test('a root counts apart those under it whose agent has something under way: one that is idle or exited is not over, but not at work', () => {
  const counts = (under: Partial<GraphFacts>) => {
    const root = rootAt({ ...under, topics: [topic('a', 1), ...(under.topics ?? [])] }, 'topic:a');
    return [root.unfinishedDescendants, root.workingDescendants];
  };
  const asked = (fields: Partial<AskFacts>) => counts({ asks: [ask('x', 2, { asker: { topic: 'a' }, ...fields })] });
  const opened = (fields: Partial<TopicFacts>) =>
    counts({ topics: [topic('b', 2, { openedBy: { topic: 'a' }, ...fields })] });
  const expected: [SessionStatus | undefined, number[]][] = [
    ['starting', [1, 1]],
    ['working', [1, 1]],
    ['waiting', [1, 1]],
    ['stuck', [1, 1]],
    ['idle', [1, 0]],
    ['suspended', [1, 0]],
    ['closed', [1, 0]],
    // The session layer does not know the session.
    [undefined, [1, 0]],
  ];
  assert.deepEqual(
    expected.map(([status]) => [status, asked({ status })]),
    expected,
  );
  assert.deepEqual(
    expected.map(([status]) => [status, opened({ status })]),
    expected,
  );
  assert.deepEqual(
    [asked({ state: 'starting' }), opened({ state: 'starting' })],
    [
      [1, 1],
      [1, 1],
    ],
  );
  assert.deepEqual(
    [asked({ state: 'failed' }), opened({ state: 'failed' })],
    [
      [0, 0],
      [1, 0],
    ],
  );
  assert.deepEqual(
    [asked({ state: 'closed' }), opened({ state: 'closed' })],
    [
      [0, 0],
      [0, 0],
    ],
  );
  // Nobody has chosen its agent yet.
  assert.deepEqual(opened({ state: 'choosing' }), [1, 0]);
});

test('the counts leave out the root itself, and an automation task is live only while a run of it is under way', () => {
  const under = [topic('t', 2, { openedBy: { schedule: 's', run: 1 }, state: 'closed' })];
  const idle = rootAt({ topics: under, schedules: [schedule('s', 1)] }, 'schedule:s');
  assert.deepEqual([idle.node.live, idle.descendants, idle.unfinishedDescendants], [undefined, 1, 0]);
  const active = rootAt({ topics: under, schedules: [schedule('s', 1, { active: true })] }, 'schedule:s');
  assert.deepEqual([active.node.live, active.descendants, active.unfinishedDescendants], [true, 1, 0]);
  assert.deepEqual([idle.workingDescendants, active.workingDescendants], [0, 0]);
});

test('the bindings of a root are its own and those of the topics under it, never those of the background asks under it', () => {
  const given = {
    topics: [
      topic('a', 1),
      topic('b', 3, { bindingId: 'another group', openedBy: { ask: 'x' } }),
      topic('c', 4, { openedBy: { topic: 'b' } }),
    ],
    asks: [ask('x', 2, { asker: { topic: 'a' } }), ask('alone', 5)],
  };
  assert.deepEqual(rootAt(given, 'topic:a').bindingIds, ['group', 'another group']);
  // A background ask that is a root itself is found under the chat that its row names.
  assert.deepEqual(rootAt(given, 'ask:alone').bindingIds, ['direct']);
});

test('the roots come by the latest activity in their whole tree, newest first, then by key', () => {
  const given = {
    topics: [
      topic('old', 1, { activeAt: 10 }),
      topic('under old', 2, { openedBy: { topic: 'old' }, activeAt: 90 }),
      topic('new', 3, { activeAt: 50 }),
      topic('b', 4, { activeAt: 20 }),
      topic('a', 5, { activeAt: 20 }),
    ],
  };
  assert.deepEqual(
    rootsOf(given).map((root) => [root.node.key, root.lastActiveAt]),
    [
      ['topic:old', 90],
      ['topic:new', 50],
      ['topic:a', 20],
      ['topic:b', 20],
    ],
  );
});

test('a background ask was last active as its list says, and an automation task when a run of it last ended or was handled or an external event last came', () => {
  const activeAt = (given: Partial<GraphFacts>) => rootsOf(given)[0].node.activeAt;
  assert.equal(activeAt({ asks: [ask('x', 1, { lastActiveAt: 70 })] }), 70);
  assert.equal(activeAt({ schedules: [schedule('s', 5)] }), 5);
  assert.equal(activeAt({ schedules: [schedule('s', 5, { active: true })] }), now);
  // The run that ended last was recorded before one that was skipped while it was still under way.
  const runs: ConsoleSchedule['runs'] = [
    { due: 10, at: 11, outcome: 'done', endedAt: 40 },
    { due: 20, at: 21, outcome: 'skipped' },
  ];
  assert.equal(activeAt({ schedules: [schedule('s', 5, { runs })] }), 40);
  assert.equal(activeAt({ schedules: [schedule('s', 5, { runs: runs.slice(1) })] }), 21);
  // A task that external events trigger may record no runs, only the events that came; the latest of both counts.
  const recentEvents: ConsoleSchedule['recentEvents'] = [
    { at: 30, id: 'e1', links: [], result: 'recorded' },
    { at: 50, id: 'e2', links: [], result: 'recorded' },
    { at: 45, id: 'e3', links: [], result: 'matched', matched: 1 },
  ];
  assert.equal(activeAt({ schedules: [schedule('s', 5, { mode: 'none', recentEvents })] }), 50);
  assert.equal(activeAt({ schedules: [schedule('s', 5, { runs, recentEvents: recentEvents.slice(0, 1) })] }), 40);
});

test('a node says of its session what the console shows of it', () => {
  const [bound] = rootsOf({
    topics: [topic('t', 1, { status: 'working', taskState: 'achieved', activeAt: 9, state: 'ready' })],
  });
  assert.deepEqual(bound.node, {
    key: 'topic:t',
    kind: 'topic',
    id: 't',
    title: 'topic t',
    bindingId: 'group',
    state: 'ready',
    status: 'working',
    outcome: 'achieved',
    origin: 'message',
    createdAt: 1,
    activeAt: 9,
    live: true,
  });
  const reported = { achieved: false, summary: 'the build machine is gone' };
  const [asked] = rootsOf({ asks: [ask('x', 1, { state: 'closed', report: reported, lastActiveAt: 9 })] });
  assert.deepEqual(asked.node, {
    key: 'ask:x',
    kind: 'ask',
    id: 'x',
    title: 'ask x',
    bindingId: 'direct',
    state: 'closed',
    outcome: 'dropped',
    createdAt: 1,
    activeAt: 9,
  });
  const runs: ConsoleSchedule['runs'] = [
    { due: 2, at: 2, outcome: 'failed', endedAt: 3 },
    { due: 4, at: 4, outcome: 'done', endedAt: 5 },
  ];
  const [planned] = rootsOf({ schedules: [schedule('s', 1, { paused: true, runs })] });
  assert.deepEqual(planned.node, {
    key: 'schedule:s',
    kind: 'schedule',
    id: 's',
    title: 'schedule s',
    bindingId: 'group',
    state: 'paused',
    outcome: 'done',
    phrase: '每天 09:00',
    createdAt: 1,
    activeAt: 5,
  });
});

test('an automation task that has no name yet is called by the first line of its task, and one that never ran has no outcome', () => {
  const [{ node }] = rootsOf({
    schedules: [schedule('s', 1, { name: undefined, task: '\nread the logs\nthen report' })],
  });
  assert.deepEqual([node.title, node.state, 'outcome' in node], ['read the logs', 'active', false]);
});

test('the origin of a topic follows its records, also when the session that opened or asked it is gone', () => {
  const originOf = (fields: Partial<TopicFacts>) => rootsOf({ topics: [topic('t', 1, fields)] })[0].node.origin;
  assert.equal(originOf({}), 'message');
  assert.equal(originOf({ adopted: true }), 'adopted');
  assert.equal(originOf({ viaApi: true }), 'api');
  assert.equal(originOf({ openedBy: { topic: 'gone' } }), 'agent');
  assert.equal(originOf({ askers: [{ ask: 'gone' }] }), 'agent');
  assert.equal(originOf({ openedBy: { schedule: 'gone', run: 1 } }), 'schedule');
  assert.equal(originOf({ openedBy: { schedule: 'gone', run: 1 }, tookOverRun: true }), 'schedule');
});

test('a tree begins with its root and has every node after its upstream, those of one upstream by when they were created', () => {
  const given = {
    topics: [
      topic('c', 4, { openedBy: { topic: 'a' } }),
      topic('under b', 5, { openedBy: { topic: 'b' } }),
      topic('b', 3, { openedBy: { topic: 'a' } }),
      topic('a', 1),
      topic('apart', 2),
    ],
  };
  const { nodes, edges, omitted } = treeOf(given, 'topic:a');
  const keys = nodes.map((node) => node.key);
  assert.equal(keys[0], 'topic:a');
  assert.deepEqual([...keys].sort(), ['topic:a', 'topic:b', 'topic:c', 'topic:under b']);
  for (const { from, to } of edges) assert.ok(keys.indexOf(from) < keys.indexOf(to), `${from} before ${to}`);
  assert.ok(keys.indexOf('topic:b') < keys.indexOf('topic:c'));
  assert.equal(omitted, 0);
});

test('every session of a tree is answered with the whole tree, the root first, and one that is not there with nothing', () => {
  const given = facts({
    topics: [
      topic('a', 1),
      topic('b', 2, { openedBy: { topic: 'a' } }),
      topic('c', 3, { openedBy: { topic: 'b' } }),
      topic('beside', 4, { openedBy: { topic: 'a' } }),
      topic('other', 5),
    ],
  });
  const whole = graphTree(given, 'topic:a', now)!;
  assert.deepEqual(
    whole.nodes.map((node) => node.key),
    ['topic:a', 'topic:b', 'topic:c', 'topic:beside'],
  );
  for (const key of ['topic:b', 'topic:c', 'topic:beside'] as const)
    assert.deepEqual(graphTree(given, key, now), whole);
  assert.equal(graphTree(given, 'topic:gone', now), undefined);
  assert.equal(graphTree(given, 'ask:a', now), undefined);
});

test('a tree of more than 400 nodes keeps the 400 with the latest activity in them or below them, so that none loses its upstream', () => {
  // A chain of old topics that ends in the most recent one, and 500 topics right under the root, each more recent than the one before.
  const chain = [
    topic('chain 1', 2, { openedBy: { topic: 'root' } }),
    topic('chain 2', 3, { openedBy: { topic: 'chain 1' } }),
    topic('chain 3', 4, { openedBy: { topic: 'chain 2' }, activeAt: 9_000 }),
  ];
  const many = Array.from({ length: 500 }, (_, i) =>
    topic(`many ${i}`, 10 + i, { openedBy: { topic: 'root' }, activeAt: 1_000 + i, state: 'closed' }),
  );
  // Beside the tree, a second upstream that is left out itself takes its edge along.
  const last = topic('last', 600, {
    openedBy: { topic: 'root' },
    askers: [{ topic: 'many 0' }, { topic: 'many 499' }],
    activeAt: 8_000,
  });
  const given = { topics: [topic('root', 1), ...chain, ...many, last] };
  const { nodes, edges, omitted } = treeOf(given, 'topic:root');
  const keys = nodes.map((node) => node.key);
  assert.equal(nodes.length, 400);
  assert.equal(omitted, 105);
  assert.deepEqual(keys.slice(0, 4), ['topic:root', 'topic:chain 1', 'topic:chain 2', 'topic:chain 3']);
  // The other 395 are the most recent of the 500.
  assert.deepEqual(
    keys.slice(4, -1),
    many.slice(105).map((t) => `topic:${t.id}`),
  );
  assert.equal(keys.at(-1), 'topic:last');
  assert.equal(edges.filter((edge) => edge.tree).length, 399);
  assert.deepEqual(
    edges.filter((edge) => !edge.tree),
    [{ from: 'topic:many 499', to: 'topic:last', kind: 'asked', tree: false }],
  );
  // The counts of the root are those of the whole tree all the same.
  const root = rootAt(given, 'topic:root');
  assert.deepEqual([root.descendants, root.unfinishedDescendants, root.lastActiveAt], [504, 4, 9_000]);
});

test('a tree of more than 400 nodes keeps the session that was asked for and all that it hangs under, however old', () => {
  // Among 500 more recent topics right under the root, an old chain, whose middle also opened an old topic.
  const old = [
    topic('up', 2, { openedBy: { topic: 'root' } }),
    topic('middle', 3, { openedBy: { topic: 'up' } }),
    topic('asked for', 4, { openedBy: { topic: 'middle' } }),
    topic('below', 5, { openedBy: { topic: 'asked for' } }),
  ];
  const many = Array.from({ length: 500 }, (_, i) =>
    topic(`many ${i}`, 10 + i, { openedBy: { topic: 'root' }, activeAt: 1_000 + i }),
  );
  const { nodes, edges, omitted } = treeOf({ topics: [topic('root', 1), ...old, ...many] }, 'topic:asked for');
  assert.deepEqual(
    nodes.map((node) => node.key),
    ['topic:root', 'topic:up', 'topic:middle', 'topic:asked for', ...many.slice(104).map((t) => `topic:${t.id}`)],
  );
  assert.deepEqual([edges.length, omitted], [399, 105]);
});

test('the way from a session up to the root stays whole when it alone is longer than 400 nodes', () => {
  const chain = Array.from({ length: 450 }, (_, i) =>
    topic(`${i}`, i + 1, i > 0 ? { openedBy: { topic: `${i - 1}` } } : {}),
  );
  const beside = topic('beside', 600, { openedBy: { topic: '0' }, activeAt: 9_000 });
  const { nodes, edges, omitted } = treeOf({ topics: [...chain, beside] }, 'topic:419');
  assert.deepEqual(
    nodes.map((node) => node.key),
    chain.slice(0, 420).map((t) => `topic:${t.id}`),
  );
  assert.deepEqual([edges.length, omitted], [419, 31]);
});

test('a chain of equally recent nodes that is cut keeps its upper part, and a tree of exactly 400 is whole', () => {
  const chainOf = (length: number) => ({
    topics: Array.from({ length }, (_, i) =>
      topic(`${i}`, i + 1, { activeAt: 5_000, ...(i > 0 && { openedBy: { topic: `${i - 1}` } }) }),
    ),
  });
  const cut = treeOf(chainOf(402), 'topic:0');
  assert.deepEqual(
    [cut.nodes.length, cut.nodes.at(-1)!.key, cut.edges.length, cut.omitted],
    [400, 'topic:399', 399, 2],
  );
  const whole = treeOf(chainOf(400), 'topic:0');
  assert.deepEqual([whole.nodes.length, whole.omitted], [400, 0]);
});
