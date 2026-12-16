import test from 'node:test';
import { repoKey, repoName } from './repos.ts';
import { assert } from '../testing/fixtures.ts';

test('repositories are the same when their URLs name the same host and path whatever the form, and are named after the last part of the path', () => {
  const same = [
    'git@github.com:bezhai/herdr-self.git',
    'https://github.com/bezhai/herdr-self',
    'ssh://git@GitHub.com/bezhai/herdr-self.git/',
    'http://user@github.com:8080/bezhai/herdr-self.git',
  ];
  for (const url of same) assert.equal(repoKey(url), repoKey(same[0]), url);
  for (const url of [
    'git@github.com:bezhai/herdr.git',
    'git@github.com:other/herdr-self.git',
    'git@gitlab.com:bezhai/herdr-self.git',
  ])
    assert.notEqual(repoKey(url), repoKey(same[0]), url);
  for (const url of same) assert.equal(repoName(url), 'herdr-self', url);
  assert.equal(repoName('git@github.com:example/webapp.git'), 'webapp');
});
