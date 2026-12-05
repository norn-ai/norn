import type { ConsoleProject } from '../../../console-state.ts';
import type { AgentConfig, Binding } from '../../../state.ts';
import { request } from '../api.ts';
import { FormDialog, useFields } from './FormDialog.tsx';

// Change the defaults of a binding: the project (a group's; a direct chat gets the one that fits each task) and, in a group, whether the
// bot answers only when mentioned and who may write to it: only the owner, or everyone in the group. A binding has no agent configuration:
// each topic gets one when it starts, and when a group is open to members their topics only use configurations marked openToMembers. The
// name is the chat's in Feishu and follows it, so it is only shown. Topics that are already open keep the project they started with.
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
    requireMention: binding.requireMention,
    access: binding.access ?? 'owner',
  });

  async function save() {
    const { defaultProjectId, requireMention, access } = values;
    await request('/bindings/save', {
      id: binding.id,
      ...(group && { defaultProjectId, requireMention, access }),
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
