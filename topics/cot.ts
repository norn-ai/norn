import {
  createCot,
  updateCot,
  completeCot,
  runStarted,
  runFinished,
  runError,
  said,
  step,
  text,
} from '../feishu/cot.ts';
import { isRootWithdrawn } from '../feishu/platform.ts';
import { agentNameOf } from './agent-name.ts';
import { brief } from './notices.ts';
import type { Store } from './storage.ts';
import type { App } from '../feishu/contracts.ts';
import type { Reaction, Topic } from './contracts.ts';
import type { Platforms } from '../feishu/platform.ts';
import type { Event } from '../feishu/cot.ts';
import type { ToolEvent } from '../sessions/session-types.ts';

// The AG-UI run of the open COT of topic t.
const cotRun = (t: Topic) => ({ threadId: t.rootId, runId: t.cot!.origin });

export type CotDeps = {
  store: Store;
  app: (id: string) => App;
  request: Platforms['request'];
  update: (t: Topic, fields: Partial<Topic>) => void;
  dropReaction: (t: Topic, r?: Reaction | null) => Promise<void>;
  abandonWithdrawnRoot: (t: Topic) => Promise<void>;
};

// The Chain-of-Thought (COT) message of each turn of a topic, which shows the turn's progress under the message that it answers: it opens
// when the turn starts or a message joins it (see Topics.openWaitingCot), shows each tool call of the agent as a step, what the agent said
// on its way as text (see TurnReplies) and when the agent waits on a request or its terminal, and closes when the turn ends, is
// interrupted, or the topic ends (see TopicEvents). It is separate from Topics so the Feishu COT OpenAPI protocol stays self-contained.
export class Cot {
  #deps: CotDeps;
  // In memory: how many lines the COTs showed, which numbers the next one, since each line needs an id of its own.
  #lines = 0;

  constructor(deps: CotDeps) {
    this.#deps = deps;
  }

  // Opens a COT for the turn of topic t that answers message origin, unless one is open. The COT of the resident is in the main flow of the
  // direct chat, where the resident talks, and counts as one of its messages. The COT takes the place of the reaction of the message; one
  // that cannot be created leaves the reaction. A root message that was withdrawn before the COT could be created ends the topic instead
  // (see Lifecycle.abandonWithdrawnRoot). Never rejects.
  async open(t: Topic, origin: string) {
    if (t.cot || t.state !== 'open') return;
    const a = this.#deps.app(t.appId);
    let cot;
    try {
      cot = await createCot((o) => this.#deps.request(a, o), t.chatId, origin, {
        inThread: !this.#deps.store.residents.has(t.id),
      });
    } catch (e) {
      if (isRootWithdrawn(e)) return this.#deps.abandonWithdrawnRoot(t);
      this.#deps.store.log('执行过程', `${agentNameOf(t)}：未能创建 COT，${brief(e)}`, 'error');
      return;
    }
    this.#deps.store.residents.keepPosted(t.id, cot.messageId);
    this.#deps.update(t, { cot: { ...cot, origin, waiting: false } });
    await this.#deps.dropReaction(
      t,
      t.reactions?.find((x) => x.messageId === origin),
    );
    await this.#show(t, [runStarted(cotRun(t))]);
  }

  // A tool call of the agent of topic t starts or ends: a step of the open COT, after a line that the agent goes on when it showed the agent
  // waiting.
  async tool(t: Topic, e: ToolEvent) {
    if (!t.cot) return;
    const going = t.cot.waiting ? this.#line(t, false) : [];
    await this.#show(t, [...going, ...step(e)]);
  }

  // The agent of topic t said words on its way through the turn of the open COT, which are not its final reply (see TurnReplies): a text of
  // the COT, clipped (see said), after a line that the agent goes on when it showed the agent waiting, as a step is. id tells the text from
  // the others of the COT.
  async said(t: Topic, id: string, words: string) {
    if (!t.cot) return;
    const going = t.cot.waiting ? this.#line(t, false) : [];
    await this.#show(t, [...going, ...said(`said-${id}`, words)]);
  }

  // The agent of topic t waits on a request or its terminal (waiting), or goes on after it: a line of the open COT, once per change.
  async waiting(t: Topic, waiting: boolean) {
    if (!t.cot || t.cot.waiting === waiting) return;
    await this.#show(t, this.#line(t, waiting));
  }

  // The line that says that the agent of topic t waits or goes on, which the COT records.
  #line(t: Topic, waiting: boolean) {
    const cot = t.cot!;
    cot.waiting = waiting;
    this.#deps.store.save();
    return text(`status-${++this.#lines}`, waiting ? '等待确认' : '继续运行');
  }

  // The turn of the open COT of topic t ended.
  async done(t: Topic) {
    if (!t.cot) return;
    await this.#close(t, [runFinished(cotRun(t), 'done')], 'done');
  }

  // Ends the open COT of topic t as interrupted (/stop).
  async closeInterrupted(t: Topic) {
    if (!t.cot) return;
    await this.#close(t, [runFinished(cotRun(t), 'interrupted')], 'error');
  }

  // Ends the open COT of topic t with an error reason (its turn failed, the topic ended or its binding was removed).
  async closeError(t: Topic, reason: string) {
    if (!t.cot) return;
    await this.#close(t, [runError(reason)], 'error');
  }

  // Sends events to the open COT of topic t. Never rejects: a failure is only logged.
  async #show(t: Topic, events: Event[], cot = t.cot) {
    if (!cot) return;
    try {
      await updateCot((o) => this.#deps.request(this.#deps.app(t.appId), o), cot, events);
    } catch (e) {
      this.#deps.store.log('执行过程', `${agentNameOf(t)}：COT 未能更新，${brief(e)}`, 'error');
    }
  }

  // Ends the open COT of topic t with its last events and reason done or error; it is completed even when the events fail. At most once: the
  // record is dropped before Feishu is called, and failures are only logged. Never rejects.
  async #close(t: Topic, events: Event[], reason: 'done' | 'error') {
    const cot = t.cot;
    if (!cot) return;
    delete t.cot;
    this.#deps.store.save();
    await this.#show(t, events, cot);
    try {
      await completeCot((o) => this.#deps.request(this.#deps.app(t.appId), o), cot, reason);
    } catch (e) {
      this.#deps.store.log('执行过程', `${agentNameOf(t)}：COT 未能完成，${brief(e)}`, 'error');
    }
  }
}
