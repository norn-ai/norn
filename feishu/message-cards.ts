import { plain, clip } from './request-cards.ts';
import { block, escapedAt, hideAddressesInMarkdown, hideAddressesInPlainText } from './card-text.ts';
import type { Block } from './card-text.ts';
// Feishu cards (JSON 2.0) without a header for everything else that Bridge posts into a thread (see Topics and ChatBindings): the replies
// of an agent as markdown, and notices as plain text, so that text from the runtime, the agent or an error is never read as markdown.
// Feishu shows the summary of a card in the chat list and in notifications instead of a card placeholder: here the beginning of the text
// with its whitespace collapsed. The chat list shows one line of it and a notification a few lines, which 100 code points fill; a short
// summary also takes little of the room of a reply card (see replyCards).
const summaryLength = 100;
// The summary of a card that says text, for the config of any card.
export const summaryOf = (text: string) => ({
  content: hideAddressesInPlainText(clip(text.replace(/\s+/g, ' ').trim(), summaryLength)),
});
export const untitled = (text: string, elements: object[], config?: object) => ({
  schema: '2.0',
  config: { ...config, summary: summaryOf(text) },
  body: { elements },
});
// Notices are a line or a few: they keep the default width.
export const notice = (text: string) => untitled(text, [plain(text)]);
// Feishu refuses a card message whose request body exceeds 30 KB. The body carries the card serialized as the string value of its content
// field, beside some 60 bytes of other fields; a card within 28000 bytes there stays under 30 KB whether a KB is 1000 or 1024 bytes.
const maxBytes = 28000;
// The bytes of x as that content field: serialized, then serialized again as a string inside the body.
const size = (x: unknown) => Buffer.byteLength(JSON.stringify(JSON.stringify(x)));
// Whether card fits one message.
export const fits = (card: object) => size(card) <= maxBytes;
// What string s adds to that size where a card holds it. Serializing escapes each character on its own and a surrogate pair as a whole,
// so the costs of pieces that split no pair add up to the cost of the whole.
const cost = (s: string) => size(s) - 6;
// The runtime may cut long replies. The note says so after the markdown of the last card, outside any code block that the cut left open.
const truncated = '（回复过长，已截断，完整内容请到 Agent 所在的终端查看）';
// Replies often hold code and tables: their cards take the full width.
// A mention in the markdown is not shown in the summary as its tag: it reads as a bare @. Nor does the summary show the backslash of an
// escaped @ (see card-text.ts), which it cannot render; untitled hides the addresses of the summary in its own way.
const replyCard = (markdown: string, note: string) =>
  untitled(
    markdown.replace(/<at id=[^>]*><\/at>/g, '@').replaceAll(escapedAt, '@'),
    [{ tag: 'markdown', content: markdown }, ...(note ? [plain(note)] : [])],
    { width_mode: 'fill' },
  );
// The cards of reply r of an agent (see AgentReply in runtime.ts), in the order they go out. A part of the text gets what a card with the
// note and the costliest summary leaves, a summary whose code points all serialize as \u0000.
export function replyCards(r: { text: string; truncated?: boolean }) {
  const note = r.truncated ? truncated : '',
    list = parts(
      hideAddressesInMarkdown(r.text),
      maxBytes - size(replyCard('', note)) - cost('\0'.repeat(summaryLength)),
    );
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
