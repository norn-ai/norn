import type { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../store/sqlite.ts';
import { choicesText, definitionsIn, labelOf, ownSource, type Definition } from './definitions.ts';

// The settings of norn and of the programs that work with it (see docs/setup.md, 「设置」), in tables of their own inside tasks.db. A value is
// read from there whenever something asks for it, so a change counts from the next use on, and nobody may keep one from earlier. Only values
// that somebody changed are stored, with the source of the setting: whatever is stored for a setting that is not declared, or no longer
// allows the value, has no effect, and stays for a release that knows it. A release from before the settings does not touch the tables.

export type Setting = Definition & {
  value: string;
  // norn, or the program that defined the setting.
  source: string;
  // When and by whom the value was changed last, in words for the owner; missing while the setting follows its default.
  changed?: { at: number; by: string };
};
type Declared = Definition & { source: string };

const schema = `
create table if not exists setting_values(
 source text not null,key text not null,value text not null,changedAt integer not null,changedBy text not null,
 primary key(source,key));
create table if not exists setting_sources(source text primary key,settings text not null);
`;

// K are the keys of own, the settings that norn declares.
export class Settings<K extends string> {
  readonly #db: DatabaseSync;
  readonly #own: ReadonlyMap<string, Declared>;
  readonly #now: () => number;
  readonly #log: (message: string) => void;
  constructor(
    path: string,
    { own, now = Date.now, log }: { own: readonly Definition<K>[]; now?: () => number; log: (message: string) => void },
  ) {
    this.#own = new Map(own.map((definition) => [definition.key, { ...definition, source: ownSource }]));
    this.#now = now;
    this.#log = log;
    this.#db = openDatabase(path);
    this.#db.exec(schema);
  }
  close(): void {
    this.#db.close();
  }

  // Whether the setting key of norn is on now.
  isOn(key: K): boolean {
    return this.#read(this.#own.get(key)!).value === 'on';
  }
  // Every setting with its value now: those of norn first, then those of each other source.
  list(): Setting[] {
    return this.#declared().map((declared) => this.#read(declared));
  }

  // Switches must also take effect when changed by a command, without waiting for a polling interval.
  onChange?: (setting: Setting) => void;

  // Changes setting key to value, for by, who is named to the owner. previous is the value until now. What is no change leaves everything as
  // it is, also that nobody changed the setting. Throws, with what there is to choose from, for a setting or a value that does not exist.
  set(key: unknown, value: unknown, by: string): { setting: Setting; previous: string } {
    const all = this.#declared();
    const declared = all.find((x) => x.key === key);
    if (!declared) {
      const known = all.map((x) => x.key).join('、');
      throw Error(`没有「${typeof key === 'string' ? key : ''}」这项设置，现有的设置：${known}`);
    }
    const before = this.#read(declared);
    const chosen = declared.values.find((x) => x.value === value)?.value;
    if (chosen === undefined)
      throw Error(`「${declared.name}」（${declared.key}）的取值只能是 ${choicesText(declared.values)}`);
    if (chosen === before.value) return { setting: before, previous: before.value };
    this.#db
      .prepare('insert or replace into setting_values(source,key,value,changedAt,changedBy) values(?,?,?,?,?)')
      .run(declared.source, declared.key, chosen, this.#now(), by);
    const setting = this.#read(declared);
    this.#logChange(before, setting, by);
    this.onChange?.(setting);
    return { setting, previous: before.value };
  }

  // Takes the settings of a program outside norn, all of them, in place of those that it defined before, and returns them. A value that was
  // changed stays when the new definition still has its setting and allows it, and is gone otherwise, so that it cannot come back with
  // another meaning. Throws for a request with anything wrong in it, or with a key of another source, and then nothing changes.
  define(request: Record<string, unknown>): Setting[] {
    const { source, definitions } = definitionsIn(request);
    const others = this.#declared().filter((x) => x.source !== source);
    for (const { key } of definitions) {
      const taken = others.find((x) => x.key === key);
      if (taken) throw Error(`设置 ${key} 已经由来源 ${taken.source} 登记，换一个键`);
    }
    const before = new Map(this.#ofSource(source).map((setting) => [setting.key, setting]));
    this.#replace(source, definitions);
    const settings = this.#ofSource(source);
    for (const setting of settings) {
      const earlier = before.get(setting.key);
      if (earlier && earlier.value !== setting.value) this.#logChange(earlier, setting, `来源 ${source} 重新登记`);
    }
    return settings;
  }
  #replace(source: string, definitions: Definition[]): void {
    const db = this.#db;
    db.exec('begin immediate');
    try {
      db.prepare('insert or replace into setting_sources(source,settings) values(?,?)').run(
        source,
        JSON.stringify(definitions),
      );
      for (const { key, value } of db.prepare('select key,value from setting_values where source=?').all(source)) {
        const kept = definitions.find((x) => x.key === key)?.values.some((x) => x.value === value);
        if (!kept) db.prepare('delete from setting_values where source=? and key=?').run(source, key);
      }
      db.exec('commit');
    } catch (e) {
      db.exec('rollback');
      throw e;
    }
  }

  // What is declared now. norn may declare a key by now that a program defined before: that one does not count any more.
  #declared(): Declared[] {
    const rows = this.#db.prepare('select source,settings from setting_sources order by source').all();
    const outside = rows.flatMap(({ source, settings }) =>
      (JSON.parse(String(settings)) as Definition[]).map((x): Declared => ({ ...x, source: String(source) })),
    );
    return [...this.#own.values(), ...outside.filter(({ key }) => !this.#own.has(key))];
  }
  #ofSource(source: string): Setting[] {
    return this.list().filter((setting) => setting.source === source);
  }
  #read(declared: Declared): Setting {
    const { source, key, values } = declared;
    const row = this.#db
      .prepare('select value,changedAt,changedBy from setting_values where source=? and key=?')
      .get(source, key);
    if (!row || !values.some(({ value }) => value === row.value)) return { ...declared, value: declared.default };
    return {
      ...declared,
      value: String(row.value),
      changed: { at: Number(row.changedAt), by: String(row.changedBy) },
    };
  }
  #logChange(before: Setting, after: Setting, by: string): void {
    const [from, to] = [before, after].map(({ values, value }) => labelOf(values, value));
    this.#log(`「${after.name}」（${after.key}）从「${from}」改为「${to}」：${by}`);
  }
}
