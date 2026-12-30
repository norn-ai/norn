import type { Person } from '../feishu/contracts.ts';
import type { Kind } from '../capabilities/contracts.ts';
import type { Consumer, SessionReport } from '../sessions/session-types.ts';
// A request of norn task ask without a chat, which a session of its own runs in the background (see asks/asks.ts). id is also the id of its
// session and of its workspace. asker is who asked first (none for one that the update from background topics found without one), the
// consumer that the outcomes of the request go to and, unless it is a delegation, the default consumer of the session of the ask (see
// Sessions.open), which gets what the ask concludes on what names no consumer: a topic, under the external
// consumer under which it reads (see topicConsumer), or the session of another ask. The ask routes on the binding of the owner's direct
// chat bindingId, of app appId, with the opener of the asker. text is the request until its session has it. projectId, agentConfigId,
// machineId and branch are what routing decided, cwd the directory of its workspace once it is prepared. askers names who gets the outcomes
// of each input, by the id of the input, for as long as the ask is open; unanswered lists the inputs whose turn has not ended yet. kind, machineId and conversation are kept for its transcript once the session is gone, and report, the latest report of
// its session, for the console. releasing: its workspace waits to be released, once routing named it. lastInputAt is when it last got
// something to do. delegation marks an ask that norn task delegate made (see Delegation). forOwners is what came of the ask for an asker or a
// delegator that takes nothing any more, until an owner heard it in person (see Asks.tellOwners).
export type Ask = {
  id: string;
  title: string;
  asker?: Consumer;
  bindingId: string;
  appId: string;
  opener?: Person;
  text?: string;
  projectId?: string;
  agentConfigId?: string;
  machineId?: string;
  branch?: string;
  cwd?: string;
  state: 'starting' | 'open' | 'failed' | 'closed';
  error?: string;
  askers: Record<string, Consumer>;
  unanswered: string[];
  kind?: Kind;
  conversation?: string;
  report?: SessionReport;
  releasing?: true;
  createdAt: number;
  lastInputAt: number;
  closedAt?: number;
  delegation?: Delegation;
  forOwners?: { id: string; text: string }[];
};
// What an ask that norn task delegate made keeps besides an ask (see Asks.delegate). Its inputs name no consumer and its delegator does not
// follow its session, so that nothing that its agent replies goes back by itself; its agent reports with norn task end instead. delegator is
// who delegated, as it last did: it gets each report and each failure that the agent cannot report itself, once. asksBack says whether the agent can ask
// the delegator with norn task ask --topic, which the topic of the resident agent and an adopted topic do not take. owed: a report is owed,
// since no report went to the delegator after the latest goal that it gave. report is the latest report of the turn under way, which goes to
// the delegator with the final reply once the turn ends. owedAfterReport says that more came for the agent while that report waited, more to
// do from the delegator or an event on a link that the delegation holds: the report is on what came before, so a report stays owed once it
// went. idleSince is when the agent last went idle after a turn that did more than answer a
// reminder, background that the turn left work running in the background, and remindedAt when the agent was last reminded of its report.
export type Delegation = {
  delegator: Consumer;
  asksBack: boolean;
  owed: boolean;
  report?: SessionReport;
  owedAfterReport?: true;
  idleSince?: number;
  background?: true;
  remindedAt?: number;
};
