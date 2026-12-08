// Turns @name in the text of a reply into mentions of members of the chat, in the form a markdown element of a card takes: <at id=open_id></at>.
//
// The rule is deliberately plain. An @ starts a mention when it is at the start of the text or follows a character that is not a letter or a
// digit (so an address like a@b.com never does). The name is the longest member name that follows the @ exactly. A name made of letters and
// digits at its end must not run on into more of them (@Amy matches Amy, not the start of Amyra). A name that two members share, or that
// no member has, leaves the @ and the text as they were. Code spans and code blocks are left alone, since a name there is code.
export type Member = { openId: string; name: string };

// A fenced block (up to the closing fence or the end of the text) or an inline code span.
const code = /(`{3,}|~{3,})[\s\S]*?(?:\1|$)|`[^`\n]*`/g;
const wordCharacter = /[\p{L}\p{N}_]/u;
const asciiWordCharacter = /[A-Za-z0-9_]/;

// text with the mentions of members; text that holds no @ comes back as it is.
export function mentionMembers(text: string, members: Member[]) {
  if (!text.includes('@') || !members.length) return text;
  const byName = new Map<string, Member[]>();
  for (const m of members) byName.set(m.name, [...(byName.get(m.name) ?? []), m]);
  // Longest names first, so that @Amy Wu wins over a member called Amy.
  const names = [...byName.keys()].filter(Boolean).sort((a, b) => b.length - a.length);
  let out = '',
    from = 0;
  for (const block of text.matchAll(code)) {
    out += mentionOutsideCode(text.slice(from, block.index), names, byName) + block[0];
    from = block.index + block[0].length;
  }
  return out + mentionOutsideCode(text.slice(from), names, byName);
}

function mentionOutsideCode(text: string, names: string[], byName: Map<string, Member[]>) {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const startsMention = text[i] === '@' && (i === 0 || !wordCharacter.test(text[i - 1]));
    const name = startsMention ? names.find((n) => endsAtWordEdge(text, i + 1, n)) : undefined;
    const owners = name ? byName.get(name)! : [];
    if (name && owners.length === 1) {
      out += `<at id=${owners[0].openId}></at>`;
      i += name.length;
    } else {
      out += text[i];
    }
  }
  return out;
}

// Whether name is what follows at start, and does not run on into more letters or digits when it ends in one (Chinese needs no space after a
// name: @赵六你看 mentions 赵六).
function endsAtWordEdge(text: string, start: number, name: string) {
  if (!text.startsWith(name, start)) return false;
  const next = text[start + name.length] ?? '';
  return !(asciiWordCharacter.test(name[name.length - 1]) && asciiWordCharacter.test(next));
}

// How long an outbound bot message waits for the chat's members before going out without mentions.
export const defaultMemberWaitMs = 3000;

// The members of the chat of a message, or none when they cannot be had in time or at all: sending is never held back for mentions.
export async function membersOrNone(lookup: Promise<Member[]>, waitMs = defaultMemberWaitMs): Promise<Member[]> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<Member[]>((resolve) => {
    timer = setTimeout(() => resolve([]), waitMs);
  });
  try {
    return await Promise.race([lookup, timeout]);
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}
