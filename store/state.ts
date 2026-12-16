import type { ResourceDescriptor } from '@larksuite/channel';
import type { Cot } from '../feishu/cot.ts';
import type { Outcome } from '../tasks/task-types.ts';
import type { CallNotice } from '../machines/link.ts';
import type { Message } from '../topics/inbound.ts';
import type { SessionReport } from '../sessions/session-types.ts';
// What Bridge keeps in its state file, collection by collection (see Store in core.ts). Types only: every module that reads or writes a
// collection takes its shape from here.

// A machine of Bridge (see normalizeMachine in core.ts). tokenHash is the SHA-256 of its client's token (see Clients.issue).
export type Machine = { id: string; name: string; enabled: boolean; tokenHash?: string };
// The open platform that an app uses: Feishu, Lark, or the https address of a custom one.
export type AppDomain = 'feishu' | 'lark' | `https://${string}`;
// What a group of this app gets the first time someone allowed to write to the bot (see access below) @-mentions it before any binding of
// the chat exists: a binding to projectId, with agentConfigId fixed when given (otherwise routed per topic, like any binding) and access
// deciding who may trigger it and then write to the bot there, under the same rule as Binding.access ('members', or the owner alone when
// left out). Without this field, the chat gets the binding card instead (see normalizeUnboundGroups and Platforms.receive in platform.ts).
export type UnboundGroupDefault = { projectId: string; agentConfigId?: string; access?: 'members' };
// A Feishu app (see normalizeApp in platform.ts). Feishu names the app and its bot (see Platforms.syncBot), whose avatar is stored beside
// the state file; createdVia marks an app that the registration flow added (see Registrations).
export type App = {
  id: string;
  name: string;
  appId: string;
  appSecret: string;
  domain: AppDomain;
  allowedUsers: string[];
  enabled: boolean;
  verifiedAt: number | null;
  botOpenId?: string;
  avatar?: { type: string; updatedAt: number };
  createdVia?: 'registration';
  unboundGroups?: UnboundGroupDefault;
};
// The agent kinds that a binding starts in its topics, and the permission modes of a Claude binding (see platform.ts).
export const agentKinds = ['claude', 'codex', 'agy'] as const;
export type Kind = (typeof agentKinds)[number];
// dontAsk refuses what is not allowed in advance without asking, which an agent that nobody watches needs; only Claude has it.
export const permissionModes = ['default', 'auto', 'bypassPermissions', 'dontAsk'] as const;
export type PermissionMode = (typeof permissionModes)[number];
// A command that a Claude configuration may run (see allowedCommands of AgentConfig): a program name followed by fixed words, such as helper or
// mkdir -p images, single-spaced and without a character that a shell or the permission rule of Claude would read as more than a word. The
// control plane checks it when a configuration is saved and the client again when it starts the agent, so both share this one definition.
export const allowedCommandPattern = /^[A-Za-z0-9_][\w.+-]*(?: [\w.+=:@/,-]+){0,7}$/;
export const allowedCommandLimit = 60;
export const allowedCommandLength = 200;
export const isAllowedCommand = (c: unknown): c is string =>
  typeof c === 'string' && c.length <= allowedCommandLength && allowedCommandPattern.test(c);
// How the topics of a project share its directory: each in a directory of its own, or all in one.
export type WorkMode = 'isolated' | 'shared';
// A project (see projects.ts): a name, a one-line description for routing, an optional standing prompt for every agent started in the
// project, the URLs of its git repositories (none or more), the names of the skills of the platform that its topics get besides those
// loaded by default, and how its topics share their directory. The machines hold its repositories and directories, which the client
// decides (see prepareWorkspace in link.ts), never the user. A project that a migrated binding became adopts that binding's directory on
// one machine: its topics work in it as before, until inspected tells that the control plane asked the machine whether it is the root of a
// repository, and either made the project a repository project, which has no adopted directory, or left it. A project with an adopted
// directory is shared and has no repos.
export type Project = {
  id: string;
  name: string;
  description: string;
  prompt?: string;
  repos: string[];
  skills: string[];
  knowledgeBases?: string[];
  workMode: WorkMode;
  adopted?: { machineId: string; dir: string; inspected?: true };
};
// An agent configuration (see agent-configs.ts): the kind of agent, its model and, for Claude, its permission mode and the commands it may
// run, on one machine. The machine is what selects the model environment. A Claude configuration always has a permission mode. description
// says what tasks it is for, which the model reads when it picks the configuration of a start (see routing.ts); openToMembers marks one that
// a topic opened by a member of a group may run as. apiOnly marks one that only a run through the interface may use (see ApiRuns): routing,
// norn task, bindings, the default and the resident agent never pick or fix it.
export type AgentConfig = {
  id: string;
  name: string;
  machineId: string;
  kind: Kind;
  model?: string;
  permissionMode?: PermissionMode;
  allowedCommands?: string[];
  description?: string;
  openToMembers?: true;
  apiOnly?: true;
};
// A person who wrote to the bot, in the ids of the open platform: id and name as Feishu gives them (the name is missing when Bridge cannot read
// the chat's members), and whether the person is an owner of the app (see isOwner in access.ts). Another bot that @-mentioned the bot is
// written the same way with bot: it counts as a member of the group, is never an owner and has no name (see senderOf in access.ts).
export type Person = { id: string; name?: string; owner: boolean; bot?: true };
// Another bot that Bridge saw post in a bound group (see Platforms.receive).
export type SeenBot = { id: string; name?: string; lastSeenAt: number };
// A binding of one chat of an app (see normalizeBinding in platform.ts): what the topics of the chat default to. name is the chat's name in
// Feishu, which Bridge keeps current. A group has a default project and every topic of its chat works on it; a direct chat has none and
// each of its topics gets the project that fits its task. A binding has no agent configuration of its own: each topic and each run of a
// schedule gets one when it starts (see Lifecycle.route), unless a group's binding fixes one with agentConfigId, which every start of the
// chat then uses and nothing else is tried; a direct chat never fixes one. access says who may write to the bot in a group: only the
// owners of the app, or every member of the group (see openToMembers in access.ts); a binding without it is for the owners only, and a
// direct chat always is. A members binding only fixes a configuration that is open to members. seenBots records other bots observed in a
// bound group for message-triggered automation tasks. A direct chat may have a resident agent (resident): the project and the
// configuration of the one agent that takes the owner's messages there, a session a day (see ResidentSessions.handle); a binding without it
// opens a topic for each top-level message, as every binding of before it does.
export type Binding = {
  id: string;
  name: string;
  appId: string;
  chatId: string;
  chatType: 'p2p' | 'group';
  requireMention: boolean;
  enabled: boolean;
  access?: 'members';
  defaultProjectId?: string;
  agentConfigId?: string;
  seenBots?: SeenBot[];
  resident?: ResidentSetting;
};
// The resident agent of a direct chat: the project it runs in and the agent configuration it runs as, both of which exist.
export type ResidentSetting = { projectId: string; agentConfigId: string };
// How an agent asked its topic's task to end: as outcome with reason, in the turn after which the agent had stateSeq (see AgentState in
// runtime.ts; null when it reported none, so that only the end of the topic applies it).
export type EndRequest = { outcome: Outcome; reason: string; stateSeq: number | null };
// A topic of a binding (see topics.ts). agent is the reference of its agent, as the runtime of its machine gave it (see runtime.ts), or ''
// while it has none. An adopted topic waits for an agent to adopt while choosing. A topic of an agent that submitted a schedule holds its
// proposal until the card is clicked or expires (see AgentSchedules). A topic that Bridge started has the message that opened it (task), the
// project and the agent configuration it started with (with the configuration's machine; none until its first start routes it), the branch of
// its worktrees (a project with repos that is isolated) and the directory its agent started in, which is what a reply needs to restore its
// workspace; an adopted topic has none of them. routed tells that the project, the branch and the configuration are decided (see Lifecycle.route), which a topic of before the projects never was: it keeps the directory it has. A topic that ended or failed has endedAt, and swept once its
// workspace was removed (see Lifecycle.sweep). Its agent brings messages in and drafts messages to send as the owner (see Messages), which are
// the inputs and the deliveries of its task (taskId, in the task database; a topic gets it when it begins, an older or adopted one when something first needs it), and deliveryCards holds the
// card of each delivery that the thread shows, by delivery id. cardsInOwnerChat holds the ids of the deliveries whose card is not in the thread but at
// the top level of the direct chats of the owners of the app (see Messages.post); a state from before has none, and every card of it is in a thread.
// cardCopies holds, by delivery id, the further copies of such a card when the app has more than one owner to post it to; the first is in
// deliveryCards. ownerNotices holds the ids of the latest notices that went to the direct chats of the owners about a schedule that the
// topic submitted or that goes into it (see Topics.keepOwnerNotice), so that a reply to one of them reaches the topic (see
// Topics.handleUnbound). endRequest is the end that its agent asked for with norn task, until the agent's turn has ended (see Topics.sync).
// A topic that a caller opened through the API with an idempotency key keeps it as openKey, which answers a repeated request (see ApiTopics).
// A topic that Bridge started keeps session, the agent session that its agent last reported (the agent's kind, the session's id and dir,
// the directory that Bridge prepared and started that agent in; see Topics.keepSession), which the next start of the topic resumes when it
// can, and only in that directory (see Lifecycle.resumable and startAgentSession); a topic of before it has none, and a session recorded
// before Bridge recorded directories has no dir, which then is unknown. opener is the person
// whose message opened a topic of the bot path (see Topics.begin); a topic without one, such as one of before it, a schedule's or a caller of
// the API's, counts as opened by an owner (see Topics.openedByOwner). A ready topic that a
// trusted caller handed digests of Feishu messages keeps digests until its agent is free to get them (see Handovers.hold).
// A topic that an agent opened with norn task ask records that agent's topic as askedBy, to which it gives its final replies, the
// failures it meets and its turns that end without a reply; the asking topic keeps what was given back as handbacks until its agent is
// free to get it (see Handovers.handBack and Handovers.tellProgress).
// A topic that got a message of norn task ask --topic from an agent that did not ask it (see AgentTasks.continueAsked) owes that
// agent's topic its next final reply or the failure it meets, once, and keeps its id at the end of pendingHandbacks until then; a topic
// that gets more than one such message before it answers the first keeps every sender's id, in the order the messages came, and answers
// them in that order. This is besides askedBy, which a topic with one answers every later reply to for as long as it is asked, whether or
// not it also owes a reply here (see Topics.handbackTargets).
// A topic that is one day's session of the resident agent of a direct chat has resident (see Resident). openedBy names the topic whose
// agent opened this one with norn task open: that topic hears when the task of this one ends, its agent waits in the terminal, exits,
// cannot start or ends a turn without a reply (see Handovers.tellProgress), and norn task list and the first prompt of a resident session
// list this one (see Handovers.openedByCaller). A topic that an agent opened with norn task open or ask may have its project and its agent
// configuration before its first start routes it: those that the agent chose, which routing takes as they are (see Lifecycle.route).
export type Topic = {
  id: string;
  bindingId: string;
  appId: string;
  chatId: string;
  rootId: string;
  machineId: string;
  agent: string;
  agentName: string;
  title: string;
  state: 'starting' | 'ready' | 'failed' | 'closed' | 'choosing';
  error: string;
  messageIds: string[];
  replySeq: number;
  reactions: Reaction[];
  cards: RequestCard[];
  createdAt: number;
  adopted?: { picker?: string; kind?: string; session?: string };
  task?: { messageId: string; content: string; resources?: ResourceDescriptor[] };
  projectId?: string;
  agentConfigId?: string;
  branch?: string;
  cwd?: string;
  routed?: true;
  endedAt?: number;
  swept?: true;
  cot?: TopicCot;
  proposal?: Proposal;
  attachmentDir?: string;
  blockedSeq?: number;
  taskId?: string;
  endRequest?: EndRequest;
  deliveryCards?: Record<string, string>;
  cardsInOwnerChat?: string[];
  cardCopies?: Record<string, string[]>;
  ownerNotices?: string[];
  openKey?: string;
  session?: { agent: string; id: string; dir?: string };
  opener?: Person;
  digests?: TopicDigests;
  // The creation time of the newest thread message that the agent was given, as the message or as context (see ThreadContext.thread); 0 for
  // a topic that a message in a thread opened, whose agent gets the thread from its root. A topic without it counts from its creation.
  contextAt?: number;
  askedBy?: string;
  pendingHandbacks?: string[];
  handbacks?: Handback[];
  resident?: Resident;
  openedBy?: string;
  // Since when the agent of a ready topic has been idle: at, when a list first showed it idle and waiting for nothing at its stateSeq. A
  // list that shows it otherwise, and a prompt of Bridge, take it away (see Lifecycle.watchIdle), and the agent exits once it is old
  // enough (see Lifecycle.exitIdle).
  idleSince?: { stateSeq: number; at: number };
  // Set on a topic whose agent Bridge closed for sitting idle (see Lifecycle.exitIdle), until it starts again: what is handed to such a
  // topic is kept on it as on a ready one, and its agent starts again to get it (see takesHandovers and Lifecycle.wake).
  idleExited?: true;
  // On a topic that an agent opened or asked: the turns that the inputs Bridge gave its agent started, in the order they were given, until
  // each one ended (see AwaitedTurns). On disk, so that a turn that ended without a reply is told once, also across a restart.
  awaitedTurns?: AwaitedTurn[];
  // Messages for the agent of this topic that wait for the client of its machine, which is expected back (see Topics.holdable), in the
  // order they came: they go to the agent once it is in, and a topic that has some takes every later message into the same list, so that
  // none passes another (see Topics.releaseHeld). They are on disk, so that a restart of the control plane keeps them.
  held?: Message[];
};
// A turn that an input started, which the agent that opened or asked the topic waits on (see AwaitedTurns): stateSeq, the state sequence
// that the prompt of the input resolved to, after which a list shows the turn ended (see turnEnded); and replySeq, the count of the replies
// of the agent then, from which a reply of the turn moves it (none for a runtime that keeps no replies).
export type AwaitedTurn = { stateSeq: number; replySeq?: number };
// What a session of the resident agent keeps (see ResidentSessions.handle): replyTo, the owner message that the current turn of its agent
// answers, which its replies quote in the main flow of the direct chat (none for a turn that Bridge started, whose replies go out as plain
// messages); posted, the ids of the latest messages it posted there, by which a reply to one of them reaches the resident; preambleTaken,
// once the runtime took a prompt that opened the day of the session (see sessionPreamble), which every prompt carries until then;
// handoffAskedAt, when Bridge began to ask its agent for the handoff at the end of its day, which is on disk before the request goes out
// and from which on the session takes nothing from the inbox; handoffSeq, the stateSeq of the prompt that asked, once the runtime took it;
// handoff, what its agent wrote then, which goes to the inbox for the session after it; and handoffQueued, once the handoff went there (or
// was dropped because the chat no longer has the resident), so that it goes there once (see ResidentSessions.queueHandoff). A session holds nothing
// that waits for the resident: that is in the inbox of its chat (see ResidentInbox).
export type Resident = {
  replyTo?: string;
  posted: string[];
  preambleTaken?: true;
  handoffAskedAt?: number;
  handoffSeq?: number;
  handoff?: string;
  handoffQueued?: true;
};
// What waits for the resident agent of a direct chat (see Binding.resident), whichever session of it will get it: one inbox per binding,
// whose loop is the only place that gives it to a session (see ResidentSessions.drainInbox). items is what waits, in the order Bridge took it, which
// leaves the inbox only once the runtime took a prompt that carried it, or a restart found it on its way (see ResidentSessions.settleInFlight). seen
// holds the ids of the latest items the inbox took; an item whose id is there or waits in items is dropped when it comes again: Feishu
// delivering a message twice, or the task core reading the end of a task again after a restart.
// startFailedAt is when the latest start of a session for the inbox failed, until a later item comes or a session starts: until then the
// inbox tries no other start before restartAfterMs (see resident.ts), so that a start that keeps failing does not spin. ownerTold marks
// that the direct chat was told that the resident cannot take what waits now, until a start or a delivery goes through or Feishu refused the
// message, so that a run of failures is told once, also across a restart (see ResidentSessions.tellResidentDown).
export type ResidentInbox = {
  bindingId: string;
  items: InboxItem[];
  seen: string[];
  startFailedAt?: number;
  ownerTold?: true;
};
// One thing that waits for the resident, with its id and when Bridge took it. A message of the owner (message) has the message id as its
// id, what its prompt needs, and the reaction that marks it while it waits, once Feishu added it. Anything else is text that Bridge has to
// tell the resident: a notice about a topic that it opened or asked (with opened, the id of that topic, when the notice tells how the topic
// stands, so that its later such notices take its place while it waits; see Handback) or the reply or failure of a topic that it asked,
// under the id of its event (see Handovers.tellProgress and Handovers.handBack); a digest, under digest:<key> (see Handovers.hold); or the
// handoff of a session that ended at the end of its day, under handoff:<session id>, which waits for a session that something else begins
// (see ResidentSessions.retire). An item that a prompt carries has inFlight, the id of the session that the prompt goes to, from just
// before the runtime is called until the runtime answered (see ResidentSessions.promptInbox).
export type InboxItem = InboxMessage | InboxNotice;
export type InboxMessage = {
  kind: 'message';
  id: string;
  at: number;
  message: { messageId: string; content: string; resources?: ResourceDescriptor[]; sender?: Person };
  reaction?: Reaction;
  inFlight?: string;
};
export type InboxNotice = {
  kind: 'notice' | 'digest' | 'handoff';
  id: string;
  at: number;
  text: string;
  opened?: string;
  inFlight?: string;
};
// What another topic gave back to a topic: the reply or the failure of a topic that it asked (see Handovers.handBack), or what happened to a
// topic that it opened or asked (see Handovers.tellProgress). Its text as the agent reads it, the line that the thread of the topic shows
// when it is handed over, and when Bridge kept it, which orders what waits. id names it among the inputs of the task of the topic; for what
// happened to a topic it names the event itself, so that an event told twice is kept once. opened is the id of the topic that a notice of
// how that topic stands is about, whose later such notices take its place while it waits; a notice of a turn that ended without a reply
// has none, since it is what came of one input, as a reply is. The field keeps the name it had when only opened topics were told.
export type Handback = { id: string; text: string; notice: string; at: number; opened?: string };
// What a trusted caller handed the agent of a topic (see Handovers.hold): pending, the digests that wait for the agent to be free, in
// the order they came; dropped, how many older ones the cap took away since the agent last got any, which it is told; and keys, those of
// the latest digests accepted, which answer a repeated request.
export type TopicDigests = { pending: Digest[]; dropped: number; keys: string[] };
// One item held for a topic until its agent is free (see Handovers.hold): the key of its request, its text, and when Bridge accepted it.
// A Feishu digest has no notice field and is framed with digestLead; a Bridge-generated notice (such as a draft outcome) sets notice
// to the thread line shown when handed over and carries its own framing without digestLead.
export type Digest = { key: string; text: string; at: number; notice?: string };
// A chat as the owner channel reads it (see owner-channel.ts), with the channel's id, which is not the open platform's id of the bot:
// chatName is the group's name, or the other person's for a direct chat (p2p).
export type OwnerChat = { chatId: string; chatName: string; chatType: 'p2p' | 'group' };
// A person mentioned in a message sent as the owner: the owner channel's id of the user, and the name, which the text holds as @<name>.
export type Mention = { id: string; name: string };
// A message of a person that the topic marked, with the stateSeq of the agent that the prompt returned once it was prompted (see
// Reactions.add).
export type Reaction = { messageId: string; reactionId: string; stateSeq: number | null };
// The card of a request the agent waits on (see RequestCards.reconcile).
export type RequestCard = { requestId: number; messageId: string; title: string };
// The open COT of a topic, with what it shows (see Cot.open).
export type TopicCot = Cot & { origin: string; stateSeq: number; toolSeq: number; waiting: boolean };
// A schedule that the agent of a topic submitted, or a change to schedule scheduleId, which had the time and the task of before, waiting for
// its card to be clicked (see AgentSchedules.propose).
export type Proposal = { id: string; messageId: string; expiresAt: number } & Submission;
export type Submission =
  | { kind: 'add'; fields: ScheduleFields; scheduleId?: undefined; before?: undefined }
  | {
      kind: 'update';
      scheduleId: string;
      before: { cron?: string; timeZone?: string; task: string };
      fields: ScheduleFields;
    };
export type ScheduleFields = {
  mode: Mode;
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
// chose, in the project and on the branch it chose. cwd is set once the workspace was prepared, which must then be removed. session is set
// once the run's session is open, subscribed to and has the prompt; a run without it is still starting. reply is the latest thing its agent
// said, and report the latest norn task end of its agent, which decides how the run ends when the turn ends.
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
  reply?: string;
  triggerMessages?: { messageId: string; senderId?: string; senderName?: string; createTime?: number }[];
  report?: RunReport;
};
// A run of a schedule that is over and still holds what it used (see Schedules.release): its session, to close, or to release when the run
// went to a topic, whose agent goes on there and keeps the workspace; and its workspace, to remove once the session is closed. It is kept
// apart from the active run, so that it never holds back the next run of its schedule.
export type ReleasingRun = {
  n: number;
  machineId: string;
  session?: string;
  release?: true;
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
  sentCount?: number;
  messageCount?: number;
  manual?: true;
};
// Why a run that a service asked for through the interface failed (see ApiRuns): the agent did not start, the run took longer than its time
// allows, the agent waited for an answer that nobody can give, the agent exited or was gone, or the control plane restarted while the run
// started.
export const apiRunFailures = ['start_failed', 'timeout', 'blocked', 'exited', 'interrupted'] as const;
export type ApiRunFailure = (typeof apiRunFailures)[number];
// A run that a service asked for through the interface (see ApiRuns): one prompt to a fresh agent of an agent configuration, in a session of
// its own (see sessions/sessions.ts). The record keeps the name of the configuration and the machine and kind of the agent, so that it
// outlives a change of the configuration, and what it takes to read the conversation after the temporary workspace is gone (machine, kind,
// conversation, cwd). session is the session of the run. reply is the latest reply of the run's turn, which the run answers once it is
// done. releasing marks a run that is over while it has not released all that it used: its session or its temporary workspace.
export type ApiRun = {
  id: string;
  configId: string;
  configName: string;
  label?: string;
  machineId: string;
  kind: Kind;
  state: 'starting' | 'running' | 'done' | 'failed';
  startedAt: number;
  endedAt?: number;
  timeoutMs: number;
  reply?: string;
  failure?: ApiRunFailure;
  reason?: string;
  workspaceId: string;
  cwd?: string;
  session?: string;
  conversation?: string;
  releasing?: true;
};
// Who asked a background ask, and so gets the outcomes of what it asked (see asks/asks.ts): a topic, which the outcomes reach through
// Topics until topics are sessions, or a session, which the session layer hands them to, continuing the inputs that its agent was working on
// when it asked (see Sessions.asConsumer).
export type Asker = { topic: string } | { session: string; continues?: string[] };
// A request of norn task ask without a chat, which a session of its own runs in the background (see asks/asks.ts). id is also the id of its
// session and of its workspace. asker is who asked first (none for one that the update from background topics found without one); it routes
// on the binding of the owner's direct chat bindingId, of app appId, with the opener of the asker. text is the request until its session has
// it. projectId, agentConfigId, machineId and branch are what routing decided, cwd the directory of its workspace once it is prepared.
// askers names who gets the outcomes of each input, by the id of the input, for as long as the ask is open, since what its agent does later on
// what comes back of its own asks reaches the asker of the input that it continues (see Sessions.send); unanswered lists the inputs whose
// turn has not ended yet. kind, machineId and conversation are kept for its transcript once the session is gone, and report, the latest report of
// its session, for the console. releasing: its workspace waits to be removed. lastInputAt is when it last got something to do.
export type Ask = {
  id: string;
  title: string;
  asker?: Asker;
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
  askers: Record<string, Asker>;
  unanswered: string[];
  kind?: Kind;
  conversation?: string;
  report?: SessionReport;
  releasing?: true;
  createdAt: number;
  lastInputAt: number;
  closedAt?: number;
};
// The index entry of a skill of the platform (see skills.ts).
export type Skill = { name: string; description: string; preload: boolean; digest: string };
export type Log = { at: number; kind: string; message: string; level: 'info' | 'error' };
// A notice of a call between machines that the control plane keeps for machine machineId, which it could not deliver to then, since keptAt
// (see Network.notice).
export type KeptNotice = { machineId: string; notice: CallNotice; keptAt: number };
// defaultAgentConfigId is the configuration that a start falls back to when routing picks none (see agent-configs.ts).
export type State = {
  machines: Machine[];
  apps: App[];
  projects: Project[];
  agentConfigs: AgentConfig[];
  bindings: Binding[];
  topics: Topic[];
  schedules: Schedule[];
  asks: Ask[];
  skills: Skill[];
  logs: Log[];
  notices: KeptNotice[];
  residentInboxes: ResidentInbox[];
  defaultAgentConfigId?: string;
};
