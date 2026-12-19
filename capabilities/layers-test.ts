import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { assert, bridgeDir } from '../testing/fixtures.ts';
import { parsers } from 'prettier/plugins/typescript';
// From bottom to top, machines, runtimes and machine-side releases run agents, sessions coordinate their work,
// capabilities provide shared services, and the feature directories implement plugins. Server, bin and control-plane
// releases compose them at entry. Every layer needs store primitives, so store sits at the bottom and may only
// import itself and external dependencies. Even a runtime import would couple all its callers to a domain.
const layers = [
  [
    'store',
    'machines',
    'runtimes',
    'releases/state-dir.ts',
    'releases/launcher.mts',
    'releases/release.ts',
    'releases/follow.ts',
    'releases/norn-wrapper.ts',
  ],
  ['sessions'],
  ['capabilities'],
  ['topics', 'feishu', 'asks', 'schedules', 'messages', 'tasks', 'knowledge', 'skill-platform'],
  ['server', 'bin', 'releases/norn-command.ts', 'releases/updates.ts', 'releases/github.ts', 'releases/pack.ts'],
];

// The layer of file, by its path relative to the repository: the index of the layer that names the file or a directory that it is in, -1
// for a file of no layer.
function layerOf(file: string) {
  return layers.findIndex((layer) => layer.some((entry) => names(entry, file)));
}

// Whether entry of a layer, a directory or a file, names file.
const names = (entry: string, file: string) => file === entry || file.startsWith(entry + path.sep);

async function importsOf(file: string, text: string) {
  const imports: { target: string; symbols: string[] }[] = [];
  function visit(node: any) {
    if (!node || typeof node !== 'object') return;
    const source = node.source;
    const specifier =
      source?.type === 'TemplateLiteral' && !source.expressions.length ? source.quasis[0].value.cooked : source?.value;
    if (typeof specifier === 'string' && specifier.startsWith('.'))
      imports.push({
        target: path.normalize(path.join(path.dirname(file), specifier)),
        symbols: (node.specifiers ?? []).map((item: any) => item.imported?.name ?? item.local.name),
      });
    for (const value of Object.values(node)) visit(value);
  }
  visit(await parsers.typescript.parse(text, { filepath: file } as import('prettier').ParserOptions));
  return imports;
}

// Check the repository independently of the layer list so a new backend directory cannot escape the test.
// The worktree task runs as a Herdr plugin outside the norn backend, just as web runs in the browser.
const excluded = new Set(['web', 'testing', 'plugins/worktree-task']);
function sourcesOf(dir: string): string[] {
  return fs.readdirSync(path.join(bridgeDir, dir), { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory())
      return entry.name.startsWith('.') || entry.name === 'node_modules' || excluded.has(file) ? [] : sourcesOf(file);
    return /\.[cm]?[jt]sx?$/.test(file) && !/[.-]test\./.test(file) ? [file] : [];
  });
}
const sources = sourcesOf('');
test('the Herdr worktree plugin is outside the backend', () => {
  assert.equal(
    sources.some((file) => names('plugins/worktree-task', file)),
    false,
  );
});
test('every backend source is classified exactly once', () => {
  assert.deepEqual(
    sources.filter((file) => layers.flat().filter((entry) => names(entry, file)).length !== 1),
    [],
  );
});

// Published records have one import path even when a plugin also exposes operations in other files.
const records = new Map<string, string>();
for (const file of sources.filter((file) => layerOf(file) === 3 && /\/(contracts|resident-types)\.ts$/.test(file))) {
  const text = fs.readFileSync(path.join(bridgeDir, file), 'utf8');
  for (const [, name] of text.matchAll(/^export (?:type|const) (\w+)/gm)) records.set(name, file);
}
async function violations(file: string, text: string) {
  return (await importsOf(file, text)).filter(({ target, symbols }) => {
    if (layerOf(target) < 0 || layerOf(target) > layerOf(file)) return true;
    if (names('store', file) && !names('store', target)) return true;
    if (layerOf(file) === 3 && layerOf(target) === 3 && file.split('/')[0] !== target.split('/')[0])
      return (
        target.endsWith('/storage.ts') || symbols.some((name) => records.has(name) && records.get(name) !== target)
      );
    return false;
  });
}

test('dependencies point downwards and owner storage stays private', async () => {
  const errors: string[] = [];
  for (const file of sources) {
    const text = fs.readFileSync(path.join(bridgeDir, file), 'utf8');
    for (const { target } of await violations(file, text)) errors.push(file + ' imports ' + target);
  }
  assert.deepEqual(errors, []);
});

test('storage, type imports, re-exports, side effects and dynamic imports obey the same boundaries', async () => {
  for (const [file, source] of [
    ['store/core.ts', "import '../machines/link.ts'"],
    ['store/core.ts', "export {x} from '../topics/topics.ts'"],
    ['capabilities/projects.ts', "import type {Binding} from '../feishu/contracts.ts'"],
    ['topics/topics.ts', "import( '../server/storage.ts' )"],
    ['topics/topics.ts', "import type {ScheduleStore} from '../schedules/storage.ts'"],
    ['topics/topics.ts', "import type {Schedule} from '../schedules/schedules.ts'"],
    ['machines/link.ts', "type T=import('../unknown/file.ts').T"],
  ])
    assert.equal((await violations(file, source)).length, 1, source);
});
