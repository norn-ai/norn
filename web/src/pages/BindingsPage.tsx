import type { Binding } from '../../../state.ts';
import { request } from '../api.ts';
import { AppAvatar } from '../components/AppAvatar.tsx';
import { Badge } from '../components/Badge.tsx';
import { bindingStatus, chatTypeLabel } from '../model.ts';
import type { PageProps } from './pageInfo.ts';

type Props = PageProps & {
  openBinding: (binding: Binding) => void;
  openSessions: (bindingId: string) => void;
};

// The chat a binding is for, with the project its topics start with and, when a group fixes an agent configuration, that configuration's
// name. A direct chat has no project or fixed configuration: each of its topics gets the ones that fit its task.
function BindingRow({ binding: b, state, refresh, confirm, openBinding, openSessions }: Props & { binding: Binding }) {
  const project = state.projects.find((p) => p.id === b.defaultProjectId);
  const fixedConfig =
    b.chatType === 'group' && b.agentConfigId ? state.agentConfigs.find((c) => c.id === b.agentConfigId) : undefined;
  const app = state.apps.find((a) => a.id === b.appId);
  const status = bindingStatus(b, state);
  const topics = state.topics.filter((t) => t.bindingId === b.id);
  const runningCount = topics.filter((t) => t.state === 'ready').length;
  async function remove() {
    await request('/bindings/remove', { id: b.id });
    await refresh();
  }
  return (
    <tr className={status.tone === 'neutral' ? 'binding-row binding-row--muted' : 'binding-row'}>
      <td data-label="来源">
        <div className="binding-source">
          <strong title={b.name}>{b.name}</strong>
          <small className="app-name" title={app?.name}>
            <AppAvatar app={app} />
            <span>{app?.name}</span>
          </small>
          <code
            title={`${chatTypeLabel(b.chatType)} · ${b.chatId}`}
          >{`${chatTypeLabel(b.chatType)} · ${b.chatId}`}</code>
        </div>
      </td>
      <td data-label="默认项目">
        <div>
          <div className={b.chatType === 'p2p' ? 'muted-cell' : 'mono'}>
            {b.chatType === 'p2p' ? '按任务自动选择' : project?.name}
          </div>
          {fixedConfig && <small>{`Agent 配置：${fixedConfig.name}`}</small>}
        </div>
      </td>
      <td className="nowrap" data-label="触发方式">
        <div>{b.requireMention ? '@机器人' : '全部消息'}</div>
        {b.access === 'members' && <small>群里所有人可用</small>}
      </td>
      <td data-label="状态">
        <div>
          <Badge tone={status.tone}>{status.label}</Badge>
        </div>
      </td>
      <td className="nowrap" data-label="会话">
        {topics.length > 0 ? (
          <button type="button" className="text-button session-count-link" onClick={() => openSessions(b.id)}>
            {`运行中 ${runningCount} · 共 ${topics.length}`}
          </button>
        ) : (
          <span className="muted-cell">—</span>
        )}
      </td>
      <td className="row-action">
        {b.chatType !== 'p2p' && (
          <button type="button" className="secondary" onClick={() => openBinding(b)}>
            编辑
          </button>
        )}
        <button
          type="button"
          className="text-button danger"
          onClick={() =>
            confirm({
              title: '解除绑定？',
              body:
                b.chatType === 'p2p'
                  ? `解除与「${b.name}」的绑定后，私聊消息不再交给 Agent 处理。`
                  : `解除「${b.name}」后，这个群里 @ 机器人不再有回应。`,
              confirmLabel: '解除',
              onConfirm: remove,
            })
          }
        >
          解除
        </button>
      </td>
    </tr>
  );
}

export function BindingsPage({ state, refresh, toast, confirm, openBinding, openSessions }: Props) {
  return (
    <section className="page">
      <div className="table-wrap">
        <table className="bindings-table">
          <thead>
            <tr>
              <th>来源</th>
              <th>默认项目</th>
              <th>触发方式</th>
              <th>状态</th>
              <th>会话</th>
              <th>
                <span className="sr-only">操作</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {state.bindings.length ? (
              state.bindings.map((b) => (
                <BindingRow
                  key={b.id}
                  binding={b}
                  state={state}
                  refresh={refresh}
                  toast={toast}
                  confirm={confirm}
                  openBinding={openBinding}
                  openSessions={openSessions}
                />
              ))
            ) : (
              <tr>
                <td colSpan={6} className="table-empty">
                  暂无会话绑定
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}
