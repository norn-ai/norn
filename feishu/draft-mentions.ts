import { linksIn } from './outbound-cards.ts';
import type { Address, Body } from './outbound-cards.ts';
import type { Mention } from '../capabilities/owner-channel.ts';
import type { OwnerMessage } from '../capabilities/owner-channel.ts';

// Whom the text of a draft mentions, and where. Everything that has to know goes by this one reading: the check of a new draft, which people
// a text that the owner changed still mentions, whom a reply mentions besides, and the message for Feishu's own API. What people get is then
// what the owner confirmed. The owner channel reads the texts that it sends itself; it finds every place that is found here, so that a draft
// is only refused where the channel would refuse it too, or would break a link.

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

// The places in text that mention one of people, or answered, the person whom a reply mentions besides (see senderToMention). The longest
// name wins, since one name can start with another. Where the name is that of two people nobody can tell who is meant, and the place mentions
// none of them.
export function mentionsIn(text: string, people: Mention[], answered?: Mention): MentionPlace[] {
  const names = [...new Set([...people, ...(answered ? [answered] : [])].map((p) => p.name))]
    .filter((name) => name.trim())
    .sort((a, b) => b.length - a.length);
  if (!names.length) return [];
  const literal = [...linksIn(text), ...codeIn(text)];
  const places: MentionPlace[] = [];
  let from = 0;
  for (const { index: at } of text.matchAll(start)) {
    if (at < from) continue;
    const endOf = (name: string) => at + 1 + name.length;
    const name = names.find((n) => text.startsWith(n, at + 1) && !matchesAt(goesOn, text, endOf(n)));
    if (name === undefined) continue;
    const isAddress = mailbox.test(text.slice(at - 1, at)) && matchesAt(restOfAddress, text, endOf(name));
    if (isAddress || literal.some((part) => at < part.end && part.at < endOf(name))) continue;
    from = endOf(name);
    const named = people.filter((p) => p.name === name);
    const person = named.length ? named[0] : answered!;
    if (named.every((p) => p.id === person.id)) places.push({ at, end: from, person });
  }
  return places;
}

// The code in text: the blocks between lines of ```, and what is between two ` of a line.
function codeIn(text: string): { at: number; end: number }[] {
  const code: { at: number; end: number }[] = [];
  let block: number | undefined;
  for (const { index: at, 0: line } of text.matchAll(/[^\r\n]+/g)) {
    const end = at + line.length;
    if (block !== undefined) {
      if (!/^\s*```\s*$/.test(line)) continue;
      code.push({ at: block, end });
      block = undefined;
    } else if (/^\s*```\s*[\w#+.-]*\s*$/.test(line)) block = at;
    else
      for (const { index, 0: span } of line.matchAll(/`[^`]+`/g))
        code.push({ at: at + index, end: at + index + span.length });
  }
  return block === undefined ? code : [...code, { at: block, end: text.length }];
}

// The sender of the message that a draft answers, if the reply mentions them besides the people of the draft: in a group a reply mentions
// whom it answers, or they would not be notified (see reply in machines/owner-channel.ts).
export function senderToMention({
  to,
  body,
  quoted,
}: {
  to: Address;
  body: Body;
  quoted?: OwnerMessage;
}): OwnerMessage['sender'] | undefined {
  if (!quoted?.sender.name || !to.replyTo || to.chatType === 'p2p') return undefined;
  return body.mentions.some(({ id }) => id === quoted.sender.id) ? undefined : quoted.sender;
}
