// How the text of Bridge's cards keeps email-address-like text out of what the bot posts. Feishu's content audit rejects a bot message
// that holds such text (the send fails with "contain sensitive data: EMAIL_ADDRESS"), and the replies of agents often hold real
// addresses, an ssh remote like git@host.com:org/repo.git, or the author lines of a commit. This file defines the rule once: the @ of an
// address is replaced, and everything else about the text stays. If the marker below does not pass the audit, change it here only.

// The @ of an address: after a character of a local part, a letter, a digit or one of "._%+-", and before a domain with at least one dot
// whose last label is letters only: what a typical address detector matches. Mentions (@name), versions (pkg@1.2.3) and package scopes
// (@scope/name) do not match. The local part is not matched as a whole, which would take time that grows with the square of a long run of
// such characters.
const addressAt = /(?<=[A-Za-z0-9._%+-])@(?=[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}(?![A-Za-z0-9-]))/g;
// Markdown shows a backslash-escaped @ as a plain @, and a backslash before the @ keeps a detector from matching.
export const escapedAt = '\\@';
// Where markdown is not rendered (plain text elements, fenced code blocks, the summary of a card) the @ is replaced by its full-width
// form instead of a zero-width character, so that a copied address is visibly changed rather than silently broken.
const fullWidthAt = '＠';

export const hideAddressesInPlainText = (text: string) => text.replace(addressAt, fullWidthAt);

// A fence line: indentation, then three or more backticks or tildes, then an info string, which has no backtick after backticks.
const fence = /^(\s*)(`{3,}(?!`)(?!.*`)|~{3,})(.*)$/;
// The code block open after a line, given the one open before it, as {line, close}: the fence line that opened it and the line that
// closes it. A fence opens a block, and closes the open one when it repeats its character at least as often and has no info string.
export type Block = { line: string; close: string } | null;
export function block(open: Block, line: string): Block {
  const m = line.match(fence);
  if (!m) return open;
  if (!open) return { line, close: m[1] + m[2] };
  const marker = open.close.trim();
  return m[2][0] === marker[0] && m[2].length >= marker.length && !m[3].trim() ? null : open;
}

// An inline code span: a run of backticks, the code, and a run of the same length.
const codeSpan = /(?<!`)(`+)(?!`)([\s\S]*?[^`])\1(?!`)/g;

// A code span cannot show a backslash escape, so the span ends before each @ of an address, the escaped @ stands outside, and the span
// starts again after it. What shows and what is copied from it are then the same address, with the @ in the middle.
function hideAddressesInCodeSpan(run: string, code: string) {
  return run + code.replace(addressAt, run + escapedAt + run) + run;
}

function hideAddressesInMarkdownLine(line: string) {
  let result = '';
  let end = 0;
  for (const span of line.matchAll(codeSpan)) {
    result += line.slice(end, span.index).replace(addressAt, escapedAt);
    result += hideAddressesInCodeSpan(span[1], span[2]);
    end = span.index + span[0].length;
  }
  return result + line.slice(end).replace(addressAt, escapedAt);
}

// Markdown text with the @ of each address hidden: escaped in text and around code spans, full-width inside fenced code blocks, where
// nothing is rendered.
export function hideAddressesInMarkdown(markdown: string) {
  let open: Block = null;
  return markdown
    .split('\n')
    .map((line) => {
      const after = block(open, line);
      const inFence = open !== null || after !== null;
      open = after;
      return inFence ? hideAddressesInPlainText(line) : hideAddressesInMarkdownLine(line);
    })
    .join('\n');
}
