import { graphRoots, graphTree, rootKeys } from './graph.ts';
import { whereItRuns } from '../capabilities/agent-configs.ts';
import type { Store } from './storage.ts';
import type { GraphFacts } from './graph.ts';
import type { GraphNodeKey, GraphRootsResponse, GraphTreeResponse } from './graph-types.ts';
import type { Asks } from '../asks/asks.ts';
import type { Schedules } from '../schedules/schedules.ts';
import type { Chats } from '../topics/chats.ts';
import type { TopicViews } from '../topics/topic-views.ts';

type Deps = {
  topics: Pick<TopicViews, 'graphFacts' | 'graphLinks'>;
  chats: Pick<Chats, 'of'>;
  asks: Pick<Asks, 'view' | 'find' | 'graphLinks'>;
  schedules: Pick<Schedules, 'consoleList' | 'graphLinks'>;
  now: () => number;
};

// What GET /api/graph/roots and GET /api/graph/tree answer (see docs/api.md): the graph of root sessions and their trees (see graph.ts) over
// what the plugins that hold the records say of them now. It is worked out anew for each answer, since there are few enough sessions.
export class SessionGraph {
  #store: Pick<Store, 'data'>;
  #deps: Deps;
  constructor(store: Pick<Store, 'data'>, deps: Deps) {
    this.#store = store;
    this.#deps = deps;
  }

  // Every root session, with what its tree adds up to.
  async roots(): Promise<GraphRootsResponse> {
    return { roots: graphRoots(await this.#facts(), this.#deps.now()) };
  }

  // The key of the root of the tree that each session is in, by the key of the session, for whoever shows something of a session under its root
  // (see ApiPending). It reads the records alone and the state of no session, so that a page can ask for it every few seconds.
  rootKeys(): Map<GraphNodeKey, GraphNodeKey> {
    const { topics, asks, schedules } = this.#deps;
    return rootKeys({ topics: topics.graphLinks(), asks: asks.graphLinks(), schedules: schedules.graphLinks() });
  }

  // The whole tree that the session whose key is node is in, with the status of the answer: a link may name a session that is no root, and
  // whoever follows it does not know the root.
  async tree(node: string | null): Promise<{ status: number; body: GraphTreeResponse | { error: string } }> {
    if (!node || !isKey(node))
      return { status: 400, body: { error: '需要 node：会话的键，topic:<ID>、ask:<ID> 或 schedule:<ID>' } };
    const tree = graphTree(await this.#facts(), node, this.#deps.now());
    return tree ? { status: 200, body: tree } : { status: 404, body: { error: '没有这个会话' } };
  }

  async #facts(): Promise<GraphFacts> {
    const { topics, chats, asks, schedules } = this.#deps;
    return {
      topics: await topics.graphFacts(),
      asks: (await asks.view()).map((ask) => ({ ...ask, ...whereItRuns(this.#store.data, asks.find(ask.id) ?? {}) })),
      schedules: schedules.consoleList().map((s) => ({ ...s, chat: chats.of(s)?.name })),
    };
  }
}

const isKey = (key: string): key is GraphNodeKey => /^(topic|ask|schedule):/.test(key);
