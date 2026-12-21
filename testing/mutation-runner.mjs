import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const run = promisify(execFile);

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
              '--test-timeout=15000',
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
        const [rule, file, from, to, title, suite = defaultSuite] = rows[n - 1];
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
            ['--test', '--test-reporter=spec', '--test-timeout=15000', '--test-name-pattern=^' + title, suite],
            { cwd: dir, env: { ...process.env, TMPDIR: dir, HOME: dir, NO_COLOR: '1' }, timeout: 25000 },
          );
          console.error('survived', label);
        } catch (e) {
          const output = e.stdout + '\n' + e.stderr;
          if (
            e.code === 1 &&
            output.includes('✖ ' + title) &&
            !/timed out after|testTimeoutFailure|cancelledByParent|Promise resolution is still pending/i.test(output)
          ) {
            caught++;
            console.log('caught', label);
          } else console.error('invalid', label, output.slice(-550));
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
