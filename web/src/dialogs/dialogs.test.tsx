import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, test, vi } from 'vitest';
import type { OwnerLoginFlow, PermissionGrant } from '../../../feishu/contracts.ts';
import type { ConsoleState } from '../../../server/console-state.ts';
import { ClientTokenDialog } from './ClientTokenDialog.tsx';
import { FeishuAuthDialog } from './FeishuAuthDialog.tsx';
import { RegistrationDialog } from './RegistrationDialog.tsx';
import { bodyOf, deferred, reply, sampleState, stubFetch } from '../test/fixtures.ts';

// In these tests, ! after a DOM query marks an element that the test has just rendered.

// Paragraphs in the open dialog other than the error line: forms carry no captions or explanations.
const prose = () =>
  [...document.querySelectorAll('dialog p')]
    .filter((p) => p.getAttribute('role') !== 'alert')
    .map((p) => p.textContent);

test('the client token dialog warns that a new token replaces the old one, then shows the config of the client once; a first token needs no warning and a failure stays in the dialog', async () => {
  const issue = deferred();
  const fetch = stubFetch({ '/api/machines/token': () => issue.promise });
  const onIssued = vi.fn();
  const user = userEvent.setup();
  const view = render(<ClientTokenDialog machine={sampleState().machines[0]} onClose={vi.fn()} onIssued={onIssued} />);
  expect(document.querySelector('.dialog-head')!.textContent).toBe('重新生成客户端 token');
  expect(prose()).toEqual(['旧 token 立即失效，正在用它连接的客户端会断开。']);
  const submit = screen.getByRole<HTMLButtonElement>('button', { name: '重新生成' });
  await user.click(submit);
  expect(submit.disabled).toBe(true);
  expect(bodyOf(fetch, '/api/machines/token')).toEqual({ id: 'm-1' });

  const config = '{\n  "url": "ws://bridge-host:8080/api/client",\n  "token": "secret"\n}\n';
  issue.resolve(reply({ config }));
  const field = await screen.findByLabelText<HTMLTextAreaElement>('客户端配置');
  expect(field.value).toBe(config);
  expect(field.readOnly).toBe(true);
  expect(field.rows).toBe(5);
  expect(document.querySelector('.dialog-head')!.textContent).toBe('machine-b 的客户端配置');
  expect(prose()).toEqual(['只显示这一次。保存为那台机器上的 ~/.config/herdr-bridge/client.json，权限 600。']);
  expect(onIssued).toHaveBeenCalledTimes(1);
  view.unmount();

  stubFetch({ '/api/machines/token': reply({ error: '机器连接不存在' }, 400) });
  render(<ClientTokenDialog machine={sampleState().machines[2]} onClose={vi.fn()} onIssued={onIssued} />);
  expect(document.querySelector('.dialog-head')!.textContent).toBe('生成客户端 token');
  expect(prose()).toEqual([]);
  await user.click(screen.getByRole('button', { name: '生成' }));
  expect(await screen.findByText('机器连接不存在')).toBeTruthy();
  expect(screen.queryByLabelText('客户端配置')).toBeNull();
  expect(onIssued).toHaveBeenCalledTimes(1);
});

// as: the registrations below hold only what the dialog reads.
type Registration = NonNullable<ConsoleState['registration']>;
const registrationProps = () => ({
  apps: sampleState().apps,
  previousId: 'r0',
  onRetry: vi.fn(),
  onDone: vi.fn(),
  onConfigure: vi.fn(),
  onManual: vi.fn(),
  onClose: vi.fn(),
});

test('registration dialog shows 完成 once the flow completes', async () => {
  const props = registrationProps();
  const user = userEvent.setup();
  render(
    <RegistrationDialog registration={{ id: 'r1', status: 'completed', appId: 'app-1' } as Registration} {...props} />,
  );
  expect(screen.getByRole('heading', { name: '飞书已连接' })).toBeTruthy();
  expect(screen.getByText('工作助手')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '手动接入' })).toBeNull();
  await user.click(screen.getByRole('button', { name: '完成' }));
  expect(props.onDone).toHaveBeenCalled();
});

test('registration dialog links to Feishu and switches to the QR code for phones', async () => {
  const props = registrationProps();
  const user = userEvent.setup();
  const registration = {
    id: 'r1',
    status: 'pending',
    url: 'https://open.feishu.cn/page/x',
    qr: 'data:image/png;base64,qr',
  } as Registration;
  render(<RegistrationDialog registration={registration} {...props} />);
  expect(prose()).toEqual(['等待飞书确认']);
  const link = screen.getByRole('link', { name: '前往飞书 ↗' });
  expect(link.getAttribute('href')).toBe(registration.url);
  expect(link.getAttribute('target')).toBe('_blank');
  expect(link.getAttribute('rel')).toBe('noopener noreferrer');
  expect(screen.queryByAltText('飞书扫码')).toBeNull();

  await user.click(screen.getByRole('button', { name: '手机扫码' }));
  expect(screen.getByAltText('飞书扫码').getAttribute('src')).toBe(registration.qr);
  await user.click(screen.getByRole('button', { name: '收起二维码' }));
  expect(screen.queryByAltText('飞书扫码')).toBeNull();

  await user.click(screen.getByRole('button', { name: '手动接入' }));
  expect(props.onManual).toHaveBeenCalled();
});

test('FeishuAuthDialog renders pending QR/link/countdown/cancel, granted, submitted, completed, and retryable errors', async () => {
  const user = userEvent.setup();
  const app = {
    ...sampleState().apps[0],
    ownerLogin: {
      name: '林雾',
      authorizedAt: Date.UTC(2026, 9, 12, 2, 15, 0),
      expiresAt: Date.UTC(2026, 9, 12, 4, 15, 0),
      valid: true,
      missing: [],
    },
  };
  const onCancel = vi.fn().mockResolvedValue(undefined);
  const onRetry = vi.fn().mockResolvedValue(undefined);
  const onClose = vi.fn();

  const pendingGrant: PermissionGrant = {
    id: 'g-1',
    appId: app.id,
    key: 'bot',
    status: 'pending',
    url: 'https://accounts.feishu.cn/grant',
    qr: 'data:image/png;base64,qrdata',
    expiresAt: Date.now() + 125_000,
    message: '请扫码或打开链接，确认权限申请。',
  };
  const view = render(
    <FeishuAuthDialog
      kind="permission"
      app={app}
      flow={pendingGrant}
      groupKey="bot"
      onCancel={onCancel}
      onRetry={onRetry}
      onClose={onClose}
    />,
  );
  expect(screen.getByAltText('飞书扫码').getAttribute('src')).toBe(pendingGrant.qr);
  expect(screen.getByRole('link', { name: /在飞书打开/ }).getAttribute('href')).toBe(pendingGrant.url);
  expect(screen.getByText(/剩余/)).toBeTruthy();
  await user.click(screen.getByRole('button', { name: '取消' }));
  expect(onCancel).toHaveBeenCalledWith('g-1');
  expect(onClose).toHaveBeenCalled();

  view.rerender(
    <FeishuAuthDialog
      kind="permission"
      app={app}
      flow={{ ...pendingGrant, status: 'granted', url: undefined, qr: undefined, message: '权限已开通。' }}
      groupKey="bot"
      onCancel={onCancel}
      onRetry={onRetry}
      onClose={onClose}
    />,
  );
  expect(screen.getByText('权限已开通')).toBeTruthy();

  view.rerender(
    <FeishuAuthDialog
      kind="permission"
      app={app}
      flow={{ ...pendingGrant, status: 'submitted', url: undefined, qr: undefined, message: '已提交。' }}
      groupKey="bot"
      onCancel={onCancel}
      onRetry={onRetry}
      onClose={onClose}
    />,
  );
  expect(screen.getByText('已提交申请，等管理员审批')).toBeTruthy();

  for (const status of ['denied', 'expired', 'error'] as const) {
    view.rerender(
      <FeishuAuthDialog
        kind="permission"
        app={app}
        flow={{ ...pendingGrant, status, url: undefined, qr: undefined, message: `失败：${status}` }}
        groupKey="bot"
        onCancel={onCancel}
        onRetry={onRetry}
        onClose={onClose}
      />,
    );
    expect(screen.getByText(`失败：${status}`)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: '重新申请' }));
  }
  expect(onRetry).toHaveBeenCalledTimes(3);

  const completedLogin: OwnerLoginFlow = {
    id: 'l-1',
    appId: app.id,
    status: 'completed',
    message: '已授权登录。',
  };
  view.rerender(
    <FeishuAuthDialog
      kind="owner-login"
      app={app}
      flow={completedLogin}
      onCancel={onCancel}
      onRetry={onRetry}
      onClose={onClose}
    />,
  );
  expect(screen.getByText('已登录为 林雾')).toBeTruthy();
});
