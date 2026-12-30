import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const run = promisify(execFile);

// The file of the durable runtime tests that holds the tests whose title starts with title.
export function durableSuite(title) {
  const dir = path.resolve(import.meta.dirname, '../runtimes/herdr');
  const found = fs.readdirSync(dir).filter((file) => {
    if (!/^durable-runtime-.*-test\.ts$/.test(file)) return false;
    const source = fs.readFileSync(path.join(dir, file), 'utf8');
    return [...source.matchAll(/^\s*test\(\s*['`]([^'`$]*)/gm)].some(([, name]) => name.startsWith(title));
  });
  if (found.length !== 1) throw Error('expected one durable runtime suite for ' + title + ', found ' + found.join(' '));
  return 'runtimes/herdr/' + found[0];
}

// Resolve the selected assertion against the unmodified suite, so moving a
// test doesn't invalidate the list. Reject ambiguous or missing selectors.
function assertionLocation(dir, suite, title, selector) {
  const lines = fs.readFileSync(path.join(dir, suite), 'utf8').split('\n');
  const start = lines.findIndex((line) => {
    const match = line.match(/^\s*test\('([^']+)'/);
    return match && (match[1].startsWith(title) || title.startsWith(match[1]));
  });
  if (start < 0) throw Error('unknown test ' + title);
  const found = [];
  let assertion;
  for (let i = start + 1; i < lines.length && !/^\s*test\(/.test(lines[i]); i++) {
    if (lines[i].includes('assert.')) assertion = i + 1;
    if (lines[i].includes(selector) && assertion) found.push(assertion);
  }
  if (found.length !== 1) throw Error(title + ' ambiguous or missing assertion: ' + selector);
  return '/' + suite + ':' + found[0] + ':';
}

export async function audit(rows, defaultSuite) {
  const root = path.resolve(import.meta.dirname, '..');
  const requested = process.argv.slice(2).map(Number);
  if (requested.some((n) => !Number.isInteger(n) || !rows[n - 1])) throw Error('unknown row');
  const pending = rows.map((_, i) => i + 1).filter((n) => !requested.length || requested.includes(n));
  const count = pending.length;
  let caught = 0;
  async function worker(baseline) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mut-'));
    try {
      fs.cpSync(root, dir, {
        recursive: true,
        filter: (p) => !['.git', 'node_modules', 'dist'].includes(path.basename(p)),
      });
      fs.symlinkSync(path.join(root, 'node_modules'), path.join(dir, 'node_modules'), 'dir');
      if (baseline) {
        const suites = new Map();
        for (const n of pending) {
          const [, , , , title, suite = defaultSuite] = rows[n - 1];
          if (!suites.has(suite)) suites.set(suite, new Set());
          suites.get(suite).add(title);
        }
        for (const [suite, titles] of suites) {
          const { stdout } = await run(
            process.execPath,
            [
              '--test',
              '--test-reporter=spec',
              '--test-timeout=30000',
              '--test-name-pattern=^(' + [...titles].join('|') + ')',
              suite,
            ],
            { cwd: dir, env: { ...process.env, TMPDIR: dir, HOME: dir, NO_COLOR: '1' }, timeout: 60000 },
          );
          for (const title of titles) if (!stdout.includes('✔ ' + title)) throw Error('missing baseline ' + title);
          console.log('baseline', suite);
        }
        return;
      }
      while (pending.length) {
        const n = pending.shift();
        const [rule, file, from, to, title, suite = defaultSuite, selector] = rows[n - 1];
        const site = selector && assertionLocation(dir, suite, title, selector);
        const target = path.join(dir, file),
          source = fs.readFileSync(target, 'utf8');
        const label = n + ' G' + rule + ' ' + file + ' ' + title;
        if (source.split(from).length !== 2) {
          console.error('unmatched', label);
          continue;
        }
        fs.writeFileSync(target, source.replace(from, to));
        try {
          await run(
            process.execPath,
            ['--test', '--test-reporter=spec', '--test-timeout=30000', '--test-name-pattern=^' + title, suite],
            { cwd: dir, env: { ...process.env, TMPDIR: dir, HOME: dir, NO_COLOR: '1' }, timeout: 40000 },
          );
          console.error('survived', label);
        } catch (e) {
          const output = e.stdout + '\n' + e.stderr;
          const failure = output.slice(output.lastIndexOf('✖ ' + title));
          const expected =
            !site ||
            (failure.includes('AssertionError [ERR_ASSERTION]') &&
              failure.split('generatedMessage:')[0].includes(site));
          if (
            expected &&
            e.code === 1 &&
            output.includes('✖ ' + title) &&
            !/timed out after|testTimeoutFailure|cancelledByParent|Promise resolution is still pending/i.test(output)
          ) {
            caught++;
            console.log('caught', label);
          } else console.error('invalid', label, site, failure.slice(0, 550));
        } finally {
          fs.writeFileSync(target, source);
        }
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  await worker(true);
  await Promise.all(Array.from({ length: Math.min(count, 4) }, () => worker(false)));
  console.log(caught + '/' + count);
  if (caught !== count) process.exitCode = 1;
}
