import test from 'node:test';
import { assert } from '../testing/fixtures.ts';
import { linkOf, matchRefs } from './ref-links.ts';

// How Bridge compares the links that tasks hold with the links of an event (see ref-links.ts): normalised, a held link covers the links of
// its sub-pages, and only the most specific held links get the event, all of them when several are as specific.

const mr = 'https://code.example.com/team/app/merge_requests/12';

// The held links among urls that an event with links gets, each held link once, in the order given.
const winners = (urls: string[], links: unknown[]) =>
  matchRefs(
    urls.map((url) => ({ url })),
    links,
  ).map((held) => held.url);

test('http and https, the case of the host, a default port, the fragment and trailing slashes make no difference', () => {
  for (const written of [
    'http://code.example.com/team/app/merge_requests/12',
    'https://CODE.Example.com/team/app/merge_requests/12',
    'https://code.example.com:443/team/app/merge_requests/12',
    'http://code.example.com:80/team/app/merge_requests/12',
    'https://code.example.com/team/app/merge_requests/12#note_3',
    'https://code.example.com/team/app/merge_requests/12/',
    'https://code.example.com/team/app/merge_requests/12//#top',
  ]) {
    assert.equal(linkOf(written)?.key, linkOf(mr)!.key, written);
    assert.deepEqual(winners([mr], [written]), [mr], written);
    assert.deepEqual(winners([written], [mr]), [written], written);
  }
  // A port that is not the default of the scheme names another server.
  assert.notEqual(
    linkOf('https://code.example.com:8443/team/app')!.key,
    linkOf('https://code.example.com/team/app')!.key,
  );
  assert.deepEqual(winners(['https://code.example.com:8443/team/app'], ['https://code.example.com/team/app']), []);
});

test('a held link matches the links of its sub-pages and never those of its parent, comparing whole path segments', () => {
  assert.deepEqual(winners([mr], [mr + '/diffs', mr + '/commits?page=2', mr + '#note_9']), [mr]);
  assert.deepEqual(winners([mr + '/diffs'], [mr]), []);
  assert.deepEqual(winners(['https://code.example.com/a/b'], ['https://code.example.com/a/bc']), []);
  assert.deepEqual(winners(['https://code.example.com/a/bc'], ['https://code.example.com/a/b']), []);
  // The paths compare as they are written: another case is another path.
  assert.deepEqual(winners(['https://code.example.com/Team/app'], ['https://code.example.com/team/app']), []);
});

test('every query parameter of a held link must be in the event link with the same value, in any order, and more parameters of the event link do not matter', () => {
  const pipeline = 'https://ci.example.com/pipeline?project=app&id=7';
  assert.equal(linkOf(pipeline)!.key, linkOf('https://ci.example.com/pipeline?id=7&project=app')!.key);
  assert.deepEqual(winners([pipeline], ['https://ci.example.com/pipeline?id=7&tab=log&project=app']), [pipeline]);
  assert.deepEqual(winners([pipeline], ['https://ci.example.com/pipeline/jobs/3?project=app&id=7']), [pipeline]);
  assert.deepEqual(winners([pipeline], ['https://ci.example.com/pipeline?project=app&id=8']), []);
  assert.deepEqual(winners([pipeline], ['https://ci.example.com/pipeline?id=7']), []);
  assert.deepEqual(winners(['https://ci.example.com/pipeline'], ['https://ci.example.com/pipeline?id=7']), [
    'https://ci.example.com/pipeline',
  ]);
});

test('only the most specific held links get an event: the most path segments, then the most query parameters', () => {
  const repo = 'https://code.example.com/team/app';
  assert.deepEqual(winners([repo, mr], [mr + '/diffs']), [mr]);
  assert.deepEqual(winners([repo, mr], ['https://code.example.com/team/app/merge_requests/13']), [repo]);
  // Each link of an event finds its own most specific holders: the repository gets the event for the merge request that nobody holds, and
  // the merge request's holder gets it for its own, so a link of the event that is held more specifically takes nothing from the others.
  assert.deepEqual(winners([repo, mr], ['https://code.example.com/team/app/merge_requests/13', mr]), [repo, mr]);
  const delegated = 'https://ci.example.com/pipelines/7';
  assert.deepEqual(winners([mr, delegated], [mr, delegated + '/jobs/3']), [mr, delegated]);
  const pipelines = 'https://ci.example.com/pipeline';
  const one = 'https://ci.example.com/pipeline?id=7';
  assert.deepEqual(winners([pipelines, one], ['https://ci.example.com/pipeline?tab=log&id=7']), [one]);
});

test('held links that are as specific as each other all get the event', () => {
  const written = 'http://code.example.com/team/app/merge_requests/12/';
  assert.deepEqual(winners([mr, written], [mr + '/diffs']), [mr, written]);
  const other = 'https://code.example.com/team/web/merge_requests/4';
  assert.deepEqual(winners([mr, other], [mr, other + '/diffs']), [mr, other]);
});

test('only a value that is a whole http or https link takes part: not a link inside a sentence, another scheme, a link with a user name, nor a value that is no text', () => {
  const unlike = [
    `请看 ${mr}`,
    `${mr} 看一下`,
    `${mr}\n`,
    ` ${mr}`,
    'ftp://code.example.com/team/app/merge_requests/12',
    'mailto:dev@example.com',
    'https://bot:secret@code.example.com/team/app/merge_requests/12',
    'https://bot@code.example.com/team/app/merge_requests/12',
    '/team/app/merge_requests/12',
    'https://',
    12,
    null,
    { url: mr },
    [mr],
  ];
  for (const value of unlike) assert.equal(linkOf(value), undefined, JSON.stringify(value));
  assert.deepEqual(winners([mr], unlike), []);
  assert.deepEqual(winners([mr], [...unlike, mr]), [mr]);
});

test('a link on another host never matches', () => {
  assert.deepEqual(winners([mr], ['https://mirror.example.com/team/app/merge_requests/12']), []);
  assert.deepEqual(winners(['https://example.com/team'], ['https://code.example.com/team']), []);
});

test('a fragment that begins with #/ or #!/ is a hash route, which goes on from the path: it is compared as more path, apart from the same path without it', () => {
  const route = 'https://ci.example.com/#/pipelines/7';
  assert.notEqual(linkOf(route)!.key, linkOf('https://ci.example.com/')!.key);
  assert.notEqual(linkOf(route)!.key, linkOf('https://ci.example.com/pipelines/7')!.key);
  assert.equal(linkOf(route)!.key, linkOf('https://ci.example.com#/pipelines/7/')!.key);
  assert.deepEqual(winners([route], ['https://ci.example.com/#/pipelines/7/jobs/3?tab=log']), [route]);
  assert.deepEqual(winners([route], ['https://ci.example.com/#/pipelines/8']), []);
  assert.deepEqual(winners([route], ['https://ci.example.com/pipelines/7']), []);
  const banged = 'https://alerts.example.com/app/#!/alerts/42';
  assert.deepEqual(winners([banged], ['https://alerts.example.com/app#!/alerts/42/history']), [banged]);
  // The query of a hash route is part of the query of the link.
  const tab = 'https://ci.example.com/#/pipelines/7?tab=log';
  assert.deepEqual(winners([tab], ['https://ci.example.com/#/pipelines/7?page=2&tab=log']), [tab]);
  assert.deepEqual(winners([tab], ['https://ci.example.com/#/pipelines/7']), []);
  // Any other fragment names a place in a page, which is no part of the link.
  assert.equal(
    linkOf('https://ci.example.com/pipelines/7#log')!.key,
    linkOf('https://ci.example.com/pipelines/7')!.key,
  );
});

test('query parameters are sorted by name and compared as they are written: percent-encoding is not normalised', () => {
  assert.equal(linkOf('https://ci.example.com/p?b=2&a=1')!.key, linkOf('https://ci.example.com/p?a=1&b=2')!.key);
  assert.notEqual(linkOf('https://ci.example.com/p?q=a%20b')!.key, linkOf('https://ci.example.com/p?q=a+b')!.key);
  assert.notEqual(linkOf('https://ci.example.com/p?q=%7E')!.key, linkOf('https://ci.example.com/p?q=~')!.key);
  assert.deepEqual(winners(['https://ci.example.com/p?q=a%20b'], ['https://ci.example.com/p?q=a+b']), []);
});
