import type { View } from '../store/core.ts';
import type { App, Binding } from './contracts.ts';
import { membersOpenTopics } from '../topics/access.ts';
import type { Project, AgentConfig } from '../capabilities/contracts.ts';
export function feishuState() {
  return { apps: [] as App[], bindings: [] as Binding[] };
}
export type Store = View<
  ReturnType<typeof feishuState>,
  { projects: readonly Readonly<Project>[]; agentConfigs: readonly Readonly<AgentConfig>[] }
>;

// Refuses change to agent configuration id while a binding or the unboundGroups default of an app fixes it. Closing it to members is
// refused only where members open topics (see membersOpenTopics), since only there must the configuration be open to them (see
// fixedAgentConfig in platform.ts).
export function checkConfig(data: Store['data'], id: string, change: 'members' | 'apiOnly' | 'delete') {
  const members = change === 'members';
  const reason = members ? '取消对群成员开放' : change === 'apiOnly' ? '改成「只给接口运行用」' : '删除';
  const bindings = data.bindings.filter((b) => b.agentConfigId === id && (!members || membersOpenTopics(b)));
  if (bindings.length) throw Error(`${bindings.map((b) => b.name).join('、')} 固定用这个配置，不能${reason}`);
  const apps = data.apps.filter(
    (a) =>
      a.unboundGroups?.agentConfigId === id &&
      (!members || membersOpenTopics({ chatType: 'group', access: a.unboundGroups.access })),
  );
  if (apps.length)
    throw Error(`${apps.map((a) => a.name).join('、')} 的「未绑定的群」设置固定用这个配置，不能${reason}`);
}
export function checkBindingProject(bindings: Binding[], id: string) {
  if (bindings.some((b) => b.defaultProjectId === id)) throw Error('请先修改使用该项目的会话绑定');
}
export function checkAppProject(apps: App[], id: string) {
  if (apps.some((a) => a.unboundGroups?.projectId === id)) throw Error('请先修改使用该项目的应用的「未绑定的群」设置');
}

export function replaceBindingProject(bindings: Binding[], from: string, to: string) {
  for (const b of bindings) if (b.defaultProjectId === from) b.defaultProjectId = to;
}
