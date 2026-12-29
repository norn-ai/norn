import { execFileSync } from 'node:child_process';
import { test } from 'node:test';

test('Herdr live handoff guards and failure handling', () => {
  execFileSync('python3', ['-B', 'handoff_test.py'], {
    cwd: import.meta.dirname,
    env: { PATH: process.env.PATH },
  });
});
