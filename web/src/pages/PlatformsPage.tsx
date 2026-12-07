import type { Binding } from '../../../state.ts';
import { request } from '../api.ts';
import { ActionButton } from '../components/ActionButton.tsx';
import { AppAvatar } from '../components/AppAvatar.tsx';
import { StatusBadge } from '../components/Badge.tsx';
import { EmptyState } from '../components/EmptyState.tsx';
import type { ConsoleApp } from '../model.ts';
import type { PageProps } from './pageInfo.ts';

type Props = PageProps & { openApp: (app: ConsoleApp) => void };

// What the card says of the open platform of an app: Lark, the address of a custom one, or Feishu.
const domainName = (domain: string) =>
  domain === 'lark' ? 'Lark 国际版' : domain.startsWith('https://') ? domain : '飞书开放平台';

function AppCard({
  app,
  bindings,
  refresh,
  toast,
  confirm,
  openApp,
}: Omit<Props, 'state'> & { app: ConsoleApp; bindings: Binding[] }) {
  async function act(path: string, body: unknown, message?: string) {
    await request(path, body);
    if (message) toast(message);
    await refresh();
  }
  const hasProblem = Boolean(app.error || app.connection === 'error' || app.connection === 'failed');
  const cardTone = hasProblem ? 'problem' : !app.enabled ? 'muted' : 'default';
  return (
    <article className={`card${cardTone === 'default' ? '' : ` card--${cardTone}`}`}>
      <div className="card-head">
        <span className="card-icon">
          <AppAvatar app={app} />
        </span>
        <div className="card-title">
          <div className="card-title-row">
            <strong>{app.name}</strong>
            <StatusBadge status={app.connection} />
          </div>
          <p>
            <span>{app.appId}</span>
            <span>{domainName(app.domain)}</span>
          </p>
        </div>
        <div className="card-actions">
          <ActionButton
            run={() => act('/apps/test', { id: app.id }, '应用凭证验证通过')}
            onError={(message) => toast(message, 'error')}
          >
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
            onError={(message) => toast(message, 'error')}
          >
            {app.enabled ? '停用' : '启用连接'}
          </ActionButton>
          {!app.enabled && (
            <button type="button" className="secondary" onClick={() => openApp(app)}>
              配置
            </button>
          )}
          {!app.enabled && (
            <button
              type="button"
              className="text-button danger"
              onClick={() =>
                confirm({
                  title: '移除飞书应用？',
                  body: `移除「${app.name}」后，这个应用的凭证和配置会一并清除。`,
                  confirmLabel: '移除',
                  onConfirm: () => act('/apps/remove', { id: app.id }),
                })
              }
            >
              移除
            </button>
          )}
        </div>
      </div>
      <div className="card-detail">
        <span>{app.verifiedAt ? '凭证已验证' : '尚未验证凭证'}</span>
        <span className="facts">
          <span>
            <b>{app.allowedUsers.length}</b>位授权用户
          </span>
          <span>
            <b>{bindings.filter((b) => b.appId === app.id).length}</b>个会话绑定
          </span>
        </span>
      </div>
      {app.error && <div className="card-error">{app.error}</div>}
    </article>
  );
}

export function PlatformsPage({ state, refresh, toast, confirm, openApp }: Props) {
  return (
    <section className="page">
      <div className="section-heading">
        <h2>平台应用</h2>
      </div>
      <div className="stack">
        {state.apps.length ? (
          state.apps.map((app) => (
            <AppCard
              key={app.id}
              app={app}
              bindings={state.bindings}
              refresh={refresh}
              toast={toast}
              confirm={confirm}
              openApp={openApp}
            />
          ))
        ) : (
          <EmptyState icon="chat" title="暂无飞书应用" />
        )}
      </div>
    </section>
  );
}
