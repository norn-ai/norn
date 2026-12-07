import type { AgentConfig } from '../../../state.ts';
import { request } from '../api.ts';
import { ActionButton } from '../components/ActionButton.tsx';
import { Badge } from '../components/Badge.tsx';
import { EmptyState } from '../components/EmptyState.tsx';
import { Icon } from '../components/Icon.tsx';
import { agentKinds, configName } from '../model.ts';
import type { PageProps } from './pageInfo.ts';

type Props = PageProps & { openConfig: (config: AgentConfig) => void };

// An agent configuration: the kind of agent, its model and, for Claude, its permission mode and the commands it is limited to, on one machine.
// A name other than the one that machine, kind and model would give is followed by those. The default configuration cannot be deleted while
// others exist, nor one that has topics running; the refusal comes back as a toast.
function ConfigCard({ config: c, state, refresh, toast, confirm, openConfig }: Props & { config: AgentConfig }) {
  const machine = state.machines.find((m) => m.id === c.machineId);
  const details = [machine?.name, agentKinds.find((k) => k.id === c.kind)?.name, c.model].filter(Boolean);
  const isDefault = state.defaultAgentConfigId === c.id;
  async function makeDefault() {
    await request('/agent-configs/default', { id: c.id });
    await refresh();
  }
  async function remove() {
    await request('/agent-configs/remove', { id: c.id });
    await refresh();
  }
  return (
    <article className="card">
      <div className="card-head">
        <span className="card-icon card-icon--generic">
          <Icon name="terminal" />
        </span>
        <div className="card-title">
          <div className="card-title-row">
            <strong>{c.name}</strong>
            {isDefault && <Badge tone="ok">默认</Badge>}
            {c.permissionMode && <span className="meta-tag mono">{c.permissionMode}</span>}
            {c.openToMembers && <span className="meta-tag">成员可用</span>}
          </div>
          {c.name !== configName(machine, c.kind, c.model || '') && (
            <p>
              {details.map((text) => (
                <span key={text}>{text}</span>
              ))}
            </p>
          )}
        </div>
        <div className="card-actions">
          {!isDefault && (
            <ActionButton run={makeDefault} onError={(message) => toast(message, 'error')}>
              设为默认
            </ActionButton>
          )}
          <button type="button" className="secondary" onClick={() => openConfig(c)}>
            编辑
          </button>
          <button
            type="button"
            className="text-button danger"
            onClick={() =>
              confirm({
                title: '删除 Agent 配置？',
                body: `删除「${c.name}」后无法恢复。`,
                confirmLabel: '删除',
                onConfirm: remove,
              })
            }
          >
            删除
          </button>
        </div>
      </div>
      {c.description && (
        <div className="card-detail">
          <span>{c.description}</span>
        </div>
      )}
      {c.allowedCommands && (
        <div className="card-detail">
          <span>只允许执行的命令</span>
          <span className="facts command-list">
            {c.allowedCommands.map((command) => (
              <span key={command}>
                <b>{command}</b>
              </span>
            ))}
          </span>
        </div>
      )}
    </article>
  );
}

export function AgentConfigsPage(props: Props) {
  const { state } = props;
  return (
    <section className="page">
      <p className="page-note">开话题时按任务自动选择 Agent 配置，选不出来时用默认的那套。</p>
      <div className="section-heading">
        <h2>Agent 配置列表</h2>
      </div>
      <div className="stack">
        {state.agentConfigs.length ? (
          state.agentConfigs.map((c) => <ConfigCard key={c.id} config={c} {...props} />)
        ) : (
          <EmptyState icon="terminal" title="暂无 Agent 配置" />
        )}
      </div>
    </section>
  );
}
