import { useEffect, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { request } from '../api.ts';
import { ActionButton } from '../components/ActionButton.tsx';
import { AppAvatar } from '../components/AppAvatar.tsx';
import { StatusBadge } from '../components/Badge.tsx';
import {
  AutoTextarea,
  InlineSelect,
  InlineText,
  InlineTextarea,
  PropRow,
  PropSection,
} from '../components/InlineFields.tsx';
import { CreateFooter, DetailHeader, MasterDetail, MasterItem } from '../components/MasterDetail.tsx';
import type { ConsoleApp } from '../model.ts';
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

// Click-to-edit password field for App Secret. Always starts empty and clears after saving.
function InlineSecret({
  fieldKey,
  onSave,
  onDirtyChange,
}: {
  fieldKey: string;
  onSave: (secret: string) => Promise<void>;
  onDirtyChange?: (key: string, dirty: boolean) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    onDirtyChange?.(fieldKey, editing && draft.length > 0);
    return () => onDirtyChange?.(fieldKey, false);
  }, [fieldKey, editing, draft, onDirtyChange]);

  function cancel() {
    setDraft('');
    setError('');
    setEditing(false);
  }

  async function submit() {
    if (!draft) {
      setEditing(false);
      return;
    }
    setSaving(true);
    setError('');
    try {
      await onSave(draft);
      setDraft('');
      setEditing(false);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Enter') {
      e.preventDefault();
      submit();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      cancel();
    }
  }

  if (!editing) {
    return (
      <button type="button" className="inline-text-view empty" aria-label="App Secret" onClick={() => setEditing(true)}>
        <span>••••••••（点击更新密钥）</span>
      </button>
    );
  }

  return (
    <div className="inline-edit-wrap">
      <div className="inline-edit-row">
        <input
          aria-label="App Secret"
          className="mono"
          type="password"
          autoComplete="new-password"
          autoFocus
          placeholder="填写新密钥"
          value={draft}
          disabled={saving}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={onKeyDown}
        />
        <button type="button" className="icon-btn" aria-label="保存" disabled={saving} onClick={submit}>
          <svg className="icon" aria-hidden="true">
            <use href="#i-check" />
          </svg>
        </button>
        <button type="button" className="icon-btn" aria-label="取消" disabled={saving} onClick={cancel}>
          <svg className="icon" aria-hidden="true">
            <use href="#i-close" />
          </svg>
        </button>
      </div>
      {error && (
        <p className="inline-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

function AppDetail({ app, state, refresh, toast, confirm, onDirtyChange }: Props & { app: ConsoleApp }) {
  const isCustomDomain = app.domain.startsWith('https://');
  const [customMode, setCustomMode] = useState(isCustomDomain);
  const showError = (msg: string) => toast(msg, 'error');
  const bindingCount = state.bindings.filter((b) => b.appId === app.id).length;

  useEffect(() => {
    setCustomMode(app.domain.startsWith('https://'));
  }, [app.id, app.domain]);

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

  const platformValue = customMode ? 'custom' : app.domain === 'lark' ? 'lark' : 'feishu';

  return (
    <>
      <DetailHeader
        icon={<AppAvatar app={app} />}
        title={app.name}
        subtitle={`${app.appId} · ${domainName(app.domain)}`}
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
                className="icon-btn danger"
                aria-label="移除"
                title="移除飞书应用"
                onClick={() =>
                  confirm({
                    title: '移除飞书应用？',
                    body: `移除「${app.name}」后，这个应用的凭证和配置会一并清除。`,
                    confirmLabel: '移除',
                    onConfirm: () => act('/apps/remove', { id: app.id }),
                  })
                }
              >
                <svg className="icon" aria-hidden="true">
                  <use href="#i-trash" />
                </svg>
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
          <PropRow label="App ID">
            {app.enabled ? (
              <code className="mono">{app.appId}</code>
            ) : (
              <InlineText
                fieldKey={`app:${app.id}:appId`}
                ariaLabel="App ID"
                value={app.appId}
                placeholder="cli_…"
                mono
                onSave={(next) => saveField({ appId: next.trim() })}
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
                value={platformValue}
                options={[
                  { value: 'feishu', label: '飞书开放平台' },
                  { value: 'lark', label: 'Lark 国际版' },
                  { value: 'custom', label: '自定义域名' },
                ]}
                onSave={async (next) => {
                  if (next === 'custom') {
                    setCustomMode(true);
                    return;
                  }
                  setCustomMode(false);
                  await saveField({ domain: next });
                }}
                onError={showError}
              />
            )}
          </PropRow>
          {!app.enabled && customMode && (
            <PropRow label="自定义域名地址">
              <InlineText
                fieldKey={`app:${app.id}:domain`}
                ariaLabel="自定义域名地址"
                value={isCustomDomain ? app.domain : ''}
                placeholder="https://open.example.com"
                mono
                onSave={(next) => saveField({ domain: next.trim() })}
                onDirtyChange={onDirtyChange}
              />
            </PropRow>
          )}
          {!app.enabled && (
            <PropRow label="App Secret">
              <InlineSecret
                fieldKey={`app:${app.id}:secret`}
                onSave={(secret) => saveField({ appSecret: secret })}
                onDirtyChange={onDirtyChange}
              />
            </PropRow>
          )}
          <PropRow label="允许操作的用户 open_id">
            {app.enabled ? (
              app.allowedUsers.length ? (
                <pre className="inline-text-view mono">{app.allowedUsers.join('\n')}</pre>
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
      </div>
    </>
  );
}

function AppCreate({ onCancelCreate, onCreated }: Props) {
  const [name, setName] = useState('');
  const [appId, setAppId] = useState('');
  const [platform, setPlatform] = useState('feishu');
  const [address, setAddress] = useState('');
  const [appSecret, setAppSecret] = useState('');
  const [allowedUsers, setAllowedUsers] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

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
      onCreated(id);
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
    <div className="md-empty-detail">点击左上角「+」连接飞书应用。</div>
  );

  return (
    <MasterDetail
      title="平台连接"
      createLabel="添加飞书"
      onCreate={openRegistration}
      list={list}
      listEmpty={state.apps.length ? undefined : <div className="empty-state">暂无飞书应用</div>}
      detail={detail}
    />
  );
}
