import { useEffect, useState } from 'react';
import type { ConsoleMachine } from '../../../server/console-state.ts';
import { allowedCommandLimit } from '../../../machines/contracts.ts';
import type { AgentConfig } from '../../../capabilities/contracts.ts';
import type { Kind, PermissionMode } from '../../../machines/contracts.ts';
import { request } from '../api.ts';
import { ActionButton } from '../components/ActionButton.tsx';
import { Badge } from '../components/Badge.tsx';
import { EmptyState } from '../components/EmptyState.tsx';
import { openToMembersLabel } from '../components/GroupAccess.tsx';
import { Icon } from '../components/Icon.tsx';
import {
  AutoTextarea,
  InlineSelect,
  InlineSwitch,
  InlineText,
  InlineTextarea,
  PropRow,
  PropSection,
} from '../components/InlineFields.tsx';
import { MarkdownSection } from '../components/MarkdownSection.tsx';
import { CreateFooter, DetailHeader, MasterDetail, MasterItem } from '../components/MasterDetail.tsx';
import { agentKinds, configName, parseAllowedCommands, permissionModes } from '../model.ts';
import { nextAfterDelete } from './pageInfo.ts';
import type { MasterDetailPageProps } from './pageInfo.ts';

const allowedCommandsHint =
  '每行一条，留空表示不限制，最多 60 条。每条放行这条命令本身以及它后面再跟参数（如 mkdir -p images）；词之间一个空格，最多 8 个词，不能有 ; & | ` $ < > ( ) \\、引号、星号和换行。';
const apiOnlyHint = '打开后，这套配置只给服务经接口运行用：话题、定时任务和其他 Agent 都不会选到它。';
const openToMembersHint = '群成员能 @ 机器人的群里，不管话题是谁开的，都只在打开了这一项的配置里选';

// Builds the full /api/agent-configs/save payload so single-field edits never drop other fields.
function buildConfigPayload(
  c: AgentConfig,
  machines: ConsoleMachine[],
  patch: Partial<{
    name: string;
    machineId: string;
    kind: Kind;
    model: string;
    permissionMode: PermissionMode;
    allowedCommands: string[];
    description: string;
    openToMembers: boolean;
    apiOnly: boolean;
  }>,
) {
  const prevMachine = machines.find((m) => m.id === c.machineId);
  const autoName = configName(prevMachine, c.kind, c.model || '');
  const nextMachineId = patch.machineId ?? c.machineId;
  const nextKind = patch.kind ?? c.kind;
  const nextModel = (patch.model !== undefined ? patch.model : c.model || '').trim();
  const nextMachine = machines.find((m) => m.id === nextMachineId);
  const nextName =
    patch.name !== undefined ? patch.name : c.name === autoName ? configName(nextMachine, nextKind, nextModel) : c.name;

  const claude =
    nextKind === 'claude'
      ? {
          permissionMode: patch.permissionMode ?? c.permissionMode ?? 'default',
          allowedCommands: patch.allowedCommands ?? c.allowedCommands ?? [],
        }
      : {};

  return {
    id: c.id,
    name: nextName,
    machineId: nextMachineId,
    kind: nextKind,
    ...(nextModel && { model: nextModel }),
    ...claude,
    description: patch.description ?? c.description ?? '',
    openToMembers: patch.openToMembers ?? Boolean(c.openToMembers),
    apiOnly: patch.apiOnly ?? Boolean(c.apiOnly),
  };
}

function CreateAgentConfigPane({
  machines,
  onCancel,
  onCreated,
  onDirtyChange,
}: {
  machines: ConsoleMachine[];
  onCancel: () => void;
  onCreated: (id: string) => Promise<void>;
  onDirtyChange: (key: string, dirty: boolean) => void;
}) {
  const initialMachine = machines[0]?.id || '';
  const nameFor = (mId: string, k: Kind, m: string) =>
    configName(
      machines.find((x) => x.id === mId),
      k,
      m.trim(),
    );

  const [machineId, setMachineId] = useState(initialMachine);
  const [kind, setKind] = useState<Kind>('claude');
  const [model, setModel] = useState('');
  const [name, setName] = useState(() => nameFor(initialMachine, 'claude', ''));
  const [permissionMode, setPermissionMode] = useState<PermissionMode>('default');
  const [allowedCommands, setAllowedCommands] = useState('');
  const [description, setDescription] = useState('');
  const [openToMembers, setOpenToMembers] = useState(false);
  const [apiOnly, setApiOnly] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const initialName = nameFor(initialMachine, 'claude', '');
  const dirty = Boolean(
    machineId !== initialMachine ||
    kind !== 'claude' ||
    model ||
    name !== initialName ||
    permissionMode !== 'default' ||
    allowedCommands ||
    description ||
    openToMembers ||
    apiOnly,
  );
  useEffect(() => {
    onDirtyChange('create:agentConfig', dirty);
    return () => onDirtyChange('create:agentConfig', false);
  }, [dirty, onDirtyChange]);

  function updateAutoName(nextMachineId: string, nextKind: Kind, nextModel: string) {
    if (name === nameFor(machineId, kind, model)) setName(nameFor(nextMachineId, nextKind, nextModel));
  }

  const canCreate = Boolean(name.trim() && machineId);

  async function submit() {
    setError('');
    let parsedCommands: string[] = [];
    if (kind === 'claude') {
      const parsed = parseAllowedCommands(allowedCommands);
      if (parsed.error) {
        setError(parsed.error);
        return;
      }
      parsedCommands = parsed.commands;
    }
    setBusy(true);
    try {
      const trimmedModel = model.trim();
      const claude = kind === 'claude' ? { permissionMode, allowedCommands: parsedCommands } : {};
      const result = await request<{ id: string }>('/agent-configs/save', {
        name: name.trim(),
        machineId,
        kind,
        ...(trimmedModel && { model: trimmedModel }),
        ...claude,
        description,
        openToMembers,
        apiOnly,
      });
      await onCreated(result.id);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <DetailHeader title="新建 Agent 配置" />
      <div className="md-detail-scroll">
        <PropSection title="基本配置">
          <PropRow label="配置名称">
            <input aria-label="配置名称" value={name} onChange={(e) => setName(e.target.value)} />
          </PropRow>
          <PropRow label="机器">
            <select
              aria-label="机器"
              value={machineId}
              onChange={(e) => {
                updateAutoName(e.target.value, kind, model);
                setMachineId(e.target.value);
              }}
            >
              {machines.length === 0 && <option value="">请先添加机器</option>}
              {machines.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                </option>
              ))}
            </select>
          </PropRow>
          <PropRow label="Agent 类型">
            <select
              aria-label="Agent 类型"
              value={kind}
              onChange={(e) => {
                const nextKind = e.target.value as Kind;
                updateAutoName(machineId, nextKind, model);
                setKind(nextKind);
              }}
            >
              {agentKinds.map((k) => (
                <option key={k.id} value={k.id}>
                  {k.name}
                </option>
              ))}
            </select>
          </PropRow>
          <PropRow label="模型">
            <input
              className="mono"
              aria-label="模型"
              placeholder="例如：sonnet"
              value={model}
              onChange={(e) => {
                updateAutoName(machineId, kind, e.target.value);
                setModel(e.target.value);
              }}
            />
          </PropRow>
          {kind === 'claude' && (
            <>
              <PropRow label="权限模式">
                <select
                  aria-label="权限模式"
                  value={permissionMode}
                  onChange={(e) => setPermissionMode(e.target.value as PermissionMode)}
                >
                  {permissionModes.map((m) => (
                    <option key={m.id} value={m.id}>{`${m.id}：${m.note}`}</option>
                  ))}
                </select>
              </PropRow>
              <PropRow label="只允许执行的命令" hint={allowedCommandsHint}>
                <AutoTextarea
                  aria-label="只允许执行的命令"
                  className="mono"
                  minRows={3}
                  placeholder="每行一条，例如：butler route messages"
                  value={allowedCommands}
                  onChange={setAllowedCommands}
                />
              </PropRow>
            </>
          )}
          <PropRow label="成员可用" hint={openToMembersHint}>
            <button
              type="button"
              role="switch"
              aria-checked={openToMembers}
              aria-label={openToMembersLabel}
              className={openToMembers ? 'switch on' : 'switch'}
              onClick={() => setOpenToMembers((v) => !v)}
            >
              <span className="switch-thumb" />
            </button>
          </PropRow>
          <PropRow label="只给接口运行用" hint={apiOnlyHint}>
            <button
              type="button"
              role="switch"
              aria-checked={apiOnly}
              aria-label="只给接口运行用"
              className={apiOnly ? 'switch on' : 'switch'}
              onClick={() => setApiOnly((v) => !v)}
            >
              <span className="switch-thumb" />
            </button>
          </PropRow>
        </PropSection>
        <PropSection title="说明">
          <AutoTextarea
            aria-label="说明"
            minRows={3}
            placeholder="什么样的任务用这套配置，开话题时给模型看，例如：写代码和改需求"
            value={description}
            onChange={setDescription}
          />
        </PropSection>
      </div>
      <CreateFooter canCreate={canCreate} busy={busy} error={error} onCancel={onCancel} onCreate={submit} />
    </>
  );
}

export function AgentConfigsPage({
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
  const selected = !creating
    ? (state.agentConfigs.find((c) => c.id === selectedId) ?? state.agentConfigs[0] ?? null)
    : null;

  async function saveField(c: AgentConfig, patch: Parameters<typeof buildConfigPayload>[2]) {
    await request('/agent-configs/save', buildConfigPayload(c, state.machines, patch));
    await refresh();
  }

  const listItems = state.agentConfigs.map((c) => {
    const machine = state.machines.find((m) => m.id === c.machineId);
    const kindName = agentKinds.find((k) => k.id === c.kind)?.name || c.kind;
    const isDefault = state.defaultAgentConfigId === c.id;
    const badge = isDefault ? (
      <Badge tone="ok">默认</Badge>
    ) : c.apiOnly ? (
      <Badge tone="neutral">仅接口运行</Badge>
    ) : undefined;
    return (
      <MasterItem
        key={c.id}
        active={selected?.id === c.id}
        onClick={() => onSelect(c.id)}
        title={c.name}
        badge={badge}
        meta={[machine?.name, kindName, c.model].filter(Boolean).join(' · ')}
        aside={c.openToMembers ? '成员可用' : undefined}
      />
    );
  });

  let detail;
  if (creating) {
    detail = (
      <CreateAgentConfigPane
        machines={state.machines}
        onCancel={onCancelCreate}
        onCreated={onCreated}
        onDirtyChange={onDirtyChange}
      />
    );
  } else if (!selected) {
    detail = (
      <div className="md-detail-empty">
        <EmptyState icon="terminal" title="暂无 Agent 配置" />
      </div>
    );
  } else {
    const isDefault = state.defaultAgentConfigId === selected.id;
    const detailBadge = isDefault ? (
      <Badge tone="ok">默认</Badge>
    ) : selected.apiOnly ? (
      <Badge tone="neutral">仅接口运行</Badge>
    ) : undefined;
    detail = (
      <div key={selected.id} className="md-detail">
        <DetailHeader
          title={selected.name}
          badge={detailBadge}
          actions={
            <>
              {!isDefault && !selected.apiOnly && (
                <ActionButton
                  run={async () => {
                    await request('/agent-configs/default', { id: selected.id });
                    await refresh();
                  }}
                  onError={(msg) => toast(msg, 'error')}
                >
                  设为默认
                </ActionButton>
              )}
              <button
                type="button"
                className="icon danger"
                aria-label="删除"
                title="删除"
                onClick={() =>
                  confirm({
                    title: '删除 Agent 配置？',
                    body: `删除「${selected.name}」后无法恢复。`,
                    confirmLabel: '删除',
                    onConfirm: async () => {
                      const nextId = nextAfterDelete(
                        state.agentConfigs.map((c) => c.id),
                        selected.id,
                      );
                      await request('/agent-configs/remove', { id: selected.id });
                      await refresh();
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
            <MarkdownSection
              title="说明"
              fieldKey={`config-desc-${selected.id}`}
              ariaLabel="说明"
              value={selected.description || ''}
              placeholder="什么样的任务用这套配置，开话题时给模型看"
              minRows={3}
              frontmatter={false}
              onSave={(description) => saveField(selected, { description })}
              onDirtyChange={onDirtyChange}
            />
            {selected.kind === 'claude' && (
              <PropSection
                title="只允许执行的命令"
                action={
                  <span className="detail-hint">
                    {selected.allowedCommands?.length ?? 0} / {allowedCommandLimit} 条
                  </span>
                }
              >
                <p className="prop-hint">{allowedCommandsHint}</p>
                <InlineTextarea
                  fieldKey={`config-cmds-${selected.id}`}
                  ariaLabel="只允许执行的命令"
                  mono
                  value={selected.allowedCommands?.join('\n') || ''}
                  placeholder="每行一条，例如：butler route messages，留空表示不限制"
                  minRows={3}
                  onSave={async (text) => {
                    const parsed = parseAllowedCommands(text);
                    if (parsed.error) throw new Error(parsed.error);
                    await saveField(selected, { allowedCommands: parsed.commands });
                  }}
                  onDirtyChange={onDirtyChange}
                />
              </PropSection>
            )}
          </div>

          <aside className="md-detail-props">
            <PropSection title="执行">
              <PropRow label="配置名称">
                <InlineText
                  fieldKey={`config-name-${selected.id}`}
                  ariaLabel="配置名称"
                  value={selected.name}
                  onSave={(name) => saveField(selected, { name: name.trim() })}
                  onDirtyChange={onDirtyChange}
                />
              </PropRow>
              <PropRow label="机器">
                <InlineSelect
                  ariaLabel="机器"
                  value={selected.machineId}
                  options={state.machines.map((m) => ({ value: m.id, label: m.name }))}
                  onSave={(machineId) => saveField(selected, { machineId })}
                  onError={(msg) => toast(msg, 'error')}
                />
              </PropRow>
              <PropRow label="Agent 类型">
                <InlineSelect
                  ariaLabel="Agent 类型"
                  value={selected.kind}
                  options={agentKinds.map((k) => ({ value: k.id, label: k.name }))}
                  onSave={async (next) => {
                    const nextKind = next as Kind;
                    if (selected.kind === 'claude' && nextKind !== 'claude') {
                      const cleared: string[] = [];
                      if (selected.allowedCommands?.length) cleared.push('「只允许执行的命令」');
                      if (selected.permissionMode && selected.permissionMode !== 'default') {
                        cleared.push(`权限模式（${selected.permissionMode}）`);
                      }
                      if (cleared.length) {
                        const targetLabel = agentKinds.find((k) => k.id === nextKind)?.name || nextKind;
                        confirm({
                          title: '切换 Agent 类型？',
                          body: `切换到 ${targetLabel} 后，仅 Claude 支持的 ${cleared.join('和')}会被清除。`,
                          confirmLabel: '切换',
                          onConfirm: () => saveField(selected, { kind: nextKind }),
                        });
                        return;
                      }
                    }
                    await saveField(selected, { kind: nextKind });
                  }}
                  onError={(msg) => toast(msg, 'error')}
                />
              </PropRow>
              <PropRow label="模型">
                <InlineText
                  fieldKey={`config-model-${selected.id}`}
                  ariaLabel="模型"
                  mono
                  value={selected.model || ''}
                  placeholder="默认模型"
                  onSave={(model) => saveField(selected, { model })}
                  onDirtyChange={onDirtyChange}
                />
              </PropRow>
              {selected.kind === 'claude' && (
                <PropRow label="权限模式">
                  <InlineSelect
                    ariaLabel="权限模式"
                    value={selected.permissionMode || 'default'}
                    options={permissionModes.map((m) => ({ value: m.id, label: `${m.id}：${m.note}` }))}
                    onSave={(permissionMode) =>
                      saveField(selected, { permissionMode: permissionMode as PermissionMode })
                    }
                    onError={(msg) => toast(msg, 'error')}
                  />
                </PropRow>
              )}
            </PropSection>

            <PropSection title="权限">
              <PropRow label="成员可用" hint={openToMembersHint}>
                <InlineSwitch
                  label={openToMembersLabel}
                  checked={Boolean(selected.openToMembers)}
                  onSave={(openToMembers) => saveField(selected, { openToMembers })}
                  onError={(msg) => toast(msg, 'error')}
                />
              </PropRow>
              <PropRow label="只给接口运行用" hint={apiOnlyHint}>
                <InlineSwitch
                  label="只给接口运行用"
                  checked={Boolean(selected.apiOnly)}
                  onSave={(apiOnly) => saveField(selected, { apiOnly })}
                  onError={(msg) => toast(msg, 'error')}
                />
              </PropRow>
            </PropSection>
          </aside>
        </div>
      </div>
    );
  }

  return (
    <MasterDetail
      title="Agent 配置"
      createLabel="新建 Agent 配置"
      onCreate={onStartCreate}
      filters={<p className="prop-hint">开话题时按任务自动选择 Agent 配置，选不出来时用默认的那套。</p>}
      list={listItems}
      listEmpty={state.agentConfigs.length === 0 ? <p className="md-items-empty">暂无配置</p> : undefined}
      detail={detail}
    />
  );
}
