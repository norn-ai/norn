import { useEffect, useState } from 'react';
import type { ConsoleProject } from '../../../server/console-state.ts';
import type { KnowledgeBaseSummary } from '../../../knowledge/knowledge.ts';
import type { Skill } from '../../../skill-platform/contracts.ts';
import type { WorkMode } from '../../../machines/contracts.ts';
import { request } from '../api.ts';
import { EmptyState } from '../components/EmptyState.tsx';
import { Icon } from '../components/Icon.tsx';
import {
  AutoTextarea,
  InlineCheckGroup,
  InlineSelect,
  InlineText,
  InlineTextarea,
  PropRow,
  PropSection,
} from '../components/InlineFields.tsx';
import { MarkdownSection } from '../components/MarkdownSection.tsx';
import { CreateFooter, DetailHeader, MasterDetail, MasterItem } from '../components/MasterDetail.tsx';
import { repoName, workModes } from '../model.ts';
import { nextAfterDelete } from './pageInfo.ts';
import type { MasterDetailPageProps } from './pageInfo.ts';

const parseRepos = (text: string) => text.split(/\s+/).filter(Boolean);

function CreateProjectPane({
  skills,
  knowledgeBases,
  onCancel,
  onCreated,
  onDirtyChange,
}: {
  skills: Skill[];
  knowledgeBases: KnowledgeBaseSummary[];
  onCancel: () => void;
  onCreated: (id: string) => Promise<void>;
  onDirtyChange: (key: string, dirty: boolean) => void;
}) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [prompt, setPrompt] = useState('');
  const [repos, setRepos] = useState('');
  const [workMode, setWorkMode] = useState<WorkMode>('isolated');
  const [picked, setPicked] = useState<string[]>([]);
  const [pickedBases, setPickedBases] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const dirty = Boolean(
    name || description || prompt || repos || workMode !== 'isolated' || picked.length || pickedBases.length,
  );
  useEffect(() => {
    onDirtyChange('create:project', dirty);
    return () => onDirtyChange('create:project', false);
  }, [dirty, onDirtyChange]);

  const offered = skills.filter((s) => !s.preload);
  const offeredBases = knowledgeBases.filter((b) => !b.shared);
  const canCreate = Boolean(name.trim());

  async function submit() {
    setBusy(true);
    setError('');
    try {
      const selectedBases = knowledgeBases.filter((b) => pickedBases.includes(b.name)).map((b) => b.name);
      const result = await request<{ id: string }>('/projects/save', {
        name: name.trim(),
        description,
        prompt,
        repos: parseRepos(repos),
        workMode,
        skills: skills.filter((s) => picked.includes(s.name)).map((s) => s.name),
        ...(selectedBases.length ? { knowledgeBases: selectedBases } : {}),
      });
      await onCreated(result.id);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <DetailHeader title="新建项目" />
      <div className="md-detail-scroll">
        <PropSection title="基本配置">
          <PropRow label="项目名称">
            <input
              className="mono"
              aria-label="项目名称"
              placeholder="例如：webapp"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </PropRow>
          <PropRow label="工作目录">
            <select aria-label="工作目录" value={workMode} onChange={(e) => setWorkMode(e.target.value as WorkMode)}>
              {workModes.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                </option>
              ))}
            </select>
          </PropRow>
          {offered.length > 0 && (
            <PropRow label="Skills">
              <div className="inline-check-group">
                {offered.map((s) => (
                  <label key={s.name} className="checkbox inline-check">
                    <input
                      type="checkbox"
                      checked={picked.includes(s.name)}
                      onChange={() =>
                        setPicked((list) =>
                          list.includes(s.name) ? list.filter((x) => x !== s.name) : [...list, s.name],
                        )
                      }
                    />
                    <span>{s.name}</span>
                  </label>
                ))}
              </div>
            </PropRow>
          )}
          {offeredBases.length > 0 && (
            <PropRow label="知识库">
              <div className="inline-check-group">
                {offeredBases.map((b) => (
                  <label key={b.name} className="checkbox inline-check">
                    <input
                      type="checkbox"
                      checked={pickedBases.includes(b.name)}
                      onChange={() =>
                        setPickedBases((list) =>
                          list.includes(b.name) ? list.filter((x) => x !== b.name) : [...list, b.name],
                        )
                      }
                    />
                    <span>{b.name}</span>
                  </label>
                ))}
              </div>
            </PropRow>
          )}
        </PropSection>
        <PropSection title="描述">
          <AutoTextarea
            aria-label="描述"
            minRows={2}
            placeholder="一句话说明项目做什么，用来给新话题挑项目"
            value={description}
            onChange={setDescription}
          />
        </PropSection>
        <PropSection title="给 Agent 的说明">
          <AutoTextarea
            aria-label="给 Agent 的说明"
            minRows={4}
            placeholder="在这个项目里启动的每个 Agent 都会一直遵守，例如：只读，不改代码"
            value={prompt}
            onChange={setPrompt}
          />
        </PropSection>
        <PropSection title="仓库">
          <AutoTextarea
            aria-label="仓库"
            className="mono"
            minRows={2}
            placeholder="每行一个地址"
            value={repos}
            onChange={setRepos}
          />
        </PropSection>
      </div>
      <CreateFooter canCreate={canCreate} busy={busy} error={error} onCancel={onCancel} onCreate={submit} />
    </>
  );
}

export function ProjectsPage({
  state,
  refresh,
  toast,
  confirm,
  selectedId,
  onSelect,
  creating,
  onStartCreate,
  onCancelCreate,
  onCreated,
  onDeleted,
  onDirtyChange,
}: MasterDetailPageProps) {
  const [knowledgeBases, setKnowledgeBases] = useState<KnowledgeBaseSummary[]>([]);

  useEffect(() => {
    let stale = false;
    request<{ bases: KnowledgeBaseSummary[] }>('/knowledge/bases').then(
      (data) => {
        if (!stale && Array.isArray(data?.bases)) setKnowledgeBases(data.bases);
      },
      () => {},
    );
    return () => {
      stale = true;
    };
  }, []);

  const selected = !creating ? (state.projects.find((p) => p.id === selectedId) ?? state.projects[0] ?? null) : null;

  async function saveField(
    p: ConsoleProject,
    patch: Partial<{
      name: string;
      description: string;
      prompt: string;
      repos: string[];
      workMode: WorkMode;
      skills: string[];
      knowledgeBases: string[];
    }>,
  ) {
    const nextBases = patch.knowledgeBases ?? p.knowledgeBases;
    await request('/projects/save', {
      id: p.id,
      name: patch.name ?? p.name,
      description: patch.description ?? p.description,
      prompt: patch.prompt ?? (p.prompt || ''),
      repos: patch.repos ?? p.repos,
      workMode: patch.workMode ?? p.workMode,
      skills: patch.skills ?? p.skills,
      ...(patch.knowledgeBases !== undefined || (nextBases && nextBases.length > 0)
        ? { knowledgeBases: nextBases ?? [] }
        : {}),
    });
    await refresh();
  }

  const listItems = state.projects.map((p) => {
    const modeLabel = workModes.find((m) => m.id === p.workMode)?.name;
    return (
      <MasterItem
        key={p.id}
        active={selected?.id === p.id}
        onClick={() => onSelect(p.id)}
        title={p.name}
        meta={p.repos.length > 0 ? p.repos.map(repoName).join(' · ') : '无仓库'}
        aside={modeLabel}
      />
    );
  });

  let detail;
  if (creating) {
    detail = (
      <CreateProjectPane
        skills={state.skills}
        knowledgeBases={knowledgeBases}
        onCancel={onCancelCreate}
        onCreated={onCreated}
        onDirtyChange={onDirtyChange}
      />
    );
  } else if (!selected) {
    detail = (
      <div className="md-detail-empty">
        <EmptyState icon="folder" title="暂无项目" />
      </div>
    );
  } else {
    const offered = state.skills.filter((s) => !s.preload || selected.skills.includes(s.name));
    const selectedBases = selected.knowledgeBases ?? [];
    const offeredBases = knowledgeBases.filter((b) => !b.shared || selectedBases.includes(b.name));
    const modeLabel = workModes.find((m) => m.id === selected.workMode)?.name;

    detail = (
      <div key={selected.id} className="md-detail">
        <DetailHeader
          title={selected.name}
          badge={modeLabel ? <span className="meta-tag">{modeLabel}</span> : undefined}
          actions={
            <button
              type="button"
              className="icon danger"
              aria-label="删除"
              title="删除"
              onClick={() =>
                confirm({
                  title: '删除项目？',
                  body: `删除「${selected.name}」后无法恢复。`,
                  confirmLabel: '删除',
                  onConfirm: async () => {
                    const nextId = nextAfterDelete(
                      state.projects.map((p) => p.id),
                      selected.id,
                    );
                    await request('/projects/remove', { id: selected.id });
                    await refresh();
                    onDeleted(nextId);
                  },
                })
              }
            >
              <Icon name="trash" />
            </button>
          }
        />
        <div className="md-detail-split">
          <div className="md-detail-main">
            <PropSection title="描述">
              <InlineTextarea
                fieldKey={`project-desc-${selected.id}`}
                ariaLabel="描述"
                value={selected.description || ''}
                placeholder="一句话说明项目做什么，用来给新话题挑项目"
                minRows={2}
                onSave={(description) => saveField(selected, { description })}
                onDirtyChange={onDirtyChange}
              />
            </PropSection>

            <MarkdownSection
              title="给 Agent 的说明"
              fieldKey={`project-prompt-${selected.id}`}
              ariaLabel="给 Agent 的说明"
              value={selected.prompt || ''}
              placeholder="在这个项目里启动的每个 Agent 都会一直遵守，例如：只读，不改代码"
              minRows={4}
              frontmatter={false}
              onSave={(prompt) => saveField(selected, { prompt })}
              onDirtyChange={onDirtyChange}
            />

            <PropSection title="仓库">
              <InlineTextarea
                fieldKey={`project-repos-${selected.id}`}
                ariaLabel="仓库"
                mono
                value={selected.repos.join('\n')}
                placeholder="每行一个仓库地址"
                minRows={2}
                onSave={(text) => saveField(selected, { repos: parseRepos(text) })}
                onDirtyChange={onDirtyChange}
              />
            </PropSection>
          </div>

          <aside className="md-detail-props">
            <PropSection title="基本配置">
              <PropRow label="项目名称">
                <InlineText
                  fieldKey={`project-name-${selected.id}`}
                  ariaLabel="项目名称"
                  mono
                  value={selected.name}
                  onSave={(name) => saveField(selected, { name: name.trim() })}
                  onDirtyChange={onDirtyChange}
                />
              </PropRow>
              <PropRow label="工作目录">
                <InlineSelect
                  ariaLabel="工作目录"
                  value={selected.workMode}
                  options={workModes.map((m) => ({ value: m.id, label: m.name }))}
                  onSave={(workMode) => saveField(selected, { workMode: workMode as WorkMode })}
                  onError={(msg) => toast(msg, 'error')}
                />
              </PropRow>
            </PropSection>

            {offered.length > 0 && (
              <PropSection title="Skills">
                <InlineCheckGroup
                  options={offered.map((s) => ({ id: s.name, label: s.name }))}
                  selected={selected.skills}
                  onSave={(skills) =>
                    saveField(selected, {
                      skills: state.skills.filter((s) => skills.includes(s.name)).map((s) => s.name),
                    })
                  }
                  onError={(msg) => toast(msg, 'error')}
                />
              </PropSection>
            )}

            {offeredBases.length > 0 && (
              <PropSection title="知识库">
                <InlineCheckGroup
                  options={offeredBases.map((b) => ({ id: b.name, label: b.name }))}
                  selected={selectedBases}
                  onSave={(pickedBases) =>
                    saveField(selected, {
                      knowledgeBases: knowledgeBases.filter((b) => pickedBases.includes(b.name)).map((b) => b.name),
                    })
                  }
                  onError={(msg) => toast(msg, 'error')}
                />
              </PropSection>
            )}
          </aside>
        </div>
      </div>
    );
  }

  return (
    <MasterDetail
      title="项目"
      createLabel="新建项目"
      onCreate={onStartCreate}
      list={listItems}
      listEmpty={state.projects.length === 0 ? <p className="md-items-empty">暂无项目</p> : undefined}
      detail={detail}
    />
  );
}
