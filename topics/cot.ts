import { createCot, updateCot, completeCot, runStarted, runFinished, runError, status, steps } from '../feishu/cot.ts';
import { isRootWithdrawn } from '../feishu/platform.ts';
import { turnEnded, waits } from '../sessions/agent-state.ts';
import { brief } from './notices.ts';
import type { Store } from '../store/core.ts';
import type { App, Machine, Reaction, Topic } from '../store/state.ts';
import type { AgentState, Runtime } from '../machines/runtime.ts';
import type { Platforms } from '../feishu/platform.ts';
import type { Event } from '../feishu/cot.ts';

// The AG-UI run of the open COT of topic t.
const cotRun = (t: Topic) => ({ threadId: t.rootId, runId: t.cot!.origin });

// Whether the open COT of topic t has news in agent of a list: tool calls after the seq it shows (a runtime that keeps no tool calls has
// no toolCallSeq), a change between running and waiting for a confirmation, or the end of its turn.
export const hasCotNews = (t: Topic, agent: AgentState) =>
  !!t.cot &&
  ((agent.toolCallSeq != null && agent.toolCallSeq !== (t.cot.toolSeq || 0)) ||
    waits(agent) !== Boolean(t.cot.waiting) ||
    turnEnded(t.cot.stateSeq, agent));

export type CotDeps = {
  store: Store;
  toolCalls: (m: Machine, agent: string, after?: number) => ReturnType<Runtime['toolCalls']>;
  app: (id: string) => App;
  request: Platforms['request'];
  update: (t: Topic, fields: Partial<Topic>) => void;
  keepPosted: (t: Topic, id: string) => void;
  dropReaction: (t: Topic, r?: Reaction | null | '') => Promise<void>;
  abandonWithdrawnRoot: (a: App, t: Topic) => Promise<void>;
};

// Drives the Chain-of-Thought (COT) execution progress message for each turn of a topic: creating it when a prompt is accepted, streaming
// tool-call steps and waiting states during polls, and closing it when the turn ends, is interrupted, or the topic closes. It is separate
// from Topics so the Feishu COT OpenAPI protocol and its per-turn state stay self-contained.
export class Cot {
  declare private deps: CotDeps;

  constructor(deps: CotDeps) {
    this.deps = deps;
  }

  // A prompted message gets a COT in the thread, unless the topic has one open: messages prompted meanwhile keep their reactions. The COT
  // of a resident session is in the main flow of the direct chat, where the resident talks, and counts as one of its messages. Its record
  // holds the COT, the message it answers, the prompt's stateSeq that tells when the turn ends (see turnEnded), the seq of the latest
  // tool call it shows, from those after the prompt, and whether it shows the agent waiting for a confirmation. The COT takes the place of
  // the message's reaction; one that cannot be created leaves the reaction. A root message that was withdrawn before the COT could be
  // created abandons the topic instead (see isRootWithdrawn and Lifecycle.abandonWithdrawnRoot): Feishu refuses every call under it, so
  // nothing Bridge does from here on can reach the chat anyway. Never rejects.
  async open(a: App, t: Topic, origin: string, agent: AgentState) {
    if (t.cot || t.state !== 'ready') return;
    let cot;
    try {
      cot = await createCot((o) => this.deps.request(a, o), t.chatId, origin, { inThread: !t.resident });
    } catch (e) {
      if (isRootWithdrawn(e)) return this.deps.abandonWithdrawnRoot(a, t);
      this.deps.store.log('执行过程', `${t.agentName}：未能创建 COT，${brief(e)}`, 'error');
      return;
    }
    if (t.resident) this.deps.keepPosted(t, cot.messageId);
    this.deps.update(t, {
      cot: { ...cot, origin, stateSeq: agent.stateSeq, toolSeq: agent.toolCallSeq ?? 0, waiting: false },
    });
    const r = t.reactions?.find((x) => x.messageId === origin);
    if (r) await this.deps.dropReaction(t, r);
    await this.show(t, t.cot!, [runStarted(cotRun(t))]);
  }

  // Brings the open COT of topic t in line with agent of the list of machine m: once the agent runs again after waiting for a confirmation,
  // a line that says so; its new tool calls as steps; once it waits, a line that says so after the steps that led there; and once its turn
  // has ended, RUN_FINISHED and completion. Tool calls after the stored seq are fetched like replies, and one that cannot be fetched is
  // fetched again with the next list; the seq is on disk before the update, which is not repeated. Never rejects.
  async advance(m: Machine, t: Topic, agent: AgentState) {
    const cot = t.cot;
    if (t.state !== 'ready' || !cot) return;
    let walked: Event[] = [];
    try {
      const seq = agent.toolCallSeq,
        last = cot.toolSeq || 0;
      if (seq != null && seq !== last) {
        // A seq below the stored one means the runtime counts from 1 again, as herdr does after a restart or a handoff: take its tool
        // calls up to seq.
        const reset = seq < last;
        const fetched = await this.deps.toolCalls(m, t.agent, reset ? undefined : last);
        const calls = fetched.filter((c) => !reset || c.seq <= seq);
        walked = steps(calls);
        cot.toolSeq = calls.at(-1)?.seq ?? seq;
      }
    } catch (e) {
      this.deps.store.log('执行过程', `${t.agentName}：未能读取工具调用，${brief(e)}`, 'error');
    }
    const waiting = waits(agent),
      finished = turnEnded(cot.stateSeq, agent);
    const line =
      !finished && waiting !== Boolean(cot.waiting)
        ? status('status-' + agent.stateSeq, waiting ? '等待确认' : '继续运行')
        : [];
    cot.waiting = waiting;
    this.deps.store.save();
    const events = waiting ? [...walked, ...line] : [...line, ...walked];
    if (finished) return this.close(t, [...events, runFinished(cotRun(t), 'done')], 'done');
    if (events.length) await this.show(t, cot, events);
  }

  // Sends events to COT cot of topic t. Never rejects: a failure is only logged.
  async show(t: Topic, cot: NonNullable<Topic['cot']>, events: Event[]) {
    try {
      await updateCot((o) => this.deps.request(this.deps.app(t.appId), o), cot, events);
    } catch (e) {
      this.deps.store.log('执行过程', `${t.agentName}：COT 未能更新，${brief(e)}`, 'error');
    }
  }

  // Ends the open COT of topic t with its last events and reason done or error; it is completed even when the events fail. At most once: the
  // record is dropped before Feishu is called, and failures are only logged. Never rejects.
  async close(t: Topic, events: Event[], reason: 'done' | 'error') {
    const cot = t.cot;
    if (!cot) return;
    delete t.cot;
    this.deps.store.save();
    await this.show(t, cot, events);
    try {
      await completeCot((o) => this.deps.request(this.deps.app(t.appId), o), cot, reason);
    } catch (e) {
      this.deps.store.log('执行过程', `${t.agentName}：COT 未能完成，${brief(e)}`, 'error');
    }
  }

  // Ends the open COT of topic t as interrupted (/stop).
  async closeInterrupted(t: Topic) {
    if (!t.cot) return;
    await this.close(t, [runFinished(cotRun(t), 'interrupted')], 'error');
  }

  // Ends the open COT of topic t with an error reason (topic ended or binding removed).
  async closeError(t: Topic, reason: string) {
    if (!t.cot) return;
    await this.close(t, [runError(reason)], 'error');
  }
}
