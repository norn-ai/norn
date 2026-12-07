import { expect, test } from 'vitest';
import { parseSkillMarkdownFrontmatter, parseSkillNameFromSkillMd } from './frontmatter.ts';

test('parseSkillMarkdownFrontmatter returns empty meta and original body when there is no frontmatter', () => {
  const content = '# Title\n\nSome body text.';
  expect(parseSkillMarkdownFrontmatter(content)).toEqual({
    meta: [],
    body: content,
  });
});

test('parseSkillMarkdownFrontmatter extracts top-level key-value pairs and strips leading blank lines from body', () => {
  const content = [
    '---',
    'name: notes-search',
    'description: 通过接口搜索文档内容。',
    '---',
    '',
    '# 文档搜索',
    '',
    '正文内容',
  ].join('\n');
  const result = parseSkillMarkdownFrontmatter(content);
  expect(result.meta).toEqual([
    ['name', 'notes-search'],
    ['description', '通过接口搜索文档内容。'],
  ]);
  expect(result.body).toBe('# 文档搜索\n\n正文内容');
});

test('parseSkillMarkdownFrontmatter skips indented, list, and valueless lines inside frontmatter', () => {
  const content = [
    '---',
    'name: foo',
    'metadata:',
    '  nested: value',
    '- list item',
    'tags:',
    '  - a',
    '  - b',
    '---',
    'body',
  ].join('\n');
  const result = parseSkillMarkdownFrontmatter(content);
  expect(result.meta).toEqual([['name', 'foo']]);
  expect(result.body).toBe('body');
});

test('parseSkillMarkdownFrontmatter strips frontmatter from body even when every key is skipped', () => {
  const content = ['---', 'metadata:', '  nested: value', '---', 'body only'].join('\n');
  expect(parseSkillMarkdownFrontmatter(content)).toEqual({
    meta: [],
    body: 'body only',
  });
});

test('parseSkillMarkdownFrontmatter treats content without a closing --- as having no frontmatter', () => {
  const content = '---\nname: foo\nno closing line here';
  expect(parseSkillMarkdownFrontmatter(content)).toEqual({
    meta: [],
    body: content,
  });
});

test('parseSkillMarkdownFrontmatter handles CRLF line endings', () => {
  const content = '---\r\nname: foo\r\ndescription: bar\r\n---\r\nbody line\r\n';
  const result = parseSkillMarkdownFrontmatter(content);
  expect(result.meta).toEqual([
    ['name', 'foo'],
    ['description', 'bar'],
  ]);
  expect(result.body).toBe('body line\r\n');
});

test('parseSkillMarkdownFrontmatter strips matching leading and trailing quotes from values', () => {
  const content = [
    '---',
    'name: "quoted value"',
    "description: 'single quoted'",
    'unquoted: plain',
    '---',
    'body',
  ].join('\n');
  const result = parseSkillMarkdownFrontmatter(content);
  expect(result.meta).toEqual([
    ['name', 'quoted value'],
    ['description', 'single quoted'],
    ['unquoted', 'plain'],
  ]);
});

test('parseSkillNameFromSkillMd extracts the frontmatter name', () => {
  const text = '---\nname: my-skill\ndescription: 演示\n---\n\n# 正文';
  expect(parseSkillNameFromSkillMd(text)).toBe('my-skill');
});

test('parseSkillNameFromSkillMd tolerates quoted values and CRLF', () => {
  expect(parseSkillNameFromSkillMd('---\r\nname: "quoted-skill"\r\n---\r\nbody')).toBe('quoted-skill');
  expect(parseSkillNameFromSkillMd("---\nname: 'single-quoted'\n---\n")).toBe('single-quoted');
});

test('parseSkillNameFromSkillMd returns null without frontmatter or name', () => {
  expect(parseSkillNameFromSkillMd('# 没有 frontmatter')).toBeNull();
  expect(parseSkillNameFromSkillMd('---\ndescription: 只有描述\n---\nbody')).toBeNull();
  expect(parseSkillNameFromSkillMd('')).toBeNull();
});

test('parseSkillNameFromSkillMd ignores nested or indented name lines', () => {
  const text = ['---', 'metadata:', '  name: nested-should-not-match', 'name: top-level', '---', 'body'].join('\n');
  expect(parseSkillNameFromSkillMd(text)).toBe('top-level');
});
