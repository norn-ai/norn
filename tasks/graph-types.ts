import type { Ask } from '../asks/contracts.ts';
import type { Run } from '../schedules/contracts.ts';
import type { SessionStatus } from '../sessions/session-types.ts';
import type { ConsoleTopicState } from '../topics/console-topics.ts';
import type { Outcome, TaskState } from './task-types.ts';

// Shared contract for the console's session root list and tree relation graph
// (GET /api/graph/roots and GET /api/graph/tree?node=<key>).
// Pure types only: tasks/ derives the graph, server/ exposes it, and web/ renders it.

export type GraphNodeKind = 'topic' | 'ask' | 'schedule';
export type GraphNodeKey = `topic:${string}` | `ask:${string}` | `schedule:${string}`;

// Where a topic came from (absent on resident topics): a chat message, adoption/self-bind,
// the HTTP API, another session (including the resident agent), or an automation run.
export type GraphTopicOrigin = 'message' | 'adopted' | 'api' | 'agent' | 'schedule';

export type GraphNodeState = ConsoleTopicState | Ask['state'] | 'active' | 'paused';
export type GraphNodeOutcome = TaskState | Outcome | Run['outcome'];

export type GraphNode = {
  key: GraphNodeKey;
  kind: GraphNodeKind;
  id: string;
  title: string;
  bindingId: string;
  // The name of the chat of a topic or an automation task. A background ask has none: nothing of it can be seen in a chat.
  chat?: string;
  // The names of the machine that the agent runs on and of its agent configuration, or of the kind of an agent without one, as one that
  // was taken over from its terminal. Absent while they are not known, and on automation tasks, which have no agent between two runs.
  machine?: string;
  agent?: string;
  // True while that machine is disabled or its client is not connected to the control plane, also on a session that ended, and absent on every
  // other node. A machine whose runtime alone is out of reach is not offline.
  offline?: true;
  state: GraphNodeState;
  status?: SessionStatus;
  outcome?: GraphNodeOutcome;
  // Trigger phrase, present only on automation task nodes.
  phrase?: string;
  // Origin of the topic, present only on non-resident topic nodes.
  origin?: GraphTopicOrigin;
  // True on the resident agent's topic; such a root never has descendants.
  resident?: true;
  // True on delegated background asks.
  delegated?: true;
  createdAt: number;
  activeAt: number;
  // True while the session is unfinished (non-closed topic, starting/open ask, or schedule with an active run). It does not say that an
  // agent is at work: a session whose agent sits idle or has exited is unfinished too, and its status tells them apart.
  live?: true;
};

export type GraphEdgeKind = 'opened' | 'asked' | 'delegated' | 'continued';

export type GraphEdge = {
  from: GraphNodeKey;
  to: GraphNodeKey;
  kind: GraphEdgeKind;
  // True when this edge is the single primary parent edge of `to`.
  tree: boolean;
};

// One root entry in GET /api/graph/roots: a node with no upstream, plus summary counts for its subtree.
export type GraphRoot = {
  node: GraphNode;
  descendants: number;
  // How many of the descendants are unfinished (see GraphNode.live).
  unfinishedDescendants: number;
  // How many of the descendants have an agent with something under way: starting, working, or waiting on an answer or on what keeps its
  // inputs back.
  workingDescendants: number;
  // Maximum activeAt across the whole tree, in milliseconds.
  lastActiveAt: number;
  // Deduplicated binding IDs of the root and every topic in its tree.
  bindingIds: string[];
};

// Response of GET /api/graph/roots.
export type GraphRootsResponse = {
  roots: GraphRoot[];
};

// Response of GET /api/graph/tree?node=<key>: the whole tree that the node is in, its root first.
export type GraphTreeResponse = {
  nodes: GraphNode[];
  edges: GraphEdge[];
  // Number of earlier nodes omitted because of the 400-node cap (0 when none).
  omitted: number;
};
