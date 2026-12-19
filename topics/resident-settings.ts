import type { Binding } from '../feishu/contracts.ts';
export function checkResidentConfig(bindings: readonly Binding[], id: string, change: 'apiOnly' | 'delete') {
  const residents = bindings.filter((b) => b.resident?.agentConfigId === id);
  const reason = change === 'apiOnly' ? '改成「只给接口运行用」' : '删除';
  if (residents.length) throw Error(`${residents.map((b) => b.name).join('、')}的常驻 Agent 用这个配置，不能${reason}`);
}
export function checkResidentProject(bindings: readonly Binding[], id: string) {
  if (bindings.some((b) => b.resident?.projectId === id)) throw Error('请先修改使用该项目的会话绑定');
}
