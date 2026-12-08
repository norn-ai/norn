import test from 'node:test';
import { Store } from '../store/core.ts';
import {
  normalizeProject,
  repoKey,
  repoName,
  uniqueName,
  saveProject,
  removeProject,
  fillDescription,
} from './projects.ts';
import type { Machine, Topic, Skill, Project } from '../store/state.ts';
import { assert, later, managedStore, route } from '../testing/fixtures.ts';
const projectData = (projects: Project[] = []) => ({
  projects,
  skills: [{ name: 'helper' }, { name: 'deploy' }] as Skill[],
});
test('saving a project creates it or changes the one named by id, checks it and keeps it on disk; a project that does not exist cannot be changed', () => {
  const f = managedStore();
  try {
    const made = saveProject(f.store, {
      name: 'webapp',
      description: '示例',
      repos: ['git@github.com:example/webapp.git'],
      skills: ['helper'],
      workMode: 'isolated',
    });
    assert.deepEqual(f.store.data.projects, [made]);
    assert.deepEqual(new Store(f.dir).data.projects, [made]);
    const changed = saveProject(f.store, { id: made.id, name: 'webapp', description: '', repos: [], skills: [] });
    assert.deepEqual([changed.id, changed.repos, changed.skills, changed.workMode], [made.id, [], [], 'isolated']);
    assert.equal(f.store.data.projects.length, 1);
    assert.deepEqual(new Store(f.dir).data.projects, [changed]);
    for (const id of ['gone', '', 5, null, ['x']])
      assert.throws(() => saveProject(f.store, { id, name: 'x' }), /^Error: 项目不存在$/, String(id));
    assert.throws(() => saveProject(f.store, { name: 'webapp' }), /^Error: 已有同名的项目$/);
    assert.throws(() => saveProject(f.store, { name: 'x', skills: ['missing'] }), /skill 不存在/);
    const before = structuredClone(f.store.data.projects);
    assert.throws(() => saveProject(f.store, { id: made.id, name: '', repos: [] }), /字段为空或过长/);
    assert.deepEqual(f.store.data.projects, before);
  } finally {
    f.close();
  }
});
test('a project prompt is trimmed, persisted, limited to 4000 characters, and cleared when empty or omitted', () => {
  const f = managedStore();
  try {
    const made = saveProject(f.store, {
      name: 'alert-duty',
      description: '值班排障',
      prompt: '  只读，不改代码。\n另外，不修改线上配置。  ',
    });
    assert.equal(made.prompt, '只读，不改代码。\n另外，不修改线上配置。');
    assert.equal(new Store(f.dir).data.projects[0].prompt, '只读，不改代码。\n另外，不修改线上配置。');

    // Exactly 4000 characters is accepted; 4001 or a non-string is refused without changing what is saved.
    const max = '说'.repeat(4000);
    const atLimit = saveProject(f.store, {
      id: made.id,
      name: 'alert-duty',
      description: '值班排障',
      prompt: ` ${max} `,
    });
    assert.equal(atLimit.prompt, max);
    assert.throws(
      () => saveProject(f.store, { id: made.id, name: 'alert-duty', prompt: '说'.repeat(4001) }),
      /^Error: 给 Agent 的说明过长$/,
    );
    assert.throws(
      () => saveProject(f.store, { id: made.id, name: 'alert-duty', prompt: 5 }),
      /^Error: 给 Agent 的说明过长$/,
    );
    assert.equal(new Store(f.dir).data.projects[0].prompt, max);

    // Clearing via empty or whitespace-only string removes the field.
    const cleared = saveProject(f.store, { id: made.id, name: 'alert-duty', description: '值班排障', prompt: '   ' });
    assert.equal('prompt' in cleared, false);
    assert.equal('prompt' in new Store(f.dir).data.projects[0], false);

    // Omitting prompt clears it too, consistent with description.
    saveProject(f.store, { id: made.id, name: 'alert-duty', description: '值班排障', prompt: '只读' });
    assert.equal(new Store(f.dir).data.projects[0].prompt, '只读');
    const omitted = saveProject(f.store, { id: made.id, name: 'alert-duty', description: '值班排障' });
    assert.equal('prompt' in omitted, false);
    assert.equal('prompt' in new Store(f.dir).data.projects[0], false);
  } finally {
    f.close();
  }
});
test('a project is removed only when no binding has it as its default and no topic of it is starting or running', () => {
  const f = managedStore();
  try {
    const keep = saveProject(f.store, { name: 'keep' }),
      gone = saveProject(f.store, { name: 'gone' });
    f.store.data.bindings = [{ ...route, defaultProjectId: keep.id }];
    f.store.data.topics = [
      { id: 't1', projectId: keep.id, state: 'closed' },
      { id: 't2', projectId: gone.id, state: 'closed' },
      { id: 't3', projectId: keep.id, state: 'ready' },
    ] as Topic[];
    assert.throws(() => removeProject(f.store, keep.id), /^Error: 请先修改使用该项目的会话绑定$/);
    f.store.data.bindings = [];
    assert.throws(() => removeProject(f.store, keep.id), /^Error: 该项目还有进行中的话题$/);
    f.store.data.topics[2].state = 'starting';
    assert.throws(() => removeProject(f.store, keep.id), /^Error: 该项目还有进行中的话题$/);
    removeProject(f.store, gone.id);
    assert.deepEqual(
      f.store.data.projects.map((p) => p.name),
      ['keep'],
    );
    assert.deepEqual(
      new Store(f.dir).data.projects.map((p) => p.name),
      ['keep'],
    );
    f.store.data.topics[2].state = 'closed';
    removeProject(f.store, keep.id);
    assert.deepEqual(f.store.data.projects, []);
    assert.throws(() => removeProject(f.store, keep.id), /^Error: 项目不存在$/);
  } finally {
    f.close();
  }
});
test('a project saved with repositories and no description gets one from the model in the background, written from the READMEs that an online machine reads, unless the description or the repositories changed meanwhile; a machine or a model that cannot answer is only logged', async () => {
  const f = managedStore();
  try {
    const [m1, m2] = f.store.data.machines,
      asked: [string, string[]][] = [],
      prompts: string[] = [];
    let answer: Promise<string> | Error = Promise.resolve(' 示例业务的服务。\n第二行 ');
    let readmes: { name: string; text: string }[] | Error = [
      { name: 'webapp', text: '# webapp\nExample tools.' },
      { name: 'web', text: 'Web part.' },
    ];
    const read = async (m: Machine, repos: string[]) => {
      asked.push([m.id, repos]);
      await null;
      if (readmes instanceof Error) throw readmes;
      return readmes;
    };
    const ask = async (prompt: string) => {
      prompts.push(prompt);
      await null;
      if (answer instanceof Error) throw answer;
      return answer;
    };
    const project = saveProject(f.store, { name: 'webapp', repos: ['git@github.com:example/webapp.git'] });
    // The first online machine reads the READMEs; the model gets them in the prompt, and its first line is stored and saved.
    await fillDescription(f.store, project, () => [m2, m1], read, ask);
    assert.deepEqual(asked, [['m2', ['git@github.com:example/webapp.git']]]);
    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /at most 50 characters[\s\S]*## webapp\n# webapp\nExample tools\.\n\n## web\nWeb part\.$/);
    assert.equal(project.description, '示例业务的服务。');
    assert.equal(new Store(f.dir).data.projects[0].description, '示例业务的服务。');
    // A description is not asked for, nor a project without repositories or a machine to ask.
    await fillDescription(f.store, project, () => [m1], read, ask);
    const bare = saveProject(f.store, { name: 'bare' });
    await fillDescription(f.store, bare, () => [m1], read, ask);
    const empty = saveProject(f.store, { name: 'empty', repos: ['https://host.example/a/b'] });
    await fillDescription(f.store, empty, () => [], read, ask);
    assert.equal(asked.length, 1);
    assert.equal(empty.description, '');
    // What changed while the model answered is not overwritten, and an empty answer stores nothing.
    let release!: (r: string) => void;
    answer = new Promise((r) => {
      release = r;
    });
    const pending = fillDescription(f.store, empty, () => [m1], read, ask);
    await later(10);
    empty.description = '我写的';
    release('生成的');
    await pending;
    assert.equal(empty.description, '我写的');
    empty.description = '';
    answer = Promise.resolve('  \n');
    await fillDescription(f.store, empty, () => [m1], read, ask);
    assert.equal(empty.description, '');
    answer = new Promise((r) => {
      release = r;
    });
    const moved = fillDescription(f.store, empty, () => [m1], read, ask);
    await later(10);
    empty.repos = ['https://host.example/other'];
    release('旧仓库的');
    await moved;
    assert.equal(empty.description, '');
    // A machine that cannot read and a model that cannot answer are logged, and nothing else happens.
    readmes = Error('这些仓库里都没有 README');
    await fillDescription(f.store, empty, () => [m1], read, ask);
    assert.equal(empty.description, '');
    const calls = prompts.length;
    readmes = [{ name: 'x', text: 'y' }];
    answer = Error('模型服务返回 HTTP 500：boom');
    await fillDescription(f.store, empty, () => [m1], read, ask);
    assert.equal(empty.description, '');
    assert.equal(prompts.length, calls + 1);
    assert.deepEqual(
      f.store.data.logs.map((l) => [l.kind, l.level, l.message]),
      [
        ['项目', 'error', 'empty：未能从仓库生成描述，这些仓库里都没有 README'],
        ['项目', 'error', 'empty：未能从仓库生成描述，模型服务返回 HTTP 500：boom'],
      ],
    );
  } finally {
    f.close();
  }
});
test('a project has a name, a description, repositories, skills of the platform and a work mode, isolated unless given; its repositories are remote URLs of one form of git, without duplicates', () => {
  const repos = [
    'git@github.com:example/webapp.git',
    'https://github.com/bezhai/herdr-self',
    'ssh://git@host.example:2222/team/app.git',
    'git://host.example/team/lib.git',
  ];
  const { id, ...p } = normalizeProject(
    {
      name: ' webapp ',
      description: ' Webapp 的代码 ',
      repos: [...repos, 'https://github.com/example/webapp'],
      skills: ['helper', 'helper', 'deploy'],
      workMode: 'shared',
    },
    projectData(),
  );
  assert.match(id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(p, {
    name: 'webapp',
    description: 'Webapp 的代码',
    repos,
    skills: ['helper', 'deploy'],
    workMode: 'shared',
  });
  const { id: bareId, ...bare } = normalizeProject({ name: '助手' }, projectData());
  assert.deepEqual(bare, { name: '助手', description: '', repos: [], skills: [], workMode: 'isolated' });
  for (const name of ['', ' ', undefined, 'a'.repeat(61)])
    assert.throws(() => normalizeProject({ name }, projectData()), /字段为空或过长/);
  assert.throws(
    () => normalizeProject({ name: 'a', description: 'x'.repeat(501) }, projectData()),
    /^Error: 描述过长$/,
  );
  assert.throws(() => normalizeProject({ name: 'a', description: 5 }, projectData()), /^Error: 描述过长$/);
  for (const workMode of ['both', 'ISOLATED', '', null, ['shared'], 5])
    assert.throws(
      () => normalizeProject({ name: 'a', workMode }, projectData()),
      /^Error: 工作目录选项无效$/,
      String(workMode),
    );
  for (const repo of [
    '',
    '-oProxyCommand=x',
    'ext::sh -c id',
    '/srv/repo',
    '~/repo',
    'file:///srv/repo',
    'http://',
    'git@host',
    'a b',
    'https://host/a b',
    'https://host/a\nb',
    5,
    null,
  ])
    assert.throws(
      () => normalizeProject({ name: 'a', repos: [repo] }, projectData()),
      /^Error: 仓库地址无效$/,
      String(repo),
    );
  for (const repos of ['https://host/a', {}])
    assert.throws(() => normalizeProject({ name: 'a', repos }, projectData()), /^Error: 仓库地址无效$/);
  assert.throws(
    () =>
      normalizeProject({ name: 'a', repos: Array.from({ length: 21 }, (_, i) => `https://host/r${i}`) }, projectData()),
    /^Error: 仓库地址无效$/,
  );
  assert.throws(
    () => normalizeProject({ name: 'a', skills: ['helper', 'missing'] }, projectData()),
    /^Error: skill 不存在：missing$/,
  );
  assert.throws(() => normalizeProject({ name: 'a', skills: 'helper' }, projectData()), /^Error: skill 不存在：/);
});
test('the name of a project is unique; a project keeps its id, its work mode and its adopted directory unless the change contradicts it: repositories or isolated topics release the adopted directory', () => {
  const adopted = { machineId: 'm', dir: '~/code/projects' },
    first: Project = {
      id: 'p1',
      name: 'projects',
      description: '',
      repos: [],
      skills: [],
      workMode: 'shared',
      adopted,
    };
  assert.throws(() => normalizeProject({ name: 'projects' }, projectData([first])), /^Error: 已有同名的项目$/);
  assert.deepEqual(normalizeProject({ name: 'projects', description: '一组仓库' }, projectData([first]), first), {
    ...first,
    description: '一组仓库',
  });
  assert.deepEqual(normalizeProject({ name: 'projects', workMode: 'shared' }, projectData([first]), first), first);
  const repo = normalizeProject(
    { name: 'projects', repos: ['git@host.example:team/a.git'] },
    projectData([first]),
    first,
  );
  assert.deepEqual(
    [repo.id, repo.workMode, repo.repos, 'adopted' in repo],
    ['p1', 'shared', ['git@host.example:team/a.git'], false],
  );
  assert.equal(
    'adopted' in normalizeProject({ name: 'projects', workMode: 'isolated' }, projectData([first]), first),
    false,
  );
  assert.equal(normalizeProject({ name: 'projects', description: 'x' }, projectData([first]), first).adopted, adopted);
});
test('repositories are the same when their URLs name the same host and path whatever the form, and are named after the last part of the path', () => {
  const same = [
    'git@github.com:bezhai/herdr-self.git',
    'https://github.com/bezhai/herdr-self',
    'ssh://git@GitHub.com/bezhai/herdr-self.git/',
    'http://user@github.com:8080/bezhai/herdr-self.git',
  ];
  for (const url of same) assert.equal(repoKey(url), repoKey(same[0]), url);
  for (const url of [
    'git@github.com:bezhai/herdr.git',
    'git@github.com:other/herdr-self.git',
    'git@gitlab.com:bezhai/herdr-self.git',
  ])
    assert.notEqual(repoKey(url), repoKey(same[0]), url);
  for (const url of same) assert.equal(repoName(url), 'herdr-self', url);
  assert.equal(repoName('git@github.com:example/webapp.git'), 'webapp');
  assert.equal(uniqueName('webapp', []), 'webapp');
  assert.equal(uniqueName('webapp', ['webapp']), 'webapp 2');
  assert.equal(uniqueName('webapp', ['webapp', 'webapp 2', 'other']), 'webapp 3');
});
