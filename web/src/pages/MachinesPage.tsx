import type { ConsoleMachine, RuntimeStatus } from '../../../console-state.ts';
import type { ListedAgent } from '../../../runtime.ts';
import { request } from '../api.ts';
import { ActionButton } from '../components/ActionButton.tsx';
import { Badge, StatusBadge } from '../components/Badge.tsx';
import { EmptyState } from '../components/EmptyState.tsx';
import { Icon } from '../components/Icon.tsx';
import { agentStatusLabel, clientStatus, statusTone } from '../model.ts';
import type { PageProps } from './pageInfo.ts';

type Props = PageProps & {
  openMachine: (machine: ConsoleMachine) => void;
  openToken: (machine: ConsoleMachine) => void;
};

// An agent as the runtime reports it. Without a session identity the runtime cannot tell which conversation the agent runs.
function AgentRow({ agent }: { agent: ListedAgent }) {
  const tone = statusTone(agent.status);
  return (
    <div className="agent-row">
      <i className={`agent-dot ${tone}`} aria-hidden="true" />
      <span className="agent-main">
        <strong>{agent.name || agent.kind || 'Agent'}</strong>
        <small>{`${agent.ref} · ${agent.cwd || ''}`}</small>
      </span>
      <span className="agent-meta">
        {!agent.session && <small className="agent-note">未识别 Agent 会话</small>}
        <Badge tone={tone}>{agentStatusLabel(agent.status)}</Badge>
      </span>
    </div>
  );
}

// Toast after connecting or refreshing a machine, by the runtime status it reached; any other status is a failed listing.
const connectMessages: { [state: string]: string } = { connected: '机器已连接', offline: '机器已启用，等待客户端连接' };

// Bridge reaches a machine only through its client, which connects with the machine's token (shown once when generated).
// The card shows that connection, the runtime that the client loaded and the status Bridge gets through it: offline while the client is
// not connected.
function MachineCard({
  machine: m,
  refresh,
  toast,
  confirm,
  openMachine,
  openToken,
}: Omit<Props, 'state'> & { machine: ConsoleMachine }) {
  const client = clientStatus(m.client);
  const hasProblem = Boolean((m.error && m.enabled) || m.client?.state === 'refused' || m.state === 'error');
  const cardTone = hasProblem ? 'problem' : !m.enabled ? 'muted' : 'default';
  async function connect() {
    const result = await request<RuntimeStatus>('/machines/connect', { id: m.id });
    const message = connectMessages[result.state];
    toast(message || '连接未成功，查看错误信息', message ? 'info' : 'error');
    await refresh();
  }
  async function act(path: string, message?: string) {
    await request(path, { id: m.id });
    if (message) toast(message);
    await refresh();
  }
  return (
    <article className={`card machine-card${cardTone === 'default' ? '' : ` card--${cardTone}`}`}>
      <div className="card-head machine-head">
        <span className="card-icon card-icon--generic">
          <Icon name="server" />
        </span>
        <div className="card-title machine-title">
          <div className="card-title-row">
            <strong className="mono">{m.name}</strong>
            <StatusBadge status={m.state} />
          </div>
          {m.runtime && (
            <p>
              <span>{`运行时 ${m.runtime}`}</span>
            </p>
          )}
        </div>
        <div className="card-actions machine-actions">
          <ActionButton
            run={m.enabled ? () => act('/machines/disconnect') : connect}
            onError={(message) => toast(message, 'error')}
          >
            {m.enabled ? '断开' : '连接'}
          </ActionButton>
          <ActionButton run={connect} onError={(message) => toast(message, 'error')}>
            刷新
          </ActionButton>
          <button type="button" className="secondary" onClick={() => openToken(m)}>
            {m.hasToken ? '重新生成 token' : '生成 token'}
          </button>
          {!m.enabled && (
            <button type="button" className="secondary" onClick={() => openMachine(m)}>
              编辑
            </button>
          )}
          {!m.enabled && (
            <button
              type="button"
              className="text-button danger"
              onClick={() =>
                confirm({
                  title: '移除机器？',
                  body: `移除「${m.name}」后，这台机器的客户端 token 会失效。`,
                  confirmLabel: '移除',
                  onConfirm: () => act('/machines/remove'),
                })
              }
            >
              移除
            </button>
          )}
        </div>
      </div>
      <div className="card-detail machine-meta">
        <span className="facts">
          <span>
            <b>{m.agents?.length || 0}</b>个 Agent
          </span>
          {m.client?.state === 'online' && (
            <span>
              <b>{m.client.host}</b>上的客户端
            </span>
          )}
        </span>
        <Badge tone={client.tone}>{client.label}</Badge>
      </div>
      {m.error && m.enabled && <div className="card-error">{m.error}</div>}
      {m.client?.state === 'refused' && <div className="card-error">{m.client.error}</div>}
      {/* The server leaves agents out while the first poll connects: undefined > 0 is false then, but TypeScript wants the two ! here. */}
      {m.agents?.length! > 0 && (
        <div className="agents machine-agents">
          {m.agents!.map((agent) => (
            <AgentRow key={agent.ref} agent={agent} />
          ))}
        </div>
      )}
    </article>
  );
}

export function MachinesPage({ state, refresh, toast, confirm, openMachine, openToken }: Props) {
  return (
    <section className="page page-machines">
      <div className="stack machine-stack">
        {state.machines.length ? (
          state.machines.map((m) => (
            <MachineCard
              key={m.id}
              machine={m}
              refresh={refresh}
              toast={toast}
              confirm={confirm}
              openMachine={openMachine}
              openToken={openToken}
            />
          ))
        ) : (
          <EmptyState icon="server" title="暂无机器" />
        )}
      </div>
    </section>
  );
}
