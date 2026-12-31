import { hookEvent, hookRefusal } from './agent-hooks.ts';
import type { Kind } from './contracts.ts';
import type { ControlApi, Identity, Peer } from './link.ts';

// Stops an agent before it runs a command when the control plane has something for it to read first. The control plane names the commands
// that it watches; a hook of every agent that Bridge started asks here before each shell command (see the socket in client.ts); and only when
// the command matches does this ask the control plane, which answers with what the agent reads instead of running it. The command stays
// on the machine: the control plane gets the IDs of what matched. Whatever goes wrong lets the command run, and nothing is logged,
// since a line for each command of each agent would say what they do.

// A command that the control plane watches: the words that stand next to each other in it, and the ID of what there is to read, which
// several commands can share.
export type WatchedCommand = { id: string; words: string[] };

// How often a connected client asks what is watched, so that something new counts within a minute also when one answer fails.
const refreshMs = 20_000;
// How long the client waits for the control plane to say what is watched, which a start of an agent waits for.
const listMs = 3000;
// How many compacted conversations are remembered; the oldest go first.
const compactedLimit = 1000;

export class CommandWatch {
  #peer: () => Peer<ControlApi> | null;
  #waitMs: number;
  // The watched commands by their first word, or null while the control plane watches none, because the owner has the feature off.
  #watched: Map<string, WatchedCommand[]> | null = null;
  // How often each conversation was compacted since the client runs. It goes into the name of its context, so that the control plane sees a
  // new one. A client that starts anew forgets it, and what the agent read before then counts as read again for a while.
  #compacted = new Map<string, number>();

  // peer() is the connection to the control plane while there is one. A command that matches waits at most waitMs for the answer.
  constructor({ peer, waitMs = 4000 }: { peer: () => Peer<ControlApi> | null; waitMs?: number }) {
    this.#peer = peer;
    this.#waitMs = waitMs;
  }

  // Keeps to what the control plane watches until signal says that the connection ended.
  follow(signal: AbortSignal) {
    void this.refresh();
    const timer = setInterval(() => void this.refresh(), refreshMs);
    signal.addEventListener('abort', () => clearInterval(timer));
  }

  // Asks the control plane what it watches, and resolves to whether the feature is on, which is what an agent that starts now needs to
  // know. When the control plane does not say, what it said last counts; one that does not know the question has no such feature.
  async refresh(): Promise<boolean> {
    try {
      const answer = await this.#peer()?.call('commandWatch', {}, { timeoutMs: listMs });
      if (answer) this.#watched = answer.watched && byFirstWord(answer.watched);
    } catch (e) {
      if (e.code === 'unknown_method') this.#watched = null;
    }
    return this.#watched !== null;
  }

  // What the hook of an agent of kind answers to the event input: a refusal in the format of the agent, or null for nothing, and then the
  // command runs. identify tells which agent of the machine it is, and is called only for a command that matches.
  async answer(kind: Kind, input: string, identify: () => Promise<Identity>): Promise<string | null> {
    if (!this.#watched) return null;
    const event = hookEvent(kind, input);
    if (!event) return null;
    if ('compacted' in event) {
      this.#compact(event.compacted);
      return null;
    }
    const entries = matching(event.command, this.#watched);
    if (!entries.length) return null;
    const stop = await within(this.#waitMs, this.#ask(entries, this.#contextOf(event.context), identify));
    return stop ? hookRefusal(kind, stop) : null;
  }

  async #ask(entries: string[], context: string, identify: () => Promise<Identity>) {
    const caller = await identify();
    const answer = await this.#peer()?.call('beforeCommand', { caller, entries, context }, { timeoutMs: this.#waitMs });
    return answer?.stop ?? null;
  }

  #compact(context: string) {
    const times = (this.#compacted.get(context) ?? 0) + 1;
    // Put in again, the conversation is the last to go.
    this.#compacted.delete(context);
    this.#compacted.set(context, times);
    if (this.#compacted.size > compactedLimit) this.#compacted.delete(this.#compacted.keys().next().value!);
  }

  #contextOf(context: string) {
    const times = this.#compacted.get(context);
    return times === undefined ? context : `${context}#${times}`;
  }
}

function byFirstWord(watched: WatchedCommand[]) {
  const map = new Map<string, WatchedCommand[]>();
  for (const command of watched) map.set(command.words[0], [...(map.get(command.words[0]) ?? []), command]);
  return map;
}

// What work resolves to, or null when it fails or takes longer than ms.
async function within<T>(ms: number, work: Promise<T>): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  try {
    return await Promise.race([work, late]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// The IDs of the watched commands that match the text of a shell command. It is no parser of the shell: it takes the text apart where one
// command ends and the next begins, and those into words at the spaces. A command matches when all its words stand next to each other in one of the
// parts, so that quoted text and a command inside another one count as they are written.
function matching(text: string, watched: Map<string, WatchedCommand[]>): string[] {
  const ids = new Set<string>();
  // A line that ends in a backslash goes on in the next. An & next to < or > belongs to a redirection, as in 2>&1.
  for (const part of text.replace(/\\\r?\n/g, ' ').split(/[\n;|]|(?<![<>])&(?!>)/)) {
    const words = part.split(/\s+/).filter(Boolean);
    words.forEach((word, i) => {
      for (const { id, words: wanted } of watched.get(word) ?? [])
        if (wanted.every((w, n) => words[i + n] === w) && !readsHelp(words, i + wanted.length)) ids.add(id);
    });
  }
  return [...ids];
}

// Whether words, of one command, only ask for help: --help anywhere, help right after the watched words, which end before after, or -h as the
// last word. An -h with something behind it is an option of that program, such as a host, unless only a redirection follows.
function readsHelp(words: string[], after: number) {
  if (words.includes('--help') || words[after] === 'help') return true;
  const next = words.indexOf('-h') + 1;
  return next > 0 && (next === words.length || /^(\d*|&)[<>]/.test(words[next]));
}
