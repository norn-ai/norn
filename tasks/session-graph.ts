import { graphRoots, graphTree } from './graph.ts';
import type { GraphFacts } from './graph.ts';
import type { GraphNodeKey, GraphRootsResponse, GraphTreeResponse } from './graph-types.ts';
import type { Asks } from '../asks/asks.ts';
import type { Schedules } from '../schedules/schedules.ts';
import type { TopicViews } from '../topics/topic-views.ts';

type Deps = {
  topics: Pick<TopicViews, 'graphFacts'>;
  asks: Pick<Asks, 'view'>;
  schedules: Pick<Schedules, 'consoleList'>;
  now: () => number;
};

// What GET /api/graph/roots and GET /api/graph/tree answer (see docs/api.md): the graph of root sessions and their trees (see graph.ts) over
// what the plugins that hold the records say of them now. It is worked out anew for each answer, since there are few enough sessions.
export class SessionGraph {
  #deps: Deps;
  constructor(deps: Deps) {
    this.#deps = deps;
  }

  // Every root session, with what its tree adds up to.
  async roots(): Promise<GraphRootsResponse> {
    return { roots: graphRoots(await this.#facts(), this.#deps.now()) };
  }

  // The tree under the root session whose key is root, with the status of the answer.
  async tree(root: string | null): Promise<{ status: number; body: GraphTreeResponse | { error: string } }> {
    if (!root || !isKey(root))
      return { status: 400, body: { error: '需要 root：根会话的键，topic:<ID>、ask:<ID> 或 schedule:<ID>' } };
    const tree = graphTree(await this.#facts(), root, this.#deps.now());
    return tree ? { status: 200, body: tree } : { status: 404, body: { error: '没有这个会话' } };
  }

  async #facts(): Promise<GraphFacts> {
    const { topics, asks, schedules } = this.#deps;
    return { topics: await topics.graphFacts(), asks: await asks.view(), schedules: schedules.consoleList() };
  }
}

const isKey = (key: string): key is GraphNodeKey => /^(topic|ask|schedule):/.test(key);
