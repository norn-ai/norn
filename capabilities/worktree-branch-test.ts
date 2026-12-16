import test from 'node:test';
import {
  namingPrompt,
  parseBranch,
  validBranch,
  branchOf,
  branchFromText,
  randomBranch,
  continueBranch,
  worktreePath,
} from './worktree-branch.mjs';
import { assert } from '../testing/fixtures.ts';
test("worktree branches: an answer names a branch only with a valid BRANCH= line, and that of claude (as the worktree-task plugin asks it) also only with a clean exit, the fallback looks like Herdr's names, and the worktree of a branch is beside its repository with / as -", () => {
  assert.equal(parseBranch('x\nBRANCH=feat/a-b c\nBRANCH=fix/z'), 'feat/a-b');
  assert.equal(parseBranch('nothing'), undefined);
  for (const b of ['feat/add-login', 'fix/a1', 'style/x']) assert.ok(validBranch(b), b);
  for (const b of [
    'feature/x',
    'feat/',
    'feat/Add',
    'feat/a_b',
    'feat/a--b',
    'feat/-a',
    'feat/a/b',
    'feat/' + 'a'.repeat(60),
    'Feat/x',
  ])
    assert.ok(!validBranch(b), b);
  assert.deepEqual(branchFromText('Sure.\nBRANCH=feat/add-login\n'), { branch: 'feat/add-login' });
  assert.deepEqual(branchFromText('no'), { reason: '输出里没有可用的 BRANCH= 行：no' });
  assert.deepEqual(branchOf({ code: 0, stdout: 'Sure.\nBRANCH=feat/add-login\n', stderr: '' }), {
    branch: 'feat/add-login',
  });
  assert.deepEqual(branchOf({ code: 1, stdout: '', stderr: ' Not logged in \n' }), {
    reason: 'claude 退出码 1：Not logged in',
  });
  assert.deepEqual(branchOf({ code: 0, stdout: 'BRANCH=Feature/X\n', stderr: '' }), {
    reason: '输出里没有可用的 BRANCH= 行：BRANCH=Feature/X',
  });
  for (let i = 0; i < 20; i++) assert.match(randomBranch(), /^worktree\/[a-z]+-[a-z]+-[0-9a-f]{4}$/);
  for (let i = 0; i < 20; i++) assert.match(randomBranch('topic'), /^topic\/[a-z]+-[a-z]+-[0-9a-f]{4}$/);
  assert.equal(worktreePath('/src/webapp', 'feat/a/b'), '/src/webapp-worktrees/feat-a-b');
  assert.equal(continueBranch('fix/x'), 'Continue work on branch fix/x');
  assert.match(
    namingPrompt('加验证码'),
    /^You are a git branch naming tool[\s\S]*BRANCH=type\/short-kebab-name[\s\S]*Requirement:\n加验证码$/,
  );
});
