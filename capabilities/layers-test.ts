import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { assert, bridgeDir } from '../testing/fixtures.ts';

// The layers below the plugins name no plugin: the capability layer and the session layer import nothing from the directories of the
// plugins, so that what a plugin is never leaks into what every plugin relies on (see docs/sessions.md). Their tests are left out, since
// they build the plugins around what they test.
const lowerLayers = ['capabilities', 'sessions'];
const pluginDirectories = ['topics', 'feishu', 'asks', 'schedules', 'messages', 'tasks', 'knowledge'];

// Every module that file imports, by its path relative to the repository: static imports, type-only ones among them, and dynamic ones.
function importsOf(file: string) {
  const text = fs.readFileSync(file, 'utf8');
  const specifiers = [...text.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|^import\s+)['"]([^'"]+)['"]/gm)].map((m) => m[1]);
  return specifiers
    .filter((specifier) => specifier.startsWith('.'))
    .map((specifier) => path.relative(bridgeDir, path.resolve(path.dirname(file), specifier)));
}

test('nothing in the capability layer or the session layer imports from the directory of a plugin', () => {
  const violations: string[] = [];
  for (const layer of lowerLayers) {
    for (const name of fs.readdirSync(path.join(bridgeDir, layer))) {
      if (!/\.(ts|mjs)$/.test(name) || /-test\.ts$/.test(name)) continue;
      const file = path.join(bridgeDir, layer, name);
      for (const imported of importsOf(file)) {
        const top = imported.split(path.sep)[0];
        if (pluginDirectories.includes(top)) violations.push(`${layer}/${name} imports ${imported}`);
      }
    }
  }
  assert.deepEqual(violations, []);
});
