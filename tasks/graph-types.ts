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
  state: GraphNodeState;
  status?: SessionStatus;
  outcome?: GraphNodeOutcome;
  // Trigger phrase, present only on automation task nodes.
  phrase?: string;
  // Origin of the topic, present only on non-resident topic nodes.
  origin?: GraphTopicOrigin;
  // True on the resident agent's topic; such a root always has descendants=0 and running=0.
  resident?: true;
  // True on delegated background asks.
  delegated?: true;
  createdAt: number;
  activeAt: number;
  // True while the session is unfinished (non-closed topic, starting/open ask, or schedule with an active run).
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
  running: number;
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
