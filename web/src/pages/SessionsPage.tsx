import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent as ReactMouseEvent } from 'react';
import type { ConsoleAsk, ConsoleAskDetail } from '../../../server/console-state.ts';
import type {
  GraphNode,
  GraphNodeKey,
  GraphRoot,
  GraphRootsResponse,
  GraphTreeResponse,
} from '../../../tasks/graph-types.ts';
import type { ConsoleTopic } from '../../../topics/console-topics.ts';
import type { ConsoleTopicDetail, TopicTranscript } from '../../../topics/topic-detail.ts';
import { callApi, request } from '../api.ts';
import { Badge } from '../components/Badge.tsx';
import { EmptyState } from '../components/EmptyState.tsx';
import { Icon } from '../components/Icon.tsx';
import { PropSection } from '../components/InlineFields.tsx';
import { MarkdownContent } from '../components/MarkdownContent.tsx';
import { DetailHeader, MasterDetail, MasterItem } from '../components/MasterDetail.tsx';
import { nodeDisplayTitle, nodeKindLabel, SessionGraph } from '../components/SessionGraph.tsx';
import { SessionMessages } from '../components/SessionMessages.tsx';
import { TranscriptList } from '../components/TranscriptList.tsx';
import { layoutGraph } from '../graph-layout.ts';
import { askSource, formatDateTime, formatRelativeTime, nodeStatus, sessionStatus, taskStatus } from '../model.ts';
import type { BridgeState } from '../useBridge.ts';

type Scope = 'open' | 'all';
type SessionEntry = { kind: 'topic'; topic: ConsoleTopic } | { kind: 'ask'; ask: ConsoleAsk };

const GRAPH_POLL_MS = 10_000;

type Props = {
  state: BridgeState;
  selectedId: string;
  selectedNodeId?: string;
  onSelect: (id: string) => void;
  onSelectSession?: (rootId: string, nodeId?: string, opts?: { replace?: boolean }) => void;
  bindingId: string;
  onBindingChange: (bindingId: string) => void;
};

function transcriptEmptyMessage(transcript: Exclude<TopicTranscript, { status: 'ok' }>) {
  if (transcript.status === 'no_session') return '这个会话没有对话记录';
  if (transcript.status === 'offline') return `机器 ${transcript.machineName} 不在线，读不到对话记录`;
  if (transcript.status === 'not_found') return '这台机器上找不到这个会话的记录文件';
  return `读取对话记录失败：${transcript.message}`;
}

function MessagesSection({
  sessions,
  transcript,
  open,
}: {
  sessions?: string[];
  transcript?: TopicTranscript;
  open: boolean;
}) {
  const sessionList = sessions ?? [];
  const hasSessions = sessionList.length > 0;
  return (
    <PropSection
      title="消息"
      action={
        <span className="detail-hint">
          {hasSessions
            ? '收到的输入和 Agent 每一轮的回复'
            : '会话的记录在结束 7 天后删除，这里是机器上的对话文件里最近 100 条，只含收到的消息和最终回复'}
        </span>
      }
    >
      {hasSessions ? (
        <SessionMessages sessions={sessionList} open={open} />
      ) : !transcript ? (
        <p className="detail-empty">这个会话没有对话记录</p>
      ) : transcript.status !== 'ok' ? (
        <p className="detail-empty">{transcriptEmptyMessage(transcript)}</p>
      ) : (
        <TranscriptList entries={transcript.entries} incomplete={transcript.incomplete} />
      )}
    </PropSection>
  );
}

function SessionDetail({
  topic,
  onClose,
}: {
  topic: ConsoleTopic;
  onClose?: (e: ReactMouseEvent<HTMLButtonElement>) => void;
}) {
  const [detail, setDetail] = useState<ConsoleTopicDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');
    setDetail(null);
    request<ConsoleTopicDetail>(`/topics/detail?id=${encodeURIComponent(topic.id)}`).then(
      (data) => {
        if (cancelled) return;
        setDetail(data);
        setLoading(false);
      },
      (e: Error) => {
        if (cancelled) return;
        setError(e.message || '加载失败');
        setLoading(false);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [topic.id]);

  // From the topic, which is read again and again, while the detail is read once and says how the topic stood then.
  const status = sessionStatus(topic);
  const taskBadge = detail?.task ? taskStatus(detail.task.state) : null;

  return (
    <>
      <DetailHeader
        title={nodeDisplayTitle(detail?.title ?? topic.title)}
        badge={<Badge tone={status.tone}>{status.label}</Badge>}
        subtitle={
          <time className="mono" dateTime={new Date(topic.createdAt).toISOString()}>
            {formatDateTime(topic.createdAt)}
          </time>
        }
        actions={
          detail?.feishuUrl || onClose ? (
            <>
              {detail?.feishuUrl && (
                <a className="secondary session-feishu-link" href={detail.feishuUrl} target="_blank" rel="noreferrer">
                  在飞书中打开
                  <Icon name="out" />
                </a>
              )}
              {onClose && (
                <button type="button" className="icon" aria-label="关闭详情" title="关闭详情" onClick={onClose}>
                  <Icon name="close" />
                </button>
              )}
            </>
          ) : undefined
        }
      />

      <div className="md-detail-body session-detail">
        {loading && <p className="session-detail-loading">正在加载会话详情…</p>}
        {!loading && error && <div className="card-error">{error}</div>}
        {!loading && detail && (
          <>
            <PropSection title="任务">
              {detail.task ? (
                <div className="detail-task">
                  {taskBadge && <Badge tone={taskBadge.tone}>{taskBadge.label}</Badge>}
                  <MarkdownContent className="detail-task-body">{detail.task.goal}</MarkdownContent>
                </div>
              ) : (
                <p className="detail-empty">暂无任务记录</p>
              )}
            </PropSection>

            <PropSection title="运行位置">
              <dl className="detail-grid">
                <div>
                  <dt>来源</dt>
                  <dd>{detail.chatName || '—'}</dd>
                </div>
                <div>
                  <dt>项目</dt>
                  <dd>{detail.projectName || '—'}</dd>
                </div>
                <div>
                  <dt>Agent 配置</dt>
                  <dd>{detail.agentConfigName || (detail.adopted ? '接管会话' : '—')}</dd>
                </div>
                <div>
                  <dt>机器</dt>
                  <dd className="mono">{detail.machineName || '—'}</dd>
                </div>
                <div>
                  <dt>Agent</dt>
                  <dd className="mono">{detail.agentName || '—'}</dd>
                </div>
                <div>
                  <dt>分支</dt>
                  <dd className="mono">{detail.branch || '—'}</dd>
                </div>
              </dl>
              {['failed', 'closed'].includes(detail.state) && detail.error && (
                <p className="detail-error">{detail.error}</p>
              )}
            </PropSection>

            <MessagesSection
              sessions={detail.sessions}
              transcript={detail.transcript}
              open={topic.state !== 'closed' && topic.state !== 'failed'}
            />
          </>
        )}
      </div>
    </>
  );
}

function AskDetail({ ask, onClose }: { ask: ConsoleAsk; onClose?: (e: ReactMouseEvent<HTMLButtonElement>) => void }) {
  const [detail, setDetail] = useState<ConsoleAskDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');
    setDetail(null);
    request<ConsoleAskDetail>(`/asks/detail?id=${encodeURIComponent(ask.id)}`).then(
      (data) => {
        if (cancelled) return;
        setDetail(data);
        setLoading(false);
      },
      (e: Error) => {
        if (cancelled) return;
        setError(e.message || '加载失败');
        setLoading(false);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [ask.id]);

  const current = detail ?? ask;
  // From the ask, which is read again and again, while the detail is read once and says how the ask stood then.
  const status = sessionStatus(ask);

  return (
    <>
      <DetailHeader
        title={nodeDisplayTitle(current.title)}
        badge={<Badge tone={status.tone}>{status.label}</Badge>}
        subtitle={
          <time className="mono" dateTime={new Date(current.createdAt).toISOString()}>
            {formatDateTime(current.createdAt)}
          </time>
        }
        actions={
          onClose ? (
            <button type="button" className="icon" aria-label="关闭详情" title="关闭详情" onClick={onClose}>
              <Icon name="close" />
            </button>
          ) : undefined
        }
      />

      <div className="md-detail-body session-detail">
        {loading && <p className="session-detail-loading">正在加载会话详情…</p>}
        {!loading && error && <div className="card-error">{error}</div>}
        {!loading && detail && (
          <>
            {detail.report && (
              <PropSection title="结论">
                <div className="detail-task">
                  <Badge tone={detail.report.achieved ? 'ok' : 'error'}>
                    {detail.report.achieved ? '已完成' : '失败'}
                  </Badge>
                  {detail.report.summary ? (
                    <MarkdownContent className="detail-task-body">{detail.report.summary}</MarkdownContent>
                  ) : (
                    <p>（无回复）</p>
                  )}
                </div>
              </PropSection>
            )}

            <PropSection title="运行信息">
              <dl className="detail-grid">
                <div>
                  <dt>来源</dt>
                  <dd>{askSource(detail)}</dd>
                </div>
                <div>
                  <dt>创建时间</dt>
                  <dd className="mono">
                    <time dateTime={new Date(detail.createdAt).toISOString()}>{formatDateTime(detail.createdAt)}</time>
                  </dd>
                </div>
                <div>
                  <dt>最近活动时间</dt>
                  <dd className="mono">
                    <time dateTime={new Date(detail.lastActiveAt).toISOString()}>
                      {formatDateTime(detail.lastActiveAt)}
                    </time>
                  </dd>
                </div>
                {detail.closedAt != null && (
                  <div>
                    <dt>结束时间</dt>
                    <dd className="mono">
                      <time dateTime={new Date(detail.closedAt).toISOString()}>{formatDateTime(detail.closedAt)}</time>
                    </dd>
                  </div>
                )}
              </dl>
              {detail.state === 'failed' && detail.error && <p className="detail-error">{detail.error}</p>}
            </PropSection>

            <MessagesSection
              sessions={detail.sessions}
              transcript={detail.transcript}
              open={ask.state !== 'closed' && ask.state !== 'failed'}
            />
          </>
        )}
      </div>
    </>
  );
}

function syntheticTopicFromNode(node: GraphNode): ConsoleTopic {
  return {
    id: node.id,
    bindingId: node.bindingId,
    appId: '',
    chatId: '',
    rootId: '',
    title: node.title,
    state: node.state as ConsoleTopic['state'],
    status: node.status,
    error: '',
    createdAt: node.createdAt,
    agentName: '',
    ...(node.resident ? { resident: true as const } : {}),
  };
}

function syntheticAskFromNode(node: GraphNode): ConsoleAsk {
  return {
    id: node.id,
    title: node.title,
    bindingId: node.bindingId,
    state: node.state as ConsoleAsk['state'],
    status: node.status,
    createdAt: node.createdAt,
    lastActiveAt: node.activeAt,
  };
}

function nodeKeyFromState(state: BridgeState, id: string): GraphNodeKey | null {
  if (state.topics.some((t) => t.id === id)) return `topic:${id}`;
  if (state.asks.some((a) => a.id === id)) return `ask:${id}`;
  if (state.schedules.some((s) => s.id === id)) return `schedule:${id}`;
  return null;
}

function isRootOpen(root: GraphRoot): boolean {
  return Boolean(root.node.live) || root.unfinishedDescendants > 0;
}

function rootDescendantsText(root: Pick<GraphRoot, 'descendants' | 'workingDescendants' | 'node'>): string | null {
  if (root.node.resident || root.descendants === 0) return null;
  return root.workingDescendants > 0
    ? `下面 ${root.descendants} 个会话 · ${root.workingDescendants} 个在工作`
    : `下面 ${root.descendants} 个会话`;
}

export function SessionsPage({
  state,
  selectedId,
  selectedNodeId = '',
  onSelect,
  onSelectSession,
  bindingId,
  onBindingChange,
}: Props) {
  const [scope, setScope] = useState<Scope>('open');
  const [search, setSearch] = useState('');

  // Root list from GET /api/graph/roots; separated from "session missing" notice so refreshes never clobber it.
  const [rootsData, setRootsData] = useState<GraphRoot[] | null>(null);
  const rootsDataRef = useRef<GraphRoot[] | null>(null);
  rootsDataRef.current = rootsData;
  const stateRef = useRef(state);
  stateRef.current = state;

  const [rootsLoading, setRootsLoading] = useState(true);
  const [rootsLoadError, setRootsLoadError] = useState('');
  const [rootsRefreshError, setRootsRefreshError] = useState('');
  const [missingNotice, setMissingNotice] = useState('');
  const [resolvedSoloNode, setResolvedSoloNode] = useState<GraphNode | null>(null);

  // Pins a session ID in list+detail mode while viewing it so a background poll adding descendants
  // does not yank the user out of the detail view into the tree graph until they click the row again.
  const [pinnedListId, setPinnedListId] = useState('');

  // Tree view state driven by URL (selectedId / selectedNodeId).
  const [tree, setTree] = useState<GraphTreeResponse | null>(null);
  const [treeLoading, setTreeLoading] = useState(false);
  const [treeError, setTreeError] = useState('');
  const [returnFocus, setReturnFocus] = useState<{ key: GraphNodeKey; seq: number } | null>(null);

  const rootsInFlight = useRef(false);
  const treeFetchSeq = useRef(0);
  const treeInFlight = useRef<GraphNodeKey | null>(null);
  const lastFetchedTreeKey = useRef<GraphNodeKey | null>(null);
  const preloadedTreeRootId = useRef<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const savedListScroll = useRef(0);
  const lastOpenedRootId = useRef('');
  const wasInTreeView = useRef(false);
  const resolvedAttemptId = useRef('');

  const navCallbacks = useRef({ onSelect, onSelectSession });
  navCallbacks.current = { onSelect, onSelectSession };

  const navigateSession = useCallback((rootId: string, nodeId = '', opts?: { replace?: boolean }) => {
    if (navCallbacks.current.onSelectSession) {
      navCallbacks.current.onSelectSession(rootId, nodeId, opts);
    } else {
      navCallbacks.current.onSelect(rootId);
    }
  }, []);

  const matchedRoot = useMemo(
    () => (selectedId && rootsData ? (rootsData.find((r) => r.node.id === selectedId) ?? null) : null),
    [rootsData, selectedId],
  );

  // When landing on or clicking a root without descendants (or resident), pin it in list+detail mode.
  useEffect(() => {
    if (!selectedId || selectedNodeId) {
      setPinnedListId('');
      return;
    }
    if (matchedRoot && (matchedRoot.node.resident || matchedRoot.descendants === 0)) {
      setPinnedListId(selectedId);
    } else if (pinnedListId && pinnedListId !== selectedId) {
      setPinnedListId('');
    }
  }, [selectedId, selectedNodeId, matchedRoot, pinnedListId]);

  const isMatchedTreeRoot = Boolean(
    matchedRoot && !matchedRoot.node.resident && matchedRoot.descendants > 0 && pinnedListId !== selectedId,
  );
  const inTreeView = Boolean(selectedId && (selectedNodeId || isMatchedTreeRoot));

  const treeRootKey: GraphNodeKey | null = useMemo(() => {
    if (!inTreeView) return null;
    if (matchedRoot) return matchedRoot.node.key;
    if (tree?.nodes[0]?.id === selectedId) return tree.nodes[0].key;
    return nodeKeyFromState(state, selectedId) ?? (selectedNodeId ? nodeKeyFromState(state, selectedNodeId) : null);
  }, [inTreeView, matchedRoot, tree, state, selectedId, selectedNodeId]);

  // Query /api/graph/tree by the selected node's key when one is selected so the 400-node cap always retains it.
  const treeQueryKey: GraphNodeKey | null = useMemo(() => {
    if (!inTreeView) return null;
    if (selectedNodeId) {
      const fromTree = tree?.nodes.find((n) => n.id === selectedNodeId)?.key;
      if (fromTree) return fromTree;
      const fromState = nodeKeyFromState(state, selectedNodeId);
      if (fromState) return fromState;
      if (matchedRoot && matchedRoot.node.id === selectedNodeId) return matchedRoot.node.key;
    }
    return treeRootKey;
  }, [inTreeView, selectedNodeId, tree, state, matchedRoot, treeRootKey]);

  const treeQueryKeyRef = useRef<GraphNodeKey | null>(treeQueryKey);
  treeQueryKeyRef.current = treeQueryKey;

  const loadRoots = useCallback(() => {
    if (rootsInFlight.current) return;
    rootsInFlight.current = true;
    if (rootsDataRef.current === null) {
      setRootsLoading(true);
      setRootsLoadError('');
    }
    request<GraphRootsResponse>('/graph/roots').then(
      (data) => {
        rootsInFlight.current = false;
        if (Array.isArray(data?.roots)) {
          setRootsData(data.roots);
          setRootsLoadError('');
          setRootsRefreshError('');
        }
        setRootsLoading(false);
      },
      (e: Error) => {
        rootsInFlight.current = false;
        const msg = e.message || '请求失败';
        if (rootsDataRef.current === null) {
          setRootsLoadError(`会话列表加载失败：${msg}`);
        } else {
          setRootsRefreshError(`会话列表没能刷新：${msg}`);
        }
        setRootsLoading(false);
      },
    );
  }, []);

  // Poll GET /api/graph/roots while in list view; also do a one-shot fetch on mount if directly landing on a tree URL.
  useEffect(() => {
    if (inTreeView) {
      if (rootsDataRef.current === null) loadRoots();
      return;
    }
    loadRoots();
    const timer = window.setInterval(loadRoots, GRAPH_POLL_MS);
    return () => window.clearInterval(timer);
  }, [inTreeView, loadRoots]);

  // Restore list scroll position and return focus to the previously opened root row when leaving tree view.
  useLayoutEffect(() => {
    if (inTreeView) {
      if (selectedId) lastOpenedRootId.current = selectedId;
      wasInTreeView.current = true;
      return;
    }
    if (wasInTreeView.current) {
      wasInTreeView.current = false;
      if (listRef.current) listRef.current.scrollTop = savedListScroll.current;
      const targetId = lastOpenedRootId.current;
      if (targetId && listRef.current) {
        const row = [...listRef.current.querySelectorAll<HTMLButtonElement>('[data-root-id]')].find(
          (btn) => btn.getAttribute('data-root-id') === targetId,
        );
        row?.focus({ preventScroll: true });
      }
    }
  }, [inTreeView, selectedId]);

  // Clear "session missing" notice in list view when navigating to a valid root.
  useEffect(() => {
    if (!inTreeView && matchedRoot && !selectedNodeId) {
      setMissingNotice('');
    }
  }, [inTreeView, matchedRoot, selectedNodeId]);

  // Clear resolvedSoloNode only when selectedId changes or the session enters rootsData.
  useEffect(() => {
    resolvedAttemptId.current = '';
    setResolvedSoloNode((prev) => (prev && prev.id === selectedId ? prev : null));
  }, [selectedId]);

  useEffect(() => {
    if (matchedRoot && resolvedSoloNode && resolvedSoloNode.id === matchedRoot.node.id) {
      setResolvedSoloNode(null);
    }
  }, [matchedRoot, resolvedSoloNode]);

  // Resolve a single-ID URL (#sessions/<id>) that is not in the root list: look up its kind in /api/state,
  // query /api/graph/tree?node=<key> to find its root, and replace the URL with #sessions/<rootId>/<id>.
  // Does not clear or reload an already-resolved newly created session on subsequent polls.
  const hasRoots = rootsData !== null;
  useEffect(() => {
    if (!selectedId || selectedNodeId || !hasRoots || matchedRoot) return;
    if (resolvedSoloNode?.id === selectedId || resolvedAttemptId.current === selectedId) return;
    resolvedAttemptId.current = selectedId;
    const key = nodeKeyFromState(stateRef.current, selectedId);
    if (!key) {
      setMissingNotice('这个会话已经不在了');
      return;
    }
    let cancelled = false;
    callApi(`/graph/tree?node=${encodeURIComponent(key)}`)
      .then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (cancelled) return;
        if (res.status === 404) {
          setMissingNotice('这个会话已经不在了');
          return;
        }
        if (!res.ok) {
          setRootsRefreshError(`会话加载失败：${(data as { error?: string }).error || '请求失败'}`);
          return;
        }
        const treeData = data as GraphTreeResponse;
        const rootNode = treeData.nodes[0];
        if (!rootNode) {
          setMissingNotice('这个会话已经不在了');
          return;
        }
        setMissingNotice('');
        if (rootNode.id !== selectedId || treeData.nodes.length > 1) {
          preloadedTreeRootId.current = rootNode.id;
          setTree(treeData);
          setTreeError('');
          setTreeLoading(false);
          navigateSession(rootNode.id, selectedId, { replace: true });
        } else {
          setResolvedSoloNode(rootNode);
        }
      })
      .catch((e: Error) => {
        if (!cancelled) setRootsRefreshError(`会话加载失败：${e.message || '请求失败'}`);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedId, selectedNodeId, hasRoots, matchedRoot, resolvedSoloNode, navigateSession]);

  // If URL points to #sessions/<rootId>/<nodeId> for a root that does not exist anywhere, return to list with notice.
  useEffect(() => {
    if (!inTreeView || !hasRoots || treeRootKey) return;
    setMissingNotice('这个会话已经不在了');
    setTree(null);
    navigateSession('', '', { replace: true });
  }, [inTreeView, hasRoots, treeRootKey, navigateSession]);

  // If URL points to #sessions/<rootId>/<missingNodeId> where the root tree loaded without that node,
  // stay on the root's tree, show 「这个会话已经不在了」, and select no node.
  useEffect(() => {
    if (!inTreeView || !tree || !selectedNodeId) return;
    if (tree.nodes.some((n) => n.id === selectedNodeId)) {
      setMissingNotice('');
    } else {
      setMissingNotice('这个会话已经不在了');
    }
  }, [inTreeView, tree, selectedNodeId]);

  const fetchTree = useCallback(
    async (nodeKey: GraphNodeKey, opts?: { reset?: boolean; fallbackRootKey?: GraphNodeKey | null }) => {
      if (!opts?.reset && treeInFlight.current === nodeKey) return;
      const seq = (treeFetchSeq.current += 1);
      treeInFlight.current = nodeKey;
      lastFetchedTreeKey.current = nodeKey;
      if (opts?.reset) setTreeLoading(true);
      try {
        const res = await callApi(`/graph/tree?node=${encodeURIComponent(nodeKey)}`);
        const data = await res.json().catch(() => ({}));
        if (seq !== treeFetchSeq.current) return;
        if (res.status === 404) {
          const fallbackKey = opts?.fallbackRootKey;
          if (fallbackKey && fallbackKey !== nodeKey) {
            const rootRes = await callApi(`/graph/tree?node=${encodeURIComponent(fallbackKey)}`);
            const rootData = await rootRes.json().catch(() => ({}));
            if (seq !== treeFetchSeq.current) return;
            if (rootRes.ok) {
              const rootTree = rootData as GraphTreeResponse;
              lastFetchedTreeKey.current = fallbackKey;
              setTree(rootTree);
              setTreeError('');
              setTreeLoading(false);
              setMissingNotice('这个会话已经不在了');
              const rootId = rootTree.nodes[0]?.id ?? selectedId;
              navigateSession(rootId, '', { replace: true });
              return;
            }
          }
          setTree(null);
          setTreeLoading(false);
          setMissingNotice('这个会话已经不在了');
          navigateSession('', '', { replace: true });
          return;
        }
        if (!res.ok) throw new Error((data as { error?: string }).error || '请求失败');
        setTree(data as GraphTreeResponse);
        setTreeError('');
        setTreeLoading(false);
      } catch (e) {
        if (seq !== treeFetchSeq.current) return;
        setTreeError((e as Error).message || '请求失败');
        setTreeLoading(false);
      } finally {
        if (seq === treeFetchSeq.current) treeInFlight.current = null;
      }
    },
    [navigateSession, selectedId],
  );

  // Fetch & poll the active tree whenever the root changes; polls always use the currently selected node's key
  // (or the root's key) without resetting pan/zoom or tearing down the tree when switching selected nodes.
  useEffect(() => {
    if (!inTreeView || !treeRootKey) return;
    const initialKey = treeQueryKeyRef.current ?? treeRootKey;
    if (preloadedTreeRootId.current === selectedId) {
      preloadedTreeRootId.current = null;
      lastFetchedTreeKey.current = initialKey;
    } else {
      setTree(null);
      setTreeError('');
      // The notice tells of the session opened before this tree. A node that this tree lacks brings it back once the tree is there.
      setMissingNotice('');
      fetchTree(initialKey, { reset: true, fallbackRootKey: treeRootKey });
    }
    const timer = window.setInterval(() => {
      const pollKey = treeQueryKeyRef.current ?? treeRootKey;
      if (pollKey) fetchTree(pollKey, { fallbackRootKey: treeRootKey });
    }, GRAPH_POLL_MS);
    return () => {
      window.clearInterval(timer);
      treeFetchSeq.current += 1;
      treeInFlight.current = null;
      lastFetchedTreeKey.current = null;
    };
  }, [inTreeView, selectedId, treeRootKey, fetchTree]);

  // Immediately fetch /api/graph/tree?node=<newKey> when switching selected node inside the same tree.
  useEffect(() => {
    if (!inTreeView || !treeRootKey || !treeQueryKey) return;
    if (lastFetchedTreeKey.current === null || lastFetchedTreeKey.current === treeQueryKey) return;
    fetchTree(treeQueryKey, { fallbackRootKey: treeRootKey });
  }, [inTreeView, treeRootKey, treeQueryKey, fetchTree]);

  const bindingNames = useMemo(() => Object.fromEntries(state.bindings.map((b) => [b.id, b.name])), [state.bindings]);

  const selectedTreeEntry: SessionEntry | null = useMemo(() => {
    if (!selectedNodeId || !tree) return null;
    const node = tree.nodes.find((n) => n.id === selectedNodeId && (n.kind === 'topic' || n.kind === 'ask'));
    if (!node) return null;
    const topic = state.topics.find((t) => t.id === selectedNodeId);
    if (topic) return { kind: 'topic', topic };
    const ask = state.asks.find((a) => a.id === selectedNodeId);
    if (ask) return { kind: 'ask', ask };
    if (node.kind === 'topic') return { kind: 'topic', topic: syntheticTopicFromNode(node) };
    return { kind: 'ask', ask: syntheticAskFromNode(node) };
  }, [selectedNodeId, tree, state.topics, state.asks]);

  const selectedTreeKey: GraphNodeKey | '' = selectedTreeEntry
    ? selectedTreeEntry.kind === 'topic'
      ? `topic:${selectedTreeEntry.topic.id}`
      : `ask:${selectedTreeEntry.ask.id}`
    : '';

  const layout = useMemo(() => (tree ? layoutGraph(tree.nodes, tree.edges) : layoutGraph([], [])), [tree]);

  const treeRootId = tree?.nodes[0]?.id ?? selectedId;

  const handleSelectGraphNode = useCallback(
    (node: GraphNode) => {
      setMissingNotice('');
      if (node.kind === 'schedule') {
        window.location.hash = `#automations/${encodeURIComponent(node.id)}`;
        return;
      }
      navigateSession(treeRootId, node.id);
    },
    [navigateSession, treeRootId],
  );

  const handleCloseDetail = useCallback(
    (e: ReactMouseEvent<HTMLButtonElement>) => {
      if (e.detail === 0 && selectedTreeKey) {
        setReturnFocus((prev) => ({ key: selectedTreeKey, seq: (prev?.seq ?? 0) + 1 }));
      }
      navigateSession(treeRootId);
    },
    [navigateSession, selectedTreeKey, treeRootId],
  );

  // --- Tree relation graph view ---
  if (inTreeView) {
    const rootTitle = nodeDisplayTitle(matchedRoot?.node.title ?? tree?.nodes[0]?.title ?? '');
    return (
      <div className="graph-page">
        <header className="graph-toolbar">
          <div className="graph-toolbar-left">
            <button
              type="button"
              className="secondary graph-back-btn"
              onClick={() => {
                setMissingNotice('');
                navigateSession('');
              }}
            >
              返回列表
            </button>
            <h1 className="graph-page-title">{rootTitle}</h1>
          </div>
        </header>

        {missingNotice && (
          <div className="graph-banner graph-banner--warn" role="status">
            {missingNotice}
          </div>
        )}

        {tree && tree.omitted > 0 && (
          <div className="graph-banner graph-banner--warn" role="status">
            {`只画了最近活动的 400 个，另有 ${tree.omitted} 个更早的会话没有画。`}
          </div>
        )}

        {treeError && (
          <div className="graph-banner graph-banner--error" role="alert">
            {`关系图没能刷新：${treeError}`}
          </div>
        )}

        <div className={`graph-body${selectedTreeEntry ? ' graph-body--with-detail' : ''}`}>
          <div className="graph-stage">
            {treeLoading && !tree ? (
              <div className="graph-empty">
                <p className="session-detail-loading">正在加载关系图…</p>
              </div>
            ) : tree ? (
              <SessionGraph
                key={tree.nodes[0]?.key ?? treeRootKey ?? selectedId}
                layout={layout}
                selectedKey={selectedTreeKey}
                hasDetail={Boolean(selectedTreeEntry)}
                returnFocus={returnFocus}
                bindingNames={bindingNames}
                onSelectNode={handleSelectGraphNode}
              />
            ) : null}
          </div>

          {selectedTreeEntry && (
            <aside className="graph-detail md-detail" aria-label="会话详情">
              {selectedTreeEntry.kind === 'ask' ? (
                <AskDetail key={selectedTreeEntry.ask.id} ask={selectedTreeEntry.ask} onClose={handleCloseDetail} />
              ) : (
                <SessionDetail
                  key={selectedTreeEntry.topic.id}
                  topic={selectedTreeEntry.topic}
                  onClose={handleCloseDetail}
                />
              )}
            </aside>
          )}
        </div>
      </div>
    );
  }

  // --- Root list view (default) ---
  const query = search.trim().toLowerCase();

  const filters = (
    <>
      <div className="segmented" role="group" aria-label="会话范围">
        <button
          type="button"
          className={scope === 'open' ? 'segmented-button active' : 'segmented-button'}
          aria-pressed={scope === 'open'}
          onClick={() => setScope('open')}
        >
          未结束
        </button>
        <button
          type="button"
          className={scope === 'all' ? 'segmented-button active' : 'segmented-button'}
          aria-pressed={scope === 'all'}
          onClick={() => setScope('all')}
        >
          全部
        </button>
      </div>
      <select
        className="sessions-source-filter"
        aria-label="来源"
        value={bindingId}
        onChange={(e) => onBindingChange(e.target.value)}
      >
        <option value="">全部来源</option>
        {state.bindings.map((b) => (
          <option key={b.id} value={b.id}>
            {b.name}
          </option>
        ))}
      </select>
      <input
        type="search"
        className="sessions-search-filter"
        aria-label="搜索标题"
        placeholder="搜索标题"
        value={search}
        onChange={(e) => setSearch(e.target.value)}
      />
      {missingNotice && (
        <p className="roots-notice" role="status">
          {missingNotice}
        </p>
      )}
      {rootsRefreshError && (
        <p className="roots-notice" role="alert">
          {rootsRefreshError}
        </p>
      )}
    </>
  );

  const filteredRoots = (rootsData ?? [])
    .filter((r) => (scope === 'open' ? isRootOpen(r) : true))
    .filter((r) => (bindingId ? r.bindingIds.includes(bindingId) : true))
    .filter((r) => (!query ? true : r.node.title.toLowerCase().includes(query)))
    .sort((a, b) => b.lastActiveAt - a.lastActiveAt || (a.node.key < b.node.key ? -1 : 1));

  // Only show right-hand detail when a leaf/resident (or pinned-in-list) session is explicitly selected in the URL.
  const activeLeafNode: GraphNode | null =
    matchedRoot &&
    (matchedRoot.node.resident || matchedRoot.descendants === 0 || pinnedListId === selectedId) &&
    matchedRoot.node.kind !== 'schedule'
      ? matchedRoot.node
      : resolvedSoloNode && resolvedSoloNode.kind !== 'schedule'
        ? resolvedSoloNode
        : null;

  const list =
    rootsData !== null && filteredRoots.length > 0
      ? filteredRoots.map((r) => {
          const { node } = r;
          const status = nodeStatus(node);
          const timeMs = r.lastActiveAt;
          const meta = [nodeKindLabel(node), bindingNames[node.bindingId]].filter(Boolean).join(' · ');
          const summaryText = rootDescendantsText(r);
          const summary = summaryText ? <span className="root-tree-badge">{summaryText}</span> : undefined;
          const hasTree = !node.resident && r.descendants > 0;
          return (
            <MasterItem
              key={node.key}
              dataRootId={node.id}
              active={activeLeafNode?.id === node.id}
              muted={!isRootOpen(r)}
              problem={node.state === 'failed'}
              title={nodeDisplayTitle(node.title)}
              badge={<Badge tone={status.tone}>{status.label}</Badge>}
              meta={meta}
              summary={summary}
              aside={
                <time dateTime={new Date(timeMs).toISOString()} title={formatDateTime(timeMs)}>
                  {formatRelativeTime(timeMs)}
                </time>
              }
              onClick={() => {
                setMissingNotice('');
                if (hasTree) {
                  if (listRef.current) savedListScroll.current = listRef.current.scrollTop;
                  setPinnedListId('');
                  navigateSession(node.id);
                  return;
                }
                if (node.kind === 'schedule') {
                  window.location.hash = `#automations/${encodeURIComponent(node.id)}`;
                  return;
                }
                setPinnedListId(node.id);
                navigateSession(node.id);
              }}
            />
          );
        })
      : null;

  let listEmpty: React.ReactNode = undefined;
  if (rootsData === null) {
    if (rootsLoadError) {
      listEmpty = (
        <div className="roots-error-state" role="alert">
          <p>{rootsLoadError}</p>
          <button type="button" className="secondary" onClick={loadRoots}>
            重试
          </button>
        </div>
      );
    } else if (rootsLoading) {
      listEmpty = <p className="md-items-empty">正在加载会话列表…</p>;
    }
  } else if (filteredRoots.length === 0) {
    const emptyText = query
      ? `没有标题含「${search.trim()}」的会话`
      : scope === 'open'
        ? '没有未结束的会话'
        : '暂无会话';
    listEmpty = <p className="md-items-empty">{emptyText}</p>;
  }

  const detailEmptyTitle =
    rootsData !== null && filteredRoots.length === 0
      ? query
        ? `没有标题含「${search.trim()}」的会话`
        : scope === 'open'
          ? '当前没有未结束的会话。'
          : '暂无会话记录。'
      : '选择一个会话查看详情';

  const detail = activeLeafNode ? (
    activeLeafNode.kind === 'ask' ? (
      <AskDetail
        key={activeLeafNode.id}
        ask={state.asks.find((a) => a.id === activeLeafNode.id) ?? syntheticAskFromNode(activeLeafNode)}
      />
    ) : (
      <SessionDetail
        key={activeLeafNode.id}
        topic={state.topics.find((t) => t.id === activeLeafNode.id) ?? syntheticTopicFromNode(activeLeafNode)}
      />
    )
  ) : (
    <div className="md-detail-empty">
      <EmptyState icon="thread" title={detailEmptyTitle} />
    </div>
  );

  return (
    <MasterDetail
      title="会话"
      filters={filters}
      list={list}
      listEmpty={listEmpty}
      listRef={listRef}
      onListScroll={() => {
        if (listRef.current) savedListScroll.current = listRef.current.scrollTop;
      }}
      detail={detail}
    />
  );
}
