import { useCallback, useEffect, useState } from 'react';
import type {
  KnowledgeBaseSummary,
  KnowledgeConfidence,
  KnowledgeEntry,
  KnowledgeEntrySummary,
  KnowledgeKind,
  KnowledgeRevision,
  KnowledgeSource,
} from '../../../knowledge/knowledge.ts';
import { request } from '../api.ts';
import { Badge } from '../components/Badge.tsx';
import { EmptyState } from '../components/EmptyState.tsx';
import { Icon } from '../components/Icon.tsx';
import {
  AutoTextarea,
  InlineSelect,
  InlineText,
  InlineTextarea,
  PropRow,
  PropSection,
} from '../components/InlineFields.tsx';
import { MarkdownSection } from '../components/MarkdownSection.tsx';
import { CreateFooter, DetailHeader, MasterDetail, MasterItem } from '../components/MasterDetail.tsx';
import {
  formatDateTime,
  formatRelativeTime,
  knowledgeActorLabel,
  knowledgeConfidences,
  knowledgeKindLabel,
  knowledgeKinds,
  knowledgeRevisionActionLabel,
  knowledgeRevisionSummary,
  knowledgeStatusInfo,
} from '../model.ts';
import { nextAfterDelete } from './pageInfo.ts';
import type { MasterDetailPageProps } from './pageInfo.ts';

type StatusFilter = 'active' | 'superseded' | 'all';
type SourceWithLink = KnowledgeSource & { url?: string; feishuUrl?: string };

function CreateEntryPane({
  bases,
  defaultBase,
  onCancel,
  onCreated,
  onDirtyChange,
}: {
  bases: KnowledgeBaseSummary[];
  defaultBase: string;
  onCancel: () => void;
  onCreated: (entry: KnowledgeEntry) => Promise<void>;
  onDirtyChange: (key: string, dirty: boolean) => void;
}) {
  const [base, setBase] = useState(defaultBase || bases[0]?.name || '');
  const [title, setTitle] = useState('');
  const [summary, setSummary] = useState('');
  const [body, setBody] = useState('');
  const [kind, setKind] = useState<KnowledgeKind>('fact');
  const [confidence, setConfidence] = useState<KnowledgeConfidence>('confirmed');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!base && bases.length > 0) setBase(defaultBase || bases[0].name);
  }, [base, bases, defaultBase]);

  const dirty = Boolean(title || summary || body || kind !== 'fact' || confidence !== 'confirmed');
  useEffect(() => {
    onDirtyChange('create:knowledge-entry', dirty);
    return () => onDirtyChange('create:knowledge-entry', false);
  }, [dirty, onDirtyChange]);

  const canCreate = Boolean(base && title.trim() && summary.trim() && body.trim());

  async function submit() {
    if (!canCreate) return;
    setBusy(true);
    setError('');
    try {
      const { entry } = await request<{ entry: KnowledgeEntry }>('/knowledge/entries/save', {
        base,
        title: title.trim(),
        summary: summary.trim(),
        body: body.trim(),
        kind,
        confidence,
      });
      await onCreated(entry);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <DetailHeader title="新建条目" />
      <div className="md-detail-scroll">
        {bases.length === 0 ? (
          <p className="prop-hint">还没有知识库，请先在「知识库设置」里新建一个知识库。</p>
        ) : (
          <>
            <PropSection title="基本属性">
              <PropRow label="知识库">
                <select aria-label="知识库" value={base} onChange={(e) => setBase(e.target.value)}>
                  {bases.map((b) => (
                    <option key={b.name} value={b.name}>
                      {b.name}
                    </option>
                  ))}
                </select>
              </PropRow>
              <PropRow label="标题">
                <input
                  aria-label="标题"
                  placeholder="例如：发布前必须运行完整测试"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                />
              </PropRow>
              <PropRow label="类型">
                <select aria-label="类型" value={kind} onChange={(e) => setKind(e.target.value as KnowledgeKind)}>
                  {knowledgeKinds.map((k) => (
                    <option key={k.id} value={k.id}>
                      {k.label}
                    </option>
                  ))}
                </select>
              </PropRow>
              <PropRow label="可信度">
                <select
                  aria-label="可信度"
                  value={confidence}
                  onChange={(e) => setConfidence(e.target.value as KnowledgeConfidence)}
                >
                  {knowledgeConfidences.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.label}
                    </option>
                  ))}
                </select>
              </PropRow>
            </PropSection>

            <PropSection title="摘要">
              <AutoTextarea
                aria-label="摘要"
                minRows={2}
                placeholder="一句话概括这条知识的结论"
                value={summary}
                onChange={setSummary}
              />
            </PropSection>

            <PropSection title="正文">
              <AutoTextarea
                aria-label="正文"
                minRows={8}
                placeholder="写清背景、细节和适用条件"
                value={body}
                onChange={setBody}
              />
            </PropSection>
          </>
        )}
      </div>
      <CreateFooter canCreate={canCreate} busy={busy} error={error} onCancel={onCancel} onCreate={submit} />
    </>
  );
}

function BaseSettingsPane({
  bases,
  confirm,
  toast,
  onDirtyChange,
  onChanged,
  onClose,
}: {
  bases: KnowledgeBaseSummary[];
  confirm: MasterDetailPageProps['confirm'];
  toast: MasterDetailPageProps['toast'];
  onDirtyChange: MasterDetailPageProps['onDirtyChange'];
  onChanged: (renamed?: { oldName: string; newName: string }) => Promise<void>;
  onClose: () => void;
}) {
  const [creatingBase, setCreatingBase] = useState(false);
  const [newName, setNewName] = useState('');
  const [newDesc, setNewDesc] = useState('');
  const [newScope, setNewScope] = useState<'project' | 'shared'>('project');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const createDirty = creatingBase && Boolean(newName || newDesc || newScope !== 'project');
  useEffect(() => {
    onDirtyChange('create:knowledge-base', createDirty);
    return () => onDirtyChange('create:knowledge-base', false);
  }, [createDirty, onDirtyChange]);

  const showError = (msg: string) => toast(msg, 'error');

  async function createBase() {
    if (!newName.trim()) return;
    setBusy(true);
    setError('');
    try {
      await request('/knowledge/bases/save', {
        name: newName.trim(),
        description: newDesc.trim(),
        shared: newScope === 'shared',
      });
      setNewName('');
      setNewDesc('');
      setNewScope('project');
      setCreatingBase(false);
      await onChanged();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function saveBase(
    base: KnowledgeBaseSummary,
    patch: { name?: string; description?: string; shared?: boolean },
  ) {
    const nextName = patch.name !== undefined ? patch.name.trim() : base.name;
    await request('/knowledge/bases/save', {
      oldName: base.name,
      name: nextName,
      description: patch.description !== undefined ? patch.description.trim() : base.description,
      shared: patch.shared !== undefined ? patch.shared : base.shared,
    });
    await onChanged(nextName !== base.name ? { oldName: base.name, newName: nextName } : undefined);
  }

  return (
    <>
      <DetailHeader
        title="知识库设置"
        actions={
          <>
            <button type="button" className="secondary" onClick={() => setCreatingBase((v) => !v)}>
              {creatingBase ? '收起新建' : '新建知识库'}
            </button>
            <button type="button" className="secondary" onClick={onClose}>
              返回条目
            </button>
          </>
        }
      />
      <div className="md-detail-scroll">
        {creatingBase && (
          <div className="kb-base-card kb-base-create">
            <PropSection title="新建知识库">
              <PropRow label="名称">
                <input
                  aria-label="名称"
                  className="mono"
                  placeholder="例如：aurora-eng"
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                />
              </PropRow>
              <PropRow label="说明">
                <input
                  aria-label="说明"
                  placeholder="一句话说明这个知识库收什么内容"
                  value={newDesc}
                  onChange={(e) => setNewDesc(e.target.value)}
                />
              </PropRow>
              <PropRow label="范围">
                <select
                  aria-label="范围"
                  value={newScope}
                  onChange={(e) => setNewScope(e.target.value as 'project' | 'shared')}
                >
                  <option value="project">挂了它的项目</option>
                  <option value="shared">所有项目</option>
                </select>
              </PropRow>
            </PropSection>
            <div className="inline-textarea-footer">
              <span className="inline-error" role={error ? 'alert' : undefined}>
                {error}
              </span>
              <div className="inline-textarea-actions">
                <button
                  type="button"
                  className="secondary"
                  disabled={busy}
                  onClick={() => {
                    setCreatingBase(false);
                    setError('');
                  }}
                >
                  取消
                </button>
                <button type="button" className="primary" disabled={!newName.trim() || busy} onClick={createBase}>
                  创建
                </button>
              </div>
            </div>
          </div>
        )}

        {bases.length === 0 ? (
          <EmptyState icon="book" title="暂无知识库" />
        ) : (
          <div className="kb-base-list">
            {bases.map((base) => (
              <section key={base.name} className="kb-base-card">
                <div className="kb-base-head">
                  <div className="kb-base-title">
                    <strong className="mono">{base.name}</strong>
                    <Badge tone={base.shared ? 'ok' : 'neutral'}>{base.shared ? '所有项目' : '挂了它的项目'}</Badge>
                    <span className="kb-base-count">{`有效 ${base.activeCount} · 共 ${base.totalCount}`}</span>
                  </div>
                  <button
                    type="button"
                    className="icon danger"
                    aria-label="删除"
                    title="删除知识库"
                    onClick={() =>
                      confirm({
                        title: '删除知识库？',
                        body: `删除「${base.name}」会同时删除其中的 ${base.totalCount} 条知识，无法恢复。`,
                        confirmLabel: '删除',
                        onConfirm: async () => {
                          await request('/knowledge/bases/remove', { name: base.name });
                          await onChanged();
                        },
                      })
                    }
                  >
                    <Icon name="trash" />
                  </button>
                </div>
                <div className="prop-rows">
                  <PropRow label="名称">
                    <InlineText
                      fieldKey={`kb-base-name-${base.name}`}
                      ariaLabel="名称"
                      mono
                      value={base.name}
                      onSave={(name) => saveBase(base, { name })}
                      onDirtyChange={onDirtyChange}
                    />
                  </PropRow>
                  <PropRow label="说明">
                    <InlineText
                      fieldKey={`kb-base-desc-${base.name}`}
                      ariaLabel="说明"
                      value={base.description}
                      placeholder="一句话说明这个知识库收什么内容"
                      onSave={(description) => saveBase(base, { description })}
                      onDirtyChange={onDirtyChange}
                    />
                  </PropRow>
                  <PropRow label="范围">
                    <InlineSelect
                      ariaLabel="范围"
                      value={base.shared ? 'shared' : 'project'}
                      options={[
                        { value: 'project', label: '挂了它的项目' },
                        { value: 'shared', label: '所有项目' },
                      ]}
                      onSave={(next) => saveBase(base, { shared: next === 'shared' })}
                      onError={showError}
                    />
                  </PropRow>
                </div>
              </section>
            ))}
          </div>
        )}
      </div>
    </>
  );
}

export function KnowledgePage({
  refresh,
  toast,
  confirm,
  selectedId,
  onSelect,
  creating,
  onStartCreate,
  onCancelCreate,
  onDeleted,
  onDirtyChange,
}: MasterDetailPageProps) {
  const [bases, setBases] = useState<KnowledgeBaseSummary[]>([]);
  const [entries, setEntries] = useState<KnowledgeEntrySummary[]>([]);
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState('');
  const [baseFilter, setBaseFilter] = useState('');
  const [kindFilter, setKindFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('active');
  const [queryInput, setQueryInput] = useState('');
  const [query, setQuery] = useState('');
  const [managingBases, setManagingBases] = useState(false);

  const [detailEntry, setDetailEntry] = useState<KnowledgeEntry | null>(null);
  const [revisions, setRevisions] = useState<KnowledgeRevision[]>([]);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState('');

  const [superseding, setSuperseding] = useState(false);
  const [supersedeReason, setSupersedeReason] = useState('');
  const [supersededBy, setSupersededBy] = useState('');
  const [supersedeBusy, setSupersedeBusy] = useState(false);
  const [supersedeError, setSupersedeError] = useState('');
  const [activeCandidates, setActiveCandidates] = useState<KnowledgeEntrySummary[]>([]);

  const showError = (msg: string) => toast(msg, 'error');

  const loadBases = useCallback(async () => {
    try {
      const data = await request<{ bases: KnowledgeBaseSummary[] }>('/knowledge/bases');
      setBases(data.bases);
    } catch (e) {
      showError((e as Error).message);
    }
  }, []);

  const loadEntries = useCallback(async () => {
    setListLoading(true);
    setListError('');
    const sp = new URLSearchParams();
    if (baseFilter) sp.set('base', baseFilter);
    if (kindFilter) sp.set('kind', kindFilter);
    if (statusFilter !== 'all') sp.set('status', statusFilter);
    if (query.trim()) sp.set('query', query.trim());
    sp.set('limit', '200');
    try {
      const data = await request<{ entries: KnowledgeEntrySummary[]; total: number }>(
        `/knowledge/entries?${sp.toString()}`,
      );
      setEntries(data.entries);
    } catch (e) {
      setListError((e as Error).message);
    } finally {
      setListLoading(false);
    }
  }, [baseFilter, kindFilter, statusFilter, query]);

  useEffect(() => {
    void loadBases();
  }, [loadBases]);

  useEffect(() => {
    void loadEntries();
  }, [loadEntries]);

  useEffect(() => {
    const timer = setTimeout(() => setQuery(queryInput), 250);
    return () => clearTimeout(timer);
  }, [queryInput]);

  const activeId = !creating && !managingBases ? selectedId || entries[0]?.id || '' : '';

  const loadDetail = useCallback(async (id: string) => {
    if (!id) {
      setDetailEntry(null);
      setRevisions([]);
      setDetailError('');
      return;
    }
    setDetailLoading(true);
    setDetailError('');
    try {
      const data = await request<{ entry: KnowledgeEntry; revisions: KnowledgeRevision[] }>(
        `/knowledge/entries/read?id=${encodeURIComponent(id)}`,
      );
      setDetailEntry(data.entry);
      setRevisions(data.revisions);
    } catch (e) {
      setDetailEntry(null);
      setRevisions([]);
      setDetailError((e as Error).message);
    } finally {
      setDetailLoading(false);
    }
  }, []);

  useEffect(() => {
    setSuperseding(false);
    setSupersedeReason('');
    setSupersededBy('');
    setSupersedeError('');
    void loadDetail(activeId);
  }, [activeId, loadDetail]);

  useEffect(() => {
    onDirtyChange('supersede:knowledge-entry', superseding && Boolean(supersedeReason || supersededBy));
    return () => onDirtyChange('supersede:knowledge-entry', false);
  }, [superseding, supersedeReason, supersededBy, onDirtyChange]);

  async function openSupersede(entry: KnowledgeEntry) {
    setSuperseding(true);
    setSupersedeReason('');
    setSupersededBy('');
    setSupersedeError('');
    try {
      const data = await request<{ entries: KnowledgeEntrySummary[] }>('/knowledge/entries?status=active&limit=200');
      setActiveCandidates(data.entries.filter((x) => x.id !== entry.id));
    } catch {
      setActiveCandidates(entries.filter((x) => x.id !== entry.id && x.status === 'active'));
    }
  }

  async function submitSupersede(entry: KnowledgeEntry) {
    const reason = supersedeReason.trim();
    if (!reason) return;
    setSupersedeBusy(true);
    setSupersedeError('');
    try {
      if (selectedId !== entry.id) onSelect(entry.id);
      await request('/knowledge/entries/supersede', {
        id: entry.id,
        reason,
        supersededBy: supersededBy || null,
      });
      setSuperseding(false);
      await Promise.all([loadBases(), loadEntries(), loadDetail(entry.id)]);
    } catch (e) {
      setSupersedeError((e as Error).message);
    } finally {
      setSupersedeBusy(false);
    }
  }

  async function saveEntryField(
    entry: KnowledgeEntry,
    patch: Partial<{
      base: string;
      title: string;
      summary: string;
      body: string;
      kind: KnowledgeKind;
      confidence: KnowledgeConfidence;
    }>,
  ) {
    await request('/knowledge/entries/save', {
      id: entry.id,
      base: patch.base ?? entry.base,
      title: patch.title ?? entry.title,
      summary: patch.summary ?? entry.summary,
      body: patch.body ?? entry.body,
      kind: patch.kind ?? entry.kind,
      confidence: patch.confidence ?? entry.confidence,
    });
    await Promise.all([loadBases(), loadEntries(), loadDetail(entry.id)]);
  }

  const listFilters = (
    <>
      <input
        type="search"
        className="kb-search"
        aria-label="搜索条目"
        placeholder="搜索标题、摘要或正文…"
        value={queryInput}
        onChange={(e) => setQueryInput(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') setQuery(queryInput);
        }}
      />
      <div className="segmented" role="group" aria-label="条目状态">
        {(
          [
            ['active', '有效'],
            ['superseded', '已失效'],
            ['all', '全部'],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            className={statusFilter === id ? 'segmented-button active' : 'segmented-button'}
            aria-pressed={statusFilter === id}
            onClick={() => setStatusFilter(id)}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="kb-filter-row">
        <select
          className="sessions-source-filter"
          aria-label="筛选知识库"
          value={baseFilter}
          onChange={(e) => setBaseFilter(e.target.value)}
        >
          <option value="">全部知识库</option>
          {bases.map((b) => (
            <option key={b.name} value={b.name}>
              {`${b.name} (${b.activeCount})`}
            </option>
          ))}
        </select>
        <select
          className="sessions-source-filter"
          aria-label="筛选类型"
          value={kindFilter}
          onChange={(e) => setKindFilter(e.target.value)}
        >
          <option value="">全部类型</option>
          {knowledgeKinds.map((k) => (
            <option key={k.id} value={k.id}>
              {k.label}
            </option>
          ))}
        </select>
      </div>
    </>
  );

  const listItems = entries.map((e) => {
    const status = knowledgeStatusInfo(e.status);
    return (
      <MasterItem
        key={e.id}
        active={!creating && !managingBases && activeId === e.id}
        muted={e.status === 'superseded'}
        onClick={() => {
          setManagingBases(false);
          onSelect(e.id);
        }}
        title={e.title}
        badge={e.status === 'superseded' ? <Badge tone={status.tone}>{status.label}</Badge> : undefined}
        meta={
          <span className="kb-item-meta">
            <span className="kb-item-summary">{e.summary}</span>
            <span className="kb-item-tags">{`${e.base} · ${knowledgeKindLabel(e.kind)}`}</span>
          </span>
        }
        aside={
          <time dateTime={new Date(e.updatedAt).toISOString()} title={formatDateTime(e.updatedAt)}>
            {formatRelativeTime(e.updatedAt)}
          </time>
        }
      />
    );
  });

  let detail;
  if (creating) {
    detail = (
      <CreateEntryPane
        bases={bases}
        defaultBase={baseFilter}
        onCancel={onCancelCreate}
        onCreated={async (entry) => {
          setManagingBases(false);
          onCancelCreate();
          onSelect(entry.id);
          await Promise.all([loadBases(), loadEntries(), loadDetail(entry.id)]);
        }}
        onDirtyChange={onDirtyChange}
      />
    );
  } else if (managingBases) {
    detail = (
      <BaseSettingsPane
        bases={bases}
        confirm={confirm}
        toast={toast}
        onDirtyChange={onDirtyChange}
        onChanged={async (renamed) => {
          if (renamed && baseFilter === renamed.oldName) setBaseFilter(renamed.newName);
          await Promise.all([loadBases(), loadEntries(), refresh()]);
        }}
        onClose={() => setManagingBases(false)}
      />
    );
  } else if (detailLoading && !detailEntry) {
    detail = <div className="md-empty-detail">正在加载条目…</div>;
  } else if (detailError) {
    detail = (
      <div className="md-detail-body">
        <div className="card-error">{detailError}</div>
      </div>
    );
  } else if (!detailEntry) {
    detail = (
      <div className="md-detail-empty">
        <EmptyState icon="book" title={bases.length === 0 ? '还没有知识库' : '没有符合条件的条目'} />
      </div>
    );
  } else {
    const status = knowledgeStatusInfo(detailEntry.status);
    detail = (
      <div key={detailEntry.id} className="md-detail">
        <DetailHeader
          title={detailEntry.title}
          badge={<Badge tone={status.tone}>{status.label}</Badge>}
          actions={
            <>
              {detailEntry.status === 'active' && (
                <button
                  type="button"
                  className="secondary"
                  onClick={() => (superseding ? setSuperseding(false) : void openSupersede(detailEntry))}
                >
                  标记失效
                </button>
              )}
              <button
                type="button"
                className="icon danger"
                aria-label="删除"
                title="删除条目"
                onClick={() =>
                  confirm({
                    title: '删除条目？',
                    body: `删除「${detailEntry.title}」后无法恢复。`,
                    confirmLabel: '删除',
                    onConfirm: async () => {
                      const nextId = nextAfterDelete(
                        entries.map((x) => x.id),
                        detailEntry.id,
                      );
                      await request('/knowledge/entries/remove', { id: detailEntry.id });
                      await Promise.all([loadBases(), loadEntries()]);
                      onDeleted(nextId);
                    },
                  })
                }
              >
                <Icon name="trash" />
              </button>
            </>
          }
        />

        <div className="md-detail-split">
          <div className="md-detail-main">
            {detailEntry.status === 'superseded' && (
              <div className="kb-superseded-banner">
                <strong>已失效</strong>
                {detailEntry.supersededReason && <span>{detailEntry.supersededReason}</span>}
                {detailEntry.supersededBy && (
                  <button type="button" className="text-button" onClick={() => onSelect(detailEntry.supersededBy!)}>
                    查看取代条目 →
                  </button>
                )}
              </div>
            )}

            {superseding && (
              <section className="kb-supersede-panel">
                <PropSection title="标记失效">
                  <PropRow label="失效原因">
                    <input
                      aria-label="失效原因"
                      autoFocus
                      placeholder="说明为什么这条知识不再适用"
                      value={supersedeReason}
                      disabled={supersedeBusy}
                      onChange={(e) => setSupersedeReason(e.target.value)}
                    />
                  </PropRow>
                  <PropRow label="取代条目">
                    <select
                      aria-label="取代条目"
                      value={supersededBy}
                      disabled={supersedeBusy}
                      onChange={(e) => setSupersededBy(e.target.value)}
                    >
                      <option value="">不指定</option>
                      {activeCandidates.map((c) => (
                        <option key={c.id} value={c.id}>
                          {`${c.title}（${c.base}）`}
                        </option>
                      ))}
                    </select>
                  </PropRow>
                </PropSection>
                <div className="inline-textarea-footer">
                  <span className="inline-error" role={supersedeError ? 'alert' : undefined}>
                    {supersedeError}
                  </span>
                  <div className="inline-textarea-actions">
                    <button
                      type="button"
                      className="secondary"
                      disabled={supersedeBusy}
                      onClick={() => setSuperseding(false)}
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      className="primary"
                      disabled={!supersedeReason.trim() || supersedeBusy}
                      onClick={() => void submitSupersede(detailEntry)}
                    >
                      确认失效
                    </button>
                  </div>
                </div>
              </section>
            )}

            <PropSection title="摘要">
              <InlineTextarea
                fieldKey={`kb-summary-${detailEntry.id}`}
                ariaLabel="摘要"
                value={detailEntry.summary}
                placeholder="一句话概括这条知识的结论"
                minRows={2}
                onSave={(summary) => saveEntryField(detailEntry, { summary: summary.trim() })}
                onDirtyChange={onDirtyChange}
              />
            </PropSection>

            <MarkdownSection
              title="正文"
              fieldKey={`kb-body-${detailEntry.id}`}
              ariaLabel="正文"
              value={detailEntry.body}
              placeholder="写清背景、细节和适用条件"
              minRows={8}
              onSave={(body) => saveEntryField(detailEntry, { body: body.trim() })}
              onDirtyChange={onDirtyChange}
            />

            <PropSection title="来源">
              {detailEntry.sources.length === 0 ? (
                <p className="muted-cell">暂无来源记录</p>
              ) : (
                <ul className="kb-source-list">
                  {detailEntry.sources.map((raw, idx) => {
                    const s = raw as SourceWithLink;
                    const link = s.url || s.feishuUrl;
                    return (
                      <li key={`${s.messageId || s.chatId || idx}-${idx}`} className="kb-source-item">
                        <div className="kb-source-main">
                          {s.chatName && <strong>{s.chatName}</strong>}
                          {s.speaker && <span>{s.speaker}</span>}
                          {s.at != null && <time dateTime={new Date(s.at).toISOString()}>{formatDateTime(s.at)}</time>}
                          {s.messageId && <code className="mono">{s.messageId}</code>}
                          {link && (
                            <a className="text-button kb-source-link" href={link} target="_blank" rel="noreferrer">
                              在飞书中打开
                              <Icon name="out" />
                            </a>
                          )}
                        </div>
                        {s.note && <p className="prop-hint">{s.note}</p>}
                      </li>
                    );
                  })}
                </ul>
              )}
            </PropSection>

            <PropSection title="修改记录">
              {revisions.length === 0 ? (
                <p className="muted-cell">暂无修改记录</p>
              ) : (
                <ol className="kb-rev-list">
                  {revisions.map((rev) => (
                    <li key={rev.id} className="kb-rev-item">
                      <div className="kb-rev-head">
                        <Badge tone={rev.action === 'supersede' || rev.action === 'delete' ? 'neutral' : 'ok'}>
                          {knowledgeRevisionActionLabel(rev.action)}
                        </Badge>
                        <span className="kb-rev-actor">{knowledgeActorLabel(rev.actor)}</span>
                        <time className="kb-rev-time" dateTime={new Date(rev.at).toISOString()}>
                          {formatDateTime(rev.at)}
                        </time>
                      </div>
                      <p className="kb-rev-summary">{knowledgeRevisionSummary(rev)}</p>
                    </li>
                  ))}
                </ol>
              )}
            </PropSection>
          </div>

          <aside className="md-detail-props">
            <PropSection title="属性">
              <PropRow label="标题">
                <InlineText
                  fieldKey={`kb-title-${detailEntry.id}`}
                  ariaLabel="标题"
                  value={detailEntry.title}
                  onSave={(title) => saveEntryField(detailEntry, { title: title.trim() })}
                  onDirtyChange={onDirtyChange}
                />
              </PropRow>
              <PropRow label="知识库">
                <InlineSelect
                  ariaLabel="知识库"
                  value={detailEntry.base}
                  options={bases.map((b) => ({ value: b.name, label: b.name }))}
                  onSave={(base) => saveEntryField(detailEntry, { base })}
                  onError={showError}
                />
              </PropRow>
              <PropRow label="类型">
                <InlineSelect
                  ariaLabel="类型"
                  value={detailEntry.kind}
                  options={knowledgeKinds.map((k) => ({ value: k.id, label: k.label }))}
                  onSave={(kind) => saveEntryField(detailEntry, { kind: kind as KnowledgeKind })}
                  onError={showError}
                />
              </PropRow>
              <PropRow label="可信度">
                <InlineSelect
                  ariaLabel="可信度"
                  value={detailEntry.confidence}
                  options={knowledgeConfidences.map((c) => ({ value: c.id, label: c.label }))}
                  onSave={(confidence) =>
                    saveEntryField(detailEntry, { confidence: confidence as KnowledgeConfidence })
                  }
                  onError={showError}
                />
              </PropRow>
              <PropRow label="状态">
                <Badge tone={status.tone}>{status.label}</Badge>
              </PropRow>
            </PropSection>

            <PropSection title="记录">
              <PropRow label="创建">
                <span className="prop-static">
                  {`${knowledgeActorLabel(detailEntry.createdBy)} · ${formatDateTime(detailEntry.createdAt)}`}
                </span>
              </PropRow>
              <PropRow label="最近修改">
                <span className="prop-static">
                  {`${knowledgeActorLabel(detailEntry.updatedBy)} · ${formatDateTime(detailEntry.updatedAt)}`}
                </span>
              </PropRow>
            </PropSection>
          </aside>
        </div>
      </div>
    );
  }

  return (
    <MasterDetail
      title="知识库"
      createLabel="新建条目"
      onCreate={() => {
        setManagingBases(false);
        onStartCreate();
      }}
      extraActions={
        <button
          type="button"
          className={`icon md-create-btn${managingBases ? ' active' : ''}`}
          aria-label="知识库设置"
          title="知识库设置"
          onClick={() => {
            if (creating) onCancelCreate();
            setManagingBases((v) => !v);
          }}
        >
          <Icon name="settings" />
        </button>
      }
      filters={listFilters}
      list={listItems}
      listEmpty={
        listError ? (
          <p className="md-items-empty">{listError}</p>
        ) : listLoading && entries.length === 0 ? (
          <p className="md-items-empty">正在加载…</p>
        ) : entries.length === 0 ? (
          <p className="md-items-empty">暂无条目</p>
        ) : undefined
      }
      detail={detail}
    />
  );
}
