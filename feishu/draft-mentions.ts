import { personToMention } from './outbound-cards.ts';
import type { Address, Body } from './outbound-cards.ts';
import type { Mention, OwnerMessage } from '../capabilities/owner-channel.ts';

// Whom the text of a draft mentions, and where, as Feishu's own API sends it. Everything that has to know goes by this one reading: the check
// of a new draft, which people a text that the owner changed still mentions, whom a reply mentions besides, and the message itself. What
// people get is then what the owner confirmed. The owner channel reads the texts that it sends itself, by rules of its own.

// The place from the @ at at to end, after the name of person.
export type MentionPlace = { at: number; end: number; person: Mention };

// An @ that can start a mention: what is before it, apart from combining marks, does not go on into it as in an address or a path. Chinese,
// Japanese and Korean are written without a space before it.
const start =
  /(?<=(?:^|[\s\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Hangul}]|[^\p{L}\p{N}\p{M}_@/\\?=&#`])\p{M}*)@/gu;
// What a name does not end before: @赵六六 does not mention 赵六.
const goesOn = /[\p{L}\p{N}\p{M}_]/uy;
// What makes an address of a name that follows it, when something that can be the name of a mailbox is before the @.
const restOfAddress = /(?:[-.][\p{L}\p{N}]+)*\.[a-z]{2,}(?![\p{L}\p{N}])/uy;
const mailbox = /[\p{L}\p{N}.+%-]/u;
const matchesAt = (pattern: RegExp, text: string, at: number) => {
  pattern.lastIndex = at;
  return pattern.test(text);
};

// An address, to its end: an @ in it is a part of it. It can have parentheses, though a link that people click ends there (see linksIn in
// outbound-cards.ts).
const address = /\b(?:[a-z][a-z\d+.-]{0,20}:\/\/|www\.)[^\s<>"（）「」【】，。；！？、]+/gi;

// The places in text that mention one of people, or answered, the person whom a reply mentions besides (see personToMention in
// outbound-cards.ts). One name can start with another, so the longest one that is there decides: where it goes on, somebody else is named,
// whom the draft does not know. Where the name is that of two people nobody can tell who is meant, and the place mentions none of them.
export function mentionsIn(text: string, people: Mention[], answered?: Mention): MentionPlace[] {
  const names = [...new Set([...people, ...(answered ? [answered] : [])].map((p) => p.name))]
    .filter((name) => name.trim())
    .sort((a, b) => b.length - a.length);
  if (!names.length) return [];
  const addresses = [...text.matchAll(address)].map(({ index: at, 0: found }) => ({ at, end: at + found.length }));
  const literal = [...addresses, ...codeIn(text)];
  const places: MentionPlace[] = [];
  let from = 0;
  for (const { index: at } of text.matchAll(start)) {
    if (at < from) continue;
    const name = names.find((n) => text.startsWith(n, at + 1));
    if (name === undefined) continue;
    const end = at + 1 + name.length;
    if (matchesAt(goesOn, text, end)) continue;
    const isAddress = mailbox.test(text.slice(at - 1, at)) && matchesAt(restOfAddress, text, end);
    if (isAddress || literal.some((part) => at < part.end && part.at < end)) continue;
    from = end;
    const named = people.filter((p) => p.name === name);
    const person = named.length ? named[0] : answered!;
    if (named.every((p) => p.id === person.id)) places.push({ at, end, person });
  }
  return places;
}

// Why nobody can tell for sure whom the draft mentions, for the agent that drafts it and for its owner; nothing when each of its people is
// named in a place that can mean nobody else. The sender of the message that it answers counts as one of them, who has an id and a name too.
export function unclearMention(draft: { to: Address; body: Body; quoted?: OwnerMessage }): string | undefined {
  const { text, mentions } = draft.body;
  const sender = draft.quoted?.sender;
  const everybody = [...mentions, ...(sender?.name ? [sender] : [])];
  const places = mentionsIn(text, mentions, personToMention(draft));
  for (const { id, name } of mentions) {
    const alias = everybody.find((p) => p.id === id && p.name !== name);
    if (alias) return `要 @ 的人里，${name} 和 ${alias.name} 的 ID 相同，一个人只能有一个名字`;
    if (everybody.some((p) => p.name === name && p.id !== id))
      return `要 @ 的人里不止一个人叫 ${name}，正文里的 @${name} 分不清是谁`;
    if (!places.some(({ person }) => person.id === id))
      return `官方接口认不出正文里的 @${name}：名字后面要有空格或标点，也不能写在链接、邮箱或代码里`;
  }
}

// The line that opens a block of code, also in a list or a quote, and its fence. What follows a fence of ` has none, or it is code in the line.
const opening = /^(?:\s|>|[-*+]\s|\d{1,9}[.)]\s)*(`{3,}(?=[^`]*$)|~{3,})/;
const closing = /^[\s>]*(`{3,}|~{3,})\s*$/;
// Code in a paragraph, between two runs of as many `.
const inline = /(?<!`)(`+)(?!`)(?:(?!(?:\r\n|\r(?!\n)|\n)[^\S\r\n]*[\r\n])[^])*?(?<!`)\1(?!`)/g;
// The code in text: the blocks between two fences, of which the one that closes is of the same kind and no shorter, or to the end of the text
// when nothing closes them, and what is code in the paragraphs between them.
function codeIn(text: string): { at: number; end: number }[] {
  const code: { at: number; end: number }[] = [];
  const addInline = (from: number, to: number) => {
    for (const { index, 0: span } of text.slice(from, to).matchAll(inline))
      code.push({ at: from + index, end: from + index + span.length });
  };
  let after = 0;
  let block: { at: number; fence: string } | undefined;
  for (const { index: at, 0: line } of text.matchAll(/[^\r\n]+/g)) {
    if (!block) {
      const fence = opening.exec(line)?.[1];
      if (!fence) continue;
      addInline(after, at);
      block = { at, fence };
    } else if (closing.exec(line)?.[1].startsWith(block.fence)) {
      after = at + line.length;
      code.push({ at: block.at, end: after });
      block = undefined;
    }
  }
  if (block) code.push({ at: block.at, end: text.length });
  else addInline(after, text.length);
  return code;
}
