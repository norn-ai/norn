import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { UserEvent } from '@testing-library/user-event';
import type { ReactElement } from 'react';
import { expect, test, vi } from 'vitest';
import type { ConsoleState } from '../../../console-state.ts';
import { AgentConfigDialog } from './AgentConfigDialog.tsx';
import { AppDialog } from './AppDialog.tsx';
import { BindingDialog } from './BindingDialog.tsx';
import { ClientTokenDialog } from './ClientTokenDialog.tsx';
import { MachineDialog } from './MachineDialog.tsx';
import { ProjectDialog } from './ProjectDialog.tsx';
import { RegistrationDialog } from './RegistrationDialog.tsx';
import { SkillDialog } from './SkillDialog.tsx';
import { base64, bodyOf, deferred, reply, sampleState, stubFetch } from '../test/fixtures.ts';

// In these tests, ! after a DOM query marks an element that the test has just rendered.

const optionLabels = (label: string) =>
  [...screen.getByLabelText<HTMLSelectElement>(label).options].map((option) => option.textContent);
// Paragraphs in the open dialog other than the error line: forms carry no captions or explanations.
const prose = () =>
  [...document.querySelectorAll('dialog p')]
    .filter((p) => p.getAttribute('role') !== 'alert')
    .map((p) => p.textContent);

const membersHint = '群里开放给成员的绑定中，成员开的话题只在打开了这一项的配置里选';
const fixedConfigHint = '选定后，这个群的话题和定时任务都用这个配置，不再按任务挑选。';

test('form dialogs head with their title next to the close button and hold no explanatory text other than field hints', () => {
  const state = sampleState();
  const forms: [ReactElement, string, string[]][] = [
    [<AppDialog onClose={vi.fn()} onSaved={vi.fn()} />, '应用配置', []],
    [<MachineDialog onClose={vi.fn()} onSaved={vi.fn()} />, '添加机器', []],
    [<ProjectDialog skills={state.skills} onClose={vi.fn()} onSaved={vi.fn()} />, '新建项目', []],
    [
      <ProjectDialog project={state.projects[0]} skills={state.skills} onClose={vi.fn()} onSaved={vi.fn()} />,
      '编辑项目',
      [],
    ],
    [
      <AgentConfigDialog machines={state.machines} onClose={vi.fn()} onSaved={vi.fn()} />,
      '新建 Agent 配置',
      [membersHint],
    ],
    [
      <AgentConfigDialog
        config={state.agentConfigs[0]}
        machines={state.machines}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
      '编辑 Agent 配置',
      [membersHint],
    ],
    [
      <BindingDialog
        binding={state.bindings[0]}
        projects={state.projects}
        agentConfigs={state.agentConfigs}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
      '编辑会话绑定',
      [fixedConfigHint],
    ],
    [<SkillDialog onClose={vi.fn()} onSaved={vi.fn()} />, '新建 skill', []],
    [
      <SkillDialog
        skill={{ ...state.skills[1], files: { 'SKILL.md': base64('---\n'), 'run.sh': base64('') } }}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
      '编辑 deploy-notes',
      [],
    ],
  ];
  for (const [element, title, notes] of forms) {
    const view = render(element);
    const head = document.querySelector<HTMLElement>('.dialog-head')!;
    expect(head.textContent).toBe(title);
    expect(within(head).getByRole('heading', { name: title })).toBeTruthy();
    expect(within(head).getByRole('button', { name: '关闭' })).toBeTruthy();
    expect(prose()).toEqual(notes);
    view.unmount();
  }
});

test('machine form asks only for the name and saves with enabled:true; a failed save shows the error in the dialog and re-enables the button', async () => {
  const save = deferred();
  const fetch = stubFetch({ '/api/machines/save': () => save.promise });
  const onSaved = vi.fn();
  const user = userEvent.setup();
  render(<MachineDialog onClose={vi.fn()} onSaved={onSaved} />);
  expect(screen.getByRole('heading', { name: '添加机器' })).toBeTruthy();
  expect([...document.querySelectorAll('dialog label')].map((label) => label.textContent)).toEqual(['机器名称']);
  expect(document.querySelectorAll('dialog input, dialog select, dialog textarea')).toHaveLength(1);

  await user.type(screen.getByLabelText('机器名称'), 'cpu9');
  const submit = screen.getByRole<HTMLButtonElement>('button', { name: '下一步' });
  await user.click(submit);
  expect(submit.disabled).toBe(true);
  expect(bodyOf(fetch, '/api/machines/save')).toEqual({ name: 'cpu9', enabled: true });

  save.resolve(reply({ error: '机器名称已存在' }, 400));
  expect(await screen.findByText('机器名称已存在')).toBeTruthy();
  expect(submit.disabled).toBe(false);
  expect(onSaved).not.toHaveBeenCalled();
});

test('machine form edits a machine by its id and hands the saved machine to the caller', async () => {
  const fetch = stubFetch({ '/api/machines/save': { id: 'm-3' } });
  const onSaved = vi.fn();
  const user = userEvent.setup();
  render(<MachineDialog machine={sampleState().machines[2]} onClose={vi.fn()} onSaved={onSaved} />);
  expect(screen.getByRole('heading', { name: '编辑机器' })).toBeTruthy();
  expect(screen.getByLabelText<HTMLInputElement>('机器名称').value).toBe('laptop');
  await user.click(screen.getByRole('button', { name: '保存并连接' }));
  await waitFor(() => expect(onSaved).toHaveBeenCalledWith({ id: 'm-3', name: 'laptop' }));
  expect(bodyOf(fetch, '/api/machines/save')).toEqual({ id: 'm-3', name: 'laptop', enabled: true });
});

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

test('app form defaults to Feishu, splits allowed users and clears the secret after saving', async () => {
  const fetch = stubFetch({ '/api/apps/save': reply({ error: '该应用已添加' }, 400) });
  const user = userEvent.setup();
  const { unmount } = render(<AppDialog onClose={vi.fn()} onSaved={vi.fn()} />);
  expect(screen.getByLabelText<HTMLSelectElement>('API 环境').value).toBe('feishu');
  unmount();

  render(<AppDialog app={sampleState().apps[1]} onClose={vi.fn()} onSaved={vi.fn()} />);
  expect(screen.getByLabelText<HTMLInputElement>('应用名称').value).toBe('备用应用');
  expect(prose()).toEqual([]);
  expect(screen.getByLabelText<HTMLInputElement>('App ID').value).toBe('cli_spare');
  expect(screen.getByLabelText<HTMLSelectElement>('API 环境').value).toBe('lark');
  await user.type(screen.getByLabelText('App Secret'), 'new-secret');
  await user.type(screen.getByLabelText('允许操作的用户 open_id'), 'ou_a, ou_b{Enter}ou_c');
  await user.click(screen.getByRole('button', { name: '保存应用' }));
  expect(await screen.findByText('该应用已添加')).toBeTruthy();
  expect(bodyOf(fetch, '/api/apps/save')).toEqual({
    id: 'app-2',
    name: '备用应用',
    appId: 'cli_spare',
    appSecret: 'new-secret',
    domain: 'lark',
    allowedUsers: ['ou_a', 'ou_b', 'ou_c'],
  });
  expect(screen.getByLabelText<HTMLInputElement>('App Secret').value).toBe('');
});

test('app form offers a custom domain with an address field, and saves the address as the domain', async () => {
  const fetch = stubFetch({ '/api/apps/save': {} });
  const user = userEvent.setup();
  render(<AppDialog onClose={vi.fn()} onSaved={vi.fn()} />);
  expect(optionLabels('API 环境')).toEqual(['飞书开放平台', 'Lark 国际版', '自定义域名']);
  expect(screen.queryByLabelText('自定义域名地址')).toBeNull();
  await user.type(screen.getByLabelText('应用名称'), '示例应用');
  await user.type(screen.getByLabelText('App ID'), 'cli_example');
  await user.type(screen.getByLabelText('App Secret'), 'secret');
  await user.selectOptions(screen.getByLabelText('API 环境'), '自定义域名');
  const address = screen.getByLabelText<HTMLInputElement>('自定义域名地址');
  expect(address.placeholder).toBe('https://open.example.com');
  await user.type(address, 'https://open.example.com');
  await user.click(screen.getByRole('button', { name: '保存应用' }));
  expect(bodyOf(fetch, '/api/apps/save')).toMatchObject({ domain: 'https://open.example.com' });
});

test('app form shows the address of an app with a custom domain', () => {
  const custom = { ...sampleState().apps[1], domain: 'https://open.example.com' as const };
  render(<AppDialog app={custom} onClose={vi.fn()} onSaved={vi.fn()} />);
  expect(screen.getByLabelText<HTMLSelectElement>('API 环境').value).toBe('custom');
  expect(screen.getByLabelText<HTMLInputElement>('自定义域名地址').value).toBe('https://open.example.com');
});

// Replaces the text of a field with text, which may hold characters that user.type would read as keys.
async function replaceText(user: UserEvent, field: HTMLElement, text: string) {
  await user.clear(field);
  await user.click(field);
  await user.paste(text);
}

// The captions of the fields in the open dialog: labels, and the legends of groups of fields. A select inside a label has the text of its
// options in it, so the caption is the text before the field, except for a checkbox, whose caption follows it.
const captions = () =>
  [...document.querySelectorAll('dialog label, dialog legend')].map((label) =>
    label.classList.contains('checkbox') ? label.textContent : label.firstChild!.textContent,
  );

test('project form asks for the name, description, agent prompt, repositories one per line, the topic directory and the on-demand skills, and saves a new project as isolated', async () => {
  const fetch = stubFetch({ '/api/projects/save': { id: 'p-9' } });
  const onSaved = vi.fn();
  const user = userEvent.setup();
  render(<ProjectDialog skills={sampleState().skills} onClose={vi.fn()} onSaved={onSaved} />);
  expect(captions()).toEqual(['项目名称', '描述', '给 Agent 的说明', '仓库', '工作目录', 'Skills', 'deploy-notes']);
  expect(optionLabels('工作目录')).toEqual(['每个话题独立', '所有话题共用']);
  expect(screen.getByLabelText<HTMLSelectElement>('工作目录').value).toBe('isolated');
  expect(screen.getByLabelText<HTMLTextAreaElement>('描述').placeholder).toBe(
    '一句话说明项目做什么，用来给新话题挑项目',
  );
  expect(screen.getByLabelText<HTMLTextAreaElement>('给 Agent 的说明').placeholder).toBe(
    '在这个项目里启动的每个 Agent 都会一直遵守，例如：只读，不改代码',
  );
  expect(screen.getByLabelText<HTMLTextAreaElement>('仓库').placeholder).toBe('每行一个地址');

  await user.type(screen.getByLabelText('项目名称'), 'portal');
  await replaceText(user, screen.getByLabelText('给 Agent 的说明'), '只读，不改代码');
  await replaceText(
    user,
    screen.getByLabelText('仓库'),
    'git@github.com:example/portal.git\n\n https://github.example/a/b.git \n',
  );
  await user.click(screen.getByLabelText('deploy-notes'));
  await user.click(screen.getByRole('button', { name: '保存' }));
  await waitFor(() => expect(onSaved).toHaveBeenCalled());
  expect(bodyOf(fetch, '/api/projects/save')).toEqual({
    name: 'portal',
    description: '',
    prompt: '只读，不改代码',
    repos: ['git@github.com:example/portal.git', 'https://github.example/a/b.git'],
    workMode: 'isolated',
    skills: ['deploy-notes'],
  });
});

test('project form edits a project by its id from what it holds; a skill loaded by default is not offered, a refusal stays in the dialog', async () => {
  const project = {
    ...sampleState().projects[0],
    prompt: '只读，不改代码',
    skills: ['deploy-notes'],
    workMode: 'shared' as const,
  };
  const fetch = stubFetch({ '/api/projects/save': reply({ error: '已有同名的项目' }, 400) });
  const user = userEvent.setup();
  render(<ProjectDialog project={project} skills={sampleState().skills} onClose={vi.fn()} onSaved={vi.fn()} />);
  expect(screen.getByLabelText<HTMLInputElement>('项目名称').value).toBe('webapp');
  expect(screen.getByLabelText<HTMLTextAreaElement>('描述').value).toBe('示例服务');
  expect(screen.getByLabelText<HTMLTextAreaElement>('给 Agent 的说明').value).toBe('只读，不改代码');
  expect(screen.getByLabelText<HTMLTextAreaElement>('仓库').value).toBe('git@github.com:example/webapp.git');
  expect(screen.getByLabelText<HTMLSelectElement>('工作目录').value).toBe('shared');
  expect(screen.getByLabelText<HTMLInputElement>('deploy-notes').checked).toBe(true);
  expect(screen.queryByLabelText('bridge-schedule')).toBeNull();

  await replaceText(user, screen.getByLabelText('给 Agent 的说明'), '另外，不改线上配置');
  await user.selectOptions(screen.getByLabelText('工作目录'), 'isolated');
  await user.click(screen.getByLabelText('deploy-notes'));
  await user.click(screen.getByRole('button', { name: '保存' }));
  expect(await screen.findByText('已有同名的项目')).toBeTruthy();
  expect(bodyOf(fetch, '/api/projects/save')).toEqual({
    id: 'p-1',
    name: 'webapp',
    description: '示例服务',
    prompt: '另外，不改线上配置',
    repos: ['git@github.com:example/webapp.git'],
    workMode: 'isolated',
    skills: [],
  });
});

test('project form has no skills section while the platform has no skill to pick', () => {
  render(<ProjectDialog skills={[sampleState().skills[0]]} onClose={vi.fn()} onSaved={vi.fn()} />);
  expect(captions()).toEqual(['项目名称', '描述', '给 Agent 的说明', '仓库', '工作目录']);
});

test('agent configuration form names a new configuration after machine, type and model until the name is edited, and saves it with description and members switch', async () => {
  const fetch = stubFetch({ '/api/agent-configs/save': { id: 'c-9' } });
  const onSaved = vi.fn();
  const user = userEvent.setup();
  render(<AgentConfigDialog machines={sampleState().machines} onClose={vi.fn()} onSaved={onSaved} />);
  expect(captions()).toEqual([
    '配置名称',
    '机器',
    'Agent 类型',
    '模型',
    '权限模式',
    '只允许执行的命令',
    '说明',
    '成员开的话题可以用',
  ]);
  expect(optionLabels('机器')).toEqual(['machine-b', 'machine-c', 'laptop', 'cpu3', 'machine-d']);
  expect(optionLabels('Agent 类型')).toEqual(['Claude', 'Codex', 'Antigravity']);
  expect(optionLabels('权限模式')).toEqual([
    'default：需要确认的操作在飞书里发确认卡片',
    'auto：由 Claude 自动决定，很少需要确认',
    'bypassPermissions：所有操作直接执行，不发确认卡片',
  ]);
  expect(screen.getByLabelText<HTMLTextAreaElement>('说明').placeholder).toBe(
    '什么样的任务用这套配置，开话题时给模型看，例如：写代码和改需求',
  );
  expect(prose()).toEqual([membersHint]);
  expect(screen.getByLabelText<HTMLInputElement>('成员开的话题可以用').checked).toBe(false);
  const name = () => screen.getByLabelText<HTMLInputElement>('配置名称').value;
  expect(name()).toBe('machine-b · Claude');

  await user.type(screen.getByLabelText('模型'), 'Seed');
  expect(name()).toBe('machine-b · Claude · Seed');
  await user.selectOptions(screen.getByLabelText('机器'), 'machine-c');
  expect(name()).toBe('machine-c · Claude · Seed');
  await user.selectOptions(screen.getByLabelText('权限模式'), 'auto');
  await user.type(screen.getByLabelText('只允许执行的命令'), 'helper{Enter}git');
  await replaceText(user, screen.getByLabelText('说明'), '写代码和改需求');
  await user.click(screen.getByLabelText('成员开的话题可以用'));
  await user.click(screen.getByRole('button', { name: '保存' }));
  await waitFor(() => expect(onSaved).toHaveBeenCalled());
  expect(bodyOf(fetch, '/api/agent-configs/save')).toEqual({
    name: 'machine-c · Claude · Seed',
    machineId: 'm-2',
    kind: 'claude',
    model: 'Seed',
    permissionMode: 'auto',
    allowedCommands: ['helper', 'git'],
    description: '写代码和改需求',
    openToMembers: true,
  });
});

test('agent configuration form keeps a name that was edited, and leaves out what only Claude has for another type', async () => {
  const fetch = stubFetch({ '/api/agent-configs/save': { id: 'c-9' } });
  const user = userEvent.setup();
  render(<AgentConfigDialog machines={sampleState().machines} onClose={vi.fn()} onSaved={vi.fn()} />);
  await replaceText(user, screen.getByLabelText('配置名称'), '我的配置');
  await user.selectOptions(screen.getByLabelText('Agent 类型'), 'codex');
  await user.type(screen.getByLabelText('模型'), 'gpt-5.1-codex');
  expect(screen.getByLabelText<HTMLInputElement>('配置名称').value).toBe('我的配置');
  expect(captions()).toEqual(['配置名称', '机器', 'Agent 类型', '模型', '说明', '成员开的话题可以用']);
  await user.click(screen.getByRole('button', { name: '保存' }));
  await waitFor(() => expect(bodyOf(fetch, '/api/agent-configs/save')).toBeTruthy());
  expect(bodyOf(fetch, '/api/agent-configs/save')).toEqual({
    name: '我的配置',
    machineId: 'm-1',
    kind: 'codex',
    model: 'gpt-5.1-codex',
    description: '',
    openToMembers: false,
  });
});

test('agent configuration form edits a configuration by its id from what it holds and clears optional fields when emptied; a refusal stays in the dialog', async () => {
  const config = {
    ...sampleState().agentConfigs[0],
    model: 'Seed',
    allowedCommands: ['helper'],
    description: '日常开发',
    openToMembers: true as const,
  };
  const fetch = stubFetch({ '/api/agent-configs/save': reply({ error: '已有同名的 Agent 配置' }, 400) });
  const user = userEvent.setup();
  render(<AgentConfigDialog config={config} machines={sampleState().machines} onClose={vi.fn()} onSaved={vi.fn()} />);
  expect(screen.getByLabelText<HTMLInputElement>('配置名称').value).toBe('machine-b · Claude');
  expect(screen.getByLabelText<HTMLSelectElement>('机器').value).toBe('m-1');
  expect(screen.getByLabelText<HTMLSelectElement>('Agent 类型').value).toBe('claude');
  expect(screen.getByLabelText<HTMLInputElement>('模型').value).toBe('Seed');
  expect(screen.getByLabelText<HTMLSelectElement>('权限模式').value).toBe('default');
  expect(screen.getByLabelText<HTMLTextAreaElement>('只允许执行的命令').value).toBe('helper');
  expect(screen.getByLabelText<HTMLTextAreaElement>('说明').value).toBe('日常开发');
  expect(screen.getByLabelText<HTMLInputElement>('成员开的话题可以用').checked).toBe(true);
  await user.clear(screen.getByLabelText('只允许执行的命令'));
  await user.clear(screen.getByLabelText('说明'));
  await user.click(screen.getByLabelText('成员开的话题可以用'));
  await user.click(screen.getByRole('button', { name: '保存' }));
  expect(await screen.findByText('已有同名的 Agent 配置')).toBeTruthy();
  expect(bodyOf(fetch, '/api/agent-configs/save')).toEqual({
    id: 'c-1',
    name: 'machine-b · Claude',
    machineId: 'm-1',
    kind: 'claude',
    model: 'Seed',
    permissionMode: 'default',
    allowedCommands: [],
    description: '',
    openToMembers: false,
  });
});

test('binding form shows the name from Feishu as it is, and changes the default project, fixed agent configuration and mention of a group', async () => {
  const fetch = stubFetch({ '/api/bindings/save': { ok: true } });
  const onSaved = vi.fn();
  const user = userEvent.setup();
  const state = sampleState();
  render(
    <BindingDialog
      binding={state.bindings[0]}
      projects={state.projects}
      agentConfigs={state.agentConfigs}
      onClose={vi.fn()}
      onSaved={onSaved}
    />,
  );
  expect(captions()).toEqual(['名称', '默认项目', 'Agent 配置', '需要 @ 机器人', '谁可以 @ 机器人']);
  expect(optionLabels('Agent 配置')).toEqual(['按任务自动选', 'machine-b · Claude', 'machine-b · Codex']);
  expect(screen.getByLabelText<HTMLSelectElement>('Agent 配置').value).toBe('');
  expect(prose()).toEqual([fixedConfigHint]);
  expect(optionLabels('谁可以 @ 机器人')).toEqual(['只有我', '群里所有人']);
  expect(screen.getByLabelText<HTMLSelectElement>('谁可以 @ 机器人').value).toBe('owner');
  const name = screen.getByLabelText<HTMLInputElement>('名称');
  expect([name.value, name.readOnly]).toEqual(['个人助手', true]);
  expect(optionLabels('默认项目')).toEqual(['webapp', 'test']);
  expect(screen.getByLabelText<HTMLSelectElement>('默认项目').value).toBe('p-1');
  expect(screen.getByLabelText<HTMLInputElement>('需要 @ 机器人').checked).toBe(true);

  await user.selectOptions(screen.getByLabelText('默认项目'), 'test');
  await user.click(screen.getByLabelText('需要 @ 机器人'));
  await user.click(screen.getByRole('button', { name: '保存' }));
  await waitFor(() => expect(onSaved).toHaveBeenCalled());
  expect(bodyOf(fetch, '/api/bindings/save')).toEqual({
    id: 'b-1',
    defaultProjectId: 'p-2',
    agentConfigId: null,
    requireMention: false,
    access: 'owner',
  });
});

test('binding form fixes an agent configuration for a group, prefills it on edit and sends null when switched back to automatic', async () => {
  const fetch = stubFetch({ '/api/bindings/save': { ok: true } });
  const user = userEvent.setup();
  const state = sampleState();
  const first = render(
    <BindingDialog
      binding={state.bindings[0]}
      projects={state.projects}
      agentConfigs={state.agentConfigs}
      onClose={vi.fn()}
      onSaved={vi.fn()}
    />,
  );
  await user.selectOptions(screen.getByLabelText('Agent 配置'), 'machine-b · Codex');
  await user.click(screen.getByRole('button', { name: '保存' }));
  await waitFor(() => expect(bodyOf(fetch, '/api/bindings/save')).toBeTruthy());
  expect(bodyOf(fetch, '/api/bindings/save')).toEqual({
    id: 'b-1',
    defaultProjectId: 'p-1',
    agentConfigId: 'c-2',
    requireMention: true,
    access: 'owner',
  });
  first.unmount();

  render(
    <BindingDialog
      binding={{ ...state.bindings[0], agentConfigId: 'c-2' }}
      projects={state.projects}
      agentConfigs={state.agentConfigs}
      onClose={vi.fn()}
      onSaved={vi.fn()}
    />,
  );
  expect(screen.getByLabelText<HTMLSelectElement>('Agent 配置').value).toBe('c-2');
  await user.selectOptions(screen.getByLabelText('Agent 配置'), '按任务自动选');
  await user.click(screen.getByRole('button', { name: '保存' }));
  await waitFor(() => expect(bodyOf(fetch, '/api/bindings/save')).toMatchObject({ agentConfigId: null }));
});

test('binding form opens a group to its members, limits agent configurations to those open to members, keeps a currently fixed non-member configuration visible for the server to refuse, and shows the member notes', async () => {
  const fetch = stubFetch({
    '/api/bindings/save': (body: { access?: string; agentConfigId?: string | null }) =>
      body.access === 'members' && body.agentConfigId === 'c-1'
        ? reply({ error: '这个群允许群成员说话，只能固定对群成员开放的 Agent 配置' }, 400)
        : { ok: true },
  });
  const user = userEvent.setup();
  const state = sampleState();
  const first = render(
    <BindingDialog
      binding={state.bindings[0]}
      projects={state.projects}
      agentConfigs={state.agentConfigs}
      onClose={vi.fn()}
      onSaved={vi.fn()}
    />,
  );
  expect(prose()).toEqual([fixedConfigHint]);
  await user.selectOptions(screen.getByLabelText('谁可以 @ 机器人'), '群里所有人');
  expect(optionLabels('Agent 配置')).toEqual(['按任务自动选']);
  expect(prose()).toEqual([
    fixedConfigHint,
    '群成员的消息会交给 Agent 处理，Agent 可能会修改代码。',
    '还没有对成员开放的 Agent 配置，成员开的话题不会启动。在「Agent 配置」里打开「成员开的话题可以用」。',
  ]);
  await user.click(screen.getByRole('button', { name: '保存' }));
  await waitFor(() => expect(bodyOf(fetch, '/api/bindings/save')).toBeTruthy());
  expect(bodyOf(fetch, '/api/bindings/save')).toMatchObject({ id: 'b-1', access: 'members', agentConfigId: null });
  first.unmount();

  const mixedConfigs = [state.agentConfigs[0], { ...state.agentConfigs[1], openToMembers: true as const }];
  const second = render(
    <BindingDialog
      binding={{ ...state.bindings[0], access: 'members' }}
      projects={state.projects}
      agentConfigs={mixedConfigs}
      onClose={vi.fn()}
      onSaved={vi.fn()}
    />,
  );
  expect(screen.getByLabelText<HTMLSelectElement>('谁可以 @ 机器人').value).toBe('members');
  expect(optionLabels('Agent 配置')).toEqual(['按任务自动选', 'machine-b · Codex']);
  expect(prose()).toEqual([
    fixedConfigHint,
    '群成员的消息会交给 Agent 处理，Agent 可能会修改代码。',
    '成员开的话题只会用这些 Agent 配置：machine-b · Codex。',
  ]);
  second.unmount();

  render(
    <BindingDialog
      binding={{ ...state.bindings[0], access: 'members', agentConfigId: 'c-1' }}
      projects={state.projects}
      agentConfigs={mixedConfigs}
      onClose={vi.fn()}
      onSaved={vi.fn()}
    />,
  );
  expect(optionLabels('Agent 配置')).toEqual(['按任务自动选', 'machine-b · Claude', 'machine-b · Codex']);
  expect(screen.getByLabelText<HTMLSelectElement>('Agent 配置').value).toBe('c-1');
  await user.click(screen.getByRole('button', { name: '保存' }));
  expect(await screen.findByText('这个群允许群成员说话，只能固定对群成员开放的 Agent 配置')).toBeTruthy();
});

test('binding form of a direct chat leaves the project to each task and has no agent configuration or mention to set, so it has nothing to change', async () => {
  const fetch = stubFetch({ '/api/bindings/save': { ok: true } });
  const user = userEvent.setup();
  const state = sampleState();
  const direct = {
    id: 'b-2',
    name: '私聊',
    appId: 'app-1',
    chatId: 'oc_2',
    chatType: 'p2p' as const,
    requireMention: false,
    enabled: true,
  };
  render(
    <BindingDialog
      binding={direct}
      projects={state.projects}
      agentConfigs={state.agentConfigs}
      onClose={vi.fn()}
      onSaved={vi.fn()}
    />,
  );
  expect(captions()).toEqual(['名称', '默认项目']);
  expect(screen.queryByLabelText('Agent 配置')).toBeNull();
  expect(prose()).toEqual([]);
  const project = screen.getByLabelText<HTMLInputElement>('默认项目');
  expect([project.value, project.readOnly]).toEqual(['按任务自动选择', true]);
  await user.click(screen.getByRole('button', { name: '保存' }));
  await waitFor(() => expect(bodyOf(fetch, '/api/bindings/save')).toBeTruthy());
  expect(bodyOf(fetch, '/api/bindings/save')).toEqual({ id: 'b-2' });
});

test('skill form for a new skill asks for its name and its SKILL.md, which starts from the frontmatter that a skill needs, and saves it as a new skill; a refusal stays in the dialog', async () => {
  const save = deferred();
  const fetch = stubFetch({ '/api/skills/save': () => save.promise });
  const onSaved = vi.fn();
  const user = userEvent.setup();
  render(<SkillDialog onClose={vi.fn()} onSaved={onSaved} />);
  expect(document.querySelectorAll('dialog input, dialog select, dialog textarea')).toHaveLength(2);
  expect(screen.getByLabelText<HTMLInputElement>('skill 名称').value).toBe('');
  expect(screen.getByLabelText<HTMLTextAreaElement>('SKILL.md').value).toBe('---\nname: \ndescription: \n---\n');
  expect(document.querySelector('.skill-files')).toBeNull();

  const text = '---\nname: deploy-notes\ndescription: 部署前后要检查的事项。\n---\n\n先看 CI。\n';
  await user.type(screen.getByLabelText('skill 名称'), 'deploy-notes');
  await replaceText(user, screen.getByLabelText('SKILL.md'), text);
  const submit = screen.getByRole<HTMLButtonElement>('button', { name: '保存' });
  await user.click(submit);
  expect(submit.disabled).toBe(true);
  expect(bodyOf(fetch, '/api/skills/save')).toEqual({ name: 'deploy-notes', text, create: true });

  save.resolve(reply({ error: 'skill 已存在：deploy-notes' }, 400));
  expect(await screen.findByText('skill 已存在：deploy-notes')).toBeTruthy();
  expect(submit.disabled).toBe(false);
  expect(onSaved).not.toHaveBeenCalled();
});

test('skill form for an existing skill edits its SKILL.md alone: the title names the skill, the other files are listed, and saving sends the text to the skill', async () => {
  const fetch = stubFetch({ '/api/skills/save': { ok: true } });
  const onSaved = vi.fn();
  const user = userEvent.setup();
  const text = '---\nname: deploy-notes\ndescription: 部署前后要检查的事项。\n---\n先看 CI。\n';
  const skill = {
    ...sampleState().skills[1],
    files: {
      'SKILL.md': base64(text),
      'references/checklist.md': base64('- CI\n'),
      'scripts/check.sh': base64('echo\n'),
    },
  };
  render(<SkillDialog skill={skill} onClose={vi.fn()} onSaved={onSaved} />);
  expect(screen.queryByLabelText('skill 名称')).toBeNull();
  expect(screen.getByLabelText<HTMLTextAreaElement>('SKILL.md').value).toBe(text);
  const files = screen.getByRole('group', { name: '其他文件' });
  expect([...files.querySelectorAll('li')].map((li) => li.textContent)).toEqual([
    'references/checklist.md',
    'scripts/check.sh',
  ]);
  expect(document.querySelectorAll('dialog input, dialog select, dialog textarea')).toHaveLength(1);

  const changed = text.replace('先看 CI。', '先看 CI，再看告警。');
  await replaceText(user, screen.getByLabelText('SKILL.md'), changed);
  await user.click(screen.getByRole('button', { name: '保存' }));
  await waitFor(() => expect(onSaved).toHaveBeenCalled());
  expect(bodyOf(fetch, '/api/skills/save')).toEqual({ name: 'deploy-notes', text: changed, create: false });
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
