import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, test, vi } from 'vitest';
import { MarkdownSection } from './MarkdownSection.tsx';

test('renders GFM markdown including bold, table, code, blockquote, and external links in view mode', () => {
  const markdown = [
    '# 标题',
    '',
    '- **陈帆**：研发负责人',
    '- 行内代码 `npm test`',
    '',
    '> 引用说明',
    '',
    '```ts',
    'const x = 1;',
    '```',
    '',
    '| 列一 | 列二 |',
    '| --- | --- |',
    '| 值一 | 值二 |',
    '',
    '[文档](https://example.com/docs)',
  ].join('\n');

  const { container } = render(
    <MarkdownSection title="正文" fieldKey="md-1" ariaLabel="正文" value={markdown} onSave={vi.fn()} />,
  );

  expect(screen.getByRole('heading', { level: 1, name: '标题' })).toBeTruthy();
  const strong = container.querySelector('strong');
  expect(strong?.textContent).toBe('陈帆');
  expect(container.querySelector('code')?.textContent).toBe('npm test');
  expect(container.querySelector('pre code')?.textContent).toContain('const x = 1;');
  expect(container.querySelector('blockquote')?.textContent).toContain('引用说明');

  const table = container.querySelector('table');
  expect(table).toBeTruthy();
  expect(table?.closest('.markdown-table-wrap')).toBeTruthy();
  expect(screen.getByRole('columnheader', { name: '列一' })).toBeTruthy();
  expect(screen.getByRole('cell', { name: '值二' })).toBeTruthy();

  const link = screen.getByRole('link', { name: '文档' });
  expect(link.getAttribute('href')).toBe('https://example.com/docs');
  expect(link.getAttribute('target')).toBe('_blank');
  expect(link.getAttribute('rel')).toBe('noopener noreferrer');

  expect(screen.queryByRole('textbox')).toBeNull();
});

test('renders raw HTML as literal text rather than DOM elements', () => {
  const rawHtml = '前置 <img src=x onerror=alert(1)> 与 <script>alert(2)</script>';
  const { container } = render(
    <MarkdownSection title="正文" fieldKey="md-html" ariaLabel="正文" value={rawHtml} onSave={vi.fn()} />,
  );

  expect(container.querySelector('img')).toBeNull();
  expect(container.querySelector('script')).toBeNull();
  expect(container.textContent).toContain('<img src=x onerror=alert(1)>');
  expect(container.textContent).toContain('<script>alert(2)</script>');
});

test('shows placeholder text when value is empty', () => {
  render(
    <MarkdownSection
      title="正文"
      fieldKey="md-empty"
      ariaLabel="正文"
      value=""
      placeholder="写清背景、细节和适用条件"
      onSave={vi.fn()}
    />,
  );

  expect(screen.getByText('写清背景、细节和适用条件')).toBeTruthy();
});

test('enters edit mode on clicking 编辑, saves changes via onSave, and returns to view mode', async () => {
  const user = userEvent.setup();
  const onSave = vi.fn().mockResolvedValue(undefined);
  const onDirtyChange = vi.fn();

  const { rerender, container } = render(
    <MarkdownSection
      title="正文"
      fieldKey="md-save"
      ariaLabel="正文"
      value="原始内容"
      onSave={onSave}
      onDirtyChange={onDirtyChange}
    />,
  );

  await user.click(screen.getByRole('button', { name: '编辑' }));
  expect(screen.queryByRole('button', { name: '编辑' })).toBeNull();

  const textarea = screen.getByLabelText<HTMLTextAreaElement>('正文');
  expect(textarea.value).toBe('原始内容');

  await user.clear(textarea);
  await user.type(textarea, '**更新后**');
  expect(onDirtyChange).toHaveBeenCalledWith('md-save', true);

  await user.click(screen.getByRole('button', { name: '保存' }));
  expect(onSave).toHaveBeenCalledWith('**更新后**');
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.getByRole('button', { name: '编辑' })).toBeTruthy();

  rerender(
    <MarkdownSection
      title="正文"
      fieldKey="md-save"
      ariaLabel="正文"
      value="**更新后**"
      onSave={onSave}
      onDirtyChange={onDirtyChange}
    />,
  );
  expect(container.querySelector('strong')?.textContent).toBe('更新后');
});

test('cancels editing without calling onSave and preserves original content', async () => {
  const user = userEvent.setup();
  const onSave = vi.fn();
  const onDirtyChange = vi.fn();

  const { container } = render(
    <MarkdownSection
      title="正文"
      fieldKey="md-cancel"
      ariaLabel="正文"
      value="**保留内容**"
      onSave={onSave}
      onDirtyChange={onDirtyChange}
    />,
  );

  await user.click(screen.getByRole('button', { name: '编辑' }));
  const textarea = screen.getByLabelText<HTMLTextAreaElement>('正文');
  await user.type(textarea, ' 临时修改');
  await user.click(screen.getByRole('button', { name: '取消' }));

  expect(onSave).not.toHaveBeenCalled();
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(container.querySelector('strong')?.textContent).toBe('保留内容');
  expect(container.textContent).not.toContain('临时修改');
  expect(onDirtyChange).toHaveBeenLastCalledWith('md-cancel', false);
});

test('keeps draft and shows inline error when onSave rejects', async () => {
  const user = userEvent.setup();
  render(
    <MarkdownSection
      title="正文"
      fieldKey="md-err"
      ariaLabel="正文"
      value="hello"
      onSave={() => Promise.reject(new Error('保存失败'))}
    />,
  );

  await user.click(screen.getByRole('button', { name: '编辑' }));
  const textarea = screen.getByLabelText<HTMLTextAreaElement>('正文');
  await user.type(textarea, ' world');
  await user.click(screen.getByRole('button', { name: '保存' }));

  expect(await screen.findByText('保存失败')).toBeTruthy();
  expect(screen.getByLabelText<HTMLTextAreaElement>('正文').value).toBe('hello world');
});

test('returns to view mode when fieldKey changes (switching items)', async () => {
  const user = userEvent.setup();
  const { rerender, container } = render(
    <MarkdownSection title="正文" fieldKey="item-1" ariaLabel="正文" value="条目一" onSave={vi.fn()} />,
  );

  await user.click(screen.getByRole('button', { name: '编辑' }));
  expect(screen.getByLabelText('正文')).toBeTruthy();

  rerender(<MarkdownSection title="正文" fieldKey="item-2" ariaLabel="正文" value="**条目二**" onSave={vi.fn()} />);

  expect(screen.queryByRole('textbox')).toBeNull();
  expect(container.querySelector('strong')?.textContent).toBe('条目二');
});

test('renders leading frontmatter as a collapsible Metadata panel open by default instead of heading and hr', () => {
  const skillDoc = [
    '---',
    'name: deploy-notes',
    'description: 发布前检查清单',
    '---',
    '',
    '# 发布步骤',
    '',
    '先看 **CI**。',
  ].join('\n');

  const { container } = render(
    <MarkdownSection title="SKILL.md" fieldKey="skill-fm" ariaLabel="SKILL.md" value={skillDoc} onSave={vi.fn()} />,
  );

  const panel = container.querySelector<HTMLDetailsElement>('details.markdown-meta');
  expect(panel).toBeTruthy();
  expect(panel?.open).toBe(true);
  expect(screen.getByText('Metadata (2)')).toBeTruthy();
  expect(container.querySelector('dt')?.textContent).toBe('name');
  expect(container.querySelector('dd')?.textContent).toBe('deploy-notes');
  expect(panel?.textContent).toContain('description');
  expect(panel?.textContent).toContain('发布前检查清单');

  expect(container.querySelector('hr')).toBeNull();
  expect(container.querySelector('h2')).toBeNull();
  expect(screen.getByRole('heading', { level: 1, name: '发布步骤' })).toBeTruthy();
  expect(container.querySelector('strong')?.textContent).toBe('CI');
});

test('keeps --- in the middle of the body rendered as a horizontal rule', () => {
  const doc = [
    '---',
    'name: deploy-notes',
    'description: 发布前检查清单',
    '---',
    '',
    '第一段',
    '',
    '---',
    '',
    '第二段',
  ].join('\n');

  const { container } = render(
    <MarkdownSection title="SKILL.md" fieldKey="skill-hr" ariaLabel="SKILL.md" value={doc} onSave={vi.fn()} />,
  );

  expect(screen.getByText('Metadata (2)')).toBeTruthy();
  expect(container.querySelectorAll('hr').length).toBe(1);
  expect(screen.getByText('第一段')).toBeTruthy();
  expect(screen.getByText('第二段')).toBeTruthy();
});

test('hides Metadata panel when frontmatter has no top-level key-value pairs while stripping it from body', () => {
  const doc = ['---', 'metadata:', '  nested: value', '---', '', '正文内容'].join('\n');
  const { container } = render(
    <MarkdownSection title="SKILL.md" fieldKey="skill-empty-fm" ariaLabel="SKILL.md" value={doc} onSave={vi.fn()} />,
  );

  expect(container.querySelector('details.markdown-meta')).toBeNull();
  expect(container.querySelector('hr')).toBeNull();
  expect(screen.getByText('正文内容')).toBeTruthy();
});

test('does not treat --- in a body without leading frontmatter as frontmatter', () => {
  const doc = ['第一段', '', '---', '', '第二段'].join('\n');
  const { container } = render(
    <MarkdownSection title="正文" fieldKey="body-hr" ariaLabel="正文" value={doc} onSave={vi.fn()} />,
  );

  expect(container.querySelector('details.markdown-meta')).toBeNull();
  expect(container.querySelectorAll('hr').length).toBe(1);
});

test('renders leading --- as body when frontmatter parsing is disabled', () => {
  const doc = ['---', 'name: deploy-notes', '---', '', '正文内容'].join('\n');
  const { container } = render(
    <MarkdownSection title="说明" fieldKey="no-fm" ariaLabel="说明" value={doc} frontmatter={false} onSave={vi.fn()} />,
  );

  expect(container.querySelector('details.markdown-meta')).toBeNull();
  expect(container.querySelector('hr')).toBeTruthy();
  expect(container.textContent).toContain('name: deploy-notes');
  expect(container.textContent).toContain('正文内容');
});

test('disables javascript and relative links and does not load images in view mode', () => {
  const doc = '[点我](javascript:alert(1)) [本地](/tmp/a.txt) ![图](/tmp/x.png) [官网](https://example.com)';
  const { container } = render(
    <MarkdownSection title="正文" fieldKey="md-safe" ariaLabel="正文" value={doc} onSave={vi.fn()} />,
  );

  expect(container.querySelector('img')).toBeNull();
  expect(container.querySelectorAll('a').length).toBe(1);
  expect(screen.getByRole('link', { name: '官网' }).getAttribute('href')).toBe('https://example.com');
  expect(container.textContent).toContain('点我');
  expect(container.textContent).toContain('本地');
  expect(container.textContent).toContain('图片：图（/tmp/x.png）');
});
