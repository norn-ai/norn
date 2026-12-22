import type { Outcome } from '../tasks/task-types.ts';
// A schedule that the agent of a topic submitted, or a change to schedule scheduleId, which had the name, the time and the task of before,
// waiting for its card to be clicked (see AgentSchedules.propose).
export type Proposal = { id: string; messageId: string; expiresAt: number } & Submission;
export type Submission =
  | { kind: 'add'; fields: ScheduleFields; scheduleId?: undefined; before?: undefined }
  | {
      kind: 'update';
      scheduleId: string;
      before: { name?: string; cron?: string; timeZone?: string; task: string };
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
};
// How an automation task (internally named Schedule) is triggered: 'cron' on a schedule (the default when omitted on legacy records),
// or 'message' when another bot posts in the bound group.
export type TriggerKind = 'cron' | 'message';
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
// The modes of a schedule (see schedules.ts): run starts an agent without a topic, into prompts an existing topic.
export type Mode = 'run' | 'into';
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
  background?: import('../sessions/run-result.ts').Background;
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
// An automation task of a binding (internally named Schedule; see Schedules.add). Covers both cron-triggered tasks (trigger omitted or
// 'cron', with cron and timeZone) and message-triggered tasks (trigger === 'message', with optional senderIds and queued pendingMessages).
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
  // Who confirmed the schedule on the card of which topic, or api when created via API or console.
  createdBy: { topicId?: string; openId?: string; api?: true };
  createdAt: number;
  handledUntil: number;
  count: number;
  runs: Run[];
  active?: ActiveRun;
  releasing?: ReleasingRun[];
  sent?: SentScheduleMessage[];
  pendingMessages?: TriggerMessage[];
  seenMessageIds?: string[];
  going?: true;
};
export type Run = {
  due: number;
  at: number;
  outcome: 'running' | 'done' | 'started' | 'skipped' | 'missed' | 'failed';
  n?: number;
  topicId?: string;
  reason?: string;
  last?: number;
  endedAt?: number;
  conclusion?: string;
  originalConclusion?: string;
  sentCount?: number;
  messageCount?: number;
  manual?: true;
};
