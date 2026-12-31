import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { KnowledgeStore } from './knowledge.ts';
import type { KnowledgeActor } from './knowledge.ts';
import { ApiKnowledge } from './api-knowledge.ts';
import { Store } from '../server/storage.ts';

// The commands of an entry: before which commands an agent has to have read it (see before-command.ts for what happens then).

const owner: KnowledgeActor = { kind: 'owner' };
const release = {
  base: '发布',
  title: '发布一次发完所有机房',
  summary: '用合并发布，不要逐个机房发。',
  body: '运行 deployctl release 时带上 --all-zones。',
  kind: 'convention',
  confidence: 'confirmed',
};

function fixture(t: test.TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'norn-entry-commands-'));
  const store = new Store(dir);
  const file = path.join(dir, 'tasks.db');
  const ks = new KnowledgeStore(file);
  ks.saveBase({ name: '发布' });
  t.after(() => {
    ks.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, file, ks, api: new ApiKnowledge(store.knowledge, ks) };
}

test('an entry keeps the commands before which it must be read, single-spaced and each once; a change replaces all of them, one that names none keeps them, and an entry without any has an empty list', (t) => {
  const { ks } = fixture(t);
  const added = ks.addEntry(
    { ...release, commands: ['  deployctl   release ', 'deployctl release', 'deployctl rollback'] },
    owner,
  );
  assert.deepEqual(added.commands, ['deployctl release', 'deployctl rollback']);
  assert.deepEqual(ks.getEntry(added.id).commands, ['deployctl release', 'deployctl rollback']);

  assert.deepEqual(ks.updateEntry(added.id, { body: '改了正文' }, owner).commands, added.commands);
  assert.deepEqual(ks.updateEntry(added.id, { commands: ['deployctl ship'] }, owner).commands, ['deployctl ship']);
  assert.deepEqual(ks.updateEntry(added.id, { commands: [] }, owner).commands, []);

  const plain = ks.addEntry({ ...release, title: '没有命令' }, owner);
  assert.deepEqual(ks.getEntry(plain.id).commands, []);
});

test('commands are seen in lists and searches, and each change of them in the history, before and after', (t) => {
  const { ks } = fixture(t);
  const { id } = ks.addEntry({ ...release, commands: ['deployctl release'] }, owner);
  ks.updateEntry(id, { commands: ['deployctl ship'] }, owner);

  assert.deepEqual(ks.listEntries({}).entries[0].commands, ['deployctl ship']);
  assert.deepEqual(ks.searchEntries({ query: '机房' })[0].commands, ['deployctl ship']);
  const [changed, created] = ks.listRevisions({ entryId: id });
  assert.deepEqual([changed.before?.commands, changed.after?.commands], [['deployctl release'], ['deployctl ship']]);
  assert.deepEqual(created.after?.commands, ['deployctl release']);
});

test('commands that could never match are refused with the reason, and nothing is written', (t) => {
  const { ks } = fixture(t);
  const add = (commands: unknown) => () => ks.addEntry({ ...release, commands }, owner);
  assert.throws(add('deployctl release'), /列表/);
  assert.throws(add(['   ']), /不能为空/);
  assert.throws(add([7]), /文字/);
  // What a shell reads as the end of a command never stands inside one.
  for (const joined of ['deployctl login && deployctl release', 'deployctl release; ls', 'deployctl list | head'])
    assert.throws(add([joined]), /每条命令分开写/, joined);
  assert.throws(add(['deployctl ' + 'x'.repeat(200)]), /200/);
  assert.throws(add(Array.from({ length: 21 }, (_, i) => `deployctl step-${i}`)), /20/);
  assert.equal(ks.listEntries({}).total, 0);
});

test('an import gives an entry its commands, and one that does not name them keeps what the entry has', (t) => {
  const { ks } = fixture(t);
  const importer: KnowledgeActor = { kind: 'import', source: 'notes' };
  const item = { ...release, externalKey: 'notes/1' };
  const commandsNow = () => ks.listEntries({}).entries[0].commands;
  assert.equal(ks.importEntries([{ ...item, commands: ['deployctl release'] }], importer).created, 1);
  assert.deepEqual(commandsNow(), ['deployctl release']);

  assert.equal(ks.importEntries([item], importer).unchanged, 1);
  assert.equal(ks.importEntries([{ ...item, body: '新的正文' }], importer).updated, 1);
  assert.deepEqual(commandsNow(), ['deployctl release']);
  assert.equal(ks.importEntries([{ ...item, body: '新的正文', commands: [] }], importer).updated, 1);
  assert.deepEqual(commandsNow(), []);
});

test('the console writes the commands of an entry and reads them back with the entry, in its lists and in its history', (t) => {
  const { api } = fixture(t);
  const { entry } = api.saveEntry({ ...release, commands: ['deployctl release'] });
  assert.deepEqual(entry.commands, ['deployctl release']);
  assert.deepEqual(api.saveEntry({ id: entry.id, commands: ['deployctl ship'] }).entry.commands, ['deployctl ship']);

  assert.deepEqual(api.readEntry(entry.id).entry.commands, ['deployctl ship']);
  assert.deepEqual(api.listEntries(new URLSearchParams()).entries[0].commands, ['deployctl ship']);
  const { revisions } = api.listRevisions(new URLSearchParams({ entryId: entry.id }));
  assert.deepEqual(revisions[0].after?.commands, ['deployctl ship']);
});

test('a database of a release before commands opens with its entries and their history, which have none, and takes commands from then on', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'norn-entry-commands-old-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'tasks.db');
  const today = new KnowledgeStore(file);
  today.saveBase({ name: '发布' });
  const { id } = today.addEntry(release, owner);
  today.close();
  // As the release before left it: without the column, and without the field in what the history recorded.
  const old = new DatabaseSync(file);
  old.exec('alter table knowledge_entries drop column commands');
  old.exec("update knowledge_revisions set after_data = json_remove(after_data, '$.commands')");
  old.close();

  const ks = new KnowledgeStore(file);
  t.after(() => ks.close());
  assert.deepEqual(ks.getEntry(id).commands, []);
  assert.deepEqual(ks.listRevisions({ entryId: id })[0].after?.commands, []);
  assert.deepEqual(ks.updateEntry(id, { commands: ['deployctl release'] }, owner).commands, ['deployctl release']);
});
