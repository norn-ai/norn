import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { assert, bridgeDir } from '../testing/fixtures.ts';
import { parsers } from 'prettier/plugins/typescript';
// From bottom to top, machines, runtimes and machine-side releases run agents, sessions coordinate their work,
// capabilities provide shared services, and the feature directories implement plugins. Server, bin and control-plane
// releases compose them at entry. Every layer needs store primitives, so store sits at the bottom and may only
// import itself and external dependencies. Even a runtime import would couple all its callers to a domain.
const commands = new Set([
  'goals/command.ts',
  'settings/command.ts',
  'knowledge/command.ts',
  'tasks/task-command.ts',
  'messages/message-command.ts',
  'schedules/schedule-command.ts',
  'skill-platform/skill-command.ts',
]);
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
  ['topics', 'feishu', 'asks', 'schedules', 'messages', 'tasks', 'goals', 'knowledge', 'skill-platform', 'settings'],
  [
    ...commands,
    'server',
    'plugin-host',
    'bin',
    'releases/norn-command.ts',
    'releases/updates.ts',
    'releases/runtime-updates.ts',
    'releases/github.ts',
    'releases/pack.ts',
  ],
];

// The layer of file, by its path relative to the repository: the index of the layer that names the file or a directory that it is in, -1
// for a file of no layer.
function layerOf(file: string) {
  return layers.findIndex((layer) => layer.some((entry) => names(entry, file)));
}

// Whether entry of a layer, a directory or a file, names file.
const names = (entry: string, file: string) =>
  file === entry || (!commands.has(file) && file.startsWith(entry + path.sep));

// Entry points retain the dependency and record boundaries of their plugins.
// Only their explicitly named machine operations have an exception.
const plugin = (file: string) => layerOf(file) === 3 || commands.has(file);

const loaders = new Set(['require', 'getBuiltinModule', 'createRequire', '_load', 'registerHooks']);
const literal = (node: any) =>
  node?.type === 'TemplateLiteral' && !node.expressions.length ? node.quasis[0].value.cooked : node?.value;
async function importsOf(file: string, text: string, declaration?: string) {
  // Server and bin compose the application and may use Node loaders. Plugins,
  // commands and shared layers cannot supply each other with unchecked imports.
  const guarded = layerOf(file) < 4 || commands.has(file);
  let configuredImportAvailable = file === 'machines/runtime-client.ts' || file === 'machines/owner-channel-client.ts';
  const imports: { target: string; symbols: string[] }[] = [];
  function visit(node: any) {
    if (!node || typeof node !== 'object') return;
    // Check the loader itself, before an alias can hide the eventual target.
    // Lower layers cannot supply plugins with a loader through a re-export.
    if (
      guarded &&
      ((node.type === 'MemberExpression' &&
        node.object?.name === 'module' &&
        (node.computed ? literal(node.property) : node.property.name) === 'register') ||
        (node.type === 'Identifier' && loaders.has(node.name)) ||
        (node.type === 'MemberExpression' && node.computed && loaders.has(literal(node.property))) ||
        (node.type === 'Property' && loaders.has(literal(node.key))))
    )
      imports.push({ target: '<module loader>', symbols: [] });
    const specifier = literal(node.source);
    if (guarded && node.type === 'ImportExpression' && typeof specifier !== 'string') {
      // Only these two clients load the configured implementation from disk.
      if (configuredImportAvailable && text.slice(...node.range) === 'import(pathToFileURL(file).href)')
        configuredImportAvailable = false;
      else imports.push({ target: '<dynamic>', symbols: [] });
    }
    if (
      guarded &&
      (specifier === 'node:module' || specifier === 'module') &&
      (!node.specifiers?.length ||
        node.specifiers.some(
          (item: any) =>
            item.type !== 'ImportSpecifier' ||
            ['Module', 'createRequire', 'default', 'register', 'registerHooks'].includes(
              item.imported.name ?? item.imported.value,
            ),
        ))
    )
      imports.push({ target: '<module loader>', symbols: [] });
    if (
      typeof specifier === 'string' &&
      (specifier.startsWith('.') || specifier.startsWith('/') || /^file:/i.test(specifier))
    ) {
      const url = new URL(specifier, pathToFileURL(path.join(bridgeDir, file)));
      const target = path.relative(bridgeDir, fileURLToPath(url));
      // Namespace and default imports have only a local name, never a permitted export name.
      const symbols = (node.specifiers ?? []).map((item: any) =>
        item.type === 'ImportSpecifier'
          ? (item.imported.name ?? item.imported.value)
          : item.type === 'ExportSpecifier'
            ? item.local.name
            : '*',
      );
      imports.push({ target, symbols });
    }
    for (const value of Object.values(node)) visit(value);
  }
  const tree = await parsers.typescript.parse(text, { filepath: file } as import('prettier').ParserOptions);
  if (declaration) {
    const entry = tree.body
      .flatMap((statement: any) => statement.declarations ?? [])
      .find((d: any) => d.id?.name === declaration);
    assert.ok(entry?.init, declaration);
    visit(entry.init);
  } else visit(tree);
  return imports;
}

// This guard catches accidental imports, not deliberate code execution. It does
// not resolve symlinks, bare packages planted in tasks/node_modules, data URLs
// or Worker programs. Reflect.get and concatenated property names are outside
// this static check. Record ownership checks cover named bindings only, not
// namespace member access or qualified import() types.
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
const checked = new Set(sources);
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
    if (!checked.has(target) || layerOf(target) < 0 || layerOf(target) > (plugin(file) ? 3 : layerOf(file)))
      return true;
    if (layerOf(target) === 0 && !names('store', target)) {
      if (layerOf(file) === 3) return true;
      if (commands.has(file)) {
        if (target === 'machines/client.ts')
          return (
            !symbols.length || symbols.some((n) => !['clientSocket', 'sender', 'consoleApi', 'Output'].includes(n))
          );
        if (target === 'machines/command-agent.ts')
          return !symbols.length || symbols.some((n) => !['locate'].includes(n));
        return !(
          file === 'skill-platform/skill-command.ts' &&
          target === 'machines/machine.ts' &&
          symbols.length === 1 &&
          symbols[0] === 'environments'
        );
      }
    }
    if (names('store', file) && !names('store', target)) return true;
    if (plugin(file) && layerOf(target) === 3 && file.split('/')[0] !== target.split('/')[0])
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

test('only registered machine commands may use local command interfaces', async () => {
  for (const file of [
    'goals/command.ts',
    'settings/command.ts',
    'knowledge/command.ts',
    'tasks/task-command.ts',
    'messages/message-command.ts',
    'schedules/schedule-command.ts',
    'skill-platform/skill-command.ts',
  ]) {
    assert.equal(layerOf(file), 4);
    assert.deepEqual(await violations(file, "import {sender} from '../machines/client.ts'"), []);
    assert.deepEqual(await violations(file, "import {consoleApi} from '../machines/client.ts'"), []);
    assert.equal((await violations(file, "import {serve} from '../machines/client.ts'")).length, 1);
    assert.equal((await violations(file, "import '../machines/link.ts'")).length, 1);
    assert.equal((await violations(file, "import {skillMark} from '../machines/machine.ts'")).length, 1);
  }
  assert.deepEqual(await violations('tasks/example.ts', "import '../store/core.ts'"), []);
});

test('plugin dependencies cannot bypass the capability and session interfaces', async () => {
  for (const source of [
    "import {attachmentFolder} from '../machines/machine.ts'",
    "export * from '../runtimes/herdr/herdr.ts'",
    "import type {Machine} from '../machines/contracts.ts'",
    "type T=import('../machines/link.ts').ClientApi",
    "import '../releases/release.ts'",
    "import('../machines/link.ts')",
    'import(`../machines/link.ts`)',
    'import(variable)',
    "require('../machines/client.ts')",
    "import './task-command.ts'",
    "import '../knowledge/command.ts'",
  ])
    assert.equal((await violations('tasks/new-command.ts', source)).length, 1, source);
});

test('commands keep plugin ownership and cannot depend on other entry points', async () => {
  for (const file of commands) {
    const other = file.startsWith('schedules/') ? 'tasks' : 'schedules';
    assert.deepEqual(await violations(file, "import type {Schedule} from '../schedules/contracts.ts'"), []);
    for (const target of [
      other + '/storage.ts',
      'server/storage.ts',
      'releases/norn-command.ts',
      'knowledge/command.ts',
    ]) {
      assert.equal((await violations(file, "import '../" + target + "'")).length, 1, file + ' -> ' + target);
    }
  }
  assert.equal(
    (await violations('tasks/task-command.ts', "import type {Schedule} from '../schedules/schedules.ts'")).length,
    1,
  );
});

test('the local name of an import cannot authorize a namespace or default import', async () => {
  const file = 'skill-platform/skill-command.ts';
  assert.deepEqual(await violations(file, "import {environments as local} from '../machines/machine.ts'"), []);
  for (const clause of ['* as environments', 'environments', '{skillMark as environments}']) {
    assert.equal((await violations(file, 'import ' + clause + " from '../machines/machine.ts'")).length, 1, clause);
  }
});

test('plugins cannot load unchecked sources, local loaders or runtime URLs', async () => {
  for (const file of ['tasks/task-command.ts', 'tasks/storage.ts']) {
    for (const source of [
      "import {createRequire as load} from 'node:module';load(import.meta.url)('../machines/link.ts')",
      "import * as m from 'module';m.createRequire(import.meta.url)('../machines/link.ts')",
      "process.getBuiltinModule('module').createRequire(import.meta.url)('../machines/link.ts')",
      "export * from './helper-test.ts'",
      "export * from './.secret/index.ts'",
      "import '../store/.local.ts'",
      "import '" + path.join(bridgeDir, 'machines/machine.ts') + "'",
      "import '" + new URL('../machines/machine.ts', import.meta.url).href + "'",
      "import '../%6dachines/machine.ts'",
    ])
      assert.ok((await violations(file, source)).length, source);
  }
});

test('machine command exceptions match exactly the plugin commands dispatched by norn', async () => {
  const file = 'releases/norn-command.ts';
  const text = fs.readFileSync(path.join(bridgeDir, file), 'utf8');
  const targets = (await importsOf(file, text, 'defaultCommands'))
    .map((i) => i.target)
    .filter((t) => t !== 'machines/service-command.ts');
  assert.deepEqual(targets.sort(), [...commands].sort());
});

test('plugins cannot acquire a module loader through aliases or lower layers', async () => {
  for (const [file, source] of [
    ['topics/x.ts', "import {Module} from 'node:module';Module.createRequire(import.meta.url)('../machines/link.ts')"],
    [
      'topics/x.ts',
      "const load=process.getBuiltinModule;load('module').createRequire(import.meta.url)('../machines/link.ts')",
    ],
    ['topics/x.ts', "const {getBuiltinModule: get}=process;get('module')"],
    ['topics/x.ts', "process['getBuiltinModule']('node:module')"],
    ['topics/x.ts', "const {'getBuiltinModule':get}=process;get('module')"],
    ['capabilities/x.ts', "export { createRequire as loader } from 'node:module'"],
    ['capabilities/x.ts', "import {createRequire as c} from 'module';export {c}"],
    ['topics/x.cts', "module.require('../machines/link.ts')"],
    ['topics/x.cts', "const load=require;load('../machines/link.ts')"],
  ])
    assert.ok((await violations(file, source)).length, source);
});

test('plugins and their shared dependencies cannot expose indirect loaders', async () => {
  for (const [file, source] of [
    ['topics/x.ts', 'process[`getBuiltinModule`]("module")'],
    ['topics/x.cts', "module.constructor._load('../machines/link.ts')"],
    ['tasks/x.ts', "import 'FILE:" + new URL('../machines/link.ts', import.meta.url).pathname + "'"],
    ['topics/x.ts', "import {registerHooks as install} from 'node:module'"],
    ['machines/x.ts', 'export const load=(url:string)=>import(url)'],
    ['runtimes/x.ts', 'export const load=(url:string)=>import(url)'],
    ['machines/runtime-client.ts', 'export const load=(url:string)=>import(url)'],
    [
      'machines/runtime-client.ts',
      'const create=await import(pathToFileURL(file).href);export const load=(file:string)=>import(pathToFileURL(file).href)',
    ],
    ['topics/x.ts', "import {register as install} from 'node:module'"],
    ['topics/x.cts', "module.register('./hooks.js')"],
    ['capabilities/x.ts', 'export const load=(url:string)=>import(url)'],
    ['sessions/x.ts', 'export const load=(url:string)=>import(url)'],
  ])
    assert.ok((await violations(file, source)).length, source);
});

test('server and bin can use built-in loaders and ordinary require properties', async () => {
  for (const file of ['server/x.ts', 'bin/x.ts'])
    assert.deepEqual(await violations(file, "const opts={require:true};process.getBuiltinModule('node:fs')"), []);
});

test('package exports require self-reference resolution before use', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(bridgeDir, 'package.json'), 'utf8'));
  assert.equal(
    Object.hasOwn(manifest, 'exports'),
    false,
    'Resolve package self-references in the layer check before adding exports',
  );
});

test('package imports require subpath resolution in this layer check before use', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(bridgeDir, 'package.json'), 'utf8'));
  assert.equal(
    Object.hasOwn(manifest, 'imports'),
    false,
    'Resolve package.json imports in the layer check before adding subpath aliases',
  );
});

test('the external plugin API and host belong to the entry layer', () => {
  for (const file of ['plugin-host/api.ts', 'plugin-host/plugins.ts']) {
    assert.ok(checked.has(file), file);
    assert.equal(layerOf(file), layerOf('server/server.ts'));
  }
});
