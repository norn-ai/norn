import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { render, screen } from '@testing-library/react';
import { expect, test } from 'vitest';
import { MarkdownContent } from './MarkdownContent.tsx';

test('renders lists, fenced code blocks, inline code, and tables inside a scroll wrapper', () => {
  const markdown = [
    '- 第一项',
    '- **第二项** 和 `npm test`',
    '',
    '1. 步骤一',
    '2. 步骤二',
    '',
    '```ts',
    'const x = 1;',
    '```',
    '',
    '| 列一 | 列二 |',
    '| --- | --- |',
    '| 值一 | 值二 |',
  ].join('\n');

  const { container } = render(<MarkdownContent>{markdown}</MarkdownContent>);

  expect(container.querySelectorAll('ul li').length).toBe(2);
  expect(container.querySelectorAll('ol li').length).toBe(2);
  expect(container.querySelector('strong')?.textContent).toBe('第二项');
  expect(container.querySelector('code')?.textContent).toBe('npm test');
  expect(container.querySelector('pre code')?.textContent).toContain('const x = 1;');

  const table = container.querySelector('table');
  expect(table).toBeTruthy();
  expect(table?.closest('.markdown-table-wrap')).toBeTruthy();
  expect(screen.getByRole('columnheader', { name: '列一' })).toBeTruthy();
  expect(screen.getByRole('cell', { name: '值二' })).toBeTruthy();
});

test('renders raw HTML as literal text rather than DOM elements', () => {
  const rawHtml = '前置 <img src=x onerror=alert(1)> 与 <script>alert(2)</script>';
  const { container } = render(<MarkdownContent>{rawHtml}</MarkdownContent>);

  expect(container.querySelector('img')).toBeNull();
  expect(container.querySelector('script')).toBeNull();
  expect(container.textContent).toContain('<img src=x onerror=alert(1)>');
  expect(container.textContent).toContain('<script>alert(2)</script>');
});

test('allows only http, https, and mailto links in a new tab and renders javascript and relative links as plain text', () => {
  const markdown = [
    '[官网](https://example.com/docs)',
    '[旧站](http://example.org/help)',
    '[联系](mailto:dev@example.com)',
    '[脚本](javascript:alert(1))',
    '[绝对路径](/etc/hosts)',
    '[相对路径](./notes.md)',
    '[锚点](#section)',
  ].join('\n');

  const { container } = render(<MarkdownContent>{markdown}</MarkdownContent>);

  const links = screen.getAllByRole('link');
  expect(links.map((el) => el.textContent)).toEqual(['官网', '旧站', '联系']);

  for (const [name, href] of [
    ['官网', 'https://example.com/docs'],
    ['旧站', 'http://example.org/help'],
    ['联系', 'mailto:dev@example.com'],
  ]) {
    const link = screen.getByRole('link', { name });
    expect(link.getAttribute('href')).toBe(href);
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
  }

  expect(container.querySelectorAll('a').length).toBe(3);
  for (const label of ['脚本', '绝对路径', '相对路径', '锚点']) {
    expect(screen.queryByRole('link', { name: label })).toBeNull();
    expect(container.textContent).toContain(label);
  }
});

test('renders images as text description without creating any img element', () => {
  const markdown = '看图：![部署截图](/tmp/deploy.png) 以及 ![远程图](https://example.com/a.png)';
  const { container } = render(<MarkdownContent>{markdown}</MarkdownContent>);

  expect(container.querySelector('img')).toBeNull();
  expect(container.textContent).toContain('图片：部署截图（/tmp/deploy.png）');
  expect(container.textContent).toContain('图片：远程图（https://example.com/a.png）');
});

test('renders leading --- as normal Markdown body rather than frontmatter metadata', () => {
  const markdown = ['---', 'name: not-frontmatter', '---', '', '正文段落'].join('\n');
  const { container } = render(<MarkdownContent>{markdown}</MarkdownContent>);

  expect(container.querySelector('details.markdown-meta')).toBeNull();
  expect(container.querySelector('hr')).toBeTruthy();
  expect(container.textContent).toContain('name: not-frontmatter');
  expect(container.textContent).toContain('正文段落');
});

test('preserves single newlines as line breaks in paragraphs while keeping code blocks preformatted', () => {
  const css = readFileSync(join(import.meta.dirname, '../styles.css'), 'utf8');
  const style = document.createElement('style');
  style.textContent = css;
  document.head.appendChild(style);
  try {
    const markdown = '第一行\n第二行\n\n```\nline 1\n  line 2\n```';
    const { container } = render(<MarkdownContent>{markdown}</MarkdownContent>);

    const p = container.querySelector('p');
    expect(p?.textContent).toBe('第一行\n第二行');
    expect(window.getComputedStyle(p!).whiteSpace).toBe('pre-line');

    const code = container.querySelector('pre code');
    expect(code?.textContent).toBe('line 1\n  line 2\n');
    expect(window.getComputedStyle(code!).whiteSpace).toBe('pre');
  } finally {
    style.remove();
  }
});
