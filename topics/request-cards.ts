import { visibleTopics } from './storage.ts';
import {
  title,
  answered,
  answeredSomehow,
  pending,
  answerOf,
  endedUnsure,
  settled,
  expired,
  failed,
} from '../feishu/request-cards.ts';
import { sameRequest } from '../sessions/requests.ts';
import { enqueue } from '../store/core.ts';
import { mayHaveTakenEffect } from '../sessions/sessions.ts';
import { refused } from '../tasks/decisions.ts';
import { agentNameOf } from './agent-name.ts';
import { brief, toast } from './notices.ts';
import { waitingRequest, webAnswer } from './session-requests.ts';
import type { Store } from './storage.ts';
import type { App } from '../feishu/contracts.ts';
import type { RequestCard, Topic } from './contracts.ts';
import type { Platforms } from '../feishu/platform.ts';
import type { Click, Decider, Form } from '../feishu/request-cards.ts';
import type { Sessions } from '../sessions/sessions.ts';
import type { RequestRef } from '../sessions/requests.ts';
import type { Answer, RequestIdentity, SessionEvent, WaitingRequest } from '../sessions/session-types.ts';
import type { WebDecision } from '../tasks/decisions.ts';

export type RequestCardsDeps = {
  store: Store;
  sessions: Pick<Sessions, 'answer' | 'get'>;
  app: (id: string) => App;
  post: (t: Topic, content: { card: object }) => Promise<string>;
  updateCard: Platforms['updateCard'];
  update: (t: Topic, fields: Partial<Topic>) => void;
  queue: (t: Topic, task: () => Promise<unknown>) => Promise<unknown>;
};

// Request request of the agent of topic t, as the state below in memory names it.
const keyOf = (t: Topic, { id, openedAt }: RequestIdentity) => `${t.id} ${openedAt} ${id}`;

// The request that card c was posted for.
export const requestOf = (c: RequestCard): RequestIdentity => ({ id: c.request, openedAt: c.openedAt });

// How a request ended, as its session says it: with an answer that the runtime took from Bridge, or without one.
type How = Extract<SessionEvent, { type: 'request.closed' }>['how'];

// The Feishu cards of the requests that the agents of topics wait on, permissions and questions: a card goes into the thread when the
// session reports a request (see TopicEvents), the owner answers with a click on it or on the web page (see decide), both through the
// session layer in the same way (see #answer), and the card shows how it ended. The requests are those of the session: one whose card never
// reached Feishu can be answered all the same, and of several answers the session layer lets one through (see Sessions.answer). It is kept
// separate from Topics because the answers under way have their own lifecycle, independent of the topic's queue.
export class RequestCards {
  // In memory, all by keyOf:
  // - #underWay: the requests that a click or a decision on the web page answers now → a promise of the end of that, which never rejects.
  //   Whoever clicks meanwhile is told so, and what the card shows once the request is over waits for it.
  // - #unsure: the requests with answers of which nobody knows whether the agent got them (see mayHaveTakenEffect) → for each such answer
  //   the card that shows it, which the runtime may still say it took.
  // - #unposted: the requests that need a card → the topic and the request, until the card is posted or the request is over, and whether
  //   Feishu refused it. One missing card can leave an agent waiting for hours, so these are tried again with every tick (see postAgain).
  // - #posting: the requests whose card is on its way to Feishu → the card that takes its place once it is there, when the owner answered
  //   first on the web page.
  // And #updates, by the message of a card: its updates, one after the other, so that the last one is what the card shows.
  #underWay = new Map<string, Promise<void>>();
  #unsure = new Map<string, object[]>();
  #unposted = new Map<string, { t: Topic; r: WaitingRequest; refused?: true }>();
  #posting = new Map<string, { last?: object }>();
  #updates = new Map<string, Promise<unknown>>();
  // A counter that numbers card drawings (separate from Adoption's counter, which is safe because Feishu dedupes clicks by card message,
  // operator and button value, and request cards and adopt pickers are different messages).
  #renders = 0;
  #deps: RequestCardsDeps;

  constructor(deps: RequestCardsDeps) {
    this.#deps = deps;
  }

  // The agent of topic t waits on request r: its card goes where the topic's messages go. A request that has a card already, as when the
  // event comes again after a restart, gets no second one, and one that is over by now gets none. One that the owner answers on the web
  // page before its event was read here needs a card only when the answer does not get through, which the next ticks see. So does a card
  // that Feishu refused; it is logged when it is first refused, and not at each try after, which would fill the log every 10 seconds
  // while Feishu refuses. Runs in the queue of t.
  async opened(t: Topic, r: WaitingRequest) {
    const key = keyOf(t, r);
    if (this.#cardOf(t, r)) return;
    const posting: { last?: object } = {};
    this.#posting.set(key, posting);
    try {
      const standing = await this.#standing(t, r);
      if (standing === 'over') this.#unposted.delete(key);
      if (standing === 'answering') this.#unposted.set(key, { ...this.#unposted.get(key), t, r });
      if (standing === 'over' || standing === 'answering') return;
      const messageId = await this.#deps.post(t, { card: pending(standing, ++this.#renders) });
      this.#unposted.delete(key);
      const c = {
        request: r.id,
        ...(r.openedAt !== undefined && { openedAt: r.openedAt }),
        messageId,
        title: title(r),
        ...(standing.unsure && { unsure: true as const }),
      };
      this.#deps.update(t, { cards: [...t.cards, c] });
      this.#deps.store.log('请求卡片', `${agentNameOf(t)}：已发送请求 #${r.id} 的卡片`);
      if (posting.last) await this.#drop(t, c, posting.last);
      // The owner answered on the web page meanwhile, without a result, which the card does not say yet.
      else if (this.#unsure.has(key) && !standing.unsure) await this.#drawAgain(t, c);
    } catch (e) {
      if (posting.last) return;
      const triedBefore = this.#unposted.get(key)?.refused;
      this.#unposted.set(key, { t, r, refused: true });
      if (!triedBefore)
        this.#deps.store.log('请求卡片', `${agentNameOf(t)}：请求 #${r.id} 的卡片未发出，${brief(e)}`, 'error');
    } finally {
      this.#posting.delete(key);
    }
  }

  // The card that request request of topic t has, if any.
  #cardOf(t: Topic, request: RequestIdentity): RequestCard | undefined {
    return t.cards.find((c) => sameRequest(requestOf(c), request));
  }

  // How request r of the agent of topic t stands: as the agent waits on it now, an answer is on its way to the agent or was taken, or it is
  // over. A topic that did not record its session yet, which its start is about to do, has only just heard of the request.
  async #standing(t: Topic, r: WaitingRequest): Promise<WaitingRequest | 'answering' | 'over'> {
    if (!t.session) return r;
    const { requests, answering } = await this.#deps.sessions.get(t.session);
    const waiting = requests.find((x) => sameRequest(x, r));
    if (waiting) return waiting;
    return answering?.some((x) => sameRequest(x, r)) ? 'answering' : 'over';
  }

  // Tries again to post the cards that are missing. Each one runs in the queue of its topic, where the request may have closed or the topic
  // ended since, and the card is then not posted. Never rejects.
  async postAgain() {
    const tries = [...this.#unposted.entries()].map(([key, { t, r }]) =>
      this.#deps
        .queue(t, async () => {
          if (!this.#unposted.has(key)) return;
          if (t.state === 'open') await this.opened(t, r);
          else this.#unposted.delete(key);
        })
        .catch(() => {}),
    );
    await Promise.all(tries);
  }

  // Request request of the agent of topic t is over, as how says it, and its card shows that (see #over). For a request that is being
  // answered it waits for the end of that, which says more: the card shows the answer when it got through.
  async closed(t: Topic, request: RequestIdentity, how: How) {
    const key = keyOf(t, request);
    this.#unposted.delete(key);
    const underWay = this.#underWay.get(key);
    if (!underWay) return this.#over(t, request, how);
    // The queue of the topic, which calls this, goes on meanwhile: the machine of the agent can take long to answer.
    void underWay.then(() => this.#over(t, request, how));
  }

  // Shows on the card of request request of topic t, if it still has one, how the request ended. The runtime took an answer: the one of which
  // Bridge did not know that when there is only that one, else that there was one, as after a restart of the control plane. Without an
  // answer: 已失效, unless one may have reached the agent. Never rejects.
  async #over(t: Topic, request: RequestIdentity, how: How) {
    const key = keyOf(t, request);
    const unsure = this.#unsure.get(key) ?? [];
    this.#unsure.delete(key);
    const c = this.#cardOf(t, request);
    if (!c) return;
    if (how === 'answered') return this.#drop(t, c, unsure.length === 1 ? unsure[0] : answeredSomehow(c.title));
    return this.#drop(t, c, unsure.length || c.unsure ? endedUnsure(c.title) : expired(c.title));
  }

  // Request request of topic t was answered: the card that it has, or that is on its way, shows last, and no card goes out for it any more.
  // Never rejects.
  async #showAnswer(t: Topic, request: RequestIdentity, last: object) {
    const key = keyOf(t, request);
    this.#unposted.delete(key);
    this.#unsure.delete(key);
    const posting = this.#posting.get(key);
    if (posting) posting.last = last;
    const c = this.#cardOf(t, request);
    if (c) await this.#drop(t, c, last);
  }

  // Drops record c and shows card, its last one. At most once: the record is dropped before Feishu is called.
  async #drop(t: Topic, c: RequestCard, card: object) {
    this.#deps.update(t, { cards: t.cards.filter((x) => x !== c) });
    await this.#update(t, c, async () => card);
  }

  // Draws card c of topic t again as its request stands now, with buttons that can be clicked again, the choices of form kept. Nothing for a
  // card that has shown its last by then, or whose request nobody can answer now.
  #drawAgain(t: Topic, c: RequestCard, form?: Form) {
    return this.#update(t, c, async () => {
      if (!t.cards.includes(c)) return undefined;
      const { requests } = await this.#deps.sessions.get(t.session!);
      const request = requests.find((r) => sameRequest(r, requestOf(c)));
      if (!request) return undefined;
      if (request.unsure) {
        c.unsure = true;
        this.#deps.update(t, { cards: t.cards });
      }
      return pending(request, ++this.#renders, form);
    });
  }

  // Shows what draw gives, if anything, on card c of topic t, after the updates of the card that are under way. A failed update is only
  // logged. Never rejects.
  #update(t: Topic, c: RequestCard, draw: () => Promise<object | undefined>) {
    return enqueue(this.#updates, c.messageId, async () => {
      try {
        const card = await draw();
        if (card) await this.#deps.updateCard(this.#deps.app(t.appId), c.messageId, card);
      } catch (e) {
        this.#deps.store.log('请求卡片', `${agentNameOf(t)}：请求 #${c.request} 的卡片未能更新，${brief(e)}`, 'error');
      }
    });
  }

  // The requests of topic t are over when the topic ends or is wrapped up: its remaining cards say so (see closed).
  async dropAll(t: Topic) {
    for (const key of this.#unposted.keys()) if (key.startsWith(t.id + ' ')) this.#unposted.delete(key);
    for (const c of [...(t.cards ?? [])]) await this.closed(t, requestOf(c), 'withdrawn');
  }

  // Expires the cards of topic t whose request its session does not have any more, as after a restart. One whose answer the runtime took
  // is there until its request.closed event comes, which says what the card shows. A card whose request was being answered when the control
  // plane stopped says that this answer has no result.
  async expireStale(t: Topic) {
    if (!t.cards?.length) return;
    let there: (RequestIdentity & Pick<WaitingRequest, 'unsure'>)[] = [];
    if (t.session && t.state === 'open') {
      try {
        const { requests, answering } = await this.#deps.sessions.get(t.session);
        there = [...requests, ...(answering ?? [])];
      } catch {
        // Nobody can answer a request of a session that cannot be read.
      }
    }
    for (const c of [...t.cards]) {
      const request = there.find((r) => sameRequest(r, requestOf(c)));
      if (!request) await this.#over(t, requestOf(c), 'withdrawn');
      else if (request.unsure) await this.#drawAgain(t, c);
    }
  }

  // A click on a request card by someone on the app's allowlist (see Platforms), which waits for the returned callback response: Feishu
  // gives it a few seconds, and the runtime of another machine can take longer. The answer goes to the session layer afterwards and outside
  // the topic's queue; the card then shows how it ended.
  click(a: App, evt: Click) {
    const v = evt.action?.value || {};
    const t = visibleTopics(this.#deps.store.data).find(
      (x) => x.appId === a.id && x.cards?.some((c) => c.messageId === evt.messageId),
    );
    const c = t?.cards.find((x) => x.messageId === evt.messageId && x.request === v.request);
    if (!t || !c) return toast('info', '这个请求已失效');
    if (this.#underWay.has(keyOf(t, requestOf(c)))) return toast('info', '正在提交，请稍候');
    const complete = v.decision != null || answered(v.questions, evt.action.formValue);
    void this.#whileAnswering(t, requestOf(c), () => this.#applyClick(t, c, evt, complete));
    if (t.state !== 'open') return toast('info', '这个请求已失效');
    return complete ? toast('info', '正在提交') : toast('warning', '请回答所有问题');
  }

  // What the owner decided on the web page about the request that ref names, of the agent of the topic whose session is session (see
  // ApiPending): resolves once the agent has the answer, which the card then shows. Rejects with invalid_request for an answer that the
  // request does not take, with settled when its topic ended, with request_answering when somebody else answers the request, and with
  // request_not_found when the agent does not wait on it any more. When the answer does not get through, or nobody knows whether it did
  // (see mayHaveTakenEffect), it rejects with what the session layer says, and the request waits as before, with its card, which says so in
  // the second case.
  async decide(session: string, ref: RequestRef, decision: WebDecision) {
    const t = visibleTopics(this.#deps.store.data).find((x) => x.session === session && isOpen(x));
    if (!t) throw refused('settled', '这个 Agent 的话题已经结束，请求已失效');
    try {
      await this.#whileAnswering(t, ref, () => this.#answer(t, ref, 'web', (request) => webAnswer(request, decision)));
    } catch (e) {
      const c = this.#cardOf(t, ref);
      // Who decided does not wait for Feishu.
      if (c && mayHaveTakenEffect(e)) void this.#drawAgain(t, c);
      throw e;
    }
  }

  // Runs answer, which answers request request of topic t, as an answer under way (see #underWay), next to any other to the same request.
  #whileAnswering<T>(t: Topic, request: RequestIdentity, answer: () => Promise<T>): Promise<T> {
    const key = keyOf(t, request);
    const work = answer();
    const all: Promise<void> = Promise.allSettled([this.#underWay.get(key), work]).then(() => {
      if (this.#underWay.get(key) === all) this.#underWay.delete(key);
    });
    this.#underWay.set(key, all);
    return work;
  }

  // Resolves once the answers under way have ended and the cards show how. For tests.
  async settled() {
    await Promise.all(this.#underWay.values());
    await Promise.all(this.#updates.values());
  }

  // Gives the agent of topic t the answer of who to the request that ref names, for a click as for a decision on the web page, and shows it
  // on the card. The answer is what answerOf makes of the request; null is one that is not complete, and nothing is given. Resolves to
  // whether there was an answer to give.
  async #answer(t: Topic, ref: RequestRef, who: Decider, answerOf: (request: WaitingRequest) => Answer | null) {
    const request = await waitingRequest(this.#deps.sessions, t.session!, ref);
    const answer = answerOf(request);
    if (!answer) return false;
    const last = settled(request, answer, who);
    try {
      await this.#deps.sessions.answer(t.session!, request, answer);
    } catch (e) {
      const key = keyOf(t, request);
      if (mayHaveTakenEffect(e)) this.#unsure.set(key, [...(this.#unsure.get(key) ?? []), last]);
      throw e;
    }
    const where = who === 'web' ? '在网页上' : '在飞书中';
    this.#deps.store.log('请求卡片', `${agentNameOf(t)}：请求 #${request.id} 已${where}回答`);
    // The agent has its answer, and who gave it does not wait for Feishu.
    void this.#showAnswer(t, request, last);
    return true;
  }

  // Answers the request of record c from a click, or draws its card again when a question is left unanswered. The card must still show the
  // request; the record keeps only its title. It is drawn again too when nobody knows whether the agent got the answer, says so, and can be
  // clicked again while the agent waits. A second answer cannot do harm: the runtime refuses it once the request is over. The card itself
  // stays, so that it shows the answer when the runtime says later that it took it (see #over). Never rejects.
  async #applyClick(t: Topic, c: RequestCard, { operator, action }: Click, complete: boolean) {
    const ref = { ...requestOf(c), check: action.value!.check };
    try {
      if (t.state !== 'open') return await this.#over(t, requestOf(c), 'withdrawn');
      const given = await this.#answer(t, ref, operator, (r) => (complete ? answerOf(r, action) : null));
      if (!given) await this.#drawAgain(t, c, action.formValue);
    } catch (e) {
      if (e.code === 'request_not_found') return await this.#over(t, requestOf(c), 'withdrawn');
      // Whoever answers it now shows on the card how that ended.
      if (e.code === 'request_answering') return;
      this.#deps.store.log('请求卡片', `${agentNameOf(t)}：请求 #${c.request} 未能回答，${brief(e)}`, 'error');
      if (!t.cards?.includes(c)) return;
      if (mayHaveTakenEffect(e)) return await this.#drawAgain(t, c, action.formValue);
      // The answer did not reach the agent: a request that it still waits on gets a new card, as the failed card promises.
      await this.#drop(t, c, failed(c.title));
      await this.#offerAgain(t, ref);
    }
  }

  // Posts the card of request again when the agent of topic t still waits on it, in the queue of t. Never rejects.
  async #offerAgain(t: Topic, request: RequestIdentity) {
    try {
      await this.#deps.queue(t, async () => {
        const r = (await this.#deps.sessions.get(t.session!)).requests.find((x) => sameRequest(x, request));
        if (r && t.state === 'open') await this.opened(t, r);
      });
    } catch (e) {
      this.#deps.store.log(
        '请求卡片',
        `${agentNameOf(t)}：请求 #${request.id} 的卡片没能重新发出，${brief(e)}`,
        'error',
      );
    }
  }
}

// Whether topic t has a session whose requests somebody can answer.
const isOpen = (t: Topic) => t.state === 'open' && Boolean(t.session);
