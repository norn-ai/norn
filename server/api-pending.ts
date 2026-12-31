import { visibleTopics } from '../topics/storage.ts';
import { publicText } from '../store/core.ts';
import { answerable, noticeOn, offered, refTo } from '../sessions/requests.ts';
import { mayHaveTakenEffect } from '../sessions/sessions.ts';
import { whereItRuns } from '../capabilities/agent-configs.ts';
import { refused } from '../tasks/decisions.ts';
import { newComplaints } from '../tasks/owner-waits.ts';
import { requestWords } from '../tasks/waiting.ts';
import type { Store } from './storage.ts';
import type { Ask } from '../asks/contracts.ts';
import type { Asks } from '../asks/asks.ts';
import type { Messages } from '../messages/messages.ts';
import type { AgentSchedules } from '../schedules/agent-schedules.ts';
import type { Decision, RequestQuestion, WaitingRequest } from '../sessions/session-types.ts';
import type { WebDecision } from '../tasks/decisions.ts';
import type { GraphNodeKey } from '../tasks/graph-types.ts';
import type { OwnerWaits } from '../tasks/owner-waits.ts';
import type { SessionGraph } from '../tasks/session-graph.ts';
import type { DraftWait, OnOwner, ProposalWait, RequestWait } from '../tasks/waiting.ts';
import type { Chats } from '../topics/chats.ts';
import type { Topic } from '../topics/contracts.ts';
import type { RequestCards } from '../topics/request-cards.ts';
import type { RequestRef } from '../sessions/requests.ts';

// What waits on the owner, for a web page on which they decide it: GET /api/pending lists it and POST /api/pending/decide decides one item. It
// reads the same sources as norn task waiting (see Waiting) and leaves nothing out: the page is for the owner alone, so it also has the topics of
// groups open to their members, every item and every text whole, and all that the card of an item in Feishu tells the owner. It decides nothing
// itself: a decision goes to the module that keeps the record, which applies it as it applies a click on the card in Feishu, so that of the
// two only the one that comes first takes effect.

// An item of the list. node is its topic or its background ask, by the key that the graph of sessions gives it, and root the root of the tree
// that this is in (see tasks/graph.ts). title is that of the topic or the ask, machine and agent name the machine and the agent
// configuration that its agent runs on and as, chat is the chat of its topic, and since is when it began to wait, in ms.
type Item = {
  id: string;
  topicId?: string;
  node: GraphNodeKey;
  root: GraphNodeKey;
  title: string;
  machine: string;
  agent: string;
  chat?: string;
  since?: number;
};
type OfWait<W extends OnOwner, Left extends keyof W> = Omit<W, 'topic' | 'since' | Left>;
export type PendingItem = Item &
  (
    | OfWait<DraftWait, 'draftId'>
    | {
        kind: 'permission';
        toolName: string;
        description?: string;
        preview: string;
        decisions: Decision[];
        notice?: string;
      }
    | { kind: 'question'; description?: string; questions: RequestQuestion[]; notice?: string }
    | ({ change: 'add' | 'update' } & OfWait<ProposalWait, 'proposalId'>)
    | { kind: 'blocked'; waitsOn?: string }
  );
// missing: the kinds of items of which some could not be read, when there are any.
type PendingList = { items: PendingItem[]; missing?: string[] };

type Deps = {
  waits: Pick<OwnerWaits, 'onOwner'>;
  graph: Pick<SessionGraph, 'rootKeys'>;
  log: (line: string) => void;
  chats: Pick<Chats, 'of'>;
  messages: Pick<Messages, 'decide'>;
  requestCards: Pick<RequestCards, 'decide'>;
  agentSchedules: Pick<AgentSchedules, 'decide'>;
  asks: Pick<Asks, 'decide' | 'find' | 'originTopic'>;
};
type Answer = { status: number; body: { ok: true } | { error: string } };

// The statuses of the decisions that did not take effect, by the code of their error: what was sent is no decision on the item, the item is
// not any more what the page showed, or nothing is left to decide. Every other failure is one of the work that the decision asked for, 502.
const statuses: Record<string, number> = {
  invalid_request: 400,
  changed: 409,
  settled: 409,
  request_answering: 409,
  request_not_found: 409,
  process_not_found: 409,
  session_not_found: 409,
  closed: 409,
};
// Why the answer to a request did not get through to the agent on machine, for error e of the session layer, in the words of the owner; and
// that nobody knows whether it did when the call may have taken effect all the same (see mayHaveTakenEffect). Nothing for an error that says
// it itself.
function notAnswered(e: Error & { code?: string; timedOut?: boolean; notSent?: boolean }, machine: string) {
  if (goneCodes.includes(e.code!)) return 'Agent 不再等待这个请求';
  const unsure = mayHaveTakenEffect(e) ? '，不能确定 Agent 有没有收到回答' : '';
  if (e.timedOut) return `${machine} 没有及时响应${unsure}`;
  if (e.code === 'runtime_unreachable') return `${machine} 的 Agent 运行时连不上${unsure}`;
  // The error of a machine that Bridge does not work with any more has no notSent, and says so itself.
  if (e.code === 'machine_offline' && e.notSent !== undefined) return `${machine} 与 Bridge 断开连接${unsure}`;
}
const goneCodes = ['request_not_found', 'process_not_found', 'session_not_found', 'closed'];

export class ApiPending {
  #store: Pick<Store, 'data'>;
  #deps: Deps;
  #complain: (lines: string[]) => void;

  constructor(store: Pick<Store, 'data'>, deps: Deps) {
    this.#store = store;
    this.#deps = deps;
    this.#complain = newComplaints(deps.log);
  }

  // GET /api/pending: every item, the newest first and those without a time last. What cannot be read keeps nothing else from the list, and
  // missing names it.
  async list(): Promise<PendingList> {
    const { items: waits, missing } = await this.#deps.waits.onOwner();
    const roots = this.#roots();
    if (!roots) missing.push('所在的任务');
    const items = waits.map((wait) => this.#item(wait, roots));
    items.sort((a, b) => (b.since ?? -Infinity) - (a.since ?? -Infinity) || 0);
    return { items, ...(missing.length && { missing }) };
  }

  // The root of the tree that each session is in, or nothing when the graph cannot be read.
  #roots(): Map<GraphNodeKey, GraphNodeKey> | undefined {
    try {
      const roots = this.#deps.graph.rootKeys();
      this.#complain([]);
      return roots;
    } catch (e) {
      this.#complain([`读不出各条所在的任务，${publicText(e.message)}`]);
      return undefined;
    }
  }

  // POST /api/pending/decide {id, action, text?, version?, answers?}: 200 once the decision took effect, for a draft once it went out.
  async decide({ id, action, text, version, answers }: Record<string, unknown>): Promise<Answer> {
    const decision = {
      action,
      ...(text !== undefined && { text }),
      ...(version !== undefined && { version }),
      ...(answers !== undefined && { answers }),
    };
    const item = parsed(id);
    if (!item) return { status: 400, body: { error: 'ID 无效' } };
    try {
      await this.#apply(item, decision);
      return { status: 200, body: { ok: true } };
    } catch (e) {
      const words = item.kind === 'request' && notAnswered(e, this.#machineNameOf(item.session));
      const error = words || publicText(e.message);
      return { status: statuses[e.code] ?? 502, body: { error: error || '处理没有成功' } };
    }
  }

  // Hands decision to the module that keeps the record of item.
  #apply(item: ItemRef, decision: WebDecision): Promise<void> {
    const { messages, agentSchedules, asks, requestCards } = this.#deps;
    switch (item.kind) {
      case 'draft':
        return messages.decide(item.id, decision);
      case 'proposal':
        return agentSchedules.decide(item.id, decision);
      case 'request':
        return (asks.find(item.session) ? asks : requestCards).decide(item.session, item.ref, decision);
      case 'blocked':
        throw refused('invalid_request', 'Agent 停在终端里，只能到终端里处理');
    }
  }

  // What waits, as an item of the list, with its root of roots; without roots, or for a session that they do not know yet, it is taken for a
  // root itself.
  #item(wait: OnOwner, roots?: Map<GraphNodeKey, GraphNodeKey>): PendingItem {
    const { topic, since } = wait;
    const holder = 'askers' in topic ? topic : visibleTopics(this.#store.data).find((t) => t.id === topic.id);
    const chat = 'askers' in topic ? undefined : this.#deps.chats.of(topic)?.name;
    const node: GraphNodeKey = 'askers' in topic ? `ask:${topic.id}` : `topic:${topic.id}`;
    const topicId = 'askers' in topic ? this.#deps.asks.originTopic(topic)?.id : topic.id;
    const item = (id: string): Item => ({
      ...(topicId && { topicId }),
      id,
      node,
      root: roots?.get(node) ?? node,
      title: topic.title,
      ...this.#whereItRuns(holder),
      ...(chat !== undefined && { chat }),
      ...(since !== undefined && { since }),
    });
    switch (wait.kind) {
      case 'draft': {
        const { draftId, topic: _, since: __, ...told } = wait;
        return { ...item(`draft.${draftId}`), ...told };
      }
      case 'request':
        return { ...item(requestId(wait)), ...asked(wait.request) };
      case 'proposal': {
        const { proposalId, topic: _, since: __, ...told } = wait;
        return { ...item(`proposal.${proposalId}`), ...told, change: told.current ? 'update' : 'add' };
      }
      case 'blocked':
        return { ...item(`blocked.${topic.id}`), kind: wait.kind };
    }
  }

  // The machine of the agent of session, which a topic or a background ask holds.
  #machineNameOf(session: string) {
    const holder = this.#deps.asks.find(session) ?? visibleTopics(this.#store.data).find((t) => t.session === session);
    return this.#whereItRuns(holder).machine;
  }

  // The names of the machine and of the agent of holder, as the graph of sessions has them (see whereItRuns), and words for the owner where the
  // record does not say.
  #whereItRuns(holder: Topic | Ask | undefined) {
    const kind = holder && ('askers' in holder ? holder.kind : holder.adopted?.kind);
    return { machine: '未知机器', agent: 'Agent', ...whereItRuns(this.#store.data, { ...holder, kind }) };
  }
}

// What the agent asks with request: the decisions that it offers, or its questions; or what it waits on in its terminal, when it can only be
// answered there.
function asked(request: WaitingRequest) {
  if (!answerable(request)) return { kind: 'blocked' as const, waitsOn: requestWords(request) };
  const { kind, toolName, inputPreview: preview, questions = [] } = request;
  const description = request.description ? { description: request.description } : {};
  const said = noticeOn(request);
  const notice = said ? { notice: said } : {};
  return kind === 'permission'
    ? { kind, toolName, ...description, preview, decisions: offered(request), ...notice }
    : { kind, ...description, questions, ...notice };
}

// An item by its id, which says which record it is and stays the same while the item waits: draft.<delivery>, proposal.<proposal>,
// blocked.<topic or background ask>, and request.<session>.<request>.<check>.<opened>, whose session and request are in base64url, since a
// runtime names its requests as it likes. A runtime can give a number to another request later, which may even ask the same: when it opened,
// in ms, tells the two apart (see RequestRef). A request from before the session layer kept that has an id without it.
type ItemRef =
  { kind: 'draft' | 'proposal' | 'blocked'; id: string } | { kind: 'request'; session: string; ref: RequestRef };

function requestId({ session, request }: RequestWait) {
  const { id, check, openedAt } = refTo(request);
  return ['request', encoded(session), encoded(id), check, ...(openedAt === undefined ? [] : [openedAt])].join('.');
}
const encoded = (text: string) => Buffer.from(text).toString('base64url');
const decoded = (text: string) => Buffer.from(text, 'base64url').toString();

// The item that id names, or nothing for what is no id of an item.
function parsed(id: unknown): ItemRef | undefined {
  if (typeof id !== 'string') return undefined;
  const [kind, ...parts] = id.split('.');
  if (!parts.every(Boolean)) return undefined;
  if (kind === 'request' && (parts.length === 3 || (parts.length === 4 && /^\d+$/.test(parts[3])))) {
    const [session, request, check, opened] = parts;
    const openedAt = opened === undefined ? undefined : Number(opened);
    return { kind, session: decoded(session), ref: { id: decoded(request), check, openedAt } };
  }
  if ((kind === 'draft' || kind === 'proposal' || kind === 'blocked') && parts.length === 1)
    return { kind, id: parts[0] };
  return undefined;
}
