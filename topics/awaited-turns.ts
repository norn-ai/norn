import { SteadyWatch, turnEnded } from '../machines/agent-state.ts';
import type { AgentState } from '../machines/runtime.ts';
import type { AwaitedTurn, Topic } from '../store/state.ts';
import type { OpenedEvent } from './opened-topics.ts';

// The turns of a topic that another agent opened with norn task open or asked with norn task ask, which that agent waits on. Every input
// that Bridge gives the agent of such a topic starts one (see started). A turn that ends with a reply needs nothing from here: the reply
// goes back to the asking topic as every reply does (see Topics.relay). A turn that ends without one would leave the asking agent waiting
// for a reply that does not come, so it is told to the topic that opened or asked this one as something that happened to this topic (see
// Handovers.tellProgress). This file is the one place that tells such a turn.

// Whether an agent waits on what comes of the turns of topic t: the agent of the topic that opened t or asked it.
export const awaited = (t: Topic) => Boolean(t.openedBy || t.askedBy);

// The awaited turns of topic t that agent, as a list shows it, has ended (see turnEnded) without a reply: the count of its replies is still
// what it was when the input of the turn was given.
export const silentTurns = (t: Topic, agent: AgentState) =>
  (t.awaitedTurns ?? []).filter((turn) => turnEnded(turn.stateSeq, agent) && agent.replySeq === turn.replySeq);

export type AwaitedTurnsDeps = {
  update: (t: Topic, fields: Partial<Topic>) => void;
  tellProgress: (t: Topic, event: OpenedEvent, occurrence: number) => void;
};

export class AwaitedTurns {
  declare private deps: AwaitedTurnsDeps;
  // In memory: per topic, the state at which the latest list showed turns that ended without a reply (see confirmedSilence).
  declare private silence: SteadyWatch;

  constructor(deps: AwaitedTurnsDeps) {
    this.deps = deps;
    this.silence = new SteadyWatch();
  }

  // Follows the turn of an input that Bridge gave the agent of topic t and that the agent started on, where prompted is the agent as the
  // prompt resolved to it (see Runtime.prompt): the turn ends once a list shows the agent idle after the state of the prompt, and it had a
  // reply once the count of the replies of the agent moved from where the prompt found it. Each input is followed on its own, so that
  // inputs that wait one behind another each have their outcome. Only an awaited topic follows its turns.
  started(t: Topic, prompted: AgentState) {
    if (!awaited(t)) return;
    const turn: AwaitedTurn = { stateSeq: prompted.stateSeq };
    if (prompted.replySeq != null) turn.replySeq = prompted.replySeq;
    this.deps.update(t, { awaitedTurns: [...(t.awaitedTurns ?? []), turn] });
  }

  // Takes, on every list, what the list showed of the agent of topic t, and returns whether turns of t ended without a reply as this list
  // and the one before it both show, at the same state. One list is not enough: the runtime may see the agent idle a list before it learns
  // of the reply that ended the turn, as herdr reads the idle state from the screen and the reply from the Stop hook of the agent. A reply
  // that comes with the second list moves the count of the replies, and the turn is then no longer without one.
  confirmedSilence(t: Topic, agent: AgentState | undefined) {
    const seq = agent && silentTurns(t, agent).length ? agent.stateSeq : undefined;
    return this.silence.confirmed(t.id, seq);
  }

  // Whether a turn of topic t has ended, as agent of a list shows it, and so has an outcome to settle (see settle).
  hasEnded(t: Topic, agent: AgentState) {
    return (t.awaitedTurns ?? []).some((turn) => turnEnded(turn.stateSeq, agent));
  }

  // In the queue of ready topic t, after the replies up to the list that showed agent went out, settles the turns that ended: one with a
  // reply is done, since its reply went back as every reply does; those without one are told once silenceConfirmed, what
  // confirmedSilence returned for that list, says that two lists showed them so, and wait for the next list otherwise. The inputs that the
  // agent took into one turn end at the same state, so they are told as one turn, which that state names. The notice is handed over before
  // the turns are taken off the topic: a restart in between tells the same turn again, which the topic that is told keeps once while it
  // waits there (see Handovers.keepHandback).
  settle(t: Topic, agent: AgentState, silenceConfirmed: boolean) {
    const turns = t.awaitedTurns ?? [];
    const replied = turns.filter((turn) => turnEnded(turn.stateSeq, agent) && agent.replySeq !== turn.replySeq);
    const silent = silenceConfirmed ? silentTurns(t, agent) : [];
    if (silent.length) this.deps.tellProgress(t, { kind: 'silent' }, agent.stateSeq);
    const settled = [...replied, ...silent];
    this.deps.update(t, { awaitedTurns: turns.filter((turn) => !settled.includes(turn)) });
  }
}
