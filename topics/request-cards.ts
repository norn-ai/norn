import { title, check, answered, pending, answerOf, settled, expired, failed } from '../feishu/request-cards.ts';
import { agentNameOf } from './agent-name.ts';
import { brief, toast } from './notices.ts';
import type { Store } from '../store/core.ts';
import type { App, RequestCard, Topic } from '../store/state.ts';
import type { Platforms } from '../feishu/platform.ts';
import type { Click } from '../feishu/request-cards.ts';
import type { Sessions } from '../sessions/sessions.ts';
import type { AgentRequest } from '../sessions/session-types.ts';
import type { RequestWait } from '../tasks/waiting.ts';

export type RequestCardsDeps = {
  store: Store;
  sessions: Pick<Sessions, 'answer' | 'get'>;
  app: (id: string) => App;
  post: (t: Topic, content: { card: object }) => Promise<string>;
  updateCard: Platforms['updateCard'];
  update: (t: Topic, fields: Partial<Topic>) => void;
  queue: (t: Topic, task: () => Promise<unknown>) => Promise<unknown>;
};

// The Feishu cards of the requests that the agent of a topic waits on, permissions and questions: a card goes into the thread when the
// session reports a request (see TopicEvents), a click answers the request through the session layer, and the card shows how it ended. It
// is kept separate from Topics because its in-flight clicks have their own lifecycle, independent of the topic's queue.
export class RequestCards {
  // In memory: the clicks being handled, as '<topic id> <request id>' → the promise of their handling, and a counter that numbers card
  // drawings (separate from Adoption's counter, which is safe because Feishu dedupes clicks by card message, operator and button value, and
  // request cards and adopt pickers are different messages).
  readonly answering = new Map<string, Promise<unknown>>();
  #renders = 0;
  // In memory: the requests whose card Feishu refused, as '<topic id> <request id>' → the topic and the request, until the card is posted or
  // the request is over. One missing card can leave an agent waiting for hours, so these are tried again with every tick (see postAgain).
  #unposted = new Map<string, { t: Topic; r: AgentRequest }>();
  #deps: RequestCardsDeps;

  constructor(deps: RequestCardsDeps) {
    this.#deps = deps;
  }

  // The cards of the open topics whose request nobody answered yet; one that a click is answering now waits for nobody. Bridge does not
  // record when a card went out.
  waitingCards(): RequestWait[] {
    return this.#deps.store.data.topics
      .filter((t) => t.state === 'open' && !t.going)
      .flatMap((t) =>
        (t.cards ?? [])
          .filter((c) => !this.answering.has(t.id + ' ' + c.request))
          .map((c) => ({ kind: 'request' as const, topic: t, request: c.title })),
      );
  }

  // The agent of topic t waits on request r: its card goes where the topic's messages go. A request that has a card already, as when the
  // event comes again after a restart, gets no second one. A card that Feishu refused is tried again with the next tick; it is logged when
  // it is first refused, and not at each try after, which would fill the log every 10 seconds while Feishu refuses.
  async opened(t: Topic, r: AgentRequest) {
    const key = t.id + ' ' + r.id;
    if (t.cards.some((c) => c.request === r.id)) return;
    try {
      const messageId = await this.#deps.post(t, { card: pending(r, ++this.#renders) });
      this.#unposted.delete(key);
      this.#deps.update(t, { cards: [...t.cards, { request: r.id, messageId, title: title(r) }] });
      this.#deps.store.log('请求卡片', `${agentNameOf(t)}：已发送请求 #${r.id} 的卡片`);
    } catch (e) {
      const triedBefore = this.#unposted.has(key);
      this.#unposted.set(key, { t, r });
      if (!triedBefore)
        this.#deps.store.log('请求卡片', `${agentNameOf(t)}：请求 #${r.id} 的卡片未发出，${brief(e)}`, 'error');
    }
  }

  // Tries again to post the cards that Feishu refused. Each one runs in the queue of its topic, where the request may have closed or the
  // topic ended since, and the card is then not posted. Never rejects.
  async postAgain() {
    const tries = [...this.#unposted.entries()].map(([key, { t, r }]) =>
      this.#deps
        .queue(t, async () => {
          if (this.#unposted.has(key) && t.state === 'open') await this.opened(t, r);
          else this.#unposted.delete(key);
        })
        .catch(() => {}),
    );
    await Promise.all(tries);
  }

  // Request request of the agent of topic t is over, answered in its terminal or no longer waited on: its card shows 已失效. One that a click
  // answers shows that answer instead (see settle).
  async closed(t: Topic, request: string) {
    this.#unposted.delete(t.id + ' ' + request);
    const c = t.cards.find((x) => x.request === request);
    if (!c || this.answering.has(t.id + ' ' + request)) return;
    await this.drop(t, c);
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

  // Expires the cards of topic t whose request its session does not wait on, as after a restart or the migration of the topics of before
  // the session layer.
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
    const key = t.id + ' ' + c.request;
    if (this.answering.has(key)) return toast('info', '正在提交，请稍候');
    const complete = v.decision != null || answered(v.questions, evt.action.formValue);
    this.answering.set(
      key,
      this.#settle(t, c, evt, complete).finally(() => this.answering.delete(key)),
    );
    if (t.state !== 'open') return toast('info', '这个请求已失效');
    return complete ? toast('info', '正在提交') : toast('warning', '请回答所有问题');
  }

  // Answers record c from a click, or draws its card again when a question is left unanswered. The request is read from the session first:
  // the card must still show it, and the record keeps only its title. Never rejects.
  async #settle(t: Topic, c: RequestCard, { operator, action }: Click, complete: boolean) {
    try {
      if (t.state !== 'open') return await this.drop(t, c);
      const state = await this.#deps.sessions.get(t.session!);
      const r = state.requests.find((x) => x.id === c.request);
      if (!r || check(r) !== action.value!.check) return await this.drop(t, c);
      const answer = complete && answerOf(r, action);
      if (!answer) {
        return await this.#deps.updateCard(
          this.#deps.app(t.appId),
          c.messageId,
          pending(r, ++this.#renders, action.formValue),
        );
      }
      try {
        await this.#deps.sessions.answer(t.session!, r.id, answer);
      } catch (e) {
        if (e.code === 'request_not_found') return await this.drop(t, c);
        throw e;
      }
      this.#deps.store.log('请求卡片', `${agentNameOf(t)}：请求 #${r.id} 已在飞书中回答`);
      await this.drop(t, c, settled(r, answer, operator.openId));
    } catch (e) {
      // Whether the agent took the answer is unknown: the card says that it failed, and a request that the agent still waits on gets a new
      // card, as the failed card promises.
      this.#deps.store.log('请求卡片', `${agentNameOf(t)}：请求 #${c.request} 未能回答，${brief(e)}`, 'error');
      if (!t.cards?.includes(c)) return;
      await this.drop(t, c, failed(c.title));
      await this.#offerAgain(t, c.request);
    }
  }

  // Posts the card of request again when the agent of topic t still waits on it. Never rejects.
  async #offerAgain(t: Topic, request: string) {
    try {
      const r = (await this.#deps.sessions.get(t.session!)).requests.find((x) => x.id === request);
      if (r) await this.opened(t, r);
    } catch (e) {
      this.#deps.store.log('请求卡片', `${agentNameOf(t)}：请求 #${request} 的卡片没能重新发出，${brief(e)}`, 'error');
    }
  }
}
