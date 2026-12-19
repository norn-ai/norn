import type { Binding } from '../../../feishu/contracts.ts';
import { request } from '../api.ts';
import { AppAvatar } from '../components/AppAvatar.tsx';
import { Badge } from '../components/Badge.tsx';
import { EmptyState } from '../components/EmptyState.tsx';
import { Icon } from '../components/Icon.tsx';
import { InlineSelect, InlineSwitch, PropRow, PropSection } from '../components/InlineFields.tsx';
import { DetailHeader, MasterDetail, MasterItem } from '../components/MasterDetail.tsx';
import { bindingStatus, chatTypeLabel } from '../model.ts';
import { nextAfterDelete } from './pageInfo.ts';
import type { MasterDetailPageProps } from './pageInfo.ts';

type Props = MasterDetailPageProps & {
  openSessions: (bindingId: string) => void;
};

type SavePatch = {
  defaultProjectId?: string;
  agentConfigId?: string | null;
  requireMention?: boolean;
  access?: 'owner' | 'members';
};

// The chat a binding is for, with per-field inline routing controls for groups and an inline resident agent setting for
// direct chats. A direct chat has no fixed default project: without a resident agent each topic picks one per task.
function BindingDetail({
  binding: b,
  state,
  refresh,
  toast,
  confirm,
  onDeleted,
  openSessions,
}: Props & { binding: Binding }) {
  const app = state.apps.find((a) => a.id === b.appId);
  const status = bindingStatus(b, state);
  const group = b.chatType === 'group';
  const access = b.access ?? 'owner';
  const topics = state.topics.filter((t) => t.bindingId === b.id);
  const runningCount = topics.filter((t) => t.state === 'ready').length;
  const topicConfigs = state.agentConfigs.filter((c) => !c.apiOnly);
  const memberConfigs = topicConfigs.filter((c) => c.openToMembers);
  const selectableConfigs =
    access === 'members'
      ? topicConfigs.filter((c) => c.openToMembers || c.id === b.agentConfigId)
      : state.agentConfigs.filter((c) => !c.apiOnly || c.id === b.agentConfigId);

  const showError = (msg: string) => toast(msg, 'error');

  async function saveField(patch: SavePatch) {
    await request('/bindings/save', {
      id: b.id,
      defaultProjectId: patch.defaultProjectId ?? (b.defaultProjectId || state.projects[0]?.id || ''),
      agentConfigId: patch.agentConfigId !== undefined ? patch.agentConfigId : b.agentConfigId || null,
      requireMention: patch.requireMention ?? b.requireMention,
      access: patch.access ?? access,
    });
    await refresh();
  }

  async function saveResident(resident: Binding['resident'] | null) {
    await request('/bindings/save', { id: b.id, resident });
    await refresh();
  }

  async function saveResidentConfig(agentConfigId: string) {
    if (!agentConfigId) {
      await saveResident(null);
      return;
    }
    const projectId = b.resident?.projectId || state.projects[0]?.id;
    if (!projectId) throw Error('还没有项目，请先新建项目');
    await saveResident({ projectId, agentConfigId });
  }

  async function remove() {
    const nextId = nextAfterDelete(
      state.bindings.map((x) => x.id),
      b.id,
    );
    await request('/bindings/remove', { id: b.id });
    await refresh();
    onDeleted(nextId);
  }

  return (
    <>
      <DetailHeader
        title={b.name}
        subtitle={<span className="mono">{`${chatTypeLabel(b.chatType)} · ${b.chatId}`}</span>}
        badge={<Badge tone={status.tone}>{status.label}</Badge>}
        actions={
          <>
            {topics.length > 0 && (
              <button type="button" className="secondary" onClick={() => openSessions(b.id)}>
                {`运行中 ${runningCount} · 共 ${topics.length}`}
              </button>
            )}
            <button
              type="button"
              className="icon danger"
              aria-label="解除"
              title="解除绑定"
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
              <Icon name="trash" />
            </button>
          </>
        }
      />

      <div className="md-detail-body binding-detail">
        <PropSection title="来源信息">
          <PropRow label="所属应用">
            <span className="app-name">
              <AppAvatar app={app} />
              <span>{app?.name ?? b.appId}</span>
            </span>
          </PropRow>
          <PropRow label="聊天类型">{chatTypeLabel(b.chatType)}</PropRow>
          <PropRow label="Chat ID">
            <code className="mono">{b.chatId}</code>
          </PropRow>
        </PropSection>

        <PropSection title="路由设置">
          {group ? (
            <>
              <PropRow label="默认项目">
                <InlineSelect
                  ariaLabel="默认项目"
                  value={b.defaultProjectId || state.projects[0]?.id || ''}
                  options={state.projects.map((p) => ({ value: p.id, label: p.name }))}
                  onSave={(next) => saveField({ defaultProjectId: next })}
                  onError={showError}
                />
              </PropRow>
              <PropRow label="Agent 配置" hint="选定后，这个群的话题和定时任务都用这个配置，不再按任务挑选。">
                <InlineSelect
                  ariaLabel="Agent 配置"
                  value={b.agentConfigId || ''}
                  options={[
                    { value: '', label: '按任务自动选' },
                    ...selectableConfigs.map((c) => ({ value: c.id, label: c.name })),
                  ]}
                  onSave={(next) => saveField({ agentConfigId: next || null })}
                  onError={showError}
                />
              </PropRow>
              <PropRow label="需要 @ 机器人">
                <InlineSwitch
                  label="需要 @ 机器人"
                  checked={b.requireMention}
                  onSave={(next) => saveField({ requireMention: next })}
                  onError={showError}
                />
              </PropRow>
              <PropRow label="谁可以 @ 机器人">
                <InlineSelect
                  ariaLabel="谁可以 @ 机器人"
                  value={access}
                  options={[
                    { value: 'owner', label: '只有我' },
                    { value: 'members', label: '群里所有人' },
                  ]}
                  onSave={(next) => saveField({ access: next as 'owner' | 'members' })}
                  onError={showError}
                />
              </PropRow>
              {access === 'members' && (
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
          ) : (
            <>
              <PropRow label="默认项目">
                <span className="muted-cell">{b.resident ? '由常驻 Agent 决定' : '按任务自动选择'}</span>
              </PropRow>
              <PropRow label="触发方式">全部消息</PropRow>
            </>
          )}
        </PropSection>

        {!group && (
          <PropSection title="常驻 Agent">
            <PropRow label="Agent 配置">
              <InlineSelect
                ariaLabel="Agent 配置"
                value={b.resident?.agentConfigId ?? ''}
                options={[
                  { value: '', label: '不开启（每条消息开一个话题）' },
                  ...state.agentConfigs
                    .filter((c) => !c.apiOnly || c.id === b.resident?.agentConfigId)
                    .map((c) => ({ value: c.id, label: c.name })),
                ]}
                onSave={saveResidentConfig}
                onError={showError}
              />
            </PropRow>
            {b.resident && (
              <PropRow label="项目">
                <InlineSelect
                  ariaLabel="项目"
                  value={b.resident.projectId}
                  options={state.projects.map((p) => ({ value: p.id, label: p.name }))}
                  onSave={(next) => saveResident({ projectId: next, agentConfigId: b.resident!.agentConfigId })}
                  onError={showError}
                />
              </PropRow>
            )}
            <div className="prop-notes">
              <p className="dialog-note">
                开启后，你在私聊里直接发的消息都交给这个 Agent。它每天 04:00 换一个新会话，换之前写一段交接。
              </p>
            </div>
          </PropSection>
        )}
      </div>
    </>
  );
}

export function BindingsPage(props: Props) {
  const { state, selectedId, onSelect } = props;
  const active = state.bindings.find((b) => b.id === selectedId) ?? state.bindings[0];

  const list = state.bindings.length
    ? state.bindings.map((b) => {
        const app = state.apps.find((a) => a.id === b.appId);
        const project = state.projects.find((p) => p.id === b.defaultProjectId);
        const status = bindingStatus(b, state);
        const meta = [
          `${chatTypeLabel(b.chatType)} · ${app?.name ?? b.appId}`,
          b.access === 'members' ? '群里所有人可用' : '',
        ]
          .filter(Boolean)
          .join(' · ');
        return (
          <MasterItem
            key={b.id}
            active={active?.id === b.id}
            muted={status.tone === 'neutral'}
            icon={<AppAvatar app={app} />}
            title={b.name}
            badge={<Badge tone={status.tone}>{status.label}</Badge>}
            meta={meta}
            aside={b.chatType === 'p2p' ? (b.resident ? '常驻 Agent' : '自动选择') : project?.name}
            onClick={() => onSelect(b.id)}
          />
        );
      })
    : null;

  const detail = active ? (
    <BindingDetail key={active.id} {...props} binding={active} />
  ) : (
    <div className="md-detail-empty">
      <EmptyState icon="route" title="在飞书群里 @ 机器人或发私聊消息后，绑定会出现在这里。" />
    </div>
  );

  return (
    <MasterDetail
      title="会话绑定"
      list={list}
      listEmpty={state.bindings.length ? undefined : <p className="md-items-empty">暂无会话绑定</p>}
      detail={detail}
    />
  );
}
