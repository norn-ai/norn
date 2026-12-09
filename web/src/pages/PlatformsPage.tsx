import { useEffect, useState } from 'react';
import { request } from '../api.ts';
import { ActionButton } from '../components/ActionButton.tsx';
import { AppAvatar } from '../components/AppAvatar.tsx';
import { StatusBadge } from '../components/Badge.tsx';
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
import { CreateFooter, DetailHeader, MasterDetail, MasterItem } from '../components/MasterDetail.tsx';
import type { ConsoleApp, UnboundGroupDefault } from '../model.ts';
import { nextAfterDelete } from './pageInfo.ts';
import type { MasterDetailPageProps } from './pageInfo.ts';

type Props = MasterDetailPageProps & {
  openRegistration: () => void;
};

type SavePatch = {
  name?: string;
  appId?: string;
  appSecret?: string;
  domain?: string;
  allowedUsers?: string[];
};

// What the UI says of the open platform of an app: Lark, the address of a custom one, or Feishu.
const domainName = (domain: string) =>
  domain === 'lark' ? 'Lark 国际版' : domain.startsWith('https://') ? domain : '飞书开放平台';

// Builds the unbound-group default payload without empty optional fields (automatic config and owner-only access are omitted).
function buildUnboundGroups(next: {
  projectId: string;
  agentConfigId?: string;
  access?: 'members';
}): UnboundGroupDefault {
  const value: UnboundGroupDefault = { projectId: next.projectId };
  if (next.agentConfigId) value.agentConfigId = next.agentConfigId;
  if (next.access === 'members') value.access = 'members';
  return value;
}

// Combined inline editor for App ID and App Secret: changing App ID requires providing a new App Secret in the same
// save because the backend rejects an App ID change without a secret. Always clears the secret input after submit.
function InlineCredentials({
  fieldKey,
  appId,
  onSave,
  onDirtyChange,
}: {
  fieldKey: string;
  appId: string;
  onSave: (next: { appId: string; appSecret: string }) => Promise<void>;
  onDirtyChange?: (key: string, dirty: boolean) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draftAppId, setDraftAppId] = useState(appId);
  const [draftSecret, setDraftSecret] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!editing) setDraftAppId(appId);
  }, [appId, editing]);

  const trimmedAppId = draftAppId.trim();
  const appIdChanged = trimmedAppId !== appId;
  const dirty = editing && (appIdChanged || draftSecret.length > 0);

  useEffect(() => {
    onDirtyChange?.(fieldKey, dirty);
    return () => onDirtyChange?.(fieldKey, false);
  }, [fieldKey, dirty, onDirtyChange]);

  const canSave = Boolean(trimmedAppId) && (appIdChanged ? Boolean(draftSecret) : Boolean(draftSecret));

  function start() {
    setDraftAppId(appId);
    setDraftSecret('');
    setError('');
    setEditing(true);
  }

  function cancel() {
    setDraftAppId(appId);
    setDraftSecret('');
    setError('');
    setEditing(false);
  }

  async function submit() {
    if (!canSave) return;
    setSaving(true);
    setError('');
    try {
      await onSave({ appId: trimmedAppId, appSecret: draftSecret });
      setEditing(false);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setDraftSecret('');
      setSaving(false);
    }
  }

  if (!editing) {
    return (
      <button type="button" className="inline-text-view mono" aria-label="凭证" onClick={start}>
        <span>{appId}</span>
        <span className="muted-cell"> · 修改凭证</span>
      </button>
    );
  }

  return (
    <div className="inline-textarea-edit">
      <div className="prop-rows">
        <input
          aria-label="App ID"
          className="mono"
          autoFocus
          placeholder="cli_…"
          value={draftAppId}
          disabled={saving}
          onChange={(e) => setDraftAppId(e.target.value)}
        />
        <input
          aria-label="App Secret"
          className="mono"
          type="password"
          autoComplete="new-password"
          placeholder={appIdChanged ? '更换 App ID 时请填写新的 App Secret' : '填写新的 App Secret'}
          value={draftSecret}
          disabled={saving}
          onChange={(e) => setDraftSecret(e.target.value)}
        />
      </div>
      <div className="inline-textarea-footer">
        <span className="inline-error" role={error ? 'alert' : undefined}>
          {error}
        </span>
        <div className="inline-textarea-actions">
          <button type="button" className="secondary" disabled={saving} onClick={cancel}>
            取消
          </button>
          <button type="button" className="primary" disabled={!canSave || saving} onClick={submit}>
            保存
          </button>
        </div>
      </div>
    </div>
  );
}

function AppDetail({ app, state, refresh, toast, confirm, onDeleted, onDirtyChange }: Props & { app: ConsoleApp }) {
  const isCustomDomain = app.domain.startsWith('https://');
  const savedPlatform = isCustomDomain ? 'custom' : app.domain === 'lark' ? 'lark' : 'feishu';
  const [editingCustom, setEditingCustom] = useState(false);
  const [customDraft, setCustomDraft] = useState(isCustomDomain ? app.domain : '');
  const [customSaving, setCustomSaving] = useState(false);
  const [customError, setCustomError] = useState('');
  const showError = (msg: string) => toast(msg, 'error');
  const bindingCount = state.bindings.filter((b) => b.appId === app.id).length;
  const unboundGroups = app.unboundGroups;
  const unboundAccess = unboundGroups?.access === 'members' ? 'members' : 'owner';
  const topicConfigs = state.agentConfigs.filter((c) => !c.apiOnly);
  const memberConfigs = topicConfigs.filter((c) => c.openToMembers);
  const selectableConfigs =
    unboundAccess === 'members'
      ? topicConfigs.filter((c) => c.openToMembers || c.id === unboundGroups?.agentConfigId)
      : state.agentConfigs.filter((c) => !c.apiOnly || c.id === unboundGroups?.agentConfigId);

  useEffect(() => {
    setEditingCustom(false);
    setCustomDraft(app.domain.startsWith('https://') ? app.domain : '');
    setCustomError('');
  }, [app.id, app.domain]);

  useEffect(() => {
    const key = `app:${app.id}:customDomain`;
    onDirtyChange?.(key, editingCustom && customDraft.trim() !== (isCustomDomain ? app.domain : ''));
    return () => onDirtyChange?.(key, false);
  }, [app.id, app.domain, isCustomDomain, editingCustom, customDraft, onDirtyChange]);

  async function act(path: string, body: unknown, message?: string) {
    await request(path, body);
    if (message) toast(message);
    await refresh();
  }

  async function saveField(patch: SavePatch) {
    await request('/apps/save', {
      id: app.id,
      name: patch.name ?? app.name,
      appId: patch.appId ?? app.appId,
      appSecret: patch.appSecret ?? '',
      domain: patch.domain ?? app.domain,
      allowedUsers: patch.allowedUsers ?? app.allowedUsers,
    });
    await refresh();
  }

  async function saveUnboundGroups(next: UnboundGroupDefault | null) {
    await request('/apps/unbound-groups', { id: app.id, unboundGroups: next });
    await refresh();
  }

  async function saveUnboundMode(mode: string) {
    if (mode === 'card') {
      await saveUnboundGroups(null);
      return;
    }
    const projectId = state.projects[0]?.id;
    if (!projectId) throw Error('还没有项目，请先新建项目');
    await saveUnboundGroups({ projectId });
  }

  async function saveCustomDomain() {
    const trimmed = customDraft.trim();
    if (!trimmed) return;
    setCustomSaving(true);
    setCustomError('');
    try {
      await saveField({ domain: trimmed });
      setEditingCustom(false);
    } catch (e) {
      setCustomError((e as Error).message);
    } finally {
      setCustomSaving(false);
    }
  }

  return (
    <>
      <DetailHeader
        icon={<AppAvatar app={app} />}
        title={app.name}
        subtitle={<span className="mono">{`${app.appId} · ${domainName(app.domain)}`}</span>}
        badge={<StatusBadge status={app.connection} />}
        actions={
          <>
            <ActionButton run={() => act('/apps/test', { id: app.id }, '应用凭证验证通过')} onError={showError}>
              验证凭证
            </ActionButton>
            <ActionButton
              run={() =>
                act(
                  '/apps/toggle',
                  { id: app.id, enabled: !app.enabled },
                  app.enabled ? '应用已停用' : '应用已启用，正在连接',
                )
              }
              onError={showError}
            >
              {app.enabled ? '停用' : '启用连接'}
            </ActionButton>
            {!app.enabled && (
              <button
                type="button"
                className="icon danger"
                aria-label="移除"
                title="移除飞书应用"
                onClick={() =>
                  confirm({
                    title: '移除飞书应用？',
                    body: `移除「${app.name}」后，这个应用的凭证和配置会一并清除。`,
                    confirmLabel: '移除',
                    onConfirm: async () => {
                      const nextId = nextAfterDelete(
                        state.apps.map((a) => a.id),
                        app.id,
                      );
                      await act('/apps/remove', { id: app.id });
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
        {app.error && <div className="card-error">{app.error}</div>}

        <PropSection title="状态">
          <PropRow label="凭证状态">{app.verifiedAt ? '凭证已验证' : '尚未验证凭证'}</PropRow>
          <PropRow label="授权用户">{`${app.allowedUsers.length} 位`}</PropRow>
          <PropRow label="会话绑定">{`${bindingCount} 个`}</PropRow>
        </PropSection>

        <PropSection
          title="应用配置"
          action={app.enabled ? <span className="prop-hint">停用应用后可修改配置</span> : undefined}
        >
          <PropRow label="应用名称">
            {app.enabled ? (
              <span>{app.name}</span>
            ) : (
              <InlineText
                fieldKey={`app:${app.id}:name`}
                ariaLabel="应用名称"
                value={app.name}
                placeholder="Claude 工作助手"
                onSave={(next) => saveField({ name: next.trim() })}
                onDirtyChange={onDirtyChange}
              />
            )}
          </PropRow>
          <PropRow label="凭证">
            {app.enabled ? (
              <code className="mono">{app.appId}</code>
            ) : (
              <InlineCredentials
                fieldKey={`app:${app.id}:credentials`}
                appId={app.appId}
                onSave={({ appId, appSecret }) => saveField({ appId, appSecret })}
                onDirtyChange={onDirtyChange}
              />
            )}
          </PropRow>
          <PropRow label="API 环境">
            {app.enabled ? (
              <span>{domainName(app.domain)}</span>
            ) : (
              <InlineSelect
                ariaLabel="API 环境"
                value={savedPlatform}
                options={[
                  { value: 'feishu', label: '飞书开放平台' },
                  { value: 'lark', label: 'Lark 国际版' },
                  { value: 'custom', label: '自定义域名' },
                ]}
                onSave={async (next) => {
                  if (next === 'custom') {
                    setCustomDraft(isCustomDomain ? app.domain : '');
                    setCustomError('');
                    setEditingCustom(true);
                    return;
                  }
                  await saveField({ domain: next });
                  setEditingCustom(false);
                }}
                onError={showError}
              />
            )}
          </PropRow>
          {!app.enabled && editingCustom && (
            <PropRow label="自定义域名地址">
              <div className="inline-textarea-edit">
                <input
                  aria-label="自定义域名地址"
                  className="mono"
                  type="url"
                  autoFocus
                  placeholder="https://open.example.com"
                  value={customDraft}
                  disabled={customSaving}
                  onChange={(e) => setCustomDraft(e.target.value)}
                />
                <div className="inline-textarea-footer">
                  <span className="inline-error" role={customError ? 'alert' : undefined}>
                    {customError}
                  </span>
                  <div className="inline-textarea-actions">
                    <button
                      type="button"
                      className="secondary"
                      disabled={customSaving}
                      onClick={() => {
                        setEditingCustom(false);
                        setCustomError('');
                      }}
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      className="primary"
                      disabled={!customDraft.trim() || customSaving}
                      onClick={saveCustomDomain}
                    >
                      保存
                    </button>
                  </div>
                </div>
              </div>
            </PropRow>
          )}
          {!editingCustom && isCustomDomain && (
            <PropRow label="自定义域名地址">
              {app.enabled ? (
                <code className="mono">{app.domain}</code>
              ) : (
                <InlineText
                  fieldKey={`app:${app.id}:domain`}
                  ariaLabel="自定义域名地址"
                  value={app.domain}
                  placeholder="https://open.example.com"
                  mono
                  onSave={(next) => saveField({ domain: next.trim() })}
                  onDirtyChange={onDirtyChange}
                />
              )}
            </PropRow>
          )}
          <PropRow label="允许操作的用户 open_id">
            {app.enabled ? (
              app.allowedUsers.length ? (
                <div className="prop-static prop-multiline mono">{app.allowedUsers.join('\n')}</div>
              ) : (
                <span className="muted-cell">未设置</span>
              )
            ) : (
              <InlineTextarea
                fieldKey={`app:${app.id}:allowedUsers`}
                ariaLabel="允许操作的用户 open_id"
                value={app.allowedUsers.join('\n')}
                placeholder="ou_…，每行一个"
                mono
                minRows={3}
                onSave={(next) => saveField({ allowedUsers: next.split(/[\s,]+/).filter(Boolean) })}
                onDirtyChange={onDirtyChange}
              />
            )}
          </PropRow>
        </PropSection>

        <PropSection title="未绑定的群">
          <p className="prop-hint">
            {
              '群里有人 @ 机器人时，按这里的设置建好绑定并开始处理这条消息，群里不发卡片。谁的 @ 会触发由「谁可以 @ 机器人」决定。私聊不受影响。'
            }
          </p>
          <PropRow label="被 @ 时">
            <InlineSelect
              ariaLabel="被 @ 时"
              value={unboundGroups ? 'auto' : 'card'}
              options={[
                { value: 'card', label: '发绑定卡片给我' },
                { value: 'auto', label: '按默认配置自动绑定' },
              ]}
              onSave={saveUnboundMode}
              onError={showError}
            />
          </PropRow>
          {unboundGroups && (
            <>
              <PropRow label="默认项目">
                <InlineSelect
                  ariaLabel="默认项目"
                  value={unboundGroups.projectId}
                  options={state.projects.map((p) => ({ value: p.id, label: p.name }))}
                  onSave={(projectId) => saveUnboundGroups(buildUnboundGroups({ ...unboundGroups, projectId }))}
                  onError={showError}
                />
              </PropRow>
              <PropRow label="Agent 配置">
                <InlineSelect
                  ariaLabel="Agent 配置"
                  value={unboundGroups.agentConfigId || ''}
                  options={[
                    { value: '', label: '按任务自动选' },
                    ...selectableConfigs.map((c) => ({ value: c.id, label: c.name })),
                  ]}
                  onSave={(agentConfigId) =>
                    saveUnboundGroups(
                      buildUnboundGroups({ ...unboundGroups, agentConfigId: agentConfigId || undefined }),
                    )
                  }
                  onError={showError}
                />
              </PropRow>
              <PropRow label="谁可以 @ 机器人">
                <InlineSelect
                  ariaLabel="谁可以 @ 机器人"
                  value={unboundAccess}
                  options={[
                    { value: 'owner', label: '只有我' },
                    { value: 'members', label: '群里所有人' },
                  ]}
                  onSave={(next) =>
                    saveUnboundGroups(
                      buildUnboundGroups({
                        ...unboundGroups,
                        access: next === 'members' ? 'members' : undefined,
                      }),
                    )
                  }
                  onError={showError}
                />
              </PropRow>
              {unboundAccess === 'members' && (
                <div className="prop-notes">
                  <p className="dialog-note">群成员的消息会交给 Agent 处理，Agent 可能会修改代码。</p>
                  <p className="dialog-note">
                    {memberConfigs.length
                      ? `成员开的话题只会用这些 Agent 配置：${memberConfigs.map((c) => c.name).join('、')}。`
                      : '还没有对成员开放的 Agent 配置，成员开的话题不会启动。在「Agent 配置」里打开「成员开的话题可以用」。'}
                  </p>
                </div>
              )}
            </>
          )}
        </PropSection>
      </div>
    </>
  );
}

function AppCreate({ onCancelCreate, onCreated, onDirtyChange }: Props) {
  const [name, setName] = useState('');
  const [appId, setAppId] = useState('');
  const [platform, setPlatform] = useState('feishu');
  const [address, setAddress] = useState('');
  const [appSecret, setAppSecret] = useState('');
  const [allowedUsers, setAllowedUsers] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const dirty = Boolean(name || appId || platform !== 'feishu' || address || appSecret || allowedUsers);
  useEffect(() => {
    onDirtyChange('create:app', dirty);
    return () => onDirtyChange('create:app', false);
  }, [dirty, onDirtyChange]);

  const canCreate = Boolean(name.trim() && appId.trim() && (platform !== 'custom' || address.trim()));

  async function create() {
    if (!canCreate) return;
    setBusy(true);
    setError('');
    try {
      const { id } = await request<{ id: string }>('/apps/save', {
        name: name.trim(),
        appId: appId.trim(),
        appSecret,
        domain: platform === 'custom' ? address.trim() : platform,
        allowedUsers: allowedUsers.split(/[\s,]+/).filter(Boolean),
      });
      setAppSecret('');
      await onCreated(id);
    } catch (e) {
      setError((e as Error).message);
      setAppSecret('');
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <DetailHeader title="手动接入飞书应用" />
      <div className="md-detail-body">
        <PropSection title="应用配置">
          <PropRow label="应用名称">
            <input
              aria-label="应用名称"
              placeholder="Claude 工作助手"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </PropRow>
          <PropRow label="App ID">
            <input
              aria-label="App ID"
              className="mono"
              placeholder="cli_…"
              value={appId}
              onChange={(e) => setAppId(e.target.value)}
            />
          </PropRow>
          <PropRow label="API 环境">
            <select aria-label="API 环境" value={platform} onChange={(e) => setPlatform(e.target.value)}>
              <option value="feishu">飞书开放平台</option>
              <option value="lark">Lark 国际版</option>
              <option value="custom">自定义域名</option>
            </select>
          </PropRow>
          {platform === 'custom' && (
            <PropRow label="自定义域名地址">
              <input
                aria-label="自定义域名地址"
                className="mono"
                type="url"
                placeholder="https://open.example.com"
                value={address}
                onChange={(e) => setAddress(e.target.value)}
              />
            </PropRow>
          )}
          <PropRow label="App Secret">
            <input
              aria-label="App Secret"
              className="mono"
              type="password"
              autoComplete="new-password"
              placeholder="填写应用密钥"
              value={appSecret}
              onChange={(e) => setAppSecret(e.target.value)}
            />
          </PropRow>
          <PropRow label="允许操作的用户 open_id">
            <AutoTextarea
              aria-label="允许操作的用户 open_id"
              className="mono"
              minRows={3}
              placeholder="ou_…，每行一个"
              value={allowedUsers}
              onChange={setAllowedUsers}
            />
          </PropRow>
        </PropSection>
      </div>
      <CreateFooter canCreate={canCreate} busy={busy} error={error} onCancel={onCancelCreate} onCreate={create} />
    </>
  );
}

export function PlatformsPage(props: Props) {
  const { state, selectedId, onSelect, creating, openRegistration } = props;
  const active = state.apps.find((a) => a.id === selectedId) ?? state.apps[0];

  const list = state.apps.length
    ? state.apps.map((app) => {
        const hasProblem = Boolean(app.error || app.connection === 'error' || app.connection === 'failed');
        const bindings = state.bindings.filter((b) => b.appId === app.id).length;
        return (
          <MasterItem
            key={app.id}
            active={!creating && active?.id === app.id}
            muted={!app.enabled}
            problem={hasProblem}
            icon={<AppAvatar app={app} />}
            title={app.name}
            badge={<StatusBadge status={app.connection} />}
            meta={`${app.appId} · ${domainName(app.domain)}`}
            aside={`${bindings} 个绑定`}
            onClick={() => onSelect(app.id)}
          />
        );
      })
    : null;

  const detail = creating ? (
    <AppCreate {...props} />
  ) : active ? (
    <AppDetail key={active.id} {...props} app={active} />
  ) : (
    <div className="md-detail-empty">
      <EmptyState icon="chat" title="用列表标题右边的 + 连接飞书应用。" />
    </div>
  );

  return (
    <MasterDetail
      title="平台连接"
      createLabel="添加飞书"
      onCreate={openRegistration}
      list={list}
      listEmpty={state.apps.length ? undefined : <p className="md-items-empty">暂无飞书应用</p>}
      detail={detail}
    />
  );
}
