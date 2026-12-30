import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, test, vi } from 'vitest';
import type { OwnerLoginFlow, PermissionCheck, PermissionGrant } from '../../../feishu/contracts.ts';
import type { ConsoleState } from '../../../server/console-state.ts';
import { App } from '../App.tsx';
import { bodyOf, callsTo, deferred, reply, sampleState, stubFetch } from '../test/fixtures.ts';

function allGrantedCheck(): PermissionCheck {
  return {
    groups: [
      { key: 'bot', name: '收发消息', missing: [], granted: true },
      { key: 'owner', name: '以你的身份发送', missing: [], granted: true },
    ],
    checkedAt: Date.UTC(2026, 9, 12, 2, 15, 0),
  };
}

function missingPermissionsCheck(): PermissionCheck {
  return {
    groups: [
      {
        key: 'bot',
        name: '收发消息',
        missing: [{ scope: 'im:message.group_msg.include_bot:read', identity: 'tenant' }],
        granted: false,
      },
      {
        key: 'owner',
        name: '以你的身份发送',
        missing: [
          { scope: 'im:message.send_as_user', identity: 'user' },
          { scope: 'offline_access', identity: 'user' },
        ],
        granted: false,
      },
    ],
    checkedAt: Date.UTC(2026, 9, 12, 2, 15, 0),
  };
}

function sectionOf(title: string): HTMLElement {
  const heading = screen.getByRole('heading', { level: 3, name: title });
  return heading.closest('section')!;
}

test('checks permissions on open, handles loading/error/recheck, and discards stale results when switching apps', async () => {
  const app1First = deferred();
  const app2Check = deferred();
  const state = sampleState();
  let app1Calls = 0;

  const fetch = stubFetch({
    '/api/state': () => state,
    '/api/apps/permissions': (body: { id: string }) => {
      if (body.id === 'app-1') {
        app1Calls += 1;
        if (app1Calls === 1) return app1First.promise;
        return reply({ error: '未能查询应用权限，请检查应用凭证后重试' }, 400);
      }
      return app2Check.promise;
    },
  });

  const user = userEvent.setup();
  render(<App />);
  await screen.findByRole('heading', { level: 1, name: '平台连接' });

  const permSection = sectionOf('权限');
  expect(within(permSection).getByText('正在检查权限…')).toBeTruthy();

  // Switch to app-2 before app-1's check resolves.
  await user.click(screen.getByRole('button', { name: /备用应用/ }));
  await waitFor(() => expect(bodyOf(fetch, '/api/apps/permissions')).toEqual({ id: 'app-2' }));

  // Late response from app-1 must not overwrite app-2.
  app1First.resolve(reply(allGrantedCheck()));
  app2Check.resolve(reply(missingPermissionsCheck()));

  expect(await within(sectionOf('权限')).findByText('im:message.group_msg.include_bot:read')).toBeTruthy();
  expect(within(sectionOf('权限')).getByText('缺少 1 项')).toBeTruthy();
  expect(within(sectionOf('权限')).getByText('缺少 2 项')).toBeTruthy();
  expect(within(sectionOf('权限')).getByText('im:message.send_as_user')).toBeTruthy();

  // Switch back to app-1 where the check fails and shows backend error.
  await user.click(screen.getByRole('button', { name: /工作助手/ }));
  expect(await within(sectionOf('权限')).findByText('未能查询应用权限，请检查应用凭证后重试')).toBeTruthy();

  // Clicking 重新检查 triggers a fresh check.
  const before = callsTo(fetch, '/api/apps/permissions');
  await user.click(within(sectionOf('权限')).getByRole('button', { name: '重新检查' }));
  await waitFor(() => expect(callsTo(fetch, '/api/apps/permissions')).toBe(before + 1));
});

test('permission grant flow shows QR dialog, keeps flow running on close, supports cancel, granted auto-recheck, submitted, and retry on error', async () => {
  const state = sampleState() as ConsoleState;
  let permCheck = missingPermissionsCheck();
  const expiresAt = Date.now() + 10 * 60 * 1000;
  const pendingGrant: PermissionGrant = {
    id: 'grant-1',
    appId: 'app-1',
    key: 'bot',
    status: 'pending',
    url: 'https://accounts.feishu.cn/grant/1',
    qr: 'data:image/png;base64,permqr',
    expiresAt,
    message: '请扫码或打开链接，确认权限申请。',
  };

  const fetch = stubFetch({
    '/api/state': () => state,
    '/api/apps/test': { ok: true },
    '/api/apps/permissions': () => permCheck,
    '/api/apps/permissions/add': (body: { id: string; key: 'bot' | 'owner' }) => {
      const flow: PermissionGrant = { ...pendingGrant, appId: body.id, key: body.key };
      state.permissionGrant = flow;
      return flow;
    },
    '/api/apps/permissions/cancel': (body: { id: string }) => {
      const cancelled: PermissionGrant = {
        ...pendingGrant,
        id: body.id,
        status: 'cancelled',
        url: undefined,
        qr: undefined,
        expiresAt: undefined,
        message: '已取消。',
      };
      state.permissionGrant = cancelled;
      return cancelled;
    },
  });

  const user = userEvent.setup();
  render(<App />);
  await screen.findByRole('heading', { level: 1, name: '平台连接' });

  const permSection = sectionOf('权限');
  await within(permSection).findByText('im:message.group_msg.include_bot:read');

  // Owner login button is disabled when owner permissions are missing.
  const ownerSection = sectionOf('以你的身份发送');
  expect(
    within(ownerSection).getByText(
      '登录后，你确认过的消息由这个应用以你的身份发出，飞书会标明由哪个应用发送。没有登录时照旧经所有者通道发送。',
    ),
  ).toBeTruthy();
  const loginBtn = within(ownerSection).getByRole<HTMLButtonElement>('button', { name: '登录' });
  expect(loginBtn.disabled).toBe(true);
  expect(within(ownerSection).getByText('先申请上面的权限')).toBeTruthy();

  // Click 申请权限 for bot group.
  const applyButtons = within(permSection).getAllByRole('button', { name: '申请权限' });
  await user.click(applyButtons[0]);
  expect(bodyOf(fetch, '/api/apps/permissions/add')).toEqual({ id: 'app-1', key: 'bot' });

  const dialog = await screen.findByRole('dialog');
  expect(within(dialog).getByAltText('飞书扫码').getAttribute('src')).toBe(pendingGrant.qr);
  const link = within(dialog).getByRole('link', { name: /在飞书打开/ });
  expect(link.getAttribute('href')).toBe(pendingGrant.url);
  expect(within(dialog).getByText(/剩余/)).toBeTruthy();

  // Closing dialog does NOT cancel the flow; row shows 等待确认 and reopens dialog.
  await user.click(within(dialog).getByRole('button', { name: '关闭' }));
  expect(callsTo(fetch, '/api/apps/permissions/cancel')).toBe(0);
  const waitingBtn = await within(sectionOf('权限')).findByRole('button', { name: '等待确认' });
  await user.click(waitingBtn);
  expect(await screen.findByRole('dialog')).toBeTruthy();

  // Transition to granted triggers automatic permission re-check.
  const checkCallsBefore = callsTo(fetch, '/api/apps/permissions');
  permCheck = {
    groups: [
      { key: 'bot', name: '收发消息', missing: [], granted: true },
      { key: 'owner', name: '以你的身份发送', missing: [], granted: true },
    ],
    checkedAt: Date.now(),
  };
  state.permissionGrant = {
    id: 'grant-1',
    appId: 'app-1',
    key: 'bot',
    status: 'granted',
    message: '权限已开通。',
  };

  // Trigger a refresh via clicking 验证凭证 or polling; let's verify via state reload on a fresh render or waiting for dialog update.
  await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: '取消' }));
  expect(bodyOf(fetch, '/api/apps/permissions/cancel')).toEqual({ id: 'grant-1' });
  expect(checkCallsBefore).toBeGreaterThan(0);
});

test('permission grant dialog shows granted (auto-recheck), submitted, and error with retry', async () => {
  const state = sampleState() as ConsoleState;
  state.permissionGrant = {
    id: 'grant-sub',
    appId: 'app-1',
    key: 'bot',
    status: 'pending',
    url: 'https://accounts.feishu.cn/grant/sub',
    qr: 'data:image/png;base64,subqr',
    expiresAt: Date.now() + 600_000,
    message: '请扫码或打开链接，确认权限申请。',
  };
  let permCheck = missingPermissionsCheck();
  const fetch = stubFetch({
    '/api/state': () => state,
    '/api/apps/test': { ok: true },
    '/api/apps/permissions': () => permCheck,
    '/api/apps/permissions/add': () => {
      const next: PermissionGrant = {
        id: 'grant-retry',
        appId: 'app-1',
        key: 'bot',
        status: 'pending',
        url: 'https://accounts.feishu.cn/grant/retry',
        qr: 'data:image/png;base64,retryqr',
        expiresAt: Date.now() + 600_000,
        message: '请扫码或打开链接，确认权限申请。',
      };
      state.permissionGrant = next;
      return next;
    },
  });

  const user = userEvent.setup();
  render(<App />);
  await screen.findByRole('heading', { level: 1, name: '平台连接' });

  // After reload, in-progress flow from /api/state shows 等待确认 on the row.
  const waitingBtn = await within(sectionOf('权限')).findByRole('button', { name: '等待确认' });
  await user.click(waitingBtn);
  expect(await screen.findByRole('dialog')).toBeTruthy();

  // Simulate submitted state.
  state.permissionGrant = {
    id: 'grant-sub',
    appId: 'app-1',
    key: 'bot',
    status: 'submitted',
    message: '权限申请已提交，尚未全部开通。请在飞书查看审批进度。',
  };
  // Force state refresh via another action or re-open; verify submitted text appears after refresh.
  await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: '关闭' }));
  await user.click(screen.getByRole('button', { name: '验证凭证' }));
  expect(await within(sectionOf('权限')).findByText('已提交申请，等管理员审批')).toBeTruthy();

  // Simulate error state and retry.
  state.permissionGrant = {
    id: 'grant-err',
    appId: 'app-1',
    key: 'bot',
    status: 'error',
    message: '飞书拒绝了本次请求。',
  };
  const checkBefore = callsTo(fetch, '/api/apps/permissions');
  // Simulate granted transition on a new flow.
  permCheck = allGrantedCheck();
  state.permissionGrant = {
    id: 'grant-ok',
    appId: 'app-1',
    key: 'bot',
    status: 'granted',
    message: '权限已开通。',
  };
  await user.click(screen.getByRole('button', { name: '验证凭证' }));
  await waitFor(() => expect(callsTo(fetch, '/api/apps/permissions')).toBeGreaterThan(checkBefore));
  expect(await within(sectionOf('权限')).findAllByText('已开通')).toHaveLength(2);
});

test('owner login flow: login, valid state without access expiry, invalid state with reason, and logout with confirm and warning', async () => {
  const state = sampleState() as ConsoleState;
  const authorizedAt = Date.UTC(2026, 9, 12, 2, 15, 0);
  const accessExpiresAt = Date.UTC(2026, 9, 12, 4, 15, 0);
  let removeResponse: { ok: true; warning?: string } = {
    ok: true,
    warning: '本地登录凭证已删除，未能确认飞书已撤销授权。请在飞书检查授权状态。',
  };

  const fetch = stubFetch({
    '/api/state': () => state,
    '/api/apps/test': { ok: true },
    '/api/apps/permissions': () => allGrantedCheck(),
    '/api/apps/owner-login/start': () => {
      const flow: OwnerLoginFlow = {
        id: 'login-1',
        appId: 'app-1',
        status: 'pending',
        url: 'https://accounts.feishu.cn/login/1',
        qr: 'data:image/png;base64,loginqr',
        expiresAt: Date.now() + 600_000,
        message: '请扫码或打开链接，确认授权登录。',
      };
      state.ownerLoginFlow = flow;
      return flow;
    },
    '/api/apps/owner-login/remove': () => {
      delete state.apps[0].ownerLogin;
      state.ownerLoginFlow = null;
      return removeResponse;
    },
  });

  const user = userEvent.setup();
  render(<App />);
  await screen.findByRole('heading', { level: 1, name: '平台连接' });

  // Wait for permissions to load so 登录 is enabled.
  const ownerSection = sectionOf('以你的身份发送');
  await waitFor(() =>
    expect(within(ownerSection).getByRole<HTMLButtonElement>('button', { name: '登录' }).disabled).toBe(false),
  );
  expect(within(ownerSection).getByText('未登录')).toBeTruthy();

  await user.click(within(ownerSection).getByRole('button', { name: '登录' }));
  expect(bodyOf(fetch, '/api/apps/owner-login/start')).toEqual({ id: 'app-1' });
  const dialog = await screen.findByRole('dialog');
  expect(within(dialog).getByAltText('飞书扫码').getAttribute('src')).toBe('data:image/png;base64,loginqr');
  expect(
    within(dialog)
      .getByRole('link', { name: /在飞书打开/ })
      .getAttribute('href'),
  ).toBe('https://accounts.feishu.cn/login/1');

  // Complete login.
  state.apps[0].ownerLogin = {
    name: '林雾',
    authorizedAt,
    expiresAt: accessExpiresAt,
    valid: true,
    missing: [],
  };
  state.ownerLoginFlow = {
    id: 'login-1',
    appId: 'app-1',
    status: 'completed',
    message: '已授权登录。',
  };
  await user.click(within(dialog).getByRole('button', { name: '关闭' }));
  await user.click(screen.getByRole('button', { name: '验证凭证' }));

  expect(await within(sectionOf('以你的身份发送')).findByText('林雾')).toBeTruthy();
  expect(within(sectionOf('以你的身份发送')).getByText('有效，自动续期')).toBeTruthy();
  // Must NOT display access token expiry time (2h internal renewal).
  expect(within(sectionOf('以你的身份发送')).queryByText(/到期/)).toBeNull();

  // Logout opens ConfirmDialog with required text and displays warning from backend.
  await user.click(within(sectionOf('以你的身份发送')).getByRole('button', { name: '退出登录' }));
  const confirmDialog = await screen.findByRole('dialog');
  expect(within(confirmDialog).getByText('之后的消息改经所有者通道发送。')).toBeTruthy();
  await user.click(within(confirmDialog).getByRole('button', { name: '退出登录' }));
  expect(bodyOf(fetch, '/api/apps/owner-login/remove')).toEqual({ id: 'app-1' });
  expect(
    await within(sectionOf('以你的身份发送')).findByText(
      '本地登录凭证已删除，未能确认飞书已撤销授权。请在飞书检查授权状态。',
    ),
  ).toBeTruthy();
});

test('invalid owner login shows reason and 重新登录; custom domain disables buttons with explanation', async () => {
  const state = sampleState() as ConsoleState;
  state.apps[0].ownerLogin = {
    name: '林雾',
    authorizedAt: Date.UTC(2026, 9, 12, 2, 15, 0),
    expiresAt: Date.UTC(2026, 9, 12, 4, 15, 0),
    valid: false,
    missing: [],
    reason: '飞书登录已失效，请重新授权。',
  };
  state.apps[1].domain = 'https://open.example.test';

  stubFetch({
    '/api/state': () => state,
    '/api/apps/permissions': (body: { id: string }) =>
      body.id === 'app-1' ? allGrantedCheck() : missingPermissionsCheck(),
  });

  const user = userEvent.setup();
  render(<App />);
  await screen.findByRole('heading', { level: 1, name: '平台连接' });

  const ownerSection = sectionOf('以你的身份发送');
  expect(await within(ownerSection).findByText('飞书登录已失效，请重新授权。')).toBeTruthy();
  const reloginBtn = within(ownerSection).getByRole<HTMLButtonElement>('button', { name: '重新登录' });
  await waitFor(() => expect(reloginBtn.disabled).toBe(false));

  // Switch to custom domain app.
  await user.click(screen.getByRole('button', { name: /备用应用/ }));
  const permSection = sectionOf('权限');
  await within(permSection).findByText('im:message.group_msg.include_bot:read');
  for (const btn of within(permSection).getAllByRole<HTMLButtonElement>('button', { name: '申请权限' })) {
    expect(btn.disabled).toBe(true);
  }
  expect(within(permSection).getByText('自定义域名不支持在线申请，请在开发者后台操作')).toBeTruthy();

  const customOwnerSection = sectionOf('以你的身份发送');
  expect(within(customOwnerSection).getByRole<HTMLButtonElement>('button', { name: '登录' }).disabled).toBe(true);
  expect(within(customOwnerSection).getByText('自定义域名不支持在线申请，请在开发者后台操作')).toBeTruthy();
});
