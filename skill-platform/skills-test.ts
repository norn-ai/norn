import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { Store } from '../server/storage.ts';
import { frontmatter, skillLimit } from './skills.ts';
import { assert, encoded, skillsFixture, skillText, tree } from '../testing/fixtures.ts';
test('the platform keeps a skill as a directory of files under the state directory and only its index in the state file: the name, the description of its frontmatter, whether it is loaded by default and the digest of its files', () => {
  const f = skillsFixture();
  try {
    const files = encoded({ 'SKILL.md': skillText('alpha', '用来测试', 'secret-body\n'), 'ref/notes.md': 'notes\n' }),
      entry = f.skills.put('alpha', files);
    assert.deepEqual(entry, { name: 'alpha', description: '用来测试', preload: false, digest: entry.digest });
    assert.match(entry.digest, /^[0-9a-f]{64}$/);
    assert.deepEqual(f.store.data.skills, [entry]);
    assert.deepEqual(new Store(f.dir).data.skills, [entry]);
    assert.ok(!fs.readFileSync(path.join(f.dir, 'state.json'), 'utf8').includes('secret-body'));
    assert.deepEqual(tree(path.join(f.dir, 'skills', 'alpha')), {
      'SKILL.md': skillText('alpha', '用来测试', 'secret-body\n'),
      'ref/notes.md': 'notes\n',
    });
    assert.deepEqual(f.skills.read('alpha'), { ...entry, files });
    // The flag stays when the files are replaced; files that the new ones lack are gone, and the digest follows the content.
    f.skills.flag('alpha', true);
    const changed = f.skills.put('alpha', encoded({ 'SKILL.md': skillText('alpha', '改过') }));
    assert.deepEqual(changed, { name: 'alpha', description: '改过', preload: true, digest: changed.digest });
    assert.notEqual(changed.digest, entry.digest);
    assert.deepEqual(tree(path.join(f.dir, 'skills', 'alpha')), { 'SKILL.md': skillText('alpha', '改过') });
    assert.deepEqual(fs.readdirSync(path.join(f.dir, 'skills')), ['alpha']);
    // The index is in the order of the names; a skill goes with its files.
    f.skills.put('beta', encoded({ 'SKILL.md': skillText('beta', 'b') }));
    f.skills.put('a1', encoded({ 'SKILL.md': skillText('a1', 'a') }));
    assert.deepEqual(
      f.skills.list().map((s) => s.name),
      ['a1', 'alpha', 'beta'],
    );
    f.skills.flag('alpha', false);
    assert.equal(f.skills.list()[1].preload, false);
    f.skills.remove('alpha');
    assert.deepEqual(
      f.store.data.skills.map((s) => s.name),
      ['a1', 'beta'],
    );
    assert.deepEqual(fs.readdirSync(path.join(f.dir, 'skills')).sort(), ['a1', 'beta']);
    for (const run of [
      () => f.skills.read('alpha'),
      () => f.skills.remove('alpha'),
      () => f.skills.flag('alpha', true),
    ])
      assert.throws(run, /^Error: skill 不存在：alpha$/);
  } finally {
    f.close();
  }
});
test('the console writes the SKILL.md of a skill as text: a new skill has that file alone and refuses a name in use; an edit keeps the other files and refuses a skill that does not exist', () => {
  const f = skillsFixture();
  try {
    const entry = f.skills.save('gamma', skillText('gamma', 'g', '正文\n'), { create: true });
    assert.deepEqual(entry, { name: 'gamma', description: 'g', preload: false, digest: entry.digest });
    assert.deepEqual(tree(path.join(f.dir, 'skills', 'gamma')), { 'SKILL.md': skillText('gamma', 'g', '正文\n') });
    assert.throws(
      () => f.skills.save('gamma', skillText('gamma', 'g'), { create: true }),
      /^Error: skill 已存在：gamma$/,
    );
    f.skills.put('delta', encoded({ 'SKILL.md': skillText('delta', 'd'), 'scripts/run.sh': 'echo\n' }));
    f.skills.save('delta', skillText('delta', '改过'));
    assert.deepEqual(tree(path.join(f.dir, 'skills', 'delta')), {
      'SKILL.md': skillText('delta', '改过'),
      'scripts/run.sh': 'echo\n',
    });
    assert.throws(() => f.skills.save('none', skillText('none', 'n')), /^Error: skill 不存在：none$/);
    assert.deepEqual(
      f.skills.list().map((s) => s.name),
      ['delta', 'gamma'],
    );
  } finally {
    f.close();
  }
});
test('a skill is refused, and nothing changes, without a SKILL.md whose frontmatter names it as its directory and describes it, with a name or a path that is not allowed, with content that is not base64, or when its files hold more than the limit together', () => {
  const f = skillsFixture(),
    ok = skillText('alpha', 'a');
  try {
    for (const name of ['Alpha', '../x', 'a b', '-a', 'a-', 'a--b', 'a.b', '', 'a'.repeat(65)])
      assert.throws(
        () => f.skills.put(name, encoded({ 'SKILL.md': skillText(name, 'a') })),
        /^Error: skill 名称无效/,
        name,
      );
    for (const [files, error] of [
      [{}, /^Error: skill 缺少 SKILL\.md$/],
      [{ 'SKILL.md': '# alpha\n' }, /^Error: SKILL\.md 开头缺少 frontmatter/],
      [{ 'SKILL.md': '---\nname: alpha\ndescription: a\n' }, /^Error: SKILL\.md 开头缺少 frontmatter/],
      [
        { 'SKILL.md': skillText('beta', 'a') },
        /^Error: SKILL\.md 的 frontmatter 里 name 是 beta，必须和 skill 名称 alpha 一致$/,
      ],
      [
        { 'SKILL.md': skillText('', 'a') },
        /^Error: SKILL\.md 的 frontmatter 里 name 是空的，必须和 skill 名称 alpha 一致$/,
      ],
      [{ 'SKILL.md': '---\nname: alpha\n---\n' }, /^Error: SKILL\.md 的 frontmatter 缺少 description/],
      [
        { 'SKILL.md': skillText('alpha', 'x'.repeat(1025)) },
        /^Error: SKILL\.md 的 frontmatter 缺少 description，或者超过 1024 个字符$/,
      ],
      ...['../x', '/abs', 'a//b', './a', 'a/../b', '.herdr-bridge-skill'].map((p): [Record<string, string>, RegExp] => [
        { 'SKILL.md': ok, [p]: '' },
        new RegExp('^Error: 文件路径无效：' + p.replace(/[./]/g, '\\$&') + '$'),
      ]),
    ] satisfies [Record<string, string>, RegExp][])
      assert.throws(() => f.skills.put('alpha', encoded(files)), error, JSON.stringify(files).slice(0, 80));
    assert.throws(
      () => f.skills.put('alpha', { ...encoded({ 'SKILL.md': ok }), 'x.bin': 'not base64!' }),
      /^Error: 文件内容不是 base64：x\.bin$/,
    );
    for (const files of [null, [], 'x', { 'SKILL.md': 1 }])
      assert.throws(() => f.skills.put('alpha', files), /^Error: skill 的文件无效$/, JSON.stringify(files));
    const over = skillLimit - Buffer.byteLength(ok) + 1;
    assert.throws(
      () => f.skills.put('alpha', encoded({ 'SKILL.md': ok, big: 'x'.repeat(over) })),
      new RegExp(`^Error: skill 的文件合计 ${skillLimit + 1} 字节，超过上限 ${skillLimit} 字节$`),
    );
    assert.deepEqual(f.store.data.skills, []);
    assert.deepEqual(fs.existsSync(path.join(f.dir, 'skills')) ? fs.readdirSync(path.join(f.dir, 'skills')) : [], []);
    // Right at the limit is fine.
    assert.equal(f.skills.put('alpha', encoded({ 'SKILL.md': ok, big: 'x'.repeat(over - 1) })).name, 'alpha');
  } finally {
    f.close();
  }
});
test('the frontmatter of SKILL.md is read as far as skills write YAML there: plain, quoted and block values, values that go on in indented lines, and nested maps skipped', () => {
  const fields = (text: string) => {
    const r = frontmatter(text);
    return r && { name: r.name, description: r.description };
  };
  assert.deepEqual(fields('---\nname: a\ndescription: 一段 描述：带冒号\n---\nbody'), {
    name: 'a',
    description: '一段 描述：带冒号',
  });
  assert.deepEqual(fields('---\nname: "a"\ndescription: "say \\"hi\\": now"\n---\n'), {
    name: 'a',
    description: 'say "hi": now',
  });
  assert.deepEqual(fields("---\nname: 'a'\ndescription: 'it''s'\n---\n"), { name: 'a', description: "it's" });
  assert.deepEqual(
    fields(
      '---\nname: a\ndescription: >\n  line one\n  line two\nmetadata:\n  requires:\n    bins: ["x"]\n  description: inner\n---\n',
    ),
    { name: 'a', description: 'line one line two' },
  );
  assert.deepEqual(fields('---\nname: a\ndescription: |-\n  first\n  second\n---\n'), {
    name: 'a',
    description: 'first\nsecond',
  });
  assert.deepEqual(fields('---\nname: a\ndescription: starts here\n  and goes on\n---\n'), {
    name: 'a',
    description: 'starts here and goes on',
  });
  assert.deepEqual(fields('---\r\nname: a\r\ndescription: b\r\n---\r\nbody'), { name: 'a', description: 'b' });
  for (const text of ['no frontmatter', '---\nname: a\n', '\n---\nname: a\n---\n'])
    assert.equal(frontmatter(text), null, text);
});
test('a search finds the skills whose name, description or SKILL.md hold every word in any case, those with the words in the name or the description first', () => {
  const f = skillsFixture();
  try {
    f.skills.put('alpha', encoded({ 'SKILL.md': skillText('alpha', 'Deploy the service', 'uses kubectl\n') }));
    f.skills.put('beta', encoded({ 'SKILL.md': skillText('beta', '部署文档', 'Deploy notes\n') }));
    f.skills.put('gamma', encoded({ 'SKILL.md': skillText('gamma', 'other') }));
    f.skills.put('deploy-check', encoded({ 'SKILL.md': skillText('deploy-check', '检查') }));
    const names = (query: string) => f.skills.search(query).map((s) => s.name);
    assert.deepEqual(names('deploy'), ['alpha', 'deploy-check', 'beta']);
    assert.deepEqual(names(' DEPLOY   kubectl '), ['alpha']);
    assert.deepEqual(names('部署'), ['beta']);
    assert.deepEqual(names('none'), []);
    assert.deepEqual(f.skills.search('deploy')[0], f.skills.list()[0]);
    for (const query of ['', ' ', undefined, 1])
      assert.throws(() => f.skills.search(query), /^Error: 缺少要搜索的词$/, String(query));
  } finally {
    f.close();
  }
});
