import { useEffect, useState } from 'react';
import type { ConsoleMachine, RuntimeStatus } from '../../../server/console-state.ts';
import type { ProcessInfo } from '../../../machines/agent-runtime.ts';
import type { Machine } from '../../../machines/contracts.ts';
import { request } from '../api.ts';
import { ActionButton } from '../components/ActionButton.tsx';
import { Badge, StatusBadge } from '../components/Badge.tsx';
import { EmptyState } from '../components/EmptyState.tsx';
import { Icon } from '../components/Icon.tsx';
import { InlineText, PropRow, PropSection } from '../components/InlineFields.tsx';
import { CreateFooter, DetailHeader, MasterDetail, MasterItem } from '../components/MasterDetail.tsx';
import type { SavedMachine } from '../dialogs/ClientTokenDialog.tsx';
import { agentStatusLabel, clientStatus, statusTone } from '../model.ts';
import { nextAfterDelete } from './pageInfo.ts';
import type { MasterDetailPageProps } from './pageInfo.ts';

type Props = MasterDetailPageProps & {
  openToken: (machine: SavedMachine & Partial<Pick<ConsoleMachine, 'hasToken'>>) => void;
};

// An agent as the runtime reports it. Without a session identity the runtime cannot tell which conversation the agent runs.
function AgentRow({ agent }: { agent: ProcessInfo }) {
  const tone = statusTone(agent.status);
  return (
    <div className="agent-row">
      <span className="agent-main">
        <strong title={agent.title || agent.kind || 'Agent'}>{agent.title || agent.kind || 'Agent'}</strong>
        <small>{`${agent.displayRef} · ${agent.cwd || ''}`}</small>
      </span>
      <span className="agent-meta">
        {!agent.resume && <small className="agent-note">未识别 Agent 会话</small>}
        <Badge tone={tone}>{agentStatusLabel(agent.status)}</Badge>
      </span>
    </div>
  );
}

// Toast after connecting or refreshing a machine, by the runtime status it reached; any other status is a failed listing.
const connectMessages: { [state: string]: string } = {
  connecting: '机器已连接，正在恢复运行时',
  connected: '机器已连接',
  offline: '机器已启用，等待客户端连接',
};

function MachineDetail({
  machine: m,
  state,
  refresh,
  toast,
  confirm,
  onDeleted,
  onDirtyChange,
  openToken,
}: Props & { machine: ConsoleMachine }) {
  const client = clientStatus(m.client);
  const showError = (msg: string) => toast(msg, 'error');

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

  async function saveName(next: string) {
    await request('/machines/save', { id: m.id, name: next.trim(), enabled: m.enabled });
    await refresh();
  }

  return (
    <>
      <DetailHeader
        icon={<Icon name="server" />}
        title={<span className="mono">{m.name}</span>}
        subtitle={m.runtime ? <span className="mono">{`运行时 ${m.runtime}`}</span> : undefined}
        badge={<StatusBadge status={m.state} />}
        actions={
          <>
            <ActionButton run={m.enabled ? () => act('/machines/disconnect') : connect} onError={showError}>
              {m.enabled ? '断开' : '连接'}
            </ActionButton>
            {m.enabled && (
              <ActionButton run={connect} onError={showError}>
                刷新
              </ActionButton>
            )}
            <button type="button" className="secondary" onClick={() => openToken(m)}>
              {m.hasToken ? '重新生成 token' : '生成 token'}
            </button>
            {!m.enabled && (
              <button
                type="button"
                className="icon danger"
                aria-label="移除"
                title="移除机器"
                onClick={() =>
                  confirm({
                    title: '移除机器？',
                    body: `移除「${m.name}」后，这台机器的客户端 token 会失效。`,
                    confirmLabel: '移除',
                    onConfirm: async () => {
                      const nextId = nextAfterDelete(
                        state.machines.map((x) => x.id),
                        m.id,
                      );
                      await act('/machines/remove');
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
        {Object.entries(m.unavailable ?? {}).map(([kind, reason]) => (
          <div className="card-error" key={kind}>
            {kind} 缺少运行时能力 · {reason}
          </div>
        ))}
        {m.error && m.enabled && <div className="card-error">{m.error}</div>}
        {m.client?.state === 'refused' && <div className="card-error">{m.client.error}</div>}

        <PropSection title="基本配置">
          <PropRow label="机器名称" hint={m.enabled ? '断开连接后可修改名称。' : undefined}>
            {m.enabled ? (
              <span className="mono">{m.name}</span>
            ) : (
              <InlineText
                fieldKey={`machine:${m.id}:name`}
                ariaLabel="机器名称"
                value={m.name}
                placeholder="例如：machine-b"
                mono
                onSave={saveName}
                onDirtyChange={onDirtyChange}
              />
            )}
          </PropRow>
          <PropRow label="客户端">
            <span className="inline-control">
              <Badge tone={client.tone}>{client.label}</Badge>
              {m.client?.state === 'online' && <span className="mono">{m.client.host}</span>}
            </span>
          </PropRow>
          <PropRow label="运行时">{m.runtime || <span className="muted-cell">—</span>}</PropRow>
        </PropSection>

        <PropSection title={`运行中的 Agent${m.agents?.length ? ` (${m.agents.length})` : ''}`}>
          {m.agents?.length ? (
            <div className="agents machine-agents">
              {m.agents.map((agent) => (
                <AgentRow key={agent.displayRef} agent={agent} />
              ))}
            </div>
          ) : (
            <p className="muted-cell">暂无运行中的 Agent</p>
          )}
        </PropSection>
      </div>
    </>
  );
}

function MachineCreate({ onCancelCreate, onCreated, onDirtyChange, openToken }: Props) {
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    onDirtyChange('create:machine', Boolean(name));
    return () => onDirtyChange('create:machine', false);
  }, [name, onDirtyChange]);

  async function create() {
    const trimmed = name.trim();
    if (!trimmed) return;
    setBusy(true);
    setError('');
    try {
      const { id } = await request<Pick<Machine, 'id'>>('/machines/save', { name: trimmed, enabled: true });
      await onCreated(id);
      openToken({ id, name: trimmed });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <DetailHeader title="添加机器" />
      <div className="md-detail-body">
        <PropSection title="基本配置">
          <PropRow label="机器名称">
            <input
              aria-label="机器名称"
              className="mono"
              placeholder="例如：machine-b"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </PropRow>
        </PropSection>
      </div>
      <CreateFooter
        canCreate={Boolean(name.trim())}
        busy={busy}
        error={error}
        createLabel="下一步"
        onCancel={onCancelCreate}
        onCreate={create}
      />
    </>
  );
}

export function MachinesPage(props: Props) {
  const { state, selectedId, onSelect, creating, onStartCreate } = props;
  const active = state.machines.find((m) => m.id === selectedId) ?? state.machines[0];

  const list = state.machines.length
    ? state.machines.map((m) => {
        const client = clientStatus(m.client);
        const hasProblem = Boolean((m.error && m.enabled) || m.client?.state === 'refused' || m.state === 'error');
        const meta = m.client?.state === 'online' ? `${client.label} · ${m.client.host}` : client.label;
        return (
          <MasterItem
            key={m.id}
            active={!creating && active?.id === m.id}
            muted={!m.enabled}
            problem={hasProblem}
            icon={<Icon name="server" />}
            title={<span className="mono">{m.name}</span>}
            badge={<StatusBadge status={m.state} />}
            meta={meta}
            aside={`${m.agents?.length || 0} 个 Agent`}
            onClick={() => onSelect(m.id)}
          />
        );
      })
    : null;

  const detail = creating ? (
    <MachineCreate {...props} />
  ) : active ? (
    <MachineDetail key={active.id} {...props} machine={active} />
  ) : (
    <div className="md-detail-empty">
      <EmptyState icon="server" title="用列表标题右边的 + 添加机器连接。" />
    </div>
  );

  return (
    <MasterDetail
      title="机器连接"
      createLabel="添加机器"
      onCreate={onStartCreate}
      list={list}
      listEmpty={state.machines.length ? undefined : <p className="md-items-empty">暂无机器</p>}
      detail={detail}
    />
  );
}
