import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { assert, bridgeDir } from '../testing/fixtures.ts';

// The layers import downward only: the runtime layer (machines/) imports nothing of the layers above it, the session layer nothing of the
// capability layer or the plugins, and the capability layer nothing of the plugins, so that what an upper layer is never leaks into what it
// relies on (see docs/sessions.md). The entry (server/, bin/) is above them all. Tests are left out, since they build the layers above
// around what they test.
const layers = [
  ['machines'],
  ['sessions'],
  ['capabilities'],
  ['topics', 'feishu', 'asks', 'schedules', 'messages', 'tasks', 'knowledge', 'skill-platform'],
  ['server', 'bin'],
];

// Every module that file imports, by its path relative to the repository: static imports, type-only ones among them, and dynamic ones.
function importsOf(file: string) {
  const text = fs.readFileSync(file, 'utf8');
  const specifiers = [...text.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|^import\s+)['"]([^'"]+)['"]/gm)].map((m) => m[1]);
  return specifiers
    .filter((specifier) => specifier.startsWith('.'))
    .map((specifier) => path.relative(bridgeDir, path.resolve(path.dirname(file), specifier)));
}

// The source files of directory dir and of the directories in it, by their path relative to the repository, without tests.
function sourcesOf(dir: string): string[] {
  return fs.readdirSync(path.join(bridgeDir, dir), { withFileTypes: true }).flatMap((entry) => {
    const name = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourcesOf(name);
    return /\.(ts|mjs|mts)$/.test(entry.name) && !/-test\.ts$/.test(entry.name) ? [name] : [];
  });
}

test('no layer imports from a layer above it: the runtime layer from the session layer, the capability layer, the plugins or the entry; the session layer from the capability layer, the plugins or the entry; the capability layer from the plugins or the entry', () => {
  const violations: string[] = [];
  layers.slice(0, 3).forEach((layer, index) => {
    const above = layers.slice(index + 1).flat();
    for (const dir of layer) {
      for (const file of sourcesOf(dir)) {
        for (const imported of importsOf(path.join(bridgeDir, file))) {
          if (above.includes(imported.split(path.sep)[0])) violations.push(`${file} imports ${imported}`);
        }
      }
    }
  });
  assert.deepEqual(violations, []);
});
