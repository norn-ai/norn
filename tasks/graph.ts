import { scheduleName } from '../schedules/names.ts';
import type { Ask } from '../asks/contracts.ts';
import type { ConsoleSchedule } from '../schedules/schedules.ts';
import type { SessionReport, SessionStatus } from '../sessions/session-types.ts';
import type { ConsoleTopicState } from '../topics/console-topics.ts';
import type { OpenedBy, SessionRef } from '../topics/contracts.ts';
import type { TaskState } from './task-types.ts';
import type {
  GraphEdgeKind,
  GraphNode,
  GraphNodeKey,
  GraphRoot,
  GraphTopicOrigin,
  GraphTreeResponse,
} from './graph-types.ts';

// Which session is there because of which, as the console's session page shows it: the root sessions, and the tree under one of them. This is
// the one place that says which record hangs a session under which. It computes from plain data and reads no store, so that the rules can be
// tested on data alone; whoever calls it collects the data from the plugins that hold the records.
//
// A node is a topic, a background ask or an automation task. Its upstream is the one that it is there because of: who opened it, who asked
// it, who delegated it, or what it goes on from. A node without an upstream is a root. An automation task is always a root, since it goes
// on whatever becomes of the topic that it was made in, and so is the topic of the resident agent, which nothing hangs under either: the
// resident hands out the owner's work, and as an upstream it would hide most of that work under one row.

// Where the agent of a topic or a background ask runs, by the names that a view shows, and whether that machine is offline (see
// whereItRunsNow).
type Where = Pick<GraphNode, 'machine' | 'agent' | 'offline'>;

// What the graph needs of a topic that is there, which one of a removed binding is not.
// - openedBy: who opened it for an agent (see Topic.openedBy).
// - tookOverRun: the topic took over the session of that run, so it is the same agent that goes on, and not a new one.
// - askers: who follows its final replies since they asked it in its chat (see Topics.replyFollowers).
// - openedBy and askers say what the records say, also when the one that they name is gone: the origin of the topic stays what it was.
// - taskId: the task that it holds, which several topics can hold one after the other (see TopicTasks).
// - viaApi: a caller of the API opened it. activeAt: when it last did something, by its task log. chat: the name of its chat.
export type TopicFacts = Where & {
  id: string;
  title: string;
  bindingId: string;
  chat?: string;
  state: ConsoleTopicState;
  status?: SessionStatus;
  taskState: TaskState;
  createdAt: number;
  activeAt: number;
  resident: boolean;
  adopted: boolean;
  viaApi: boolean;
  openedBy?: OpenedBy;
  tookOverRun: boolean;
  askers: SessionRef[];
  taskId?: string;
};

// What the graph needs of a background ask, by the names under which the console lists it (see Asks.view). asker is who asked or delegated
// it; delegated tells which of the two.
export type AskFacts = Where & {
  id: string;
  title: string;
  bindingId: string;
  state: Ask['state'];
  status?: SessionStatus;
  report?: SessionReport;
  createdAt: number;
  lastActiveAt: number;
  asker?: SessionRef;
  delegated?: true;
};

// What the graph needs of an automation task that is there, as Schedules.consoleList gives it, with the name of its chat.
export type ScheduleFacts = Pick<
  ConsoleSchedule,
  'id' | 'bindingId' | 'name' | 'task' | 'phrase' | 'paused' | 'active' | 'runs' | 'recentEvents' | 'createdAt'
> & { chat?: string };

export type GraphFacts = { topics: TopicFacts[]; asks: AskFacts[]; schedules: ScheduleFacts[] };

// What of these facts the place of a node in its tree follows from, which the records of the plugins hold without the state of a session.
export type TopicLinks = Pick<
  TopicFacts,
  'id' | 'createdAt' | 'resident' | 'openedBy' | 'tookOverRun' | 'askers' | 'taskId'
>;
export type AskLinks = Pick<AskFacts, 'id' | 'createdAt' | 'asker' | 'delegated'>;
export type ScheduleLinks = Pick<ScheduleFacts, 'id' | 'createdAt'>;
export type GraphLinks = { topics: TopicLinks[]; asks: AskLinks[]; schedules: ScheduleLinks[] };

// The most nodes that the answer for one tree holds, against an agent that opens thousands of sessions (see kept).
const treeLimit = 400;

// The kinds of relations, those that say more about why a session is there first: a node with several upstreams hangs under the first.
const kindOrder: GraphEdgeKind[] = ['opened', 'asked', 'delegated', 'continued'];

// What a record says of why a node is there: from whom, and how.
type Relation = { from: GraphNodeKey; kind: GraphEdgeKind };
// A node with what its records say. taskId is the task that makes it go on from the topic that held it before.
type Recorded = Pick<GraphNode, 'key' | 'createdAt' | 'resident'> & { relations: Relation[]; taskId?: string };
// The place of a node in its tree: root is the key of the root of the tree. upstreams are those of its relations that count, each other node
// once; the first is the one that it hangs under in the tree, and there is none for a root.
type Place = { upstreams: Relation[]; root: GraphNodeKey };
type Placed = Place & { node: GraphNode };

// GET /api/graph/roots: every root with what its whole tree adds up to, the one with the latest activity in its tree first.
export function graphRoots(facts: GraphFacts, now: number): GraphRoot[] {
  const trees = Map.groupBy(placedNodes(facts, now), (placed) => placed.root);
  return [...trees.values()]
    .map((tree) => summed(tree.map((placed) => placed.node)))
    .sort((a, b) => b.lastActiveAt - a.lastActiveAt || compareKeys(a.node, b.node));
}

// GET /api/graph/tree: the whole tree that the node with key is in, its root first, or nothing when there is no such node.
export function graphTree(facts: GraphFacts, key: GraphNodeKey, now: number): GraphTreeResponse | undefined {
  const placed = placedNodes(facts, now);
  const asked = placed.find(({ node }) => node.key === key);
  if (!asked) return undefined;
  const tree = placed.filter(({ root }) => root === asked.root);
  const shown = kept(tree, asked);
  const keys = new Set(shown.map(({ node }) => node.key));
  return {
    nodes: shown.map(({ node }) => node),
    edges: shown.flatMap(({ node, upstreams }) =>
      upstreams
        .map(({ from, kind }, i) => ({ from, to: node.key, kind, tree: i === 0 }))
        .filter((edge) => keys.has(edge.from)),
    ),
    omitted: tree.length - shown.length,
  };
}

// The key of the root of the tree that each node is in, by the key of the node; a root has its own.
export function rootKeys(links: GraphLinks): Map<GraphNodeKey, GraphNodeKey> {
  return new Map([...places(links)].map(([key, { root }]) => [key, root]));
}

// The nodes of facts, each placed in its tree, in the order of their creation.
function placedNodes(facts: GraphFacts, now: number): Placed[] {
  const nodes = new Map(
    [
      ...facts.topics.map(topicNode),
      ...facts.asks.map(askNode),
      ...facts.schedules.map((s) => scheduleNode(s, now)),
    ].map((node) => [node.key, node]),
  );
  return [...places(facts)].map(([key, { upstreams, root }]) => ({ node: nodes.get(key)!, upstreams, root }));
}

// The place of each node, by its key, in the order of their creation. Only a node created before can be an upstream, so every upstream is
// placed before what hangs under it, a root before all of its tree, and records that name each other make no loop.
function places(links: GraphLinks): Map<GraphNodeKey, Place> {
  const recorded: Recorded[] = [
    ...links.topics.map(recordedTopic),
    ...links.asks.map(recordedAsk),
    ...links.schedules.map(({ id, createdAt }) => ({ key: `schedule:${id}` as const, createdAt, relations: [] })),
  ].sort(compareCreation);

  const placed = new Map<GraphNodeKey, Place & { record: Recorded }>();
  // By task, the latest of the topics placed so far that hold it: the next one that holds it goes on from that one, and not from the first,
  // since each adoption goes on with the conversation of the one before.
  const holders = new Map<string, GraphNodeKey>();
  for (const record of recorded) {
    const { key, relations, taskId } = record;
    const holder = taskId && holders.get(taskId);
    const upstreams = countedUpstreams(
      holder ? [...relations, { from: holder, kind: 'continued' }] : relations,
      placed,
    );
    const root = upstreams.length ? placed.get(upstreams[0].from)!.root : key;
    placed.set(key, { record, upstreams, root });
    if (taskId) holders.set(taskId, key);
  }
  return placed;
}

// Of relations, those whose upstream counts, the one to hang under first (see kindOrder), and among those of one kind the one created
// first. An upstream counts when it is among placed, the nodes created before, and is not the resident agent; one that is gone does not,
// which makes a node that has no other a root. An upstream that several relations name counts once, by the first of them.
function countedUpstreams(relations: Relation[], placed: Map<GraphNodeKey, { record: Recorded }>): Relation[] {
  const nodeOf = (relation: Relation) => placed.get(relation.from)?.record;
  return relations
    .filter((relation) => {
      const upstream = nodeOf(relation);
      return upstream && !upstream.resident;
    })
    .sort((a, b) => kindOrder.indexOf(a.kind) - kindOrder.indexOf(b.kind) || compareCreation(nodeOf(a)!, nodeOf(b)!))
    .filter((relation, i, all) => all.findIndex((other) => other.from === relation.from) === i);
}

// The statuses of a session whose agent has something under way: it starts, it works, or what it does waits on an answer or on whatever
// keeps its inputs back. An idle agent and one that exited have nothing to do until the next input, though their sessions go on.
const workingStatuses: readonly SessionStatus[] = ['starting', 'working', 'waiting', 'stuck'];

// Whether the agent of node has something under way, which says more than live: a session stays live for days after its agent went idle. An
// automation task works while a run of it is under way.
export function isWorking(node: GraphNode) {
  if (node.kind === 'schedule') return node.live === true;
  return node.state === 'starting' || (node.status !== undefined && workingStatuses.includes(node.status));
}

// What a tree adds up to, from its nodes with the root first. The binding of a background ask under the root does not count: it is only the
// direct chat that the ask was routed by, where nothing of it can be seen.
function summed([root, ...below]: GraphNode[]): GraphRoot {
  const inChats = [root, ...below.filter((node) => node.kind === 'topic')];
  return {
    node: root,
    descendants: below.length,
    unfinishedDescendants: below.filter((node) => node.live).length,
    workingDescendants: below.filter(isWorking).length,
    lastActiveAt: below.reduce((latest, node) => Math.max(latest, node.activeAt), root.activeAt),
    bindingIds: [...new Set(inChats.map((node) => node.bindingId))],
  };
}

// The nodes of tree, in the order of creation, that its answer holds: all of them up to treeLimit. Of a larger tree, first asked and all
// that it hangs under up to the root, even when these alone are more than the limit, since whoever asked for it is to find it there; and up
// to the limit those with the latest activity in them or anywhere below them. A node is never less recent by that measure than what hangs
// under it, and the sort leaves equals in the order of creation, so the upstream of every node that is kept is kept too.
function kept(tree: Placed[], asked: Placed): Placed[] {
  if (tree.length <= treeLimit) return tree;
  const byKey = new Map(tree.map((placed) => [placed.node.key, placed]));
  const upstreamOf = ({ upstreams }: Placed) => (upstreams.length ? byKey.get(upstreams[0].from) : undefined);

  const latest = new Map(tree.map((placed) => [placed, placed.node.activeAt]));
  for (const placed of tree.toReversed()) {
    const upstream = upstreamOf(placed);
    if (upstream) latest.set(upstream, Math.max(latest.get(upstream)!, latest.get(placed)!));
  }

  const chosen = new Set<Placed>();
  for (let placed: Placed | undefined = asked; placed; placed = upstreamOf(placed)) chosen.add(placed);
  for (const placed of tree.toSorted((a, b) => latest.get(b)! - latest.get(a)!)) {
    if (chosen.size >= treeLimit) break;
    chosen.add(placed);
  }
  return tree.filter((placed) => chosen.has(placed));
}

// The order of creation, by the key within the same millisecond, so that of any two nodes one comes first.
function compareCreation(a: Recorded, b: Recorded) {
  return a.createdAt - b.createdAt || compareKeys(a, b);
}

function compareKeys(a: Pick<GraphNode, 'key'>, b: Pick<GraphNode, 'key'>) {
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

function keyOf(ref: OpenedBy): GraphNodeKey {
  if ('topic' in ref) return `topic:${ref.topic}`;
  return 'ask' in ref ? `ask:${ref.ask}` : `schedule:${ref.schedule}`;
}

// Topic t with its relations. Those of the resident agent are left out, its task too, so that it neither goes on from a topic nor stands
// between two that hold the same task.
function recordedTopic(t: TopicLinks): Recorded {
  const node = { key: `topic:${t.id}` as const, createdAt: t.createdAt };
  if (t.resident) return { ...node, resident: true, relations: [] };
  const relations: Relation[] = t.askers.map((asker) => ({ from: keyOf(asker), kind: 'asked' }));
  if (t.openedBy) relations.push({ from: keyOf(t.openedBy), kind: t.tookOverRun ? 'continued' : 'opened' });
  return { ...node, relations, taskId: t.taskId };
}

function recordedAsk(ask: AskLinks): Recorded {
  const relations: Relation[] = ask.asker
    ? [{ from: keyOf(ask.asker), kind: ask.delegated ? 'delegated' : 'asked' }]
    : [];
  return { key: `ask:${ask.id}`, createdAt: ask.createdAt, relations };
}

const whereOf = ({ machine, agent, offline }: Where): Where => ({
  ...(machine && { machine }),
  ...(agent && { agent }),
  ...(offline && { offline }),
});

// A topic is live until it is closed, also while it waits for the choice of an agent and after its start failed.
function topicNode(t: TopicFacts): GraphNode {
  return {
    key: `topic:${t.id}`,
    kind: 'topic',
    id: t.id,
    title: t.title,
    bindingId: t.bindingId,
    ...(t.chat && { chat: t.chat }),
    ...whereOf(t),
    state: t.state,
    ...(t.status && { status: t.status }),
    outcome: t.taskState,
    ...(t.resident ? { resident: true as const } : { origin: originOf(t) }),
    createdAt: t.createdAt,
    activeAt: t.activeAt,
    ...(t.state !== 'closed' && { live: true as const }),
  };
}

function originOf(t: TopicFacts): GraphTopicOrigin {
  if (t.openedBy && 'schedule' in t.openedBy) return 'schedule';
  if (t.openedBy || t.askers.length) return 'agent';
  if (t.viaApi) return 'api';
  return t.adopted ? 'adopted' : 'message';
}

function askNode(ask: AskFacts): GraphNode {
  return {
    key: `ask:${ask.id}`,
    kind: 'ask',
    id: ask.id,
    title: ask.title,
    bindingId: ask.bindingId,
    ...whereOf(ask),
    state: ask.state,
    ...(ask.status && { status: ask.status }),
    ...(ask.report && { outcome: ask.report.achieved ? ('achieved' as const) : ('dropped' as const) }),
    ...(ask.delegated && { delegated: true as const }),
    createdAt: ask.createdAt,
    activeAt: ask.lastActiveAt,
    ...((ask.state === 'starting' || ask.state === 'open') && { live: true as const }),
  };
}

// An automation task is live only while a run of it is under way: between two runs it has no session, and one that is merely enabled would
// always count as unfinished.
function scheduleNode(s: ScheduleFacts, now: number): GraphNode {
  const lastRun = s.runs.at(-1);
  return {
    key: `schedule:${s.id}`,
    kind: 'schedule',
    id: s.id,
    title: scheduleName(s),
    bindingId: s.bindingId,
    ...(s.chat && { chat: s.chat }),
    state: s.paused ? 'paused' : 'active',
    ...(lastRun && { outcome: lastRun.outcome }),
    phrase: s.phrase,
    createdAt: s.createdAt,
    activeAt: s.active ? now : lastActiveAt(s),
    ...(s.active && { live: true as const }),
  };
}

// When s last did something while no run of it is under way: when a run last ended, or was handled for one that has no end, such as a missed
// one, or when an external event last came, which leaves no run behind when it goes to a topic or is only recorded; the creation of s when
// there was neither. The last record of the runs is not always the latest: a run that was skipped is recorded while the one before it may
// still be under way.
function lastActiveAt(s: ScheduleFacts) {
  const ran = s.runs.map((run) => run.endedAt ?? run.at);
  const came = (s.recentEvents ?? []).map((event) => event.at);
  return Math.max(s.createdAt, ...ran, ...came);
}
