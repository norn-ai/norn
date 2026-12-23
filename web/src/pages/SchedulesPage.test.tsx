import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, test, vi } from 'vitest';
import type { ConsoleSchedule } from '../../../schedules/schedules.ts';
import { checkScheduleName } from '../model.ts';
import { bodyOf, callsTo, reply, sampleState, stubFetch } from '../test/fixtures.ts';
import { SchedulesPage } from './SchedulesPage.tsx';

function makeSchedule(overrides: Partial<ConsoleSchedule> = {}): ConsoleSchedule {
  return {
    id: '11111111-0000-4000-8000-000000000001',
    bindingId: 'b-1',
    mode: 'run',
    trigger: 'cron',
    cron: '0 9 * * 1-5',
    timeZone: 'Asia/Shanghai',
    task: '每天早上检查群里的告警并汇总\n第二行内容',
    paused: false,
    createdBy: { api: true },
    createdAt: Date.UTC(2026, 10, 6, 1, 0),
    handledUntil: Date.UTC(2026, 10, 6, 1, 0),
    count: 1,
    phrase: '每周一至周五 09:00',
    next: Date.UTC(2026, 10, 7, 1, 0),
    active: false,
    runs: [],
    ...overrides,
  };
}

function renderSchedules(schedules: ConsoleSchedule[], opts: { selectedId?: string; creating?: boolean } = {}) {
  const state = sampleState();
  state.schedules = schedules;
  const refresh = vi.fn(async () => {});
  const onCreated = vi.fn(async () => {});
  render(
    <SchedulesPage
      state={state}
      refresh={refresh}
      toast={vi.fn()}
      confirm={vi.fn()}
      selectedId={opts.selectedId ?? schedules[0]?.id ?? ''}
      onSelect={vi.fn()}
      creating={Boolean(opts.creating)}
      onStartCreate={vi.fn()}
      onCancelCreate={vi.fn()}
      onCreated={onCreated}
      onDeleted={vi.fn()}
      onDirtyChange={vi.fn()}
    />,
  );
  return { refresh, onCreated };
}

test('list and detail header show name when present, and fall back to task first line when absent', () => {
  renderSchedules([
    makeSchedule({
      id: '11111111-0000-4000-8000-000000000001',
      name: '每日站会提醒',
      task: '检查今天的站会安排并提醒大家',
    }),
    makeSchedule({
      id: '22222222-0000-4000-8000-000000000002',
      task: '每小时巡检告警\n详细步骤',
    }),
  ]);

  const titles = [...document.querySelectorAll('.md-items .md-item-title')].map((el) => el.textContent);
  expect(titles).toEqual(['每日站会提醒', '每小时巡检告警']);
  expect(screen.getByRole('heading', { level: 2, name: '每日站会提醒' })).toBeTruthy();
});

test('detail edits name inline and saves with { id, name }', async () => {
  const fetch = stubFetch({
    '/api/schedules/save': { id: '11111111-0000-4000-8000-000000000001' },
  });
  const user = userEvent.setup();
  const { refresh } = renderSchedules([
    makeSchedule({
      id: '11111111-0000-4000-8000-000000000001',
      name: '旧名称',
    }),
  ]);

  expect(screen.getByText('从你的角度说清这个任务做什么，最多 20 个字')).toBeTruthy();
  await user.click(screen.getByRole('button', { name: '名称' }));
  const input = screen.getByRole<HTMLInputElement>('textbox', { name: '名称' });
  expect(input.value).toBe('旧名称');
  await user.clear(input);
  await user.type(input, '每日站会提醒{Enter}');

  expect(bodyOf(fetch, '/api/schedules/save')).toEqual({
    id: '11111111-0000-4000-8000-000000000001',
    name: '每日站会提醒',
  });
  expect(refresh).toHaveBeenCalledTimes(1);
});

test('detail displays server error verbatim next to the name field when save fails', async () => {
  stubFetch({
    '/api/schedules/save': () => reply({ error: '名称最多 20 个字，现在有 21 个字，请改短' }, 400),
  });
  const user = userEvent.setup();
  renderSchedules([
    makeSchedule({
      id: '11111111-0000-4000-8000-000000000001',
      name: '每日站会提醒',
    }),
  ]);

  await user.click(screen.getByRole('button', { name: '名称' }));
  const input = screen.getByRole<HTMLInputElement>('textbox', { name: '名称' });
  await user.clear(input);
  await user.type(input, '一二三四五六七八九十一二三四五六七八九十一{Enter}');

  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toBe('名称最多 20 个字，现在有 21 个字，请改短');
  expect(screen.getByRole<HTMLInputElement>('textbox', { name: '名称' }).value).toBe(
    '一二三四五六七八九十一二三四五六七八九十一',
  );
});

test('create form puts required name first, validates empty / too long / multiline, and submits name', async () => {
  const fetch = stubFetch({
    '/api/schedules/save': { id: '99999999-0000-4000-8000-000000000009' },
  });
  const user = userEvent.setup();
  const { onCreated } = renderSchedules([], { creating: true });

  // Name is the first property row with the required hint.
  const labels = [...document.querySelectorAll('.prop-label')].map((el) => el.textContent);
  expect(labels[0]).toBe('名称');
  expect(screen.getByText('从你的角度说清这个任务做什么，最多 20 个字')).toBeTruthy();

  const nameInput = screen.getByLabelText<HTMLInputElement>('名称');
  const cronInput = screen.getByLabelText<HTMLInputElement>('时间（cron 表达式）');
  const taskInput = screen.getByLabelText<HTMLTextAreaElement>('任务文字');
  const createBtn = screen.getByRole<HTMLButtonElement>('button', { name: '创建' });

  // Fill cron and task without name: cannot submit.
  await user.type(cronInput, '30 18 * * *');
  await user.type(taskInput, '每天傍晚汇总状态');
  expect(createBtn.disabled).toBe(true);

  // Whitespace-only name: shows error and cannot submit.
  await user.type(nameInput, '   ');
  expect(createBtn.disabled).toBe(true);
  expect(screen.getByRole('alert').textContent).toContain('名称不能为空');

  // Over 20 characters: shows error and cannot submit.
  await user.clear(nameInput);
  await user.type(nameInput, '一二三四五六七八九十一二三四五六七八九十一');
  expect(createBtn.disabled).toBe(true);
  expect(screen.getByRole('alert').textContent).toContain('最多 20 个字');
  expect(callsTo(fetch, '/api/schedules/save')).toBe(0);

  // Valid name enables submit and sends trimmed name.
  await user.clear(nameInput);
  await user.type(nameInput, ' 傍晚状态汇总 ');
  expect(createBtn.disabled).toBe(false);
  await user.click(createBtn);

  expect(bodyOf(fetch, '/api/schedules/save')).toEqual({
    name: '傍晚状态汇总',
    bindingId: 'b-1',
    trigger: 'cron',
    mode: 'run',
    cron: '30 18 * * *',
    timeZone: 'Asia/Shanghai',
    task: '每天傍晚汇总状态',
  });
  expect(onCreated).toHaveBeenCalledWith('99999999-0000-4000-8000-000000000009');
});

test('checkScheduleName rejects empty, multiline, and over-20-character names', () => {
  expect(checkScheduleName('')).toContain('名称不能为空');
  expect(checkScheduleName('   \t ')).toContain('名称不能为空');
  expect(checkScheduleName('第一行\n第二行')).toBe('名称只能写一行');
  expect(checkScheduleName('第一行\r第二行')).toBe('名称只能写一行');
  expect(checkScheduleName('一二三四五六七八九十一二三四五六七八九十一')).toContain('最多 20 个字');
  expect(checkScheduleName('一二三四五六七八九十一二三四五六七八九十')).toBeNull();
  expect(checkScheduleName(' 每日站会提醒 ')).toBeNull();
});

test('expanded run renders conclusion and reason as Markdown while keeping collapsed summary plain text', async () => {
  const user = userEvent.setup();
  renderSchedules([
    makeSchedule({
      id: '11111111-0000-4000-8000-000000000003',
      name: '每日巡检',
      runs: [
        {
          due: Date.UTC(2026, 10, 6, 1, 0),
          at: Date.UTC(2026, 10, 6, 1, 1),
          outcome: 'done',
          n: 1,
          reason: '已完成：**无异常**',
          conclusion: '- 检查了 `api` 服务\n- 详情见 [监控](https://example.com/monitor)',
        },
      ],
    }),
  ]);

  const rowBtn = document.querySelector<HTMLButtonElement>('.run-row-btn')!;
  expect(rowBtn.querySelector('ul')).toBeNull();
  expect(rowBtn.querySelector('a')).toBeNull();

  await user.click(rowBtn);

  const note = document.querySelector<HTMLElement>('.schedule-run-note')!;
  expect(note.querySelector('strong')?.textContent).toBe('无异常');

  const conclusion = document.querySelector<HTMLElement>('.schedule-run-conclusion')!;
  expect(conclusion.querySelectorAll('ul li').length).toBe(2);
  expect(conclusion.querySelector('code')?.textContent).toBe('api');
  const link = conclusion.querySelector('a');
  expect(link?.getAttribute('href')).toBe('https://example.com/monitor');
  expect(link?.getAttribute('target')).toBe('_blank');
});

test('an event schedule shows that external events trigger it, its address, cooldown, the events that wait and the recent events, and what happens to an event that no task holds a link of; it has no 立即运行 and shows no secret, and one of mode none has no task to show or edit', () => {
  const address = 'http://bridge.example:8080/hooks/33333333-0000-4000-8000-000000000003';
  renderSchedules([
    makeSchedule({
      id: '33333333-0000-4000-8000-000000000003',
      name: 'CI 通知',
      trigger: 'event',
      mode: 'none',
      cron: undefined,
      timeZone: undefined,
      task: '',
      idField: 'message.id',
      cooldown: 2,
      phrase: '收到外部事件时',
      next: null,
      address,
      pendingCount: 3,
      recentEvents: [
        {
          at: Date.UTC(2026, 11, 23, 2, 5),
          id: 'evt-1',
          links: ['https://code.example/group/app/merge_requests/12'],
          result: 'matched',
          matched: 1,
        },
        { at: Date.UTC(2026, 11, 23, 2, 6), id: 'evt-2', links: [], result: 'recorded' },
      ],
    }),
  ]);
  expect(screen.queryByRole('button', { name: '立即运行' })).toBeNull();
  expect(screen.getAllByText('收到外部事件时').length).toBeGreaterThan(0);
  expect(screen.getByText(address)).toBeTruthy();
  expect(screen.getByText('2 分钟')).toBeTruthy();
  expect(screen.getByText('不另外处理')).toBeTruthy();
  expect(screen.getByText(/evt-1 · 交给了 1 个任务/)).toBeTruthy();
  expect(screen.getByText(/evt-2 · 没有对上的任务，只记下/)).toBeTruthy();
  expect(document.body.textContent).not.toMatch(/密钥|secret/i);
  expect(screen.getByText('3 个事件')).toBeTruthy();
  expect(screen.queryByRole('heading', { name: '说明' })).toBeNull();
  expect(screen.queryByRole('textbox', { name: '任务文字' })).toBeNull();
});

test('editing the task of an event schedule saves only its task', async () => {
  const fetch = stubFetch({ '/api/schedules/save': { id: '33333333-0000-4000-8000-000000000003' } });
  const user = userEvent.setup();
  renderSchedules([
    makeSchedule({
      id: '33333333-0000-4000-8000-000000000003',
      name: 'CI 通知',
      trigger: 'event',
      mode: 'run',
      cron: undefined,
      timeZone: undefined,
      task: '看看 CI 为什么失败',
      cooldown: 2,
      phrase: '收到外部事件时',
      next: null,
      address: '/hooks/33333333-0000-4000-8000-000000000003',
    }),
  ]);
  // The first 编辑 is that of the task, which comes before the fields of the schedule.
  await user.click(screen.getAllByRole('button', { name: '编辑' })[0]);
  const box = screen.getByRole('textbox', { name: '任务文字' });
  await user.clear(box);
  await user.type(box, '只看失败的流水线');
  await user.click(screen.getByRole('button', { name: '保存' }));
  expect(bodyOf(fetch, '/api/schedules/save')).toEqual({
    id: '33333333-0000-4000-8000-000000000003',
    task: '只看失败的流水线',
  });
});
