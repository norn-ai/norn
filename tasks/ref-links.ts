// How Bridge compares the links that tasks hold (see TaskRefs) with the links of an event from outside (see AgentRefs.holdersOf). Nothing
// here knows any platform: a link is normalised the same way whatever it names, and a held link covers the links of its sub-pages, so that
// the link of a merge request covers its diffs, its commits and one of its comments without a list of which platform has which sub-pages.

// A link as Bridge compares it. key is its normalised form, the same for every way of writing the same link: the scheme left out (http and
// https are one), the host in lower case with a port only when it is not the default of the scheme, the path without trailing slashes, the
// query parameters sorted by name, and no fragment. host, segments and query are the parts that a held link is compared by.
export type Link = { key: string; host: string; segments: string[]; query: [string, string][] };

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
  const path = url.pathname.replace(/\/+$/, '');
  const segments = path ? path.slice(1).split('/') : [];
  const params = new URLSearchParams(url.search);
  params.sort();
  const query = [...params];
  const search = params.toString();
  return { key: url.host + path + (search ? '?' + search : ''), host: url.host, segments, query };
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

// Of held, the entries whose url covers one of links, the values of an event, which count only when they are whole links (see linkOf):
// those of the most specific url that covers any of them, all of those when several are as specific, in the order of held. A held entry
// whose url is no link covers nothing.
export function matchRefs<T extends { url: string }>(held: readonly T[], links: readonly unknown[]): T[] {
  const events = links.map(linkOf).filter((link): link is Link => link !== undefined);
  let best: Link | undefined;
  const covering: { entry: T; link: Link }[] = [];
  for (const entry of held) {
    const link = linkOf(entry.url);
    if (!link || !events.some((event) => covers(link, event))) continue;
    covering.push({ entry, link });
    if (!best || moreSpecific(link, best)) best = link;
  }
  return covering.filter(({ link }) => asSpecific(link, best!)).map(({ entry }) => entry);
}
