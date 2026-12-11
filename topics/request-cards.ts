import { title, check, answered, pending, answerOf, settled, expired, failed } from '../feishu/request-cards.ts';
import { BlockedWatch, waits } from '../sessions/agent-state.ts';
import { linked } from './agent-status.ts';
import { brief, toast } from './notices.ts';
import type { Store } from '../store/core.ts';
import type { App, Machine, RequestCard, Topic } from '../store/state.ts';
import type { MachineRuntime } from '../machines/machine-runtime.ts';
import type { AgentState } from '../machines/runtime.ts';
import type { Platforms } from '../feishu/platform.ts';
import type { Click } from '../feishu/request-cards.ts';
import type { BlockedWait, RequestWait } from '../tasks/waiting.ts';

// Ids of the requests an agent of the list waits on.
export const requestIds = (agent: AgentState | undefined) => agent?.requestIds ?? [];

export type RequestCardsDeps = {
  store: Store;
  list: MachineRuntime['list'];
  requests: MachineRuntime['requests'];
  answer: MachineRuntime['answer'];
  app: (id: string) => App;
  target: (t: Topic) => Machine;
  post: (t: Topic, content: { card: object }) => Promise<string>;
  updateCard: Platforms['updateCard'];
  update: (t: Topic, fields: Partial<Topic>) => void;
  onBlocked: (t: Topic, seq: number) => void;
};

// Posts and updates Feishu permission and question cards for a topic's agent, handles card clicks outside the topic queue, and detects
// unanswerable terminal-blocked episodes after two consecutive polls. It is kept separate from Topics because its in-flight click map and
// blocked-episode tracking have their own lifecycle independent of topic prompts.
export class RequestCards {
  declare private deps: RequestCardsDeps;
  // In memory: the clicks being handled as '<topic id> <request id>' → the promise of their handling; per topic the wait of its agent that
  // nobody answers, as the latest list showed it (see blocked); and a counter that numbers card drawings (separate from Adoption's counter,
  // which is safe because Feishu dedupes clicks by card message, operator and button value, and request cards and adopt pickers are
  // different messages).
  declare readonly answering: Map<string, Promise<unknown>>;
  declare private blockedWatch: BlockedWatch;
  declare private renders: number;

  constructor(deps: RequestCardsDeps) {
    this.deps = deps;
    this.answering = new Map();
    this.blockedWatch = new BlockedWatch();
    this.renders = 0;
  }

  // Whether the latest poll saw topic t blocked in the terminal without request cards.
  isBlocked(t: Topic) {
    return this.blockedWatch.waiting(t.id);
  }

  // The ready topics whose agent waits in its terminal for something that only the owner can do there (see blocked): the latest poll saw
  // it wait at the very episode whose notice was given (see markBlocked), so that a flicker that one poll saw does not count, nor an episode
  // that ended. Bridge does not record when the agent began to wait.
  stuckAgents(): BlockedWait[] {
    return this.deps.store.data.topics
      .filter((t) => t.state === 'ready' && t.blockedSeq != null && this.blockedWatch.waitingAt(t.id) === t.blockedSeq)
      .map((t) => ({ kind: 'blocked', topic: t }));
  }

  // The cards of the ready topics whose request nobody answered yet: a card stays recorded until its request is answered or gone (see
  // reconcile and settle), and one that a click is answering now (see answering) waits for nobody. Bridge does not record when a card
  // went out.
  waitingCards(): RequestWait[] {
    return this.deps.store.data.topics
      .filter((t) => t.state === 'ready')
      .flatMap((t) =>
        (t.cards ?? [])
          .filter((c) => !this.answering.has(t.id + ' ' + c.requestId))
          .map((c) => ({ kind: 'request' as const, topic: t, request: c.title })),
      );
  }

  // The notice of a prompt that met a blocked agent covers the blocked episode the agent is in, so sync does not post its own for it.
  // The prompt error carries no stateSeq; it is read from a new list.
  async noticed(t: Topic) {
    try {
      const agents = await this.deps.list(this.deps.target(t));
      const agent = linked(t, agents);
      if (agent?.status === 'blocked') this.markBlocked(t, agent.stateSeq);
    } catch (e) {
      this.deps.store.log('话题通知', `${t.agentName}：${brief(e)}`, 'error');
    }
  }

  // Records that the agent of ready topic t is in blocked episode seq (see blocked), which a notice in its thread covers, and tells the
  // topic that opened t: once an episode, whichever of a list and a prompt that met the blocked agent (see noticed) came to it first.
  markBlocked(t: Topic, seq: number) {
    if (t.blockedSeq === seq) return;
    this.deps.update(t, { blockedSeq: seq });
    this.deps.onBlocked(t, seq);
  }

  // A blocked agent without requests waits on something that Feishu cannot answer, such as a Codex question, any Antigravity approval or
  // question, or a trust prompt. The agent of a topic in the background gets no cards (see hasChanges), so a request that it waits on is
  // such a wait too. Resolves to the stateSeq of such a blocked episode once two lists in a row report it (see BlockedWatch) and no notice
  // covers it yet, else to nothing.
  blocked(t: Topic, agent: AgentState | undefined, ids: number[]) {
    const unanswered = agent && (t.background ? waits(agent) : agent.status === 'blocked' && !ids.length);
    const seq = unanswered ? agent.stateSeq : undefined;
    if (!this.blockedWatch.confirmed(t.id, seq)) return;
    return t.blockedSeq !== seq ? seq : undefined;
  }

  // Records of requests that are no longer in ids, except those being answered from Feishu (see click); and ids without a record.
  gone(t: Topic, ids: number[]) {
    return (t.cards || []).filter((c) => !ids.includes(c.requestId) && !this.answering.has(t.id + ' ' + c.requestId));
  }

  // Request ids that the agent waits on and that do not have a card yet.
  fresh(t: Topic, ids: number[]) {
    return ids.filter((id) => !(t.cards || []).some((c) => c.requestId === id));
  }

  // Whether the cards of topic t differ from ids, the requests the agent waits on. A topic in the background has no thread to show cards in,
  // so it never has any: its agent waits in the terminal, where the owner answers it in the pane, as for a blocked agent.
  hasChanges(t: Topic, ids: number[]) {
    if (t.background) return false;
    return this.gone(t, ids).length > 0 || this.fresh(t, ids).length > 0;
  }

  // Brings the cards of topic t in line with ids, the requests its agent waits on in the list: the card of a request that is gone shows
  // 已失效, and a new request gets a card in the thread. Only requests of the list get one: an older list that is queued after this one
  // then cannot find a card of a request it has not seen. Never rejects.
  async reconcile(m: Machine, t: Topic, ids: number[]) {
    try {
      if (t.state !== 'ready') return;
      const a = this.deps.app(t.appId);
      for (const c of this.gone(t, ids)) await this.drop(a, t, c);
      if (!this.fresh(t, ids).length) return;
      const requests = await this.deps.requests(m, t.agent);
      for (const r of requests)
        if (this.fresh(t, ids).includes(r.id)) {
          // At least once: the record is saved only after Feishu took the card, and a failed send is tried again with the next list.
          // A missing card could keep the agent waiting for hours; a second one costs little.
          try {
            const messageId = await this.deps.post(t, { card: pending(r, ++this.renders) });
            this.deps.update(t, { cards: [...(t.cards || []), { requestId: r.id, messageId, title: title(r) }] });
            this.deps.store.log('请求卡片', `${t.agentName}：已发送请求 #${r.id} 的卡片`);
          } catch (e) {
            this.deps.store.log('请求卡片', `${t.agentName}：请求 #${r.id} 的卡片未发出，${brief(e)}`, 'error');
          }
        }
    } catch (e) {
      this.deps.store.log('请求卡片', `${t.agentName}：${brief(e)}`, 'error');
    }
  }

  // Drops record c and shows its last card: 已失效 unless given another. At most once, like reactions: the record is dropped before Feishu
  // is called, and a failed update is only logged.
  async drop(a: App, t: Topic, c: RequestCard, card: object = expired(c.title)) {
    this.deps.update(t, { cards: (t.cards || []).filter((x) => x !== c) });
    try {
      await this.deps.updateCard(a, c.messageId, card);
    } catch (e) {
      this.deps.store.log('请求卡片', `${t.agentName}：请求 #${c.requestId} 的卡片未能更新，${brief(e)}`, 'error');
    }
  }

  // Expires all remaining request cards of topic t when the topic ends or is wrapped up.
  async dropAll(a: App, t: Topic) {
    for (const c of this.gone(t, [])) await this.drop(a, t, c);
  }

  // A click on a request card by someone on the app's allowlist (see Platforms), which waits for the returned callback response: Feishu
  // gives it a few seconds, and the runtime of another machine can take longer. The answer goes to the runtime afterwards and outside the
  // topic queue, where a message may be starting the agent for a minute; the card then shows how it ended.
  click(a: App, evt: Click) {
    const v = evt.action?.value || {},
      t = this.deps.store.data.topics.find(
        (x) => x.appId === a.id && x.cards?.some((c) => c.messageId === evt.messageId),
      ),
      c = t?.cards.find((x) => x.messageId === evt.messageId && x.requestId === v.request);
    if (!t || !c) return toast('info', '这个请求已失效');
    const key = t.id + ' ' + c.requestId;
    if (this.answering.has(key)) return toast('info', '正在提交，请稍候');
    const complete = v.decision != null || answered(v.questions, evt.action.formValue);
    this.answering.set(
      key,
      this.settle(a, t, c, evt, complete).finally(() => this.answering.delete(key)),
    );
    return t.state !== 'ready'
      ? toast('info', '这个请求已失效')
      : complete
        ? toast('info', '正在提交')
        : toast('warning', '请回答所有问题');
  }

  // Answers record c from a click, or draws its card again when a question is left unanswered. The request is read from the runtime first:
  // the card must still show it, and the record keeps only its title. Never rejects.
  async settle(a: App, t: Topic, c: RequestCard, { operator, action }: Click, complete: boolean) {
    try {
      if (t.state !== 'ready') return await this.drop(a, t, c);
      const m = this.deps.target(t);
      const requests = await this.deps.requests(m, t.agent);
      const r = requests.find((x) => x.id === c.requestId);
      if (!r || check(r) !== action.value!.check) return await this.drop(a, t, c);
      const answer = complete && answerOf(r, action);
      if (!answer) return await this.deps.updateCard(a, c.messageId, pending(r, ++this.renders, action.formValue));
      try {
        await this.deps.answer(m, t.agent, r.id, answer);
      } catch (e) {
        if (e.code === 'request_not_found') return await this.drop(a, t, c);
        throw e;
      }
      this.deps.store.log('请求卡片', `${t.agentName}：请求 #${r.id} 已在飞书中回答`);
      await this.drop(a, t, c, settled(r, answer, operator.openId));
    } catch (e) {
      // Whether the runtime took the answer is unknown. Without its record, the next list sends a new card if the request still waits.
      this.deps.store.log('请求卡片', `${t.agentName}：请求 #${c.requestId} 未能回答，${brief(e)}`, 'error');
      if (t.cards?.includes(c)) await this.drop(a, t, c, failed(c.title));
    }
  }
}
