import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, test, vi } from 'vitest';
import type { Setting } from '../../../settings/settings.ts';
import { App } from '../App.tsx';
import { formatDateTime } from '../model.ts';
import { bodyOf, callsTo, deferred, reply, sampleState, stubFetch } from '../test/fixtures.ts';

afterEach(() => {
  window.history.replaceState(null, '', '/');
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
});

const nav = (name: string) =>
  within(document.querySelector<HTMLElement>('.sidebar')!).getByRole('button', { name: new RegExp(`^${name}`) });

function sampleSettings(): Setting[] {
  return [
    {
      key: 'official-send',
      name: '经飞书官方接口发送',
      about: '打开时，在卡片或网页上确认过的消息经飞书官方接口以本人身份发送；关闭后，所有消息都走所有者通道。',
      values: [
        { value: 'on', label: '打开' },
        { value: 'off', label: '关闭' },
      ],
      default: 'on',
      value: 'on',
      source: 'norn',
    },
    {
      key: 'agent-prefix',
      name: '消息开头加【Agent 消息】',
      about: '打开时，经所有者通道发送的消息以「【Agent 消息】」开头；关闭后只发正文。',
      values: [
        { value: 'on', label: '打开' },
        { value: 'off', label: '关闭' },
      ],
      default: 'on',
      value: 'off',
      source: 'norn',
      changed: { at: Date.UTC(2026, 9, 12, 1, 30), by: '单聊' },
    },
    {
      key: 'syncing',
      name: '同步日历',
      about: '打开时每小时同步一次；试运行时只写日志，不改日历；关闭后不同步。',
      values: [
        { value: 'on', label: '打开' },
        { value: 'dry-run', label: '试运行' },
        { value: 'off', label: '关闭' },
      ],
      default: 'off',
      value: 'dry-run',
      source: 'calendar',
      changed: { at: Date.UTC(2026, 9, 12, 2, 0), by: '管理台' },
    },
  ];
}

test('shows loading, error with retry, and grouped settings with accessible controls', async () => {
  const firstLoad = deferred();
  let attempt = 0;
  const settings = sampleSettings();
  const fetch = stubFetch({
    '/api/state': sampleState(),
    '/api/settings': () => {
      attempt += 1;
      if (attempt === 1) return firstLoad.promise;
      if (attempt === 2) return reply({ error: '无法读取设置存储' }, 500);
      return { settings };
    },
  });
  const user = userEvent.setup();
  render(<App />);
  await screen.findByRole('heading', { level: 1, name: '平台连接' });

  await user.click(nav('设置'));
  expect(screen.getByRole('heading', { level: 1, name: '设置' })).toBeTruthy();
  expect(document.querySelector('.topbar .crumbs')!.textContent).toBe('工作配置/设置');
  expect(screen.getByText('改动立即生效，不用重启。也可以在和机器人的单聊里说一声，由 Agent 来改。')).toBeTruthy();
  expect(screen.getByText('正在读取设置…')).toBeTruthy();
  expect(callsTo(fetch, '/api/settings')).toBe(1);

  // First load fails -> shows backend error and retry button.
  firstLoad.resolve(reply({ error: '读取设置超时' }, 500));
  expect(await screen.findByText('读取设置超时')).toBeTruthy();
  await user.click(screen.getByRole('button', { name: '重试' }));
  expect(await screen.findByText('无法读取设置存储')).toBeTruthy();

  // Retry succeeds -> shows groups in order (norn first, then calendar).
  await user.click(screen.getByRole('button', { name: '重试' }));
  expect(await screen.findByText('经飞书官方接口发送')).toBeTruthy();
  expect(callsTo(fetch, '/api/settings')).toBe(3);

  const groupHeadings = screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent);
  expect(groupHeadings).toEqual(['norn', 'calendar']);

  // Key is not shown as visible text, only in the name's title attribute.
  expect(screen.queryByText('official-send')).toBeNull();
  expect(screen.queryByText('agent-prefix')).toBeNull();
  expect(screen.queryByText('syncing')).toBeNull();
  expect(screen.getByText('经飞书官方接口发送').getAttribute('title')).toBe('official-send');
  expect(screen.getByText('同步日历').getAttribute('title')).toBe('syncing');

  // Descriptions and metadata lines.
  expect(screen.getByText('默认值')).toBeTruthy();
  expect(screen.getByText(`${formatDateTime(Date.UTC(2026, 9, 12, 1, 30))} 由单聊改过`)).toBeTruthy();
  expect(screen.getByText(`${formatDateTime(Date.UTC(2026, 9, 12, 2, 0))} 由管理台改过`)).toBeTruthy();

  // Both 2-value and 3-value settings use button groups (no switches) with aria-pressed.
  expect(screen.queryByRole('switch')).toBeNull();
  const officialGroup = screen.getByRole('group', { name: '经飞书官方接口发送' });
  expect(within(officialGroup).getByRole('button', { name: '打开', pressed: true })).toBeTruthy();
  expect(within(officialGroup).getByRole('button', { name: '关闭', pressed: false })).toBeTruthy();

  const syncGroup = screen.getByRole('group', { name: '同步日历' });
  expect(within(syncGroup).getByRole('button', { name: '打开', pressed: false })).toBeTruthy();
  expect(within(syncGroup).getByRole('button', { name: '试运行', pressed: true })).toBeTruthy();
  expect(within(syncGroup).getByRole('button', { name: '关闭', pressed: false })).toBeTruthy();
});

test('submits changes immediately without confirm, updates row on success, reverts on error, and keeps other rows interactive', async () => {
  const settings = sampleSettings();
  const pendingOfficial = deferred();
  const changedAt = Date.UTC(2026, 9, 12, 3, 45);
  const fetch = stubFetch({
    '/api/state': sampleState(),
    '/api/settings': { settings },
    '/api/settings/set': ({ key, value }: { key: string; value: string }) => {
      if (key === 'official-send') return pendingOfficial.promise;
      if (key === 'syncing' && value === 'on') return reply({ error: '日历服务尚未就绪' }, 400);
      const target = settings.find((s) => s.key === key)!;
      const updated: Setting = { ...target, value, changed: { at: changedAt, by: '管理台' } };
      return { setting: updated };
    },
  });
  const user = userEvent.setup();
  window.history.replaceState(null, '', '#settings');
  render(<App />);

  const officialGroup = await screen.findByRole('group', { name: '经飞书官方接口发送' });
  const prefixGroup = screen.getByRole('group', { name: '消息开头加【Agent 消息】' });
  const syncGroup = screen.getByRole('group', { name: '同步日历' });

  // Clicking the already active value does not submit.
  await user.click(within(officialGroup).getByRole('button', { name: '打开' }));
  expect(callsTo(fetch, '/api/settings/set')).toBe(0);

  // Clicking another value submits immediately without a confirmation dialog.
  await user.click(within(officialGroup).getByRole('button', { name: '关闭' }));
  expect(document.querySelector('dialog')).toBeNull();
  expect(bodyOf(fetch, '/api/settings/set')).toEqual({ key: 'official-send', value: 'off' });

  // Buttons in the submitting row are disabled, while other rows remain enabled and can be changed.
  expect(within(officialGroup).getByRole<HTMLButtonElement>('button', { name: '打开' }).disabled).toBe(true);
  expect(within(officialGroup).getByRole<HTMLButtonElement>('button', { name: '关闭' }).disabled).toBe(true);
  expect(within(prefixGroup).getByRole<HTMLButtonElement>('button', { name: '打开' }).disabled).toBe(false);

  // Change another row while the first is still pending.
  await user.click(within(prefixGroup).getByRole('button', { name: '打开' }));
  expect(within(prefixGroup).getByRole('button', { name: '打开', pressed: true })).toBeTruthy();
  expect(screen.getByRole('status').textContent).toBe('消息开头加【Agent 消息】：已改为「打开」');

  // Resolve the first row's submission.
  pendingOfficial.resolve(
    reply({
      setting: { ...settings[0], value: 'off', changed: { at: changedAt, by: '管理台' } },
    }),
  );
  await waitFor(() => expect(within(officialGroup).getByRole('button', { name: '关闭', pressed: true })).toBeTruthy());
  expect(within(officialGroup).getByRole<HTMLButtonElement>('button', { name: '打开' }).disabled).toBe(false);
  expect(screen.getByRole('status').textContent).toBe('经飞书官方接口发送：已改为「关闭」');
  expect(screen.getAllByText(`${formatDateTime(changedAt)} 由管理台改过`).length).toBe(2);

  // Failed submission keeps original value and shows backend error toast.
  await user.click(within(syncGroup).getByRole('button', { name: '打开' }));
  expect((await screen.findByRole('alert')).textContent).toBe('日历服务尚未就绪');
  expect(within(syncGroup).getByRole('button', { name: '试运行', pressed: true })).toBeTruthy();
  expect(within(syncGroup).getByRole<HTMLButtonElement>('button', { name: '打开' }).disabled).toBe(false);
});

test('refetches on tab becoming visible and ignores stale reads arriving during or after a submission', async () => {
  const initial = sampleSettings();
  const staleGet = deferred();
  let getCount = 0;
  const fetch = stubFetch({
    '/api/state': sampleState(),
    '/api/settings': () => {
      getCount += 1;
      if (getCount === 1) return { settings: initial };
      if (getCount === 2) return staleGet.promise;
      return {
        settings: initial.map((s) =>
          s.key === 'syncing' ? { ...s, value: 'on', changed: { at: Date.UTC(2026, 9, 12, 4, 0), by: '单聊' } } : s,
        ),
      };
    },
    '/api/settings/set': ({ key, value }: { key: string; value: string }) => {
      const target = initial.find((s) => s.key === key)!;
      return { setting: { ...target, value, changed: { at: Date.UTC(2026, 9, 12, 3, 0), by: '管理台' } } };
    },
  });
  const user = userEvent.setup();
  window.history.replaceState(null, '', '#settings');
  render(<App />);

  const officialGroup = await screen.findByRole('group', { name: '经飞书官方接口发送' });
  const syncGroup = screen.getByRole('group', { name: '同步日历' });

  // Hidden visibilitychange does not refetch.
  Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
  expect(callsTo(fetch, '/api/settings')).toBe(1);

  // Visible visibilitychange starts GET #2 (which will be slow/stale).
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
  expect(callsTo(fetch, '/api/settings')).toBe(2);

  // While GET #2 is in flight, user changes official-send to off and it succeeds.
  await user.click(within(officialGroup).getByRole('button', { name: '关闭' }));
  await waitFor(() => expect(within(officialGroup).getByRole('button', { name: '关闭', pressed: true })).toBeTruthy());

  // Now the older GET #2 resolves with official-send still 'on', and syncing updated to 'off'.
  staleGet.resolve(
    reply({
      settings: initial.map((s) =>
        s.key === 'syncing' ? { ...s, value: 'off', changed: { at: Date.UTC(2026, 9, 12, 2, 30), by: '单聊' } } : s,
      ),
    }),
  );

  // Other setting updates from GET #2, but official-send keeps its newer 'off' value.
  await waitFor(() => expect(within(syncGroup).getByRole('button', { name: '关闭', pressed: true })).toBeTruthy());
  expect(within(officialGroup).getByRole('button', { name: '关闭', pressed: true })).toBeTruthy();

  // A subsequent visibilitychange triggers GET #3 and refreshes syncing to 'on'.
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await waitFor(() => expect(within(syncGroup).getByRole('button', { name: '打开', pressed: true })).toBeTruthy());
  expect(callsTo(fetch, '/api/settings')).toBe(3);
});
