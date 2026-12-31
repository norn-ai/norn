import crypto from 'node:crypto';
import { hookEvent, hookRefusal } from './agent-hooks.ts';
import type { Kind } from './contracts.ts';
import type { ControlApi, Identity, Peer } from './link.ts';

// Stops an agent before it runs a command when the control plane has something for it to read first. The control plane names the commands
// that it watches; a hook of every agent that Bridge started asks here before each shell command (see the socket in client.ts); and only when
// the command matches does this ask the control plane, which answers with what the agent reads instead of running it. The control plane hears
// in a second request that the agent gets this, since the command may run by then without waiting for the answer. The command stays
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
  // The last compaction of each conversation since the client runs, by an ID of its own, which no other compaction has, also not one from
  // before the client started. It goes into the name of the context, so that the control plane sees a new one. A client that starts anew
  // forgets it, and what the agent read before the compaction then counts as read again for a while.
  #compacted = new Map<string, string>();

  // peer() is the connection to the control plane while there is one. A command that matches waits at most waitMs, for everything together.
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
    const stop = await this.#stop(entries, this.#contextOf(event.context), identify);
    return stop === null ? null : hookRefusal(kind, stop);
  }

  // What the agent reads instead of running its command, or null when the command runs. All steps share one deadline, and none begins
  // after one that failed or was late: the command runs by then, and what the agent did not get must not be recorded as read. Only an
  // answer to the last step that itself comes too late leaves such a record.
  async #stop(entries: string[], context: string, identify: () => Promise<Identity>): Promise<string | null> {
    const deadline = performance.now() + this.#waitMs;
    const caller = await before(deadline, identify);
    const peer = this.#peer();
    if (!caller || !peer) return null;
    const about = { caller, entries, context };
    const answer = await before(deadline, (timeoutMs) => peer.call('beforeCommand', about, { timeoutMs }));
    if (!answer?.stop) return null;
    const told = await before(deadline, (timeoutMs) => peer.call('commandStopped', about, { timeoutMs }));
    return told?.recorded ? answer.stop : null;
  }

  #compact(context: string) {
    // Put in again, the conversation is the last to go.
    this.#compacted.delete(context);
    this.#compacted.set(context, crypto.randomUUID());
    if (this.#compacted.size > compactedLimit) this.#compacted.delete(this.#compacted.keys().next().value!);
  }

  #contextOf(context: string) {
    const compaction = this.#compacted.get(context);
    return compaction === undefined ? context : `${context}#${compaction}`;
  }
}

function byFirstWord(watched: WatchedCommand[]) {
  const map = new Map<string, WatchedCommand[]>();
  for (const command of watched) {
    const same = map.get(command.words[0]);
    if (same) same.push(command);
    else map.set(command.words[0], [command]);
  }
  return map;
}

// What step resolves to, or null when it fails or does not get there before deadline, a time of performance.now(). step gets the
// milliseconds that are left, and does not begin without any.
async function before<T>(deadline: number, step: (ms: number) => Promise<T>): Promise<T | null> {
  const ms = deadline - performance.now();
  if (ms <= 0) return null;
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  try {
    return await Promise.race([step(ms), late]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// The IDs of the watched commands that match the text of a shell command. It is no parser of the shell: it takes the text apart where one
// command ends and the next begins, and those into words at the spaces. A command matches when all its words stand next to each other in one of the
// parts, so that quoted text and a command inside another one count as they are written. An agent can write a whole file in one command,
// and the client does nothing else meanwhile, so what counts for a part is found out once and not for each match in it.
function matching(text: string, watched: Map<string, WatchedCommand[]>): string[] {
  const ids = new Set<string>();
  // A line that ends in a backslash goes on in the next. An & next to < or > belongs to a redirection, as in 2>&1.
  for (const part of text.replace(/\\\r?\n/g, ' ').split(/[\n;|]|(?<![<>])&(?!>)/)) {
    const words = part.split(/\s+/).filter(Boolean);
    if (readsHelp(words)) continue;
    words.forEach((word, i) => {
      // A command with help right after the watched words only asks for help as well.
      for (const { id, words: wanted } of watched.get(word) ?? [])
        if (wanted.every((w, n) => words[i + n] === w) && words[i + wanted.length] !== 'help') ids.add(id);
    });
  }
  return [...ids];
}

// Whether words, of one command, only ask for help: --help anywhere, or -h as the last word. An -h with something behind it is an option of
// that program, such as a host, unless only a redirection follows.
function readsHelp(words: string[]) {
  if (words.includes('--help')) return true;
  const next = words.indexOf('-h') + 1;
  return next > 0 && (next === words.length || /^(\d*|&)[<>]/.test(words[next]));
}
