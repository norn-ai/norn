import type { ResourceDescriptor } from '@larksuite/channel';
import type { Cot } from '../feishu/cot.ts';
import type { Outcome } from '../tasks/task-types.ts';
import type { CallNotice } from '../machines/link.ts';
import type { Message } from '../topics/inbound.ts';
import type { Consumer, SessionEventType, SessionReport } from '../sessions/session-types.ts';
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
// A Feishu topic of a binding (see topics.ts): the thread of a message in a bound chat, whose agent runs in a session of the session layer
// (see docs/sessions.md). For the resident agent of a direct chat it is the main flow of the chat instead (see Resident).
//
// What is Feishu's: the chat (appId, bindingId, chatId), the root message of the thread (rootId), the messages of the thread taken so far
// (messageIds, the latest 50, so that one that Feishu delivers twice is taken once), opener, the person whose message opened it (none for a
// schedule's run, a caller of the API or a topic of before openers, which count as opened by an owner), task, the message that opened it,
// which routing reads, the reactions on the messages whose inputs wait for their outcome, the cards of the requests that its agent waits on,
// the open COT of the turn under way, the directory of its attachments on the machine, contextAt, the creation time of the newest thread
// message that the agent was given (0 for a topic that a message in a thread opened, whose agent gets the thread from its root; a topic
// without it counts from its creation), adopted, the state of the picker of /adopt and the kind of the adopted agent, and ownerNotices, the
// latest notices to the owners' direct chats about a schedule of the topic, by which a reply to one of them reaches the topic (see
// Topics.keepOwnerNotice).
//
// Its own lifecycle (see Lifecycle): state, error and endedAt. choosing waits for the owner to choose an agent to adopt; starting routes the
// topic and opens its session, while the messages that come meanwhile wait in pending; open has a session; failed could not start; closed
// ended, or its session aged out, after which a message opens a new session on its conversation. going marks a topic of a binding that was
// removed, which is hidden and kept until its session is closed and its workspace removed (see Lifecycle.unbind). rootWithdrawn marks a
// topic that ended because its root message was withdrawn, which never starts again (see Lifecycle.abandonWithdrawnRoot).
//
// Its link to the session layer: session, the id of its current session (its first one has the id of the topic), and conversation, the
// last conversation of its agent, which a later session resumes. machineId is the machine of its agent, where its workspace and its
// attachments are: that of its agent configuration when it was routed, that of the adopted agent for an adopted topic.
//
// Its workspace, which the topics plugin prepared and removes: the project, the agent configuration and the branch that routing decided
// (routed; a topic of before the projects never was, and keeps the directory it has), the directory it prepared (cwd), and swept once it was
// removed. workspace is the id of the workspace when it is not the topic's own id: that of the run of a schedule whose session the topic took
// over (see Topics.takeOver).
//
// openedBy names who opened the topic with norn task open: the topic or the background ask whose agent did, which norn task list shows it
// to. openKey is the idempotency key of a caller of the API that opened it (see ApiTopics). resident marks the topic of the resident agent of
// a direct chat (see Resident).
//
// Fields of other plugins, which stay here until they move to those plugins' records: proposal (schedules), cardsInOwnerChat, cardCopies and
// deliveryCards (messages) and taskId (the task log). endReport is the latest report of norn task end in the turn under way, which the task
// log takes once the turn ends, since the agent writes its last reply after the command and the task log takes no output of a task that
// ended (see TopicEvents).
//
// subscribers are who follow the topic, whom every session of the topic has as a consumer from its first event (see Lifecycle.start): the
// topic or the background ask whose agent opened it with norn task open, for how it goes, and the one whose agent asked it with norn task
// ask --chat, for its replies. A record stays for as long as the topic does.
//
// carry is what Bridge has for the agent of the topic that no session of the topic has: what another session handed it while the topic had
// no open session, such as after its session aged out (see Topics.relay), and what the topic handed its session that failed before it
// reached the agent (see handed). Its session gets it in order once it opens, and the open session at the next turn of its agent, each
// continuing the inputs that it names (see Topics.giveCarried). handed is what the topic gave its open session from carry that no turn took
// yet, so that one that fails before it reached the agent, because the agent could not start again or the session closed, goes back to carry
// (see Topics.inputsFailed). given says, for each input that the topics plugin gave the session of the topic besides the messages of the
// thread, what the thread shows once a turn takes it (see TopicEvents): a line, or that it is a digest, which the thread counts with the
// others of the turn.
//
// Transitional, from the migration of the topics of before the session layer, which the plugin reads once and deletes: adoptRef, the
// reference of an adopted agent that the topic takes over again as the topics start (see Adoption.reattach), and conversationLost, that the
// migration dropped the conversation of the topic's agent, which could not go on in the topic's directory (an agy conversation recorded
// without its directory), which the first start of the topic after it tells the thread (see Lifecycle.opened).
export type Topic = {
  id: string;
  bindingId: string;
  appId: string;
  chatId: string;
  rootId: string;
  title: string;
  state: 'choosing' | 'starting' | 'open' | 'failed' | 'closed';
  error: string;
  messageIds: string[];
  reactions: Reaction[];
  cards: RequestCard[];
  createdAt: number;
  endedAt?: number;
  going?: true;
  rootWithdrawn?: true;
  pending?: Pending[];
  session?: string;
  conversation?: string;
  machineId?: string;
  adopted?: { picker?: string; kind?: string };
  task?: { messageId: string; content: string; resources?: ResourceDescriptor[] };
  opener?: Person;
  contextAt?: number;
  projectId?: string;
  agentConfigId?: string;
  branch?: string;
  cwd?: string;
  workspace?: string;
  routed?: true;
  swept?: true;
  cot?: TopicCot;
  attachmentDir?: string;
  ownerNotices?: string[];
  openKey?: string;
  openedBy?: { topic: string } | { ask: string };
  resident?: Resident;
  proposal?: Proposal;
  taskId?: string;
  endReport?: SessionReport;
  deliveryCards?: Record<string, string>;
  cardsInOwnerChat?: string[];
  cardCopies?: Record<string, string[]>;
  subscribers?: Subscriber[];
  carry?: Carried[];
  handed?: Carried[];
  given?: Record<string, Given>;
  adoptRef?: string;
  conversationLost?: true;
};
// A message that waits for the session of its topic, with the consumer that gets what comes of it (see Topics.deliver).
export type Pending = Message & { replyTo?: Consumer };
// Who follows a topic, the consumer that each session of the topic has, for events of types: a topic, under the external consumer under
// which it reads (see topicConsumer), or the session of a background ask. brief marks a follower that may not read the chat of the topic,
// which gets facts without content, decided once when the topic opened (see AgentTasks.openerOf); a topic follower reads the mark here,
// since the topics plugin writes what it hands on itself (see TopicEvents).
export type Subscriber = { consumer: Consumer; types: SessionEventType[]; brief?: true };
// An input that waits for a session of its topic (see Topic.carry), and the inputs of that session that it continues, if it has them.
export type Carried = { id: string; text: string; continues?: string[] };
// What the thread of a topic shows when a turn takes an input that the topics plugin gave its session (see Topic.given).
export type Given = { line: string } | { digest: true };
// The topic of the resident agent of a direct chat (see ResidentSessions): one per chat, whose session is renewed every day. posted holds
// the ids of the latest messages that it posted in the chat, by which a reply to one of them reaches the resident; replyTo is the owner
// message that the turn under way answers, which its replies quote (none for a turn without one, whose replies go out as plain messages);
// handoffInput is the id of the handoff that the agent writes while a renew that the session took waits, handoffRequestedAt when the agent
// was asked for it, handingOff marks the turn in which it writes it, whose replies the chat does not see, and handoffLate the renew without
// it once the handoff took too long; renewAt is when the session is renewed next. startFailedAt is when its latest start failed, after which
// no other start is tried for restartAfterMs, and ownerTold marks that the chat was told that the resident cannot take what waits, once for
// a run of failures.
export type Resident = {
  posted: string[];
  replyTo?: string;
  handoffInput?: string;
  handoffRequestedAt?: number;
  handingOff?: true;
  handoffLate?: true;
  renewAt?: number;
  startFailedAt?: number;
  ownerTold?: true;
};
// Transitional: what waited for the resident agent of a direct chat in the versions before its session was one per chat, which the
// migration of those versions moves to the carry of the topic of the resident (see store/migration.ts).
export type ResidentInbox = {
  bindingId: string;
  items: InboxItem[];
  seen: string[];
  startFailedAt?: number;
  ownerTold?: true;
};
// Transitional, like ResidentInbox: one thing that waited for the resident in those versions, with its id and when Bridge took it. A
// message of the owner (message) had the message id as its id, what its prompt needs, and the reaction that marked it while it waited.
// Anything else was text that Bridge had to tell the resident: a notice about a topic that it opened or asked, a digest under
// digest:<key>, or the handoff of the session of the day before. The migration moves the messages to the pending messages of the resident's
// topic and the rest to its carry; inFlight, the session that a prompt carried the item to, it drops.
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
// A chat as the owner channel reads it (see owner-channel.ts), with the channel's id, which is not the open platform's id of the bot:
// chatName is the group's name, or the other person's for a direct chat (p2p).
export type OwnerChat = { chatId: string; chatName: string; chatType: 'p2p' | 'group' };
// A person mentioned in a message sent as the owner: the owner channel's id of the user, and the name, which the text holds as @<name>.
export type Mention = { id: string; name: string };
// A message whose input waits for its outcome, marked with a reaction until its turn ends or it fails (see Reactions); its input is
// msg:<messageId>.
export type Reaction = { messageId: string; reactionId: string };
// The card of request request that the agent of the topic waits on (see RequestCards).
export type RequestCard = { request: string; messageId: string; title: string };
// The open COT of the turn under way of a topic, under message origin, and whether it shows the agent waiting (see Cot).
export type TopicCot = Cot & { origin: string; waiting: boolean };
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
// A run of a schedule that is over and still holds what it used (see Schedules.release): its session, to close, and its workspace, to remove
// once the session is closed. It is kept apart from the active run, so that it never holds back the next run of its schedule. release marks
// the session of a run that went to a topic before topics ran on sessions, whose agent goes on there and keeps the workspace: it is let
// go of rather than closed. A run that goes to a topic now leaves both to the topic (see Schedules.handOver).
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
// A request of norn task ask without a chat, which a session of its own runs in the background (see asks/asks.ts). id is also the id of its
// session and of its workspace. asker is who asked first (none for one that the update from background topics found without one), the
// consumer that the outcomes of its inputs go to: a topic, under the external consumer under which it reads (see Topics.consumerOf), or the
// session of another ask, each continuing the inputs that its agent was working on when it asked (see Sessions.asConsumer). The ask routes
// on the binding of the owner's direct chat bindingId, of app appId, with the opener of the asker. text is the request until its session has
// it. projectId, agentConfigId, machineId and branch are what routing decided, cwd the directory of its workspace once it is prepared.
// askers names who gets the outcomes of each input, by the id of the input, for as long as the ask is open, since what its agent does later on
// what comes back of its own asks reaches the asker of the input that it continues (see Sessions.send); unanswered lists the inputs whose
// turn has not ended yet. kind, machineId and conversation are kept for its transcript once the session is gone, and report, the latest report of
// its session, for the console. releasing: its workspace waits to be removed. lastInputAt is when it last got something to do.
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
