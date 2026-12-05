import type { ConsoleProject } from '../../../console-state.ts';
import type { AgentConfig, Binding } from '../../../state.ts';
import { request } from '../api.ts';
import { FormDialog, useFields } from './FormDialog.tsx';

// Change the defaults of a binding: the project (a group's; a direct chat gets the one that fits each task) and, in a group, an optional
// fixed agent configuration, whether the bot answers only when mentioned, and who may write to it (only the owner, or everyone in the
// group). Without a fixed configuration, each topic gets one when it starts, and when a group is open to members their topics only use
// configurations marked openToMembers. The name is the chat's in Feishu and follows it, so it is only shown. Topics that are already open
// keep the project and configuration they started with.
export function BindingDialog({
  binding,
  projects,
  agentConfigs,
  onClose,
  onSaved,
}: {
  binding: Binding;
  projects: ConsoleProject[];
  agentConfigs: AgentConfig[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const group = binding.chatType === 'group';
  const memberConfigs = agentConfigs.filter((c) => c.openToMembers);
  const { values, field, checkbox } = useFields({
    defaultProjectId: binding.defaultProjectId || projects[0]?.id || '',
    agentConfigId: binding.agentConfigId || '',
    requireMention: binding.requireMention,
    access: binding.access ?? 'owner',
  });
  // When everyone in the group may write to the bot, only offer configurations open to members so the owner cannot pick one the server
  // will refuse. Keep the currently selected configuration visible if it is not open to members, so nothing is hidden and saving lets the
  // server explain.
  const selectableConfigs =
    values.access === 'members'
      ? agentConfigs.filter((c) => c.openToMembers || c.id === values.agentConfigId)
      : agentConfigs;

  async function save() {
    const { defaultProjectId, agentConfigId, requireMention, access } = values;
    await request('/bindings/save', {
      id: binding.id,
      ...(group && { defaultProjectId, agentConfigId: agentConfigId || null, requireMention, access }),
    });
    onSaved();
  }

  return (
    <FormDialog title="编辑会话绑定" submitLabel="保存" onSubmit={save} onClose={onClose}>
      <label>
        名称
        <input readOnly value={binding.name} />
      </label>
      {group ? (
        <label>
          默认项目
          <select required {...field('defaultProjectId')}>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
      ) : (
        <label>
          默认项目
          <input readOnly value="按任务自动选择" />
        </label>
      )}
      {group && (
        <>
          <label>
            Agent 配置
            <select {...field('agentConfigId')}>
              <option value="">按任务自动选</option>
              {selectableConfigs.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
          <p className="field-hint">选定后，这个群的话题和定时任务都用这个配置，不再按任务挑选。</p>
        </>
      )}
      {group && (
        <label className="checkbox">
          <input type="checkbox" {...checkbox('requireMention')} />
          <span>需要 @ 机器人</span>
        </label>
      )}
      {group && (
        <label>
          谁可以 @ 机器人
          <select {...field('access')}>
            <option value="owner">只有我</option>
            <option value="members">群里所有人</option>
          </select>
        </label>
      )}
      {group && values.access === 'members' && (
        <>
          <p className="dialog-note">群成员的消息会交给 Agent 处理，Agent 可能会修改代码。</p>
          <p className="dialog-note">
            {memberConfigs.length
              ? `成员开的话题只会用这些 Agent 配置：${memberConfigs.map((c) => c.name).join('、')}。`
              : '还没有对成员开放的 Agent 配置，成员开的话题不会启动。在「Agent 配置」里打开「成员开的话题可以用」。'}
          </p>
        </>
      )}
    </FormDialog>
  );
}
