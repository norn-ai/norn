import { type Edge, type Node, Position } from '@xyflow/react';
import { stratify, tree } from 'd3-hierarchy';
import type { GraphEdge, GraphNode, GraphNodeKey } from '../../tasks/graph-types.ts';

// Pure, deterministic left-to-right tree layout backed by d3-hierarchy stratify() + tree().
// Children of the same parent are ordered top-to-bottom by createdAt; non-tree edges
// do not participate in layout and are passed through as secondary edges.

export const CARD_WIDTH = 224;
export const CARD_HEIGHT = 54;

const COL_GAP = 56;
const ROW_GAP = 14;
const OUTER_PAD = 32;

export type SessionNodeData = {
  node: GraphNode;
  dimmed?: boolean;
  highlighted?: boolean;
};

export type SessionFlowNode = Node<SessionNodeData, 'session'>;
export type SessionFlowEdge = Edge<{ edge: GraphEdge }>;

export type GraphLayout = {
  nodes: SessionFlowNode[];
  edges: SessionFlowEdge[];
  ancestors: Map<GraphNodeKey, GraphNodeKey[]>;
};

function compareKeys(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareByCreatedAsc(a: GraphNode, b: GraphNode) {
  return a.createdAt - b.createdAt || compareKeys(a.key, b.key);
}

// Computes the set of node keys on the ancestor path (up tree edges) and all downstream descendants of `targetKey`.
export function relatedNodeKeys(
  ancestors: ReadonlyMap<GraphNodeKey, GraphNodeKey[]>,
  edges: GraphEdge[],
  targetKey: GraphNodeKey,
): Set<GraphNodeKey> {
  const outgoing = new Map<GraphNodeKey, GraphNodeKey[]>();
  for (const e of edges) {
    const list = outgoing.get(e.from);
    if (list) list.push(e.to);
    else outgoing.set(e.from, [e.to]);
  }

  const related = new Set<GraphNodeKey>(ancestors.get(targetKey) ?? [targetKey]);
  const queue: GraphNodeKey[] = [targetKey];
  while (queue.length > 0) {
    const next = queue.shift()!;
    for (const child of outgoing.get(next) ?? []) {
      if (!related.has(child)) {
        related.add(child);
        queue.push(child);
      }
    }
  }

  return related;
}

const d3Tree = tree<GraphNode>()
  .nodeSize([CARD_HEIGHT + ROW_GAP, CARD_WIDTH + COL_GAP])
  .separation((a, b) => (a.parent === b.parent ? 1 : 1.15));

export function layoutGraph(inputNodes: GraphNode[], inputEdges: GraphEdge[]): GraphLayout {
  if (inputNodes.length === 0) {
    return { nodes: [], edges: [], ancestors: new Map() };
  }

  const sortedNodes = [...inputNodes].sort((a, b) => compareKeys(a.key, b.key));
  const nodeKeys = new Set(sortedNodes.map((n) => n.key));

  const sortedEdges = [...inputEdges]
    .filter((e) => nodeKeys.has(e.from) && nodeKeys.has(e.to))
    .sort(
      (a, b) =>
        compareKeys(a.from, b.from) ||
        compareKeys(a.to, b.to) ||
        compareKeys(a.kind, b.kind) ||
        Number(b.tree) - Number(a.tree),
    );

  const treeParent = new Map<GraphNodeKey, GraphNodeKey>();
  for (const e of sortedEdges) {
    if (e.tree && !treeParent.has(e.to)) treeParent.set(e.to, e.from);
  }

  const root = stratify<GraphNode>()
    .id((n) => n.key)
    .parentId((n) => treeParent.get(n.key) ?? null)(sortedNodes)
    .sort((a, b) => compareByCreatedAsc(a.data, b.data));

  const laidOut = d3Tree(root);
  const descendants = laidOut.descendants();
  let minX = Infinity;
  for (const d of descendants) {
    if (d.x < minX) minX = d.x;
  }
  const shiftY = OUTER_PAD - minX;

  const ancestors = new Map<GraphNodeKey, GraphNodeKey[]>();
  const nodes: SessionFlowNode[] = descendants.map((d) => {
    const n = d.data;
    ancestors.set(
      n.key,
      d.ancestors().map((a) => a.data.key),
    );
    return {
      id: n.key,
      type: 'session',
      position: { x: OUTER_PAD + d.y, y: d.x + shiftY },
      width: CARD_WIDTH,
      height: CARD_HEIGHT,
      initialWidth: CARD_WIDTH,
      initialHeight: CARD_HEIGHT,
      sourcePosition: Position.Right,
      targetPosition: Position.Left,
      data: { node: n },
    };
  });

  const edges: SessionFlowEdge[] = sortedEdges.map((edge) => ({
    id: `${edge.from}->${edge.to}:${edge.kind}`,
    source: edge.from,
    target: edge.to,
    type: 'default',
    selectable: false,
    data: { edge },
  }));

  return { nodes, edges, ancestors };
}
