import { isRecord, line } from '../store/core.ts';
import type { Decided, Who, NewTodo, Link } from './store.ts';

export const nameOf = (v: unknown) => line(v, '任务名称', 16);
export const labelOf = (v: unknown) => line(v, '会话名称', 16);
export const goalOf = (v: unknown) => line(v, '目标', 500);
export const idOf = (v: unknown) => line(v, 'ID', 128);
export const answerOf = (v: unknown) => (v === undefined ? undefined : line(v, '回答', 2000));
export const conventionOf = (v: unknown) => line(v, '约定', 500);
function urlOf(v: unknown) {
  const url = line(v, '链接', 2048);
  if (!URL.canParse(url) || !/^https?:\/\//i.test(url)) throw Error('链接要用 http:// 或 https:// 开头');
  return url;
}
export function whoText(who: Who) {
  if (who.kind === 'person') return who.name;
  return who.kind === 'owner' ? '所有者' : 'Agent';
}
// What says of a decision by convention who took it, in place of the owner.
export const decidedText = ({ by, convention }: Decided) =>
  `${by === 'resident' ? '常驻 Agent' : 'Agent'} 按约定决定：${convention}`;
export function linkOf(v: unknown): Link {
  if (!isRecord(v)) throw Error('请写链接和名称');
  return { title: line(v.title, '链接名称', 60), url: urlOf(v.url) };
}
export function todoOf(v: Record<string, unknown>, who: Who, topicId?: string): NewTodo {
  if (who.kind === 'person' && who.name === '未定') throw Error('负责人没定，请记为所有者的待办，由所有者决定谁来做');
  const todo: NewTodo = { who, text: line(v.text, '待办'), ...(topicId && { topicId }) };
  if (v.url !== undefined) todo.url = urlOf(v.url);
  if (v.options !== undefined) {
    if (!Array.isArray(v.options) || !v.options.length || v.options.length > 10)
      throw Error('待办可以给 1 到 10 个选项');
    todo.options = v.options.map((x) => line(x, '选项', 100));
  }
  return todo;
}
