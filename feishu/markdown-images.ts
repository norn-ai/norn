import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { clip } from './request-cards.ts';
// The images that an agent writes into Markdown, ![caption](address), and the text that stands in their place where they are not shown.
// Feishu refuses a whole card (230099, "card contains invalid image keys") when its markdown has an image whose address is anything but the
// image_key of an uploaded image, so nothing that an agent wrote may reach a card as an image unless Bridge uploaded it. What is an image
// and what is code is read with the Markdown grammar that the console shows replies with, GitHub Flavored Markdown.
const grammar = unified().use(remarkParse).use(remarkGfm).freeze();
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
          address: unescaped(address.trim().replace(/\s+(["']).*\1$/, '')),
          inLink: false,
          source,
        };
    end = found.index + source.length;
  }
  yield text.slice(end);
}

// The parts of markdown like codeAndImages, but none for a text that the grammar cannot take, which one nested thousands deep is: what an
// agent wrote has to go out all the same, and its images are then found as in text without code (see looseImages).
function partsOf(markdown: string) {
  try {
    return codeAndImages(markdown);
  } catch {
    return [];
  }
}

// markdown as the pieces that make it up: the images in it, and the text and code between them as written, but for what looks like the
// start of an image and is none (see looseImages).
export function splitImages(markdown: string): (string | MarkdownImage)[] {
  if (!markdown.includes('![')) return [markdown];
  const pieces: (string | MarkdownImage)[] = [];
  let end = 0;
  for (const part of partsOf(markdown)) {
    pieces.push(...looseImages(markdown.slice(end, part.start)), part.image ?? markdown.slice(part.start, part.end));
    end = part.end;
  }
  pieces.push(...looseImages(markdown.slice(end)));
  return pieces;
}

// The pieces put together again once each image became text. A text in brackets that stands for an image makes a link or the definition of
// one with a parenthesis, bracket or colon right after it, which costs the words after it, and an image again with an exclamation mark right
// before it, so a space keeps them apart.
export const joinPieces = (pieces: string[]) =>
  pieces.reduce((text, piece) => {
    const seam = text.slice(-1) + piece.slice(0, 1);
    return text + (/^(\][(\[:]|!\[)$/.test(seam) ? ' ' : '') + piece;
  }, '');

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
