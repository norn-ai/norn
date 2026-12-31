import type { CallerOf, Commands } from '../capabilities/commands.ts';
import { text } from '../store/core.ts';
import type { AgentKnowledge } from './agent-knowledge.ts';
import type { CommandStops } from './command-stops.ts';
import type { KnowledgeEntry, KnowledgeStore } from './knowledge.ts';

// Hands an agent the entries that it has to read before it runs a command. An entry names such commands (see commandsOf in knowledge.ts).
// The clients of the machines watch for them (see machines/command-watch.ts): they take the list of watched(), match it where the
// agent runs, and ask here only once a command matches, with the IDs of the entries and never with the command. The first request asks
// whether the agent has any of them left to read, and changes nothing, since a client that waited too long for the answer has let the command
// run. The second stops the command: it counts the entries as read and answers with their text, so that what the agent reads and what
// counts as read are the same, also when an entry changed in between.
//
// An agent that has read an entry is not stopped for it again for repeatMs, so that running the command once more is all it takes. It
// counts as not having read it once the entry changed or the agent works in another context, a new conversation or one that was
// compacted, where the text is gone.

const repeatMs = 4 * 3600_000;
// The most characters that the bodies of one answer have together. Codex puts an answer of more than about 2,500 tokens in a file and shows
// its beginning, and every agent pays for a long one, so a body that is longer than its share ends in the command that reads all of it.
const bodyChars = 8000;

type Deps = {
  knowledge: KnowledgeStore;
  agents: Pick<AgentKnowledge, 'reach'>;
  stops: CommandStops;
  // Whether the owner has the feature on, read at every request.
  isOn: () => boolean;
  now: () => number;
};

export class BeforeCommand {
  #deps: Deps;

  constructor(deps: Deps) {
    this.#deps = deps;
  }

  // The commands to watch, each as its words with the ID of its entry, or null while the feature is off.
  watched(): { id: string; words: string[] }[] | null {
    return this.#deps.isOn() ? this.#deps.knowledge.watchedCommands() : null;
  }

  // Registers the two requests of a machine whose agent is about to run a command that matches. No norn command sends them: the client of the
  // machine does, for the agent (see ControlApi.checkCommand and stopCommand).
  register(commands: Commands) {
    commands.register('hooks', 'check', {
      needs: 'session',
      words: '运行命令前的检查',
      run: async (caller, body) => ({ stops: (await this.#unread(caller, body)).length > 0 }),
    });
    commands.register('hooks', 'stop', {
      needs: 'session',
      words: '运行命令前的检查',
      run: async (caller, body) => {
        const entries = await this.#unread(caller, body, { given: true });
        return { reason: entries.length ? stopText(entries) : null };
      },
    });
  }

  // The entries among those of body that the agent of caller has to read and has not. Once it is given them, they count as read from now on,
  // and of two requests at the same time only the first finds them.
  async #unread(caller: CallerOf<'session'>, body: Record<string, unknown>, { given = false } = {}) {
    const { knowledge, agents, stops, isOn, now } = this.#deps;
    if (!isOn()) return [];
    if (!Array.isArray(body.entries) || body.entries.length > 200) throw Error('条目列表无效');
    const reader = { session: caller.session, context: text(body.context, 300) };
    const { actor, bases } = await agents.reach(caller);
    const at = now();
    const entries = knowledge
      .commandEntries(
        body.entries.map(String),
        bases.map((b) => b.name),
      )
      .filter((entry) => !stops.has(entry, reader, at - repeatMs));
    if (given) for (const entry of entries) stops.add(entry, reader, actor, at);
    return entries;
  }

  // The stops for the console, newest first; entryId and limit of params narrow them.
  listStops(params: URLSearchParams) {
    return {
      stops: this.#deps.stops.list({
        entryId: params.get('entryId') || undefined,
        limit: params.get('limit') || undefined,
      }),
    };
  }
}

// What the agent reads instead of running its command. What to do next comes first, where a cut by the agent's own program does not reach.
function stopText(entries: KnowledgeEntry[]) {
  const share = Math.floor(bodyChars / entries.length);
  return [
    [
      `这条命令还没有运行：知识库里有 ${entries.length} 个条目写明了运行它之前要先看，内容在下面。`,
      '- 命令和条目说的不一致：照着改好再运行。',
      '- 命令已经符合，或者条目说的不是这件事：原样再运行一次，会放行。',
    ].join('\n'),
    ...entries.map((entry) => `## ${entry.title}\n条目 ID：${entry.id}\n\n${bodyWithin(entry, share)}`),
  ].join('\n\n');
}

function bodyWithin({ id, body }: KnowledgeEntry, limit: number) {
  if (body.length <= limit) return body;
  return `${body.slice(0, limit)}……\n（正文还有 ${body.length - limit} 个字符，运行 norn knowledge read ${id} 看全文。）`;
}
