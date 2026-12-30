import { isRecord, line } from '../store/core.ts';

// What a setting is: one of a few values, which the owner changes while norn runs. norn declares its own in own-settings.ts, and a program
// outside norn hands in its own through the interface (see Settings.define), in the same shape.

export type Choice = { value: string; label: string };
// name and about are for the owner to read; about says what each value does. default counts until somebody changes the setting.
export type Definition<K extends string = string> = {
  key: K;
  name: string;
  about: string;
  values: readonly Choice[];
  default: string;
};

// The source of the settings that norn declares itself.
export const ownSource = 'norn';

// Keys and sources are typed on a command line and read in logs, so they are short names without spaces or capitals.
function nameOf(value: unknown, what: string): string {
  if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(value))
    throw Error(`${what}只能用小写字母、数字和连字符，以字母或数字开头，最多 64 个字符`);
  return value;
}

function repeated(list: string[]): string | undefined {
  return list.find((x, i) => list.indexOf(x) !== i);
}

function choicesOf(given: unknown, key: string): Choice[] {
  if (!Array.isArray(given) || given.length < 2) throw Error(`设置 ${key} 至少要有两个取值`);
  const choices = given.map((choice): Choice => {
    if (!isRecord(choice)) throw Error(`设置 ${key} 的每个取值要写成 {value, label}`);
    const { value, label } = choice;
    if (typeof value !== 'string' || !/^\S{1,64}$/.test(value))
      throw Error(`设置 ${key} 的取值要是 1 到 64 个字符，不含空格`);
    return { value, label: line(label, `设置 ${key} 的取值 ${value} 的名称`, 40) };
  });
  const twice = repeated(choices.map(({ value }) => value));
  if (twice !== undefined) throw Error(`设置 ${key} 的取值 ${twice} 写了两次`);
  return choices;
}

function definitionOf(given: unknown): Definition {
  if (!isRecord(given)) throw Error('每项设置要写成 {key, name, about, values, default}');
  const key = nameOf(given.key, '设置的键');
  const values = choicesOf(given.values, key);
  const initial = values.find(({ value }) => value === given.default);
  if (!initial) throw Error(`设置 ${key} 的默认值要是它的取值之一：${choicesText(values)}`);
  return {
    key,
    name: line(given.name, `设置 ${key} 的名称`, 60),
    about: line(given.about, `设置 ${key} 的说明`, 500),
    values,
    default: initial.value,
  };
}

// The source and the settings of a request of a program outside norn. Throws for the first thing that is wrong with it.
export function definitionsIn(request: Record<string, unknown>): { source: string; definitions: Definition[] } {
  const source = nameOf(request.source, '来源');
  if (source === ownSource) throw Error('来源不能是 norn，那是 norn 自己的设置');
  if (!Array.isArray(request.settings)) throw Error('settings 应为数组，写上这个来源的全部设置');
  const definitions = request.settings.map(definitionOf);
  const twice = repeated(definitions.map(({ key }) => key));
  if (twice !== undefined) throw Error(`设置 ${twice} 写了两次`);
  return { source, definitions };
}

// The label of value among choices, and all the choices, as people read them.
export const labelOf = (choices: readonly Choice[], value: string) =>
  choices.find((choice) => choice.value === value)?.label ?? value;
export const choicesText = (choices: readonly Choice[]) =>
  choices.map(({ value, label }) => `${value}（${label}）`).join('、');
