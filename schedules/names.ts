import { clip } from '../feishu/request-cards.ts';
// How people and agents call a schedule. People read its name: whoever makes a schedule gives it a short one, such as 每日站会提醒, and
// the cards and notices about it use it, since its id means nothing to them. Agents read the name and the first characters of the id, which
// norn schedule takes. norn schedule loads this module too, so it imports nothing but the clip of request-cards.ts.

// The longest name, in characters: a name stands in the title and the subtitle of a card and in the list of a chat, where a longer one is cut.
export const nameLength = 20;

// The first 8 characters of the id of schedule s, which norn schedule takes for the whole id.
export const short = (s: { id: string }) => s.id.slice(0, 8);

// The name of schedule s as people read it: the name that it was given, or for one without, made before schedules had names or in the
// console without one, the first line of its task that is not blank, cut to nameLength. Nothing is stored for one without: what its task
// says is the best name it has, and it follows the task when the task changes.
export function scheduleName(s: { name?: string; task: string }) {
  if (s.name) return s.name;
  const firstLine = s.task
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line !== '');
  return clip(firstLine ?? '', nameLength);
}

// Schedule s as an agent reads it, by its name and the first characters of its id, for example 「每日站会提醒」（a1b2c3d4）.
export const named = (s: { id: string; name?: string; task: string }) => `「${scheduleName(s)}」（${short(s)}）`;

// A name that was given, trimmed; throws with what to change when it is empty, has more than one line or is longer than nameLength.
export function checkName(name: unknown) {
  const trimmed = typeof name === 'string' ? name.trim() : '';
  if (!trimmed) throw Error(`名称不能为空，请给一个最多 ${nameLength} 个字的名称`);
  if (/[\r\n]/.test(trimmed)) throw Error('名称只能写一行');
  const length = [...trimmed].length;
  if (length > nameLength) throw Error(`名称最多 ${nameLength} 个字，现在有 ${length} 个字，请改短`);
  return trimmed;
}
