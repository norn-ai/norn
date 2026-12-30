import { useEffect, useState } from 'react';
import type { OwnerLoginFlow, PermissionGrant, PermissionKey } from '../../../feishu/contracts.ts';
import { formatDuration } from '../model.ts';
import type { ConsoleApp } from '../model.ts';
import { FeishuDialogShell } from './FeishuDialogShell.tsx';

const permissionGroupLabels: Record<PermissionKey, string> = {
  bot: '收发消息',
  owner: '以你的身份发送',
};

type FeishuAuthDialogProps = {
  kind: 'permission' | 'owner-login';
  app: ConsoleApp;
  flow: PermissionGrant | OwnerLoginFlow | null;
  groupKey?: PermissionKey;
  onCancel: (flowId: string) => Promise<void>;
  onRetry: () => Promise<void>;
  onClose: () => void;
};

// Confirmation dialog for permission grants and owner logins. Closing the dialog does not cancel the flow on the server;
// only clicking "取消" stops waiting.
export function FeishuAuthDialog({ kind, app, flow, groupKey, onCancel, onRetry, onClose }: FeishuAuthDialogProps) {
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);

  const isPendingWithExpiry = flow?.status === 'pending' && Boolean(flow.expiresAt) && Boolean(flow.url);
  useEffect(() => {
    if (!isPendingWithExpiry) return undefined;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [isPendingWithExpiry, flow?.expiresAt]);

  async function handleCancel() {
    if (!flow || busy) return;
    setBusy(true);
    try {
      await onCancel(flow.id);
      onClose();
    } finally {
      setBusy(false);
    }
  }

  async function handleRetry() {
    if (busy) return;
    setBusy(true);
    try {
      await onRetry();
    } finally {
      setBusy(false);
    }
  }

  const effectiveKey = kind === 'permission' ? ((flow as PermissionGrant | null)?.key ?? groupKey ?? 'bot') : undefined;
  const title = kind === 'permission' ? '申请权限' : '授权登录';
  const subtitle =
    kind === 'permission' && effectiveKey ? `${app.name} · ${permissionGroupLabels[effectiveKey]}` : app.name;

  const status = flow?.status ?? 'starting';
  const active = status === 'starting' || status === 'pending';
  const qr = status === 'pending' && flow?.qr ? flow.qr : null;
  const link = status === 'pending' && flow?.url ? flow.url : null;
  const remaining =
    isPendingWithExpiry && flow?.expiresAt ? `剩余 ${formatDuration(Math.max(0, flow.expiresAt - now))}` : undefined;

  let result: 'success' | 'problem' | null = null;
  let message = flow?.message || (kind === 'permission' ? '正在生成权限申请链接…' : '正在生成登录链接…');
  let hint = remaining;

  if (kind === 'permission') {
    if (status === 'granted') {
      result = 'success';
      message = '权限已开通';
    } else if (status === 'submitted') {
      result = 'problem';
      message = '已提交申请，等管理员审批';
    } else if (status === 'denied' || status === 'expired' || status === 'error' || status === 'cancelled') {
      result = 'problem';
      message = flow?.message || '申请未完成';
    }
  } else {
    if (status === 'completed') {
      const login = app.ownerLogin;
      result = login && !login.valid ? 'problem' : 'success';
      message = login?.name ? `已登录为 ${login.name}` : flow?.message || '已登录';
      if (login && !login.valid && login.reason) hint = login.reason;
    } else if (status === 'denied' || status === 'expired' || status === 'error' || status === 'cancelled') {
      result = 'problem';
      message = flow?.message || '登录未完成';
    }
  }

  const spinner = active && !qr;
  const canRetry = status === 'denied' || status === 'expired' || status === 'error' || status === 'cancelled';
  const done = status === 'granted' || status === 'submitted' || status === 'completed';

  const primary = link ? (
    <a className="primary connect-primary" href={link} target="_blank" rel="noopener noreferrer">
      在飞书打开 ↗
    </a>
  ) : done ? (
    <button type="button" className="primary connect-primary" onClick={onClose}>
      完成
    </button>
  ) : canRetry ? (
    <button type="button" className="primary connect-primary" disabled={busy} onClick={() => void handleRetry()}>
      {kind === 'permission' ? '重新申请' : '重新登录'}
    </button>
  ) : null;

  const footer =
    active && flow ? (
      <button type="button" className="text-button" disabled={busy} onClick={() => void handleCancel()}>
        取消
      </button>
    ) : null;

  return (
    <FeishuDialogShell
      title={title}
      subtitle={subtitle}
      spinner={spinner}
      result={result}
      qr={qr}
      message={message}
      hint={hint}
      primary={primary}
      footer={footer}
      onClose={onClose}
    />
  );
}
