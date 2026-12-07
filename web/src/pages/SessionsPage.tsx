import { useState } from 'react';
import type { ConsoleTopic } from '../../../console-state.ts';
import { Badge } from '../components/Badge.tsx';
import { formatDateTime, topicStatus } from '../model.ts';
import type { BridgeState } from '../useBridge.ts';

type Scope = 'open' | 'all';

type Props = {
  state: BridgeState;
  bindingId: string;
  onBindingChange: (bindingId: string) => void;
  openSession: (topic: ConsoleTopic) => void;
};

export function SessionsPage({ state, bindingId, onBindingChange, openSession }: Props) {
  const [scope, setScope] = useState<Scope>('open');

  const filtered = state.topics
    .filter((t) => (scope === 'open' ? t.state !== 'closed' : true))
    .filter((t) => (bindingId ? t.bindingId === bindingId : true))
    .sort((a, b) => b.createdAt - a.createdAt);

  return (
    <section className="page">
      <div className="sessions-toolbar">
        <div className="segmented" role="group" aria-label="会话范围">
          <button
            type="button"
            className={scope === 'open' ? 'segmented-button active' : 'segmented-button'}
            aria-pressed={scope === 'open'}
            onClick={() => setScope('open')}
          >
            未结束
          </button>
          <button
            type="button"
            className={scope === 'all' ? 'segmented-button active' : 'segmented-button'}
            aria-pressed={scope === 'all'}
            onClick={() => setScope('all')}
          >
            全部
          </button>
        </div>
        <select
          className="sessions-source-filter"
          aria-label="来源"
          value={bindingId}
          onChange={(e) => onBindingChange(e.target.value)}
        >
          <option value="">全部来源</option>
          {state.bindings.map((b) => (
            <option key={b.id} value={b.id}>
              {b.name}
            </option>
          ))}
        </select>
      </div>
      <div className="table-wrap">
        <table className="sessions-table">
          <thead>
            <tr>
              <th>状态</th>
              <th>会话</th>
              <th>来源</th>
              <th>项目 · Agent 配置</th>
              <th>机器</th>
              <th>开始时间</th>
            </tr>
          </thead>
          <tbody>
            {filtered.length ? (
              filtered.map((t) => {
                const status = topicStatus(t.state);
                const binding = state.bindings.find((b) => b.id === t.bindingId);
                const project = state.projects.find((p) => p.id === t.projectId);
                const config = state.agentConfigs.find((c) => c.id === t.agentConfigId);
                const machine = state.machines.find((m) => m.id === t.machineId);
                const setup = [project?.name, config?.name].filter(Boolean).join(' · ');
                return (
                  <tr
                    key={t.id}
                    className={t.state === 'closed' ? 'session-row session-row--closed' : 'session-row'}
                    onClick={() => openSession(t)}
                  >
                    <td className="nowrap" data-label="状态">
                      <Badge tone={status.tone}>{status.label}</Badge>
                    </td>
                    <td data-label="会话">
                      <button
                        type="button"
                        className="session-title-button"
                        onClick={(e) => {
                          e.stopPropagation();
                          openSession(t);
                        }}
                      >
                        {t.title}
                      </button>
                      {t.state === 'failed' && t.error && <p className="session-error">{t.error}</p>}
                    </td>
                    <td className="session-source" data-label="来源" title={binding?.name || t.chatId}>
                      <span>{binding?.name || t.chatId}</span>
                    </td>
                    <td data-label="项目 · Agent 配置">
                      <span className={setup ? undefined : 'muted-cell'}>
                        {setup || (t.adopted ? '接管会话' : '—')}
                      </span>
                    </td>
                    <td className="nowrap" data-label="机器">
                      <span className={machine ? 'mono' : 'muted-cell'}>{machine?.name || '—'}</span>
                    </td>
                    <td className="nowrap" data-label="开始时间">
                      <time className="session-time" dateTime={new Date(t.createdAt).toISOString()}>
                        {formatDateTime(t.createdAt)}
                      </time>
                    </td>
                  </tr>
                );
              })
            ) : (
              <tr>
                <td colSpan={6} className="table-empty">
                  {scope === 'open' ? '没有未结束的会话' : '暂无会话'}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}
