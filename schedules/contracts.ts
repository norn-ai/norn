import type { Outcome } from '../tasks/task-types.ts';
// A schedule that the agent of a topic submitted, or a change to schedule scheduleId, which had the name, the time and the task of before,
// and for one triggered by external events the path of its event id and its cooldown, waiting for its card to be clicked (see
// AgentSchedules.propose).
export type Proposal = { id: string; messageId: string; expiresAt: number } & Submission;
export type Submission =
  | { kind: 'add'; fields: ScheduleFields; scheduleId?: undefined; before?: undefined }
  | {
      kind: 'update';
      scheduleId: string;
      before: { name?: string; cron?: string; timeZone?: string; task: string; idField?: string; cooldown?: number };
      fields: ScheduleFields;
    };
export type ScheduleFields = {
  mode: Mode;
  name?: string;
  topicId?: string;
  trigger?: TriggerKind;
  cron?: string;
  timeZone?: string;
  task: string;
  // An event schedule: the path of its event id, '' for none, and its cooldown in minutes (see Schedules.checkEvent).
  idField?: string;
  cooldown?: number;
};
// How an automation task (internally named Schedule) is triggered: 'cron' on a schedule (the default when omitted on legacy records),
// 'message' when another bot posts in the bound group, or 'event' when a sender posts an external event to its address (see events.ts).
export type TriggerKind = 'cron' | 'message' | 'event';
// One bot message that triggered or queued for a message-triggered automation task (see Schedules.receiveMessage).
export type TriggerMessage = {
  messageId: string;
  chatId: string;
  senderId: string;
  senderName?: string;
  createTime: number;
  contentType: string;
  content: string;
};
// The modes of a schedule (see schedules.ts): run starts an agent without a topic, into prompts an existing topic, and none, which only
// an event schedule has, does nothing else with an event that no task holds a link of than record it.
export type Mode = 'run' | 'into' | 'none';
// An external event that an event schedule took (see ScheduleEvents.receive), kept until it is given: its id, when it came, its links (at
// most 10 of them, each cut to the length of a link that a task may hold), and its content as Bridge wrote it for the agent, one line of
// JSON cut to the length that an event may have, with cut set when it was cut. An event that a cooldown held after its twentieth has no
// content: only its id and links are listed. For a holder of links, refs are its links that the event matched, with their labels, and others
// how many other holders got the same event; an event without its content keeps both.
export type ExternalEvent = {
  id: string;
  at: number;
  links: string[];
  content?: string;
  cut?: true;
  refs?: { url: string; label?: string }[];
  others?: number;
};
// Where the events of an event schedule go: a holder of links, as tasks/ names it, or the topic of a schedule of mode into.
export type EventTarget = { holder: string } | { topic: string };
// The cooldown of a target of an event schedule (see ScheduleEvents.route): until when what comes for it is held, and what is held.
export type EventHold = { to: EventTarget; until: number; held: ExternalEvent[] };
// An input of an event schedule that is decided and numbered but not given yet: seq makes its id (see inputIdOf).
export type EventInput = { seq: number; to: EventTarget; events: ExternalEvent[] };
// An event of an event schedule that went to holders of links, until all of them answered (see ScheduleEvents.holderAnswered): how many
// have still to take or refuse it, and whether one of them took it.
export type EventTally = { id: string; left: number; taken?: true };
// What became of an event that an event schedule took: it went to matched holders, to the fallback of the schedule, was only recorded
// (mode none), was a duplicate, went to the fallback because none of the holders that it went to took it, or the topic of the fallback did
// not take it.
export type EventResult = 'matched' | 'fallback' | 'recorded' | 'duplicate' | 'rerouted' | 'undelivered';
// One of the recent events of an event schedule, without its content: when it came, its id, its links, what became of it, and for matched
// to how many holders it went.
export type EventRecord = { at: number; id: string; links: string[]; result: EventResult; matched?: number };
// A bot message sent into the schedule's bound chat during a topic-less run (see Schedules.sendFromRun), kept so a later thread reply can
// carry it as context for the new topic's agent.
export type SentScheduleMessage = {
  messageIds: string[];
  text: string;
  at: number;
};
// How the agent of a topic-less schedule run says the job went, with norn task end (see Sessions.end): achieved, also when it checked and
// found nothing to do, or dropped when the job cannot be done, and why in a sentence or two.
export type RunReport = { outcome: Outcome; reason: string };
// The run of a schedule in mode run that is not over (see Schedules.startRun), on the machine and with the agent configuration that routing
// chose, in the project and on the branch it chose. cwd is set once the workspace was prepared. session is set once the run's session is
// open, subscribed to and has the prompt; a run without it is still starting. report is the latest
// norn task end of its agent, which decides how the run ends when the turn ends.
export type ActiveRun = {
  n: number;
  due: number;
  at: number;
  startedAt: number;
  machineId: string;
  agentConfigId: string;
  projectId?: string;
  branch?: string;
  cwd?: string;
  session?: string;
  background?: import('../topics/independent-run.ts').Background;
  denials?: import('../topics/independent-run.ts').Denials;
  triggerMessages?: { messageId: string; senderId?: string; senderName?: string; createTime?: number }[];
  report?: RunReport;
};
// A run of a schedule that is over and still holds what it used (see Schedules.release): its session, to close, and its workspace, to release
// once the session is closed. It is kept apart from the active run, so that it never holds back the next run of its schedule. A run that
// goes to a topic leaves both there and keeps only its number and machine here to retire its reader.
export type ReleasingRun = {
  n: number;
  machineId: string;
  session?: string;
  workspace?: { projectId?: string; branch?: string };
};
// An automation task of a binding (internally named Schedule; see Schedules.add). Covers cron-triggered tasks (trigger omitted or 'cron',
// with cron and timeZone), message-triggered tasks (trigger === 'message', with optional senderIds and queued pendingMessages) and
// event-triggered tasks (trigger === 'event', with the path of the event id, the cooldown in minutes, and what their events left to do,
// see events.ts). The secret of an event schedule is never on its record but in a collection of its own (see scheduleSecretsState).
// going marks one that was deleted while a run of it still held a session or a workspace: it is gone from the lists and the commands, and
// its record goes once its runs released all of it (see Schedules.remove).
export type Schedule = {
  id: string;
  bindingId: string;
  mode: Mode;
  // The short name that whoever made the schedule gave it, which the cards and notices call it by (see names.ts). A schedule made before
  // names, or in the console or through the interface without one, has none.
  name?: string;
  topicId?: string;
  trigger?: TriggerKind;
  cron?: string;
  timeZone?: string;
  senderIds?: string[];
  task: string;
  paused: boolean;
  // Who confirmed the schedule on the card of which topic, or web when the owner confirmed it on the web page; or api when created via API or
  // console.
  createdBy: { topicId?: string; openId?: string; api?: true; web?: true };
  createdAt: number;
  handledUntil: number;
  count: number;
  runs: Run[];
  active?: ActiveRun;
  releasing?: ReleasingRun[];
  sent?: SentScheduleMessage[];
  pendingMessages?: TriggerMessage[];
  seenMessageIds?: string[];
  // An event schedule: the dotted path of the event id in the JSON of an event, its cooldown in minutes, and the topic whose agent
  // submitted it and still has to be given its address and secret (see ScheduleEvents.handSecret).
  idField?: string;
  cooldown?: number;
  secretFor?: string;
  // What its events left: the ids of the last 500 events, the last 50 events as they are listed, the cooldowns of its targets, the inputs
  // decided and not given yet with the last number given to one, the events whose holders have still to answer, the events that wait for a
  // run of mode run, and whether the owners were told that the topic of the fallback did not take its events, which they are only once
  // until it took some again (see ScheduleEvents.fallbackAnswered).
  seenEventIds?: string[];
  recentEvents?: EventRecord[];
  holds?: EventHold[];
  outbox?: EventInput[];
  eventSeq?: number;
  tallies?: EventTally[];
  pendingEvents?: ExternalEvent[];
  fallbackRefused?: true;
  going?: true;
};
export type Run = {
  due: number;
  at: number;
  outcome: 'running' | 'done' | 'started' | 'skipped' | 'missed' | 'failed';
  n?: number;
  topicId?: string;
  reason?: string;
  // The fixed phrase for an upstream failure when the caller can reach a group.
  publicReason?: string;
  last?: number;
  endedAt?: number;
  conclusion?: string;
  originalConclusion?: string;
  sentCount?: number;
  messageCount?: number;
  eventCount?: number;
  manual?: true;
};
