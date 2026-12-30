import type { ToastTone } from '../components/Toast.tsx';
import type { ConfirmRequest } from '../dialogs/ConfirmDialog.tsx';
import type { BridgeState } from '../useBridge.ts';

// Navigation, breadcrumb and heading copy for each console page.
export const pageInfo = {
  platforms: { icon: 'chat', title: '平台连接' },
  machines: { icon: 'server', title: '机器连接' },
  bindings: { icon: 'route', title: '会话绑定' },
  projects: { icon: 'folder', title: '项目' },
  agentConfigs: { icon: 'terminal', title: 'Agent 配置' },
  skills: { icon: 'skill', title: 'Skills' },
  knowledge: { icon: 'book', title: '知识库' },
  settings: { icon: 'settings', title: '设置' },
  sessions: { icon: 'thread', title: '会话' },
  schedules: { icon: 'clock', title: '自动化任务' },
  runs: { icon: 'play', title: '接口运行' },
  logs: { icon: 'log', title: '连接日志' },
};

export type Page = keyof typeof pageInfo;

// The sidebar's groups in order, whose label is also the first part of a page's breadcrumb.
export const pageGroups: { label: string; pages: Page[] }[] = [
  { label: '连接管理', pages: ['platforms', 'machines', 'bindings'] },
  { label: '工作配置', pages: ['projects', 'agentConfigs', 'skills', 'knowledge', 'settings'] },
  { label: '运行情况', pages: ['sessions', 'schedules', 'runs', 'logs'] },
];
export const groupOf = (page: Page) => pageGroups.find((g) => g.pages.includes(page))!.label;

// What App passes to every page but the logs: state, refresh(), toast() and confirm().
export type PageProps = {
  state: BridgeState;
  refresh: () => Promise<void>;
  toast: (text: string, tone?: ToastTone) => void;
  confirm: (request: ConfirmRequest) => void;
};

// Extra props for master-detail pages: selected item, inline creation state, and unsaved-field tracking.
export type MasterDetailPageProps = PageProps & {
  selectedId: string;
  onSelect: (id: string) => void;
  creating: boolean;
  onStartCreate: () => void;
  onCancelCreate: () => void;
  onCreated: (id: string) => Promise<void>;
  onDeleted: (nextId: string) => void;
  onDirtyChange: (key: string, dirty: boolean) => void;
};

// Picks the next item to select after removing deletedId: the following item, or the previous one, or empty.
export function nextAfterDelete(ids: string[], deletedId: string) {
  const index = ids.indexOf(deletedId);
  if (index < 0) return ids[0] ?? '';
  return ids[index + 1] ?? ids[index - 1] ?? '';
}
