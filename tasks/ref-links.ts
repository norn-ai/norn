// How Bridge compares the links that tasks hold (see TaskRefs) with the links of an event from outside (see AgentRefs.holdersOf). Nothing
// here knows any platform: a link is normalised the same way whatever it names, and a held link covers the links of its sub-pages, so that
// the link of a merge request covers its diffs, its commits and one of its comments without a list of which platform has which sub-pages.

// A link as Bridge compares it. key is its normalised form, the same for every way of writing the same link: the scheme left out (http and
// https are one), the host in lower case with a port only when it is not the default of the scheme, the path without trailing slashes, a
// hash route as more path (see hashRoute), the query parameters sorted by name as they are written, and no other fragment. host, segments
// and query are the parts that a held link is compared by.
export type Link = { key: string; host: string; segments: string[]; query: [string, string][] };

// The segment that stands between the path of a link and its hash route, so that /#/a and /a stay two links. A path segment can never be
// it: the URL parser writes a # in a path as %23.
const routeMark = '#';

// The link that value is, when the whole of it is one http or https link: no blank anywhere, nothing before or after it, and no user name or
// password. Nothing for any other value, such as the text of a comment that has a link in it: a link that someone mentions in passing is not
// what the event is about.
export function linkOf(value: unknown): Link | undefined {
  if (typeof value !== 'string' || !/^https?:\/\/\S+$/i.test(value)) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.username || url.password) return undefined;
  const route = hashRoute(url.hash);
  const segments = segmentsOf(url.pathname);
  if (route?.segments.length) segments.push(routeMark, ...route.segments);
  const query = sortedByName([...queryOf(url.search), ...(route?.query ?? [])]);
  const path = segments.map((segment) => '/' + segment).join('');
  const search = query.map(([name, value]) => `${name}=${value}`).join('&');
  return { key: url.host + path + (search ? '?' + search : ''), host: url.host, segments, query };
}

// The segments of path, as it is written, without trailing slashes: none for the root.
function segmentsOf(path: string) {
  const trimmed = path.replace(/^\/+|\/+$/g, '');
  return trimmed ? trimmed.split('/') : [];
}

// The parameters of the query search as they are written, without decoding them: percent-encoding is compared as it is, never normalised.
// A parameter without = has an empty value.
function queryOf(search: string): [string, string][] {
  return search
    .replace(/^\?/, '')
    .split('&')
    .filter(Boolean)
    .map((pair) => {
      const at = pair.indexOf('=');
      return at < 0 ? [pair, ''] : [pair.slice(0, at), pair.slice(at + 1)];
    });
}

// The parameters in the order of their names; those of the same name keep their order.
function sortedByName(query: [string, string][]) {
  return [...query].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

// The hash route in fragment hash, when it has one: a fragment that begins with #/ or #!/, which single-page applications use as more of
// the path, with a query of its own. Nothing for any other fragment, which names a place in a page and is no part of the link.
function hashRoute(hash: string) {
  const start = hash.startsWith('#/') ? 2 : hash.startsWith('#!/') ? 3 : -1;
  if (start < 0) return undefined;
  const route = hash.slice(start);
  const at = route.indexOf('?');
  const path = at < 0 ? route : route.slice(0, at);
  return { segments: segmentsOf(path), query: at < 0 ? [] : queryOf(route.slice(at + 1)) };
}

// Whether held covers link: the same host, every path segment of held is the segment of link at the same place, and every query parameter
// of held is one of link with the same value. Segments compare whole, so /a/b does not cover /a/bc.
function covers(held: Link, link: Link) {
  if (held.host !== link.host || held.segments.length > link.segments.length) return false;
  if (held.segments.some((segment, i) => segment !== link.segments[i])) return false;
  return held.query.every(([name, value]) => link.query.some(([other, given]) => other === name && given === value));
}

// How specific a held link is: more path segments, then more query parameters.
function moreSpecific(a: Link, b: Link) {
  if (a.segments.length !== b.segments.length) return a.segments.length > b.segments.length;
  return a.query.length > b.query.length;
}
function asSpecific(a: Link, b: Link) {
  return a.segments.length === b.segments.length && a.query.length === b.query.length;
}

// Of held, the entries whose url covers one of links, the values of an event, which count only when they are whole links (see linkOf). Each
// link of the event finds its own: the entries of the most specific url that covers it, all of those when several are as specific. The
// result is every entry that one of the links found, in the order of held. So the holder of the repository gets an event on a merge
// request that nobody holds more specifically, and what one link of an event finds takes nothing from what another finds. A held entry
// whose url is no link covers nothing.
export function matchRefs<T extends { url: string }>(held: readonly T[], links: readonly unknown[]): T[] {
  const parsed = held.flatMap((entry) => {
    const link = linkOf(entry.url);
    return link ? [{ entry, link }] : [];
  });
  const found = new Set<T>();
  for (const event of links.map(linkOf)) {
    if (!event) continue;
    const covering = parsed.filter(({ link }) => covers(link, event));
    if (!covering.length) continue;
    const best = covering.reduce((a, b) => (moreSpecific(b.link, a.link) ? b : a)).link;
    for (const { entry, link } of covering) if (asSpecific(link, best)) found.add(entry);
  }
  return held.filter((entry) => found.has(entry));
}
