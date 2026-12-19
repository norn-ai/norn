import { useCallback, useEffect, useRef, useState } from 'react';
import type { Skill } from '../../../skill-platform/contracts.ts';
import { request } from '../api.ts';
import { ActionButton } from '../components/ActionButton.tsx';
import { Badge } from '../components/Badge.tsx';
import { EmptyState } from '../components/EmptyState.tsx';
import { Icon } from '../components/Icon.tsx';
import { AutoTextarea, PropRow, PropSection } from '../components/InlineFields.tsx';
import { MarkdownSection } from '../components/MarkdownSection.tsx';
import { CreateFooter, DetailHeader, MasterDetail, MasterItem } from '../components/MasterDetail.tsx';
import { skillText } from '../model.ts';
import type { SkillWithFiles } from '../model.ts';
import { nextAfterDelete } from './pageInfo.ts';
import type { MasterDetailPageProps } from './pageInfo.ts';

// What a new skill's SKILL.md starts from: the frontmatter that every skill needs.
const blank = '---\nname: \ndescription: \n---\n';

// How a skill reaches agents, as the UI names it.
const loadingLabel = (preload: boolean) => (preload ? '默认加载' : '按需读取');

function SkillDetail({
  skill: s,
  state,
  refresh,
  toast,
  confirm,
  onDeleted,
  onDirtyChange,
}: MasterDetailPageProps & { skill: Skill }) {
  const [loaded, setLoaded] = useState<SkillWithFiles | null>(null);
  const [text, setText] = useState('');
  const [readError, setReadError] = useState('');
  const [reading, setReading] = useState(true);
  const [externalUpdate, setExternalUpdate] = useState(false);
  const editingRef = useRef(false);
  const loadedDigestRef = useRef<string | null>(null);
  const ownSaveRef = useRef(false);
  const showError = (msg: string) => toast(msg, 'error');
  const other = loadingLabel(!s.preload);

  const fetchSkill = useCallback(
    (initial: boolean) => {
      let stale = false;
      if (initial) setReading(true);
      setReadError('');
      request<SkillWithFiles>(`/skills/read?name=${encodeURIComponent(s.name)}`).then(
        (data) => {
          if (stale) return;
          setLoaded(data);
          setText(skillText(data));
          loadedDigestRef.current = s.digest;
          setExternalUpdate(false);
          setReading(false);
        },
        (e) => {
          if (stale) return;
          setReadError((e as Error).message);
          setReading(false);
        },
      );
      return () => {
        stale = true;
      };
    },
    [s.name, s.digest],
  );

  useEffect(() => {
    if (loadedDigestRef.current === null) {
      return fetchSkill(true);
    }
    if (s.digest === loadedDigestRef.current) return undefined;
    if (ownSaveRef.current) {
      ownSaveRef.current = false;
      loadedDigestRef.current = s.digest;
      return undefined;
    }
    if (editingRef.current) {
      setExternalUpdate(true);
      return undefined;
    }
    return fetchSkill(false);
  }, [s.digest, fetchSkill]);

  const handleEditingChange = useCallback(
    (isEditing: boolean) => {
      const wasEditing = editingRef.current;
      editingRef.current = isEditing;
      if (wasEditing && !isEditing && externalUpdate) {
        fetchSkill(false);
      }
    },
    [externalUpdate, fetchSkill],
  );

  async function act(path: string, body: unknown, message?: string) {
    await request(path, body);
    if (message) toast(message);
    await refresh();
  }

  async function saveText(next: string) {
    await request('/skills/save', { name: s.name, text: next, create: false });
    ownSaveRef.current = true;
    setExternalUpdate(false);
    setText(next);
    await refresh();
  }

  const others = loaded ? Object.keys(loaded.files).filter((p) => p !== 'SKILL.md') : [];

  return (
    <>
      <DetailHeader
        icon={<Icon name="skill" />}
        title={<span className="mono">{s.name}</span>}
        subtitle={s.description || undefined}
        badge={<Badge tone={s.preload ? 'ok' : 'neutral'}>{loadingLabel(s.preload)}</Badge>}
        actions={
          <>
            <ActionButton
              run={() => act('/skills/preload', { name: s.name, preload: !s.preload }, `${s.name} 已设为${other}`)}
              onError={showError}
            >{`设为${other}`}</ActionButton>
            {!s.preload && (
              <button
                type="button"
                className="icon danger"
                aria-label="删除"
                title="删除 skill"
                onClick={() =>
                  confirm({
                    title: '删除 skill？',
                    body: `删除「${s.name}」后，所有机器上的这份 skill 都会被移走。`,
                    confirmLabel: '删除',
                    onConfirm: async () => {
                      const nextId = nextAfterDelete(
                        state.skills.map((x) => x.name),
                        s.name,
                      );
                      await act('/skills/remove', { name: s.name });
                      onDeleted(nextId);
                    },
                  })
                }
              >
                <Icon name="trash" />
              </button>
            )}
          </>
        }
      />

      <div className="md-detail-body">
        {reading || readError ? (
          <PropSection title="SKILL.md">
            {reading ? <p className="muted-cell">正在读取 SKILL.md…</p> : <div className="card-error">{readError}</div>}
          </PropSection>
        ) : (
          <MarkdownSection
            title="SKILL.md"
            fieldKey={`skill:${s.name}:text`}
            ariaLabel="SKILL.md"
            value={text}
            placeholder={blank}
            mono
            minRows={14}
            before={
              externalUpdate ? (
                <p className="dialog-note" role="status">
                  这个 skill 在别处更新过，保存会覆盖那次更新
                </p>
              ) : undefined
            }
            onSave={saveText}
            onDirtyChange={onDirtyChange}
            onEditingChange={handleEditingChange}
          />
        )}

        {others.length > 0 && (
          <PropSection title="其他文件">
            <ul className="skill-files">
              {others.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          </PropSection>
        )}
      </div>
    </>
  );
}

function SkillCreate({ onCancelCreate, onCreated, onDirtyChange }: MasterDetailPageProps) {
  const [name, setName] = useState('');
  const [text, setText] = useState(blank);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const dirty = Boolean(name || text !== blank);
  useEffect(() => {
    onDirtyChange('create:skill', dirty);
    return () => onDirtyChange('create:skill', false);
  }, [dirty, onDirtyChange]);

  const canCreate = Boolean(name.trim() && text.trim());

  async function create() {
    const trimmed = name.trim();
    if (!canCreate) return;
    setBusy(true);
    setError('');
    try {
      await request('/skills/save', { name: trimmed, text, create: true });
      await onCreated(trimmed);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <DetailHeader title="新建 skill" />
      <div className="md-detail-body">
        <PropSection title="基本配置">
          <PropRow label="skill 名称">
            <input
              aria-label="skill 名称"
              className="mono"
              placeholder="例如：deploy-notes"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </PropRow>
        </PropSection>
        <PropSection title="SKILL.md">
          <AutoTextarea aria-label="SKILL.md" className="mono" minRows={14} value={text} onChange={setText} />
        </PropSection>
      </div>
      <CreateFooter canCreate={canCreate} busy={busy} error={error} onCancel={onCancelCreate} onCreate={create} />
    </>
  );
}

export function SkillsPage(props: MasterDetailPageProps) {
  const { state, selectedId, onSelect, creating, onStartCreate } = props;
  const active = state.skills.find((s) => s.name === selectedId) ?? state.skills[0];

  const list = state.skills.length
    ? state.skills.map((s) => (
        <MasterItem
          key={s.name}
          active={!creating && active?.name === s.name}
          icon={<Icon name="skill" />}
          title={<span className="mono">{s.name}</span>}
          badge={<Badge tone={s.preload ? 'ok' : 'neutral'}>{loadingLabel(s.preload)}</Badge>}
          meta={s.description}
          onClick={() => onSelect(s.name)}
        />
      ))
    : null;

  const detail = creating ? (
    <SkillCreate {...props} />
  ) : active ? (
    <SkillDetail key={active.name} {...props} skill={active} />
  ) : (
    <div className="md-detail-empty">
      <EmptyState icon="skill" title="用列表标题右边的 + 新建 skill。" />
    </div>
  );

  return (
    <MasterDetail
      title="Skills"
      createLabel="新建 skill"
      onCreate={onStartCreate}
      list={list}
      listEmpty={state.skills.length ? undefined : <p className="md-items-empty">暂无 skill</p>}
      detail={detail}
    />
  );
}
