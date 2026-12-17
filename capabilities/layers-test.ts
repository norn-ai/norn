import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { assert, bridgeDir } from '../testing/fixtures.ts';

// The layers from the bottom up, each by its directories and files (see docs/sessions.md): the runtime layer, with the runtimes that the
// clients drive and the side of the releases that runs on the machines (the launcher, the installed releases, the following of the control
// plane's release and the norn wrapper); the session layer; the capability layer; the plugins; and the entry, with the norn command and
// the side of the releases that runs on the control plane (its updates, GitHub and the packing in CI). store/ and testing/ are in no
// layer: docs/sessions.md says what that leaves unchecked. Tests are left out, since they build the layers above around what they test.
const layers = [
  [
    'machines',
    'runtimes',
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

// Every module that file imports, by its path relative to the repository: static imports, type-only ones among them, and dynamic ones.
function importsOf(file: string) {
  const text = fs.readFileSync(path.join(bridgeDir, file), 'utf8');
  const specifiers = [...text.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|^import\s+)['"]([^'"]+)['"]/gm)].map((m) => m[1]);
  return specifiers
    .filter((specifier) => specifier.startsWith('.'))
    .map((specifier) => path.relative(bridgeDir, path.resolve(bridgeDir, path.dirname(file), specifier)));
}

// The source files of directory dir and of the directories in it, by their path relative to the repository, without tests.
function sourcesOf(dir: string): string[] {
  return fs.readdirSync(path.join(bridgeDir, dir), { withFileTypes: true }).flatMap((entry) => {
    const name = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourcesOf(name);
    return /\.(ts|mjs|mts)$/.test(entry.name) && !/-test\.ts$/.test(entry.name) ? [name] : [];
  });
}

// The source files of every directory that a layer names a part of, so that a file added there is checked too.
const directories = [...new Set(layers.flat().map((entry) => entry.split('/')[0]))];
const sources = directories.flatMap(sourcesOf);

test('every source file of a directory that the layers name is in exactly one layer', () => {
  const unplaced = sources.filter((file) => layerOf(file) === -1);
  const twice = sources.filter(
    (file) => layers.filter((layer) => layer.some((entry) => names(entry, file))).length > 1,
  );
  assert.deepEqual([unplaced, twice], [[], []]);
});

test('no layer imports from a layer above it: the runtime layer from the session layer, the capability layer, the plugins or the entry; the session layer from the capability layer, the plugins or the entry; the capability layer from the plugins or the entry; the plugins from the entry', () => {
  const violations: string[] = [];
  for (const file of sources) {
    const layer = layerOf(file);
    for (const imported of importsOf(file)) {
      if (layerOf(imported) > layer) violations.push(`${file} imports ${imported}`);
    }
  }
  assert.deepEqual(violations, []);
});
