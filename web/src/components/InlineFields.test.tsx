import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, test, vi } from 'vitest';
import { InlineCheckGroup, InlineSelect, InlineSwitch, InlineText, InlineTextarea } from './InlineFields.tsx';
import { CreateFooter } from './MasterDetail.tsx';

test('InlineText keeps draft and shows inline-error when onSave rejects', async () => {
  const user = userEvent.setup();
  render(
    <InlineText fieldKey="t-1" ariaLabel="名称" value="old" onSave={() => Promise.reject(new Error('名称已存在'))} />,
  );
  await user.click(screen.getByRole('button', { name: '名称' }));
  const input = screen.getByLabelText<HTMLInputElement>('名称');
  await user.clear(input);
  await user.type(input, 'dup{Enter}');
  expect(await screen.findByText('名称已存在')).toBeTruthy();
  expect(screen.getByLabelText<HTMLInputElement>('名称').value).toBe('dup');
});

test('InlineTextarea keeps draft and shows inline-error when onSave rejects', async () => {
  const user = userEvent.setup();
  render(
    <InlineTextarea
      fieldKey="ta-1"
      ariaLabel="说明"
      value="hello"
      onSave={() => Promise.reject(new Error('内容过长'))}
    />,
  );
  await user.click(screen.getByRole('button', { name: '说明' }));
  const ta = screen.getByLabelText<HTMLTextAreaElement>('说明');
  await user.type(ta, ' world');
  await user.click(screen.getByRole('button', { name: '保存' }));
  expect(await screen.findByText('内容过长')).toBeTruthy();
  expect(screen.getByLabelText<HTMLTextAreaElement>('说明').value).toBe('hello world');
});

test('InlineSelect reverts to original value and reports error when onSave rejects', async () => {
  const user = userEvent.setup();
  const onError = vi.fn();
  render(
    <InlineSelect
      ariaLabel="模式"
      value="a"
      options={[
        { value: 'a', label: 'A' },
        { value: 'b', label: 'B' },
      ]}
      onSave={() => Promise.reject(new Error('不允许切换'))}
      onError={onError}
    />,
  );
  const select = screen.getByLabelText<HTMLSelectElement>('模式');
  await user.selectOptions(select, 'b');
  expect(onError).toHaveBeenCalledWith('不允许切换');
  expect(select.value).toBe('a');
});

test('InlineSwitch reverts checked state and reports error when onSave rejects', async () => {
  const user = userEvent.setup();
  const onError = vi.fn();
  render(
    <InlineSwitch
      label="成员可用"
      checked={true}
      onSave={() => Promise.reject(new Error('已被群固定，不能取消'))}
      onError={onError}
    />,
  );
  const sw = screen.getByRole('switch', { name: '成员可用' });
  await user.click(sw);
  expect(onError).toHaveBeenCalledWith('已被群固定，不能取消');
  expect(sw.getAttribute('aria-checked')).toBe('true');
});

test('InlineCheckGroup reverts selection and reports error when onSave rejects', async () => {
  const user = userEvent.setup();
  const onError = vi.fn();
  render(
    <InlineCheckGroup
      options={[
        { id: 's1', label: 'skill-a' },
        { id: 's2', label: 'skill-b' },
      ]}
      selected={['s1']}
      onSave={() => Promise.reject(new Error('保存 skill 失败'))}
      onError={onError}
    />,
  );
  const box = screen.getByLabelText<HTMLInputElement>('skill-b');
  await user.click(box);
  expect(onError).toHaveBeenCalledWith('保存 skill 失败');
  expect(box.checked).toBe(false);
});

test('CreateFooter disables submit when busy or invalid and displays error message', () => {
  const { rerender } = render(
    <CreateFooter canCreate={false} busy={false} error="" onCancel={vi.fn()} onCreate={vi.fn()} />,
  );
  expect(screen.getByRole<HTMLButtonElement>('button', { name: '创建' }).disabled).toBe(true);

  rerender(<CreateFooter canCreate={true} busy={true} error="" onCancel={vi.fn()} onCreate={vi.fn()} />);
  expect(screen.getByRole<HTMLButtonElement>('button', { name: '创建' }).disabled).toBe(true);
  expect(screen.getByRole<HTMLButtonElement>('button', { name: '取消' }).disabled).toBe(true);

  rerender(<CreateFooter canCreate={true} busy={false} error="名称重复" onCancel={vi.fn()} onCreate={vi.fn()} />);
  expect(screen.getByRole('alert').textContent).toBe('名称重复');
  expect(screen.getByRole<HTMLButtonElement>('button', { name: '创建' }).disabled).toBe(false);
});
