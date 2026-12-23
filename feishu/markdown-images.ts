import vm from 'node:vm';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { clip } from './request-cards.ts';
// The images that an agent writes into Markdown, ![caption](address), and the text that stands in their place where they are not shown.
// Feishu refuses a whole card (230099, "card contains invalid image keys") when its markdown has an image whose address is anything but the
// image_key of an uploaded image, so nothing that an agent wrote may reach a card as an image unless Bridge uploaded it. What is an image
// and what is code is read with the Markdown grammar that the console shows replies with, GitHub Flavored Markdown, without three of its
// constructs. The markdown of a card has no HTML blocks: with them, a block of code in <details> would end at its first empty line, and what
// is outside code would be the opposite of what Feishu takes it for from there on. Emphasis and strikethrough change neither images nor code,
// and take time that grows with the square of their marks, which a list of globs such as src/**/*.ts has many of.
const grammar = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(function () {
    const data = this.data();
    (data.micromarkExtensions ??= []).push({ disable: { null: ['htmlFlow', 'attention', 'strikethrough'] } });
  })
  .freeze();
type Root = ReturnType<typeof grammar.parse>;
type Node = Root | Root['children'][number];

// An image of a Markdown text: its caption without formatting, the address as written once its escapes are resolved, whether it is the text
// of a link, and its source, the Markdown that wrote it.
export type MarkdownImage = { caption: string; address: string; inLink: boolean; source: string };

// The parts of markdown that the grammar reads as code or as an image, in their order; image is missing for code. An image that names its
// address by reference (![caption][label]) has the address of the definition. A block that is code only because it is indented does not
// count: agents fence their code, and an indented image is one that they meant to show.
function codeAndImages(markdown: string) {
  const parts: { start: number; end: number; image?: MarkdownImage }[] = [];
  const definitions = new Map<string, string>();
  const references: { image: MarkdownImage; label: string }[] = [];
  const visit = (node: Node, inLink: boolean) => {
    const [start, end] = [node.position?.start.offset ?? 0, node.position?.end.offset ?? 0];
    const source = markdown.slice(start, end);
    if (node.type === 'definition' && !definitions.has(node.identifier)) definitions.set(node.identifier, node.url);
    else if (node.type === 'inlineCode') parts.push({ start, end });
    else if (node.type === 'code' && /^\s*(```|~~~)/.test(source)) parts.push({ start, end });
    else if (node.type === 'image' || node.type === 'imageReference') {
      const image = { caption: node.alt ?? '', address: node.type === 'image' ? node.url : '', inLink, source };
      if (node.type === 'imageReference') references.push({ image, label: node.identifier });
      parts.push({ start, end, image });
    } else if ('children' in node) {
      const linked = inLink || node.type === 'link' || node.type === 'linkReference';
      for (const child of node.children) visit(child, linked);
    }
  };
  visit(grammar.parse(markdown), false);
  for (const { image, label } of references) image.address = definitions.get(label) ?? '';
  return parts;
}

// What starts an image in text that the grammar reads as neither code nor an image: an escaped character, which starts none unless it is
// the exclamation mark, an image whose address has spaces, as agents write a path that has some, and any other start of an image.
const opening = /\\!\[|\\[^]|!\[([^\[\]\n]*)\]\(([^()\n]*(?:\([^()\n]*\)[^()\n]*)*)\)|!\[/g;
const unescaped = (text: string) => text.replace(/\\([^])/g, '$1');

// The start of an image whose bracket is escaped: it shows as ![ and starts none.
export const escapedOpening = '!\\[';

// Such a text as pieces like those of splitImages: an address with spaces makes an image too, without its title, and the bracket of any
// other start is escaped, so that it shows as it was written and no parser, however lenient, can take it for an image.
function* looseImages(text: string): Generator<string | MarkdownImage> {
  let end = 0;
  for (const found of text.matchAll(opening)) {
    const [source, caption, address] = found;
    if (source.startsWith('\\') && source !== '\\![') continue;
    yield text.slice(end, found.index);
    yield address === undefined
      ? source.replace('![', escapedOpening)
      : {
          caption: unescaped(caption),
          address: unescaped(address.trim().replace(/(?<!\s)\s+(["']).*\1$/, '')),
          inLink: false,
          source,
        };
    end = found.index + source.length;
  }
  yield text.slice(end);
}

// The longest text, in characters, whose images are looked for, and how long that may take, in milliseconds. A reply is some thousands of
// characters, which take the grammar 20 ms, and dense text of the full length takes it a few hundred. But no length bounds the time of a text
// that is made to be slow, such as one nested thousands deep, and the control plane does nothing else meanwhile, so the grammar is stopped
// when its time is over. A reply is parsed twice, as its images are uploaded and as its cards are made, which keeps it to about a second.
export const maxParsedLength = 100_000;
const parseTime = 400;

// The parts of markdown (see codeAndImages), or nothing when it is over those limits or nested too deep for the stack.
function partsOf(markdown: string) {
  if (markdown.length > maxParsedLength) return;
  try {
    // The time limit of a script also stops the functions outside of it that it calls.
    const sandbox = { parts: () => codeAndImages(markdown) };
    return vm.runInNewContext('parts()', sandbox, { timeout: parseTime }) as ReturnType<typeof codeAndImages>;
  } catch {
    return;
  }
}

// markdown with every start of an image broken, in code too, where its backslash shows.
const broken = (markdown: string) => markdown.replaceAll('![', escapedOpening);

// markdown as the pieces that make it up: the images in it, and the text and code between them as written, but for what looks like the
// start of an image and is none (see looseImages). A text that cannot be parsed (see partsOf) has no image, and every start of one in it is
// broken, since what is code in it is not known. A byte order mark at the start goes: the grammar does not count it in its positions.
export function splitImages(markdown: string): (string | MarkdownImage)[] {
  if (!markdown.includes('![')) return [markdown];
  if (markdown.startsWith('\uFEFF')) return splitImages(markdown.slice(1));
  const parts = partsOf(markdown);
  if (!parts) return [broken(markdown)];
  const pieces: (string | MarkdownImage)[] = [];
  let end = 0;
  for (const part of parts) {
    pieces.push(...looseImages(markdown.slice(end, part.start)), part.image ?? markdown.slice(part.start, part.end));
    end = part.end;
  }
  pieces.push(...looseImages(markdown.slice(end)));
  return pieces;
}

// The pieces put together again once each image became text. A text in brackets that stands for an image makes a link or the definition of
// one with a parenthesis, bracket or colon right after it, which costs the words after it, and an image again with an exclamation mark right
// before it, so a space keeps them apart.
export function joinPieces(pieces: string[]) {
  const joined: string[] = [];
  let last = '';
  for (const piece of pieces) {
    if (!piece) continue;
    if (/^(\][(\[:]|!\[)$/.test(last + piece[0])) joined.push(' ');
    joined.push(piece);
    last = piece.at(-1)!;
  }
  return joined.join('');
}

// A caption as Markdown that shows its words and changes nothing around it.
export const captionMarkdown = (caption: string) =>
  caption
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[\\`\[\]<|]/g, '\\$&');

// Whether address is on the web. Bridge does not download such an image: it is shown as a link.
export const isWebAddress = (address: string) => /^https?:\/\//i.test(address);

const encoded = (c: string) => (c === '(' ? '%28' : c === ')' ? '%29' : encodeURIComponent(c));
// The longest address of an image that is shown, in characters: enough for a path, and little of an image that is written into its address.
const addressLength = 200;

// The Markdown that stands for an image that is not shown: a link for one on the web, or only its text where the image is in a link already,
// and [图片：<caption>，<path>] for any other. The path is code, so that nothing in it is read as formatting.
export function imageAsText({ caption, address, inLink }: MarkdownImage) {
  const words = captionMarkdown(caption);
  if (isWebAddress(address)) {
    const label = words || captionMarkdown(address);
    return inLink ? label : `[${label}](${address.replace(/[\s()<>\\]/g, encoded)})`;
  }
  const path = clip(address.replace(/\s+/g, ' '), addressLength);
  const code = path.includes('`') ? `\`\` ${path} \`\`` : path && `\`${path}\``;
  const about = [words, code].filter(Boolean).join('，');
  return about ? `[图片：${about}]` : '[图片]';
}

// markdown with every image as text except those whose address is one of imageKeys, the keys of images that were uploaded for it.
export const withoutImages = (markdown: string, imageKeys: ReadonlySet<string> = new Set()) =>
  joinPieces(
    splitImages(markdown).map((piece) => {
      if (typeof piece === 'string') return piece;
      return imageKeys.has(piece.address) ? piece.source : imageAsText(piece);
    }),
  );

// markdown without anything that a parser could take for an image, whatever it takes for code: an uploaded image is its caption, whose key
// says nothing to a reader, and every other start of an image is broken.
export const withoutAnyImage = (markdown: string, imageKeys: ReadonlySet<string> = new Set()) =>
  broken(
    joinPieces(
      splitImages(markdown).map((piece) => {
        if (typeof piece === 'string') return piece;
        return imageKeys.has(piece.address) ? imageAsText({ ...piece, address: '' }) : piece.source;
      }),
    ),
  );
