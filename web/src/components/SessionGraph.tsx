import '@xyflow/react/dist/base.css';
import {
  type AriaLabelConfig,
  Background,
  BackgroundVariant,
  Handle,
  MarkerType,
  type NodeProps,
  Panel,
  Position,
  ReactFlow,
  type ReactFlowInstance,
  ReactFlowProvider,
  useReactFlow,
} from '@xyflow/react';
import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, MouseEvent as ReactMouseEvent } from 'react';
import type { GraphEdgeKind, GraphNode, GraphNodeKey, GraphTopicOrigin } from '../../../tasks/graph-types.ts';
import { CARD_HEIGHT, CARD_WIDTH, relatedNodeKeys } from '../graph-layout.ts';
import type { GraphLayout, SessionFlowEdge, SessionFlowNode } from '../graph-layout.ts';
import { formatRelativeTime, nodeStates, nodeStatus } from '../model.ts';
import type { Tone } from '../model.ts';
import { Icon } from './Icon.tsx';

const VISIBLE_PADDING = 24;
const PRO_OPTIONS = { hideAttribution: true };
const ARIA_LABEL_CONFIG: Partial<AriaLabelConfig> = {
  'node.a11yDescription.default': '按回车或空格查看这个会话的详情。',
  'node.a11yDescription.keyboardDisabled': '按回车或空格查看这个会话的详情。',
};

export const edgeLabels: Record<GraphEdgeKind, { label: string; description: string }> = {
  opened: { label: '开了', description: '另开一个话题去做' },
  asked: { label: '问了', description: '请它做事并等它回复' },
  delegated: { label: '交办了', description: '交给它一件事，等它做完汇报' },
  continued: {
    label: '接着做',
    description: '同一个 Agent 接着做（接管了同一个对话，或者自动化任务的运行把自己绑定成了这个话题）',
  },
};

const originLabels: Record<GraphTopicOrigin, string> = {
  message: '聊天里的消息',
  adopted: '接管，或 Agent 自己绑定',
  api: '经接口开的',
  agent: '别的会话开的或问的',
  schedule: '自动化任务的运行开的或绑定的',
};

export function nodeDisplayTitle(title: string): string {
  return title.trim() || '—';
}

export function nodeKindLabel(node: GraphNode): string {
  if (node.kind === 'schedule') return '自动化任务';
  if (node.kind === 'ask') return node.delegated ? '交办' : '后台会话';
  return node.resident ? '常驻' : '话题';
}

export function nodeAccessibleName(node: GraphNode): string {
  return `${nodeDisplayTitle(node.title)} · ${nodeKindLabel(node)} · ${nodeStatus(node).label}`;
}

function isNodeFailed(node: GraphNode): boolean {
  if (node.state === 'failed') return true;
  if (node.kind === 'schedule' && node.outcome === 'failed') return true;
  if (node.kind === 'ask' && node.outcome === 'dropped') return true;
  return false;
}

// The tone of the border of a node: that of its state. One whose work failed has that of a failure too, unless its agent is at work again
// or waits for the owner, which is what counts now.
function borderTone(node: GraphNode): Tone {
  const { tone } = nodeStatus(node);
  return tone === 'neutral' && isNodeFailed(node) ? 'error' : tone;
}

// The look of a card, and of its sample in the legend. A neutral tone keeps the plain border.
function cardLook(tone: Tone, faded?: boolean): string {
  return [tone !== 'neutral' && `graph-node--${tone}`, faded && 'graph-node--faded'].filter(Boolean).join(' ');
}

const SessionNodeCard = memo(function SessionNodeCard({ data, selected }: NodeProps<SessionFlowNode>) {
  const { node, dimmed, highlighted } = data;
  const status = nodeStatus(node);
  const cls = [
    'graph-node',
    `graph-node--${node.kind}`,
    node.delegated && 'graph-node--delegated',
    cardLook(borderTone(node), status.faded),
    selected && 'graph-node--selected',
    dimmed && 'graph-node--dimmed',
    highlighted && 'graph-node--highlighted',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div className={cls} data-node-key={node.key} aria-current={selected ? 'true' : undefined}>
      <Handle type="target" position={Position.Left} isConnectable={false} className="graph-handle" />
      <span className="graph-node-strip" aria-hidden="true" />
      <div className="graph-node-content">
        <div className="graph-node-head">
          <span className={`graph-dot graph-dot--${status.tone}`} aria-hidden="true" />
          <span className="graph-node-title">{nodeDisplayTitle(node.title)}</span>
        </div>
        <div className="graph-node-foot">
          <span className="graph-node-meta">{`${nodeKindLabel(node)} · ${status.label}`}</span>
          <span className="graph-node-time">{formatRelativeTime(node.activeAt)}</span>
        </div>
      </div>
      <Handle type="source" position={Position.Right} isConnectable={false} className="graph-handle" />
    </div>
  );
});

const nodeTypes = { session: SessionNodeCard };

type Props = {
  layout: GraphLayout;
  selectedKey: GraphNodeKey | '';
  hasDetail?: boolean;
  returnFocus?: { key: GraphNodeKey; seq: number } | null;
  bindingNames: Record<string, string>;
  onSelectNode: (node: GraphNode) => void;
};

function findNodeWrapper(container: HTMLElement | null, key: string): HTMLElement | null {
  if (!container) return null;
  const nodes = container.querySelectorAll<HTMLElement>('.react-flow__node');
  for (const el of nodes) {
    if (el.getAttribute('data-id') === key) return el;
  }
  return null;
}

function SessionGraphInner({ layout, selectedKey, hasDetail = false, returnFocus, bindingNames, onSelectNode }: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const rf = useReactFlow<SessionFlowNode, SessionFlowEdge>();
  const [hoveredKey, setHoveredKey] = useState<GraphNodeKey | null>(null);
  const [tooltipPos, setTooltipPos] = useState<{ x: number; y: number } | null>(null);
  const [legendOpen, setLegendOpen] = useState(false);
  const initializedRef = useRef(false);
  const lastPannedSelection = useRef<{ key: string; hasDetail: boolean }>({ key: '', hasDetail: false });

  const nodeMap = useMemo(() => {
    const map = new Map<GraphNodeKey, SessionFlowNode>();
    for (const n of layout.nodes) map.set(n.data.node.key, n);
    return map;
  }, [layout.nodes]);

  const rawEdges = useMemo(() => layout.edges.map((e) => e.data!.edge), [layout.edges]);

  const highlightedKeys = useMemo(() => {
    if (!hoveredKey) return null;
    return relatedNodeKeys(layout.ancestors, rawEdges, hoveredKey);
  }, [hoveredKey, layout.ancestors, rawEdges]);

  const flowNodes = useMemo<SessionFlowNode[]>(() => {
    return layout.nodes.map((n) => {
      const { node } = n.data;
      const isSelected = selectedKey === node.key;
      const isHi = highlightedKeys !== null && highlightedKeys.has(node.key);
      const isDim = highlightedKeys !== null && !isHi;
      const label = nodeAccessibleName(node);
      return {
        ...n,
        selected: isSelected,
        ariaLabel: isSelected ? `${label} · 已选中` : label,
        ariaRole: 'button',
        data: { node, highlighted: isHi, dimmed: isDim },
      };
    });
  }, [layout.nodes, selectedKey, highlightedKeys]);

  const flowEdges = useMemo<SessionFlowEdge[]>(() => {
    return layout.edges.map((e) => {
      const edge = e.data!.edge;
      const isHi = highlightedKeys !== null && highlightedKeys.has(edge.from) && highlightedKeys.has(edge.to);
      const isDim = highlightedKeys !== null && !isHi;
      const cls = [
        'graph-edge',
        edge.tree ? 'graph-edge--tree' : 'graph-edge--secondary',
        `graph-edge--${edge.kind}`,
        isHi && 'graph-edge--highlighted',
        isDim && 'graph-edge--dimmed',
      ]
        .filter(Boolean)
        .join(' ');
      return {
        ...e,
        className: cls,
        markerEnd: { type: MarkerType.ArrowClosed, width: 12, height: 12 },
      };
    });
  }, [layout.edges, highlightedKeys]);

  // Initial position and initial focus happen exactly once when the tree mounts.
  const handleInit = useCallback(
    (instance: ReactFlowInstance<SessionFlowNode, SessionFlowEdge>) => {
      initializedRef.current = true;
      const targetNode = (selectedKey ? nodeMap.get(selectedKey) : undefined) ?? layout.nodes[0];
      if (!targetNode) return;

      const bounds = instance.getNodesBounds([targetNode]);
      if (selectedKey && targetNode.id === selectedKey) {
        instance.setCenter(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2, { zoom: 1 });
        lastPannedSelection.current = { key: selectedKey, hasDetail };
      } else {
        const rect = containerRef.current?.getBoundingClientRect();
        const offsetX = Math.max(0, (rect?.width ?? 0) / 2 - bounds.width / 2 - 48);
        instance.setCenter(bounds.x + bounds.width / 2 + offsetX, bounds.y + bounds.height / 2, { zoom: 1 });
      }

      const el = findNodeWrapper(containerRef.current, targetNode.id);
      if (el && !containerRef.current?.contains(document.activeElement)) {
        el.focus({ preventScroll: true });
      }
    },
    [hasDetail, layout.nodes, nodeMap, selectedKey],
  );

  // Return focus to the previously selected node when closing detail via keyboard.
  useLayoutEffect(() => {
    if (!returnFocus) return;
    findNodeWrapper(containerRef.current, returnFocus.key)?.focus({ preventScroll: true });
  }, [returnFocus]);

  // Auto-pan ONLY after init, when the selected node changes or detail just opened, and the node is outside view.
  useLayoutEffect(() => {
    if (!initializedRef.current) return;
    if (!selectedKey) {
      lastPannedSelection.current = { key: '', hasDetail: false };
      return;
    }
    const item = nodeMap.get(selectedKey);
    if (!item) return;
    const prev = lastPannedSelection.current;
    const selectionChanged = prev.key !== selectedKey;
    const detailJustOpened = !prev.hasDetail && hasDetail;
    if (!selectionChanged && !detailJustOpened) return;
    lastPannedSelection.current = { key: selectedKey, hasDetail };

    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return;
    const topLeft = rf.screenToFlowPosition({ x: rect.left + VISIBLE_PADDING, y: rect.top + VISIBLE_PADDING });
    const bottomRight = rf.screenToFlowPosition({ x: rect.right - VISIBLE_PADDING, y: rect.bottom - VISIBLE_PADDING });
    const visibleArea = {
      x: topLeft.x,
      y: topLeft.y,
      width: Math.max(0, bottomRight.x - topLeft.x),
      height: Math.max(0, bottomRight.y - topLeft.y),
    };
    if (!rf.isNodeIntersecting(item, visibleArea, false)) {
      // The position of the layout, since the flow does not know a node yet that came with the same render.
      const { x, y } = item.position;
      rf.setCenter(x + CARD_WIDTH / 2, y + CARD_HEIGHT / 2, { zoom: rf.getViewport().zoom });
    }
  }, [selectedKey, hasDetail, nodeMap, rf]);

  const handleNodeClick = useCallback(
    (_event: ReactMouseEvent, node: SessionFlowNode) => {
      onSelectNode(node.data.node);
    },
    [onSelectNode],
  );

  const handleNodeEnter = useCallback((event: ReactMouseEvent, node: SessionFlowNode) => {
    setHoveredKey(node.data.node.key);
    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect) return;
    setTooltipPos({
      x: Math.min(Math.max(12, event.clientX - rect.left + 14), Math.max(12, rect.width - 280)),
      y: Math.min(Math.max(12, event.clientY - rect.top + 14), Math.max(12, rect.height - 120)),
    });
  }, []);

  const handleNodeLeave = useCallback(() => {
    setHoveredKey(null);
    setTooltipPos(null);
  }, []);

  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLDivElement>) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      if (!(e.target instanceof HTMLElement)) return;
      const wrapper = e.target.closest<HTMLElement>('.react-flow__node');
      const key = wrapper?.getAttribute('data-id') as GraphNodeKey | null;
      if (!key) return;
      const item = nodeMap.get(key);
      if (!item) return;
      e.preventDefault();
      onSelectNode(item.data.node);
    },
    [nodeMap, onSelectNode],
  );

  const presentNodeLegend = useMemo(() => {
    const items: { key: string; label: string; swatch: string }[] = [];
    const nodes = layout.nodes.map((n) => n.data.node);
    if (nodes.some((n) => n.kind === 'topic')) items.push({ key: 'topic', label: '话题', swatch: 'topic' });
    if (nodes.some((n) => n.kind === 'ask' && !n.delegated))
      items.push({ key: 'ask', label: '后台会话', swatch: 'ask' });
    if (nodes.some((n) => n.kind === 'ask' && n.delegated))
      items.push({ key: 'delegated', label: '交办', swatch: 'delegated' });
    if (nodes.some((n) => n.kind === 'schedule'))
      items.push({ key: 'schedule', label: '自动化任务', swatch: 'schedule' });
    return items;
  }, [layout.nodes]);

  const presentStates = useMemo(() => {
    const seen = new Set(layout.nodes.map((n) => nodeStatus(n.data.node)));
    return nodeStates.filter((state) => seen.has(state));
  }, [layout.nodes]);

  // Whether the border of a node tells of a failure that its state does not name.
  const hasFailedWork = useMemo(
    () => layout.nodes.some(({ data }) => borderTone(data.node) !== nodeStatus(data.node).tone),
    [layout.nodes],
  );

  const presentEdgeKinds = useMemo(() => {
    const seen = new Set<GraphEdgeKind>();
    for (const e of rawEdges) seen.add(e.kind);
    return (['opened', 'asked', 'delegated', 'continued'] as GraphEdgeKind[]).filter((k) => seen.has(k));
  }, [rawEdges]);

  const hoveredNode = hoveredKey ? (nodeMap.get(hoveredKey)?.data.node ?? null) : null;

  return (
    <div ref={containerRef} className="graph-canvas" onKeyDown={handleKeyDown}>
      <ReactFlow
        nodes={flowNodes}
        edges={flowEdges}
        nodeTypes={nodeTypes}
        nodesDraggable={false}
        nodesConnectable={false}
        edgesFocusable={false}
        elementsSelectable={false}
        deleteKeyCode={null}
        zoomOnDoubleClick={false}
        paneDragThreshold={5}
        minZoom={0.2}
        maxZoom={2}
        proOptions={PRO_OPTIONS}
        ariaLabelConfig={ARIA_LABEL_CONFIG}
        onInit={handleInit}
        onMoveStart={handleNodeLeave}
        onNodeClick={handleNodeClick}
        onNodeMouseEnter={handleNodeEnter}
        onNodeMouseLeave={handleNodeLeave}
        aria-label="会话关系图"
      >
        <Background variant={BackgroundVariant.Dots} gap={20} size={1} color="var(--grid-dot)" />

        <Panel position="bottom-right" className="graph-controls" role="group" aria-label="画布缩放">
          <button type="button" className="secondary graph-ctrl-btn" onClick={() => rf.zoomIn()}>
            放大
          </button>
          <button type="button" className="secondary graph-ctrl-btn" onClick={() => rf.zoomOut()}>
            缩小
          </button>
          <button
            type="button"
            className="secondary graph-ctrl-btn"
            onClick={() => rf.fitView({ padding: 0.08, maxZoom: 1 })}
          >
            适应窗口
          </button>
        </Panel>

        <Panel position="bottom-left" className={`graph-legend${legendOpen ? ' graph-legend--open' : ''}`}>
          <button
            type="button"
            className="graph-legend-toggle"
            aria-expanded={legendOpen}
            onClick={() => setLegendOpen((open) => !open)}
          >
            <span>图例</span>
            <Icon name="chevron-down" />
          </button>
          {legendOpen && (
            <div className="graph-legend-body">
              {presentNodeLegend.length > 0 && (
                <div className="graph-legend-section">
                  <div className="graph-legend-heading">节点</div>
                  <ul className="graph-legend-list">
                    {presentNodeLegend.map((item) => (
                      <li key={item.key}>
                        <span className={`graph-swatch graph-swatch--${item.swatch}`} />
                        <span>{item.label}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {presentStates.length > 0 && (
                <div className="graph-legend-section">
                  <div className="graph-legend-heading">状态</div>
                  <ul className="graph-legend-list">
                    {presentStates.map((state) => (
                      <li key={state.label}>
                        <span className={`graph-state-sample ${cardLook(state.tone, state.faded)}`}>
                          <span className={`graph-dot graph-dot--${state.tone}`} />
                        </span>
                        <span>
                          <strong>{state.label}</strong>：{state.description}
                        </span>
                      </li>
                    ))}
                    {hasFailedWork && (
                      <li>
                        <span className="graph-state-sample graph-node--error" />
                        <span>
                          <strong>红色边框</strong>：汇报了没有做成，或者上次运行失败
                        </span>
                      </li>
                    )}
                  </ul>
                </div>
              )}
              {presentEdgeKinds.length > 0 && (
                <div className="graph-legend-section">
                  <div className="graph-legend-heading">连线</div>
                  <ul className="graph-legend-list">
                    {presentEdgeKinds.map((kind) => (
                      <li key={kind}>
                        <span className={`graph-line-sample graph-line-sample--${kind}`} />
                        <span>
                          <strong>{edgeLabels[kind].label}</strong>：{edgeLabels[kind].description}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </Panel>
      </ReactFlow>

      {hoveredNode && tooltipPos && (
        <div className="graph-tooltip" style={{ left: tooltipPos.x, top: tooltipPos.y }} role="tooltip">
          <div className="graph-tooltip-title">{nodeDisplayTitle(hoveredNode.title)}</div>
          <div className="graph-tooltip-row">
            <span>{nodeKindLabel(hoveredNode)}</span>
            <span>·</span>
            <span>{nodeStatus(hoveredNode).label}</span>
            {hoveredNode.bindingId && bindingNames[hoveredNode.bindingId] && (
              <>
                <span>·</span>
                <span>{bindingNames[hoveredNode.bindingId]}</span>
              </>
            )}
          </div>
          {hoveredNode.origin && <div className="graph-tooltip-meta">来源：{originLabels[hoveredNode.origin]}</div>}
          {hoveredNode.phrase && <div className="graph-tooltip-meta">触发：{hoveredNode.phrase}</div>}
        </div>
      )}
    </div>
  );
}

export function SessionGraph(props: Props) {
  return (
    <ReactFlowProvider>
      <SessionGraphInner {...props} />
    </ReactFlowProvider>
  );
}
