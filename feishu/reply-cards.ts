import { plain } from './request-cards.ts';
import { block, escapedAt, hideAddressesInMarkdown } from './card-text.ts';
import { escapedOpening, withoutImages } from './markdown-images.ts';
import { maxBytes, size, summaryLength, untitled } from './message-cards.ts';
import type { Block } from './card-text.ts';
// The cards that show what an agent wrote as markdown: its replies, and the messages of the runs of schedules. No other card does. They are
// apart from message-cards.ts because the grammar that reads their images is a package, and norn message, which imports that file, runs on
// Node alone.

// What string s adds to that size where a card holds it. Serializing escapes each character on its own and a surrogate pair as a whole,
// so the costs of pieces that split no pair add up to the cost of the whole.
const cost = (s: string) => size(s) - 6;
// The runtime may cut long replies. The note says so after the markdown of the last card, outside any code block that the cut left open.
const truncated = '（回复过长，已截断，完整内容请到 Agent 所在的终端查看）';
// Replies often hold code and tables: their cards take the full width.
// A mention in the markdown is not shown in the summary as its tag: it reads as a bare @. Nor does the summary show the backslash of an
// escaped @ (see card-text.ts) or of the start of an image (see markdown-images.ts), which it cannot render; untitled hides the addresses
// of the summary in its own way.
const replyCard = (markdown: string, note: string) =>
  untitled(
    markdown
      .replace(/<at id=[^>]*><\/at>/g, '@')
      .replaceAll(escapedAt, '@')
      .replaceAll(escapedOpening, '!['),
    [{ tag: 'markdown', content: markdown }, ...(note ? [plain(note)] : [])],
    { width_mode: 'fill' },
  );
// The cards of reply r of an agent (see AgentReply in runtime.ts), in the order they go out. A part of the text gets what a card with the
// note and the costliest summary leaves, a summary whose code points all serialize as \u0000. imageKeys are the keys of the images that were
// uploaded for the text, none unless given: every other image in it becomes text, since one that Feishu does not know costs the whole card
// (see withoutImages). The parts are gone over again, because a cut inside a code span or a block of code can turn what was code into an
// image.
export function replyCards(r: { text: string; truncated?: boolean; imageKeys?: ReadonlySet<string> }) {
  const note = r.truncated ? truncated : '',
    list = parts(
      hideAddressesInMarkdown(withoutImages(r.text, r.imageKeys)),
      maxBytes - size(replyCard('', note)) - cost('\0'.repeat(summaryLength)),
    ).map((part) => withoutImages(part, r.imageKeys));
  return list.map((markdown, i) => replyCard(markdown, i === list.length - 1 ? note : ''));
}
// The pieces that a line may be cut between: its code points, except that an escaped @ is one piece, because a part that ended on the
// backslash would show it, and the next part would start with a bare @.
function pieces(line: string) {
  const result: string[] = [];
  let index = 0;
  while (index < line.length) {
    const piece = line.startsWith(escapedAt, index) ? escapedAt : String.fromCodePoint(line.codePointAt(index)!);
    result.push(piece);
    index += piece.length;
  }
  return result;
}
// Splits markdown text into parts that cost at most room each (see cost): between lines, and inside a line only where it does not fit a
// part of its own, at code points. A part that ends inside a code block closes it, and the next part opens it again with its fence line.
// A fence line that costs more than a quarter of the room counts as text, so that a part always has room besides the fence lines.
function parts(text: string, room: number) {
  const out: string[] = [];
  let lines: string[] = [],
    used = 0,
    open: Block = null;
  const add = (line: string) => {
    used += (lines.length ? cost('\n') : 0) + cost(line);
    lines.push(line);
  };
  const part = () => [...lines, ...(open ? [open.close] : [])].join('\n');
  const flush = () => {
    out.push(part());
    lines = [];
    used = 0;
    if (open) add(open.line);
  };
  // What a line can still cost in the part, which then has to close the block open after the line.
  const left = (after: Block) => room - used - (lines.length ? cost('\n') : 0) - (after ? cost('\n' + after.close) : 0);
  for (const line of text.split('\n')) {
    const after: Block = cost(line) > room / 4 ? open : block(open, line);
    // A part that holds nothing but the fence line it opens again with goes on.
    if (cost(line) > left(after) && lines.length > (open ? 1 : 0)) flush();
    let rest = pieces(line);
    while (cost(rest.join('')) > left(after)) {
      let n = 0;
      for (let c = left(open); n < rest.length && cost(rest[n]) <= c;) c -= cost(rest[n++]);
      add(rest.slice(0, n).join(''));
      rest = rest.slice(n);
      flush();
    }
    add(rest.join(''));
    open = after;
  }
  out.push(part());
  return out;
}
