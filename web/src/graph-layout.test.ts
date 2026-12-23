import { describe, expect, test } from 'vitest';
import type { GraphEdge, GraphNode, GraphNodeKey } from '../../tasks/graph-types.ts';
import { CARD_HEIGHT, CARD_WIDTH, layoutGraph } from './graph-layout.ts';

function makeNode(id: string, overrides: Partial<GraphNode> = {}): GraphNode {
  const kind = overrides.kind ?? 'topic';
  const key = (overrides.key ?? `${kind}:${id}`) as GraphNodeKey;
  return {
    key,
    kind,
    id,
    title: overrides.title ?? `任务 ${id}`,
    bindingId: overrides.bindingId ?? 'b-1',
    state: overrides.state ?? 'ready',
    createdAt: overrides.createdAt ?? 1000,
    activeAt: overrides.activeAt ?? 1000,
    ...overrides,
  };
}

function overlaps(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
) {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

describe('layoutGraph', () => {
  test('produces identical positions regardless of input node and edge order', () => {
    const nodes: GraphNode[] = [
      makeNode('r1', { createdAt: 100, activeAt: 900 }),
      makeNode('c1', { createdAt: 200, activeAt: 800 }),
      makeNode('c2', { createdAt: 300, activeAt: 700 }),
      makeNode('gc1', { createdAt: 350, activeAt: 650 }),
    ];
    const edges: GraphEdge[] = [
      { from: 'topic:r1', to: 'topic:c1', kind: 'opened', tree: true },
      { from: 'topic:r1', to: 'topic:c2', kind: 'asked', tree: true },
      { from: 'topic:c1', to: 'topic:gc1', kind: 'delegated', tree: true },
      { from: 'topic:gc1', to: 'topic:c2', kind: 'continued', tree: false },
    ];

    const layoutA = layoutGraph(nodes, edges);
    const layoutB = layoutGraph([...nodes].reverse(), [...edges].reverse());

    const posMap = (layout: ReturnType<typeof layoutGraph>) =>
      Object.fromEntries(layout.nodes.map((n) => [n.id, n.position]));

    expect(posMap(layoutB)).toEqual(posMap(layoutA));
    expect(layoutB.ancestors.get('topic:gc1')).toEqual(['topic:gc1', 'topic:c1', 'topic:r1']);
  });

  test('displays all nodes without folding and never overlaps cards on a 300-node random tree', () => {
    let seed = 77;
    const nextRand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };

    const nodes: GraphNode[] = [];
    const edges: GraphEdge[] = [];

    for (let i = 0; i < 300; i += 1) {
      const createdAt = 1_000_000 + i * 1000;
      const activeAt = createdAt + Math.floor(nextRand() * 500_000);
      const node = makeNode(`n${i}`, {
        kind: i % 5 === 0 ? 'ask' : i % 13 === 0 ? 'schedule' : 'topic',
        createdAt,
        activeAt,
      });
      nodes.push(node);
      if (i > 0) {
        const parentIdx = Math.floor(nextRand() * i);
        edges.push({ from: nodes[parentIdx].key, to: node.key, kind: 'opened', tree: true });
      }
    }

    const layout = layoutGraph(nodes, edges);
    expect(layout.nodes).toHaveLength(300);

    const boxes = layout.nodes.map((n) => ({
      id: n.id,
      x: n.position.x,
      y: n.position.y,
      width: CARD_WIDTH,
      height: CARD_HEIGHT,
    }));

    for (let i = 0; i < boxes.length; i += 1) {
      for (let j = i + 1; j < boxes.length; j += 1) {
        expect(overlaps(boxes[i], boxes[j]), `${boxes[i].id} overlaps ${boxes[j].id}`).toBe(false);
      }
    }
  });

  test('places root on the left and orders tree children top-to-bottom by createdAt', () => {
    const nodes: GraphNode[] = [
      makeNode('root', { createdAt: 100, activeAt: 500 }),
      makeNode('late', { createdAt: 400, activeAt: 900 }),
      makeNode('early', { createdAt: 200, activeAt: 300 }),
      makeNode('mid', { createdAt: 300, activeAt: 600 }),
    ];
    const edges: GraphEdge[] = [
      { from: 'topic:root', to: 'topic:late', kind: 'opened', tree: true },
      { from: 'topic:root', to: 'topic:early', kind: 'opened', tree: true },
      { from: 'topic:root', to: 'topic:mid', kind: 'opened', tree: true },
    ];

    const layout = layoutGraph(nodes, edges);
    const yOf = (key: string) => layout.nodes.find((n) => n.id === key)!.position.y;
    const xOf = (key: string) => layout.nodes.find((n) => n.id === key)!.position.x;

    expect(xOf('topic:early')).toBeGreaterThan(xOf('topic:root'));
    expect(yOf('topic:early')).toBeLessThan(yOf('topic:mid'));
    expect(yOf('topic:mid')).toBeLessThan(yOf('topic:late'));
  });

  test('displays all 35 direct children without folding', () => {
    const root = makeNode('root', { createdAt: 100, activeAt: 5000 });
    const children: GraphNode[] = [];
    const edges: GraphEdge[] = [];
    for (let i = 1; i <= 35; i += 1) {
      const child = makeNode(`c${i}`, { createdAt: 100 + i * 10, activeAt: i * 100 });
      children.push(child);
      edges.push({ from: root.key, to: child.key, kind: 'asked', tree: true });
    }

    const layout = layoutGraph([root, ...children], edges);
    expect(layout.nodes).toHaveLength(36);
    expect(layout.edges).toHaveLength(35);
  });

  test('secondary non-tree edges do not change node positions', () => {
    const nodes: GraphNode[] = [
      makeNode('a', { createdAt: 100, activeAt: 500 }),
      makeNode('b', { createdAt: 200, activeAt: 400 }),
      makeNode('c', { createdAt: 300, activeAt: 300 }),
    ];
    const treeEdges: GraphEdge[] = [
      { from: 'topic:a', to: 'topic:b', kind: 'opened', tree: true },
      { from: 'topic:a', to: 'topic:c', kind: 'asked', tree: true },
    ];
    const withSecondary: GraphEdge[] = [
      ...treeEdges,
      { from: 'topic:b', to: 'topic:c', kind: 'continued', tree: false },
      { from: 'topic:c', to: 'topic:a', kind: 'asked', tree: false },
    ];

    const base = layoutGraph(nodes, treeEdges);
    const extra = layoutGraph(nodes, withSecondary);

    expect(extra.nodes.map((n) => [n.id, n.position.x, n.position.y])).toEqual(
      base.nodes.map((n) => [n.id, n.position.x, n.position.y]),
    );
    expect(extra.edges).toHaveLength(4);
  });
});
