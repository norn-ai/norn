import { title, check, answered, pending, answerOf, settled, expired, failed } from '../feishu/request-cards.ts';
import { refused } from '../tasks/decisions.ts';
import { agentNameOf } from './agent-name.ts';
import { brief, toast } from './notices.ts';
import { answerRequest, waitsOf, webAnswer } from './session-requests.ts';
import type { Store } from './storage.ts';
import type { App } from '../feishu/contracts.ts';
import type { RequestCard, Topic } from './contracts.ts';
import type { Platforms } from '../feishu/platform.ts';
import type { Click, Decider } from '../feishu/request-cards.ts';
import type { Sessions } from '../sessions/sessions.ts';
import type { AgentRequest, Answer } from '../sessions/session-types.ts';
import type { RequestRef } from './session-requests.ts';
import type { WebDecision } from '../tasks/decisions.ts';
import type { RequestWait } from '../tasks/waiting.ts';

export type RequestCardsDeps = {
  store: Store;
  sessions: Pick<Sessions, 'answer' | 'get' | 'events'>;
  app: (id: string) => App;
  post: (t: Topic, content: { card: object }) => Promise<string>;
  updateCard: Platforms['updateCard'];
  update: (t: Topic, fields: Partial<Topic>) => void;
  queue: (t: Topic, task: () => Promise<unknown>) => Promise<unknown>;
};

// Request request of the agent of topic t, as the state below in memory names it.
const keyOf = (t: Topic, request: string) => t.id + ' ' + request;

// The requests that the agents of topics wait on, permissions and questions, and their Feishu cards: a card goes into the thread when the
// session reports a request (see TopicEvents), the owner answers with a click on it or on the web page (see decide), both through the
// session layer in the same way (see #answer), and the card shows how it ended. The requests are those of the session: one whose card never
// reached Feishu can be answered all the same. It is kept separate from Topics because the answers under way have their own lifecycle,
// independent of the topic's queue.
export class RequestCards {
  // In memory, all by keyOf:
  // - answering: the requests that a click or a decision on the web page answers now → a promise of the end of that, which never rejects.
  //   Anyone else who answers meanwhile is told so, and nobody is asked again.
  // - #unposted: the requests whose card Feishu refused → the topic and the request, until the card is posted or the request is over. One
  //   missing card can leave an agent waiting for hours, so these are tried again with every tick (see postAgain).
  // - #posting: the requests whose card is on its way to Feishu → the card that takes its place once it is there, when the owner answered
  //   first on the web page.
  readonly answering = new Map<string, Promise<unknown>>();
  #unposted = new Map<string, { t: Topic; r: AgentRequest }>();
  #posting = new Map<string, { last?: object }>();
  // A counter that numbers card drawings (separate from Adoption's counter, which is safe because Feishu dedupes clicks by card message,
  // operator and button value, and request cards and adopt pickers are different messages).
  #renders = 0;
  #deps: RequestCardsDeps;

  constructor(deps: RequestCardsDeps) {
    this.#deps = deps;
  }

  // The requests that the agents of the open topics wait on, whether or not their cards reached Feishu; one that is being answered now waits
  // for nobody.
  async waitingRequests(): Promise<RequestWait[]> {
    const waits = this.#deps.store.data.topics.filter(isOpen).map(async (t) => {
      const { requests } = await waitsOf(this.#deps.sessions, t.session!);
      return requests
        .filter(({ request }) => !this.answering.has(keyOf(t, request.id)))
        .map((wait) => ({ kind: 'request' as const, topic: t, session: t.session!, ...wait }));
    });
    return (await Promise.all(waits)).flat();
  }

  // The agent of topic t waits on request r: its card goes where the topic's messages go. A request that has a card already, as when the
  // event comes again after a restart, gets no second one, and one that the session no longer waits on, as when the owner answered it on the
  // web page before its event was read here, gets none. A card that Feishu refused is tried again with the next tick; it is logged when
  // it is first refused, and not at each try after, which would fill the log every 10 seconds while Feishu refuses. Runs in the queue of t.
  async opened(t: Topic, r: AgentRequest) {
    const key = keyOf(t, r.id);
    if (t.cards.some((c) => c.request === r.id)) return;
    const posting: { last?: object } = {};
    this.#posting.set(key, posting);
    try {
      if (!(await this.#waitsOn(t, r))) {
        this.#unposted.delete(key);
        return;
      }
      const messageId = await this.#deps.post(t, { card: pending(r, ++this.#renders) });
      this.#unposted.delete(key);
      const c = { request: r.id, messageId, title: title(r) };
      this.#deps.update(t, { cards: [...t.cards, c] });
      this.#deps.store.log('请求卡片', `${agentNameOf(t)}：已发送请求 #${r.id} 的卡片`);
      if (posting.last) await this.drop(t, c, posting.last);
    } catch (e) {
      if (posting.last) return;
      const triedBefore = this.#unposted.has(key);
      this.#unposted.set(key, { t, r });
      if (!triedBefore)
        this.#deps.store.log('请求卡片', `${agentNameOf(t)}：请求 #${r.id} 的卡片未发出，${brief(e)}`, 'error');
    } finally {
      this.#posting.delete(key);
    }
  }

  // Whether the agent of topic t still waits on request r, and not on another one under the same id (see check). A topic that did not record
  // its session yet, which its start is about to do, has only just heard of the request.
  async #waitsOn(t: Topic, r: AgentRequest) {
    if (!t.session) return true;
    const { requests } = await this.#deps.sessions.get(t.session!);
    return requests.some((x) => x.id === r.id && check(x) === check(r));
  }

  // Tries again to post the cards that Feishu refused. Each one runs in the queue of its topic, where the request may have closed or the
  // topic ended since, and the card is then not posted. A request that is being answered is left for a later tick: it needs a card only when
  // the answer does not reach the agent. Never rejects.
  async postAgain() {
    const tries = [...this.#unposted.entries()].map(([key, { t, r }]) =>
      this.#deps
        .queue(t, async () => {
          if (!this.#unposted.has(key) || this.answering.has(key)) return;
          if (t.state === 'open') await this.opened(t, r);
          else this.#unposted.delete(key);
        })
        .catch(() => {}),
    );
    await Promise.all(tries);
  }

  // Request request of the agent of topic t is over, answered in its terminal or no longer waited on: its card shows 已失效. One that is
  // being answered shows that answer instead, and 已失效 only when the answer did not reach the agent.
  async closed(t: Topic, request: string) {
    const key = keyOf(t, request);
    this.#unposted.delete(key);
    const c = t.cards.find((x) => x.request === request);
    if (!c) return;
    const answering = this.answering.get(key);
    if (!answering) return this.drop(t, c);
    // The queue of the topic, which calls this, goes on meanwhile: the machine of the agent can take long to answer.
    void answering.then(() => (t.cards.includes(c) ? this.drop(t, c) : undefined));
  }

  // Request request of topic t was answered: the card that it has, or that is on its way, shows last, and no card goes out for it any more.
  // Never rejects.
  async #showAnswer(t: Topic, request: string, last: object) {
    const key = keyOf(t, request);
    this.#unposted.delete(key);
    const posting = this.#posting.get(key);
    if (posting) posting.last = last;
    const c = t.cards.find((x) => x.request === request);
    if (c) await this.drop(t, c, last);
  }

  // Drops record c and shows its last card: 已失效 unless given another. At most once: the record is dropped before Feishu is called, and a
  // failed update is only logged.
  async drop(t: Topic, c: RequestCard, card: object = expired(c.title)) {
    this.#deps.update(t, { cards: t.cards.filter((x) => x !== c) });
    try {
      await this.#deps.updateCard(this.#deps.app(t.appId), c.messageId, card);
    } catch (e) {
      this.#deps.store.log('请求卡片', `${agentNameOf(t)}：请求 #${c.request} 的卡片未能更新，${brief(e)}`, 'error');
    }
  }

  // Expires all remaining request cards of topic t when the topic ends or is wrapped up.
  async dropAll(t: Topic) {
    for (const key of this.#unposted.keys()) if (key.startsWith(t.id + ' ')) this.#unposted.delete(key);
    for (const c of [...(t.cards ?? [])]) await this.drop(t, c);
  }

  // Expires the cards of topic t whose request its session does not wait on, as after a restart.
  async expireStale(t: Topic) {
    if (!t.cards?.length) return;
    let waiting: string[] = [];
    if (t.session && t.state === 'open') {
      try {
        waiting = (await this.#deps.sessions.get(t.session)).requests.map((r) => r.id);
      } catch {
        waiting = [];
      }
    }
    for (const c of [...t.cards]) if (!waiting.includes(c.request)) await this.drop(t, c);
  }

  // A click on a request card by someone on the app's allowlist (see Platforms), which waits for the returned callback response: Feishu
  // gives it a few seconds, and the runtime of another machine can take longer. The answer goes to the session layer afterwards and outside
  // the topic's queue; the card then shows how it ended.
  click(a: App, evt: Click) {
    const v = evt.action?.value || {};
    const t = this.#deps.store.data.topics.find(
      (x) => x.appId === a.id && !x.going && x.cards?.some((c) => c.messageId === evt.messageId),
    );
    const c = t?.cards.find((x) => x.messageId === evt.messageId && x.request === v.request);
    if (!t || !c) return toast('info', '这个请求已失效');
    if (this.answering.has(keyOf(t, c.request))) return toast('info', '正在提交，请稍候');
    const complete = v.decision != null || answered(v.questions, evt.action.formValue);
    void this.#whileAnswering(t, c.request, () => this.#applyClick(t, c, evt, complete));
    if (t.state !== 'open') return toast('info', '这个请求已失效');
    return complete ? toast('info', '正在提交') : toast('warning', '请回答所有问题');
  }

  // What the owner decided on the web page about the request that ref names, of the agent of the topic whose session is session (see
  // ApiPending): resolves once the agent has the answer, which the card then shows. Rejects with invalid_request for an answer that the
  // request does not take, with settled when somebody answers the request now or its topic ended, and with request_not_found when the agent
  // does not wait on it any more. When the answer does not reach the agent, it rejects with what the session layer says, and the request
  // waits as before, with its card.
  async decide(session: string, ref: RequestRef, decision: WebDecision) {
    const t = this.#deps.store.data.topics.find((x) => x.session === session && isOpen(x));
    if (!t) throw refused('settled', '这个 Agent 的话题已经结束，请求已失效');
    if (this.answering.has(keyOf(t, ref.request))) throw refused('settled', '这个请求正在处理');
    await this.#whileAnswering(t, ref.request, () =>
      this.#answer(t, ref, 'web', (request) => webAnswer(request, decision)),
    );
  }

  // Runs answer, which answers request request of topic t, and keeps everybody else from answering it meanwhile (see answering).
  #whileAnswering<T>(t: Topic, request: string, answer: () => Promise<T>): Promise<T> {
    const key = keyOf(t, request);
    const work = answer().finally(() => this.answering.delete(key));
    this.answering.set(
      key,
      work.catch(() => {}),
    );
    return work;
  }

  // Gives the agent of topic t the answer of who to the request that ref names, for a click as for a decision on the web page (see
  // answerRequest, which answerOf is for), and shows it on the card. Resolves to the request, and to whether there was an answer to give.
  async #answer(t: Topic, ref: RequestRef, who: Decider, answerOf: (request: AgentRequest) => Answer | null) {
    const { request, answer } = await answerRequest(this.#deps.sessions, t.session!, ref, answerOf);
    if (!answer) return { request, given: false };
    const where = who === 'web' ? '在网页上' : '在飞书中';
    this.#deps.store.log('请求卡片', `${agentNameOf(t)}：请求 #${request.id} 已${where}回答`);
    // The agent has its answer, and who gave it does not wait for Feishu.
    void this.#showAnswer(t, request.id, settled(request, answer, who));
    return { request, given: true };
  }

  // Answers the request of record c from a click, or draws its card again when a question is left unanswered. The card must still show the
  // request; the record keeps only its title. Never rejects.
  async #applyClick(t: Topic, c: RequestCard, { operator, action }: Click, complete: boolean) {
    try {
      if (t.state !== 'open') return await this.drop(t, c);
      const ref = { request: c.request, check: action.value!.check };
      const { request, given } = await this.#answer(t, ref, operator, (r) => (complete ? answerOf(r, action) : null));
      if (given) return;
      const again = pending(request, ++this.#renders, action.formValue);
      await this.#deps.updateCard(this.#deps.app(t.appId), c.messageId, again);
    } catch (e) {
      if (e.code === 'request_not_found') return await this.drop(t, c);
      // Whether the agent took the answer is unknown: the card says that it failed, and a request that the agent still waits on gets a new
      // card, as the failed card promises.
      this.#deps.store.log('请求卡片', `${agentNameOf(t)}：请求 #${c.request} 未能回答，${brief(e)}`, 'error');
      if (!t.cards?.includes(c)) return;
      await this.drop(t, c, failed(c.title));
      await this.#offerAgain(t, c.request);
    }
  }

  // Posts the card of request again when the agent of topic t still waits on it, in the queue of t. Never rejects.
  async #offerAgain(t: Topic, request: string) {
    try {
      await this.#deps.queue(t, async () => {
        const r = (await this.#deps.sessions.get(t.session!)).requests.find((x) => x.id === request);
        if (r && t.state === 'open') await this.opened(t, r);
      });
    } catch (e) {
      this.#deps.store.log('请求卡片', `${agentNameOf(t)}：请求 #${request} 的卡片没能重新发出，${brief(e)}`, 'error');
    }
  }
}

// Whether topic t has a session whose requests somebody can answer.
const isOpen = (t: Topic) => t.state === 'open' && !t.going && Boolean(t.session);
