import type { ResourceDescriptor } from '@larksuite/channel';
import type { Cot } from '../feishu/cot.ts';
import type { Message } from './inbound.ts';
import type { Consumer, SessionEventType, SessionInput } from '../sessions/session-types.ts';
import type { Person } from '../feishu/contracts.ts';
import type { Kind } from '../capabilities/contracts.ts';
// A takeover of an agent in the terminal by a topic (see Adoption), from before its session opens until all that follows from it is done. It
// is on record so that a stop of the control plane at any point, and a step that fails, leave it to be gone on with. becomes is what the
// topic is once it has the agent, which it has when taken is set; a topic without taken is what it was before. The rest is left to do then,
// each until it is done: picker is the topic of the /adopt whose picker offered the agent, and the card that this picker shows from then on;
// notices are what the thread is told, in order, and reply is the latest reply of the agent, which follows them in a new topic of a direct
// chat, with the id of the output of the task once it is one. What waits for the topic goes to its session last.
export type Takeover = {
  becomes: { machineId: string; title: string; cwd?: string; conversation: string; kind: string };
  taken?: true;
  picker?: { topic: string; card: object };
  notices: string[];
  reply?: { text: string; output?: string };
};

// A Feishu topic of a binding (see topics.ts): the thread of a message in a bound chat, whose agent runs in a session of the session layer
// (see docs/sessions.md). For the resident agent of a direct chat it is the main flow of the chat instead (see Resident).
//
// What is Feishu's: the chat (appId, bindingId, chatId), the root message of the thread (rootId), the messages of the thread taken so far
// (messageIds, the latest 50, so that one that Feishu delivers twice is taken once), opener, the person whose message opened it (none for a
// schedule's run, a caller of the API or a topic of before openers, which count as opened by an owner), memberMessages, the latest 50
// messages that someone other than an owner sent (a member of the group or another bot), with the sender, and turns, the latest 20 turns of its
// agent that ended once a member had talked in it, each with the member it was for, if one: together they tell a turn of its agent that is
// on a member's behalf, also one that the agent started on its own to go on with an earlier turn (see Topics.actingMember), task, the
// message that opened it,
// which routing reads, the reactions on the messages whose inputs wait for their outcome, the cards of the requests that its agent waits on,
// the open COT of the turn under way, the directory of its attachments on the machine, contextAt, the creation time of the newest thread
// message that the agent was given (0 for a topic that a message in a thread opened, whose agent gets the thread from its root; a topic
// without it counts from its creation), adopted, the state of the picker of /adopt and the kind of the adopted agent.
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
// openedBy names who opened the topic for an agent: the topic or the background ask whose agent did with norn task open, which norn task
// list shows it to, or the run of a schedule, whose agent opened it the same way or bound itself to it (see Topics.takeOver). It is on the
// topic because the schedule forgets its older runs. openKey is the idempotency key of a caller of the API that opened it (see ApiTopics).
//
// subscribers are who follow the topic, whom every session of the topic has as a consumer from its first event (see Lifecycle.start): the
// topic or the background ask whose agent opened it with norn task open, for how it goes, and the one whose agent asked it with norn task
// ask --chat, for its replies. A record stays for as long as the topic does.
//
// carry is what Bridge has for the agent of the topic that no session of the topic has: what another session handed it while the topic had no
// open session, such as after its session aged out (see Topics.relay), and what the topic handed its session that failed before it reached
// the agent (see handed). Its session gets it in order once it opens, and the open session at once (see Topics.giveCarried). handed is what
// the topic gave its open session from carry that no turn took yet, so that one that fails before it reached the agent, because the agent
// could not start again or the session closed, goes back to carry (see Topics.inputsFailed). An input with a full text keeps both texts in
// either, since only the session decides which of them the agent gets, as the input goes to it (see SessionInput). given marks the digests
// among the inputs that the topics plugin gave the session of the topic and that no turn took yet, so that a digest can be taken back while
// it waits (see Topics.withdraw and ApiDigests.accessChanged).
//
// A topic that adopted an agent ends with the process of the agent, whose conversation the owner may open again and adopt again (see
// AdoptedConversations). What comes for the topic while it is ended waits in carry and pending. held says when the owner hears of it (tellAt),
// and once the owner did, of how much of it the owner heard that it will never be given (told), which is 0 while the topic may go on.
// unread are the messages of the owner in the thread that its session has and that no turn took yet: one that never reached the agent,
// because the session closed, goes back to pending. adopted.released marks a topic that the owner ended with /release, whose thread said
// that it gives the agent no more messages. takeover is the takeover of an agent that is under way (see Takeover).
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
  // Session inputs from people still expecting a reply in the thread, including those joined to a running turn.
  awaitingReply?: string[];
  // The session reuses this ID for consecutive identical upstream errors.
  lastRetryError?: string;
  // Different failures can alternate before recovery. Keep fingerprints so diagnostics stay out of topic records.
  pluginErrorNotices?: string[];
  // Direct commands are submitted verbatim. Remember their message IDs until
  // settlement so a restart cannot change the explanation shown to the owner.
  residentCommands?: string[];
  reactions: Reaction[];
  cards: RequestCard[];
  createdAt: number;
  endedAt?: number;
  going?: true;
  rootWithdrawn?: true;
  pending?: Pending[];
  // The wait of a start of the topic on machines, which the owner hears of in person (see OutageNotices): since when, the machines whose
  // being back starts it (that of the topic once it is routed, else the enabled machines of the configurations that could run it, whose
  // clients are offline or whose runtimes are not ready), and the kind of its agent when the machine cannot run that kind.
  startWait?: { since: number; machines: string[]; kind?: string };
  session?: string;
  conversation?: string;
  machineId?: string;
  // Once closed for expiry, keep only the card id until Feishu accepts the update.
  adopted?: { picker?: string; expiredPicker?: string; kind?: string; released?: true };
  held?: { tellAt?: number; told?: number };
  takeover?: Takeover;
  unread?: UnreadMessage[];
  task?: { messageId: string; content: string; resources?: ResourceDescriptor[] };
  opener?: Person;
  memberMessages?: { messageId: string; sender: Person }[];
  // A turn with no member may be a Bridge input. Only a confirmed owner
  // message (possibly in an earlier turn it continues) sets owner.
  turns?: { id: string; member?: Person; owner?: true }[];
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
  openKey?: string;
  openedBy?: OpenedBy;

  subscribers?: Subscriber[];
  carry?: SessionInput[];
  handed?: SessionInput[];
  given?: Record<string, Given>;
  // The progress segments of the turn under way of the agent, which the thread does not show as they come (see TurnReplies).
  segments?: Segment[];
};
// A topic or a background ask, by its id, as the other party of a relation between sessions.
export type SessionRef = { topic: string } | { ask: string };
// Who opened a topic for an agent (see Topic.openedBy): a session, or the run with number run of a schedule.
export type OpenedBy = SessionRef | { schedule: string; run: number };
// A progress segment of a turn of the agent of a topic (see TurnReplies): the cursor of its session event, which tells the same event read
// again after a restart, the task output or the session holding it while the task is closed, and where it went. The newest waits
// until the topic knows whether it belongs in the COT of the turn (cot) or in the thread (thread).
export type Segment = { cursor: string; shown?: 'cot' | 'thread' } & ({ output: string } | { session: string });
// A message that waits for the session of its topic, with the consumer that gets what comes of it (see Topics.deliver).
export type Pending = Message & { replyTo?: Consumer };
// A message that the session of an adopted topic has and no turn took yet (see Topic), with how far the agent had read the thread before it.
export type UnreadMessage = Pending & { readUntil: number };
// Who follows a topic, the consumer that each session of the topic has, for events of types: a topic, under the external consumer under
// which it reads (see topicConsumer), or the session of a background ask. brief marks a follower that may not read the chat of the topic,
// which gets facts without content, decided once when the topic opened (see AgentTasks.openerOf); a topic follower reads the mark here,
// since the topics plugin writes what it hands on itself (see TopicEvents).
export type Subscriber = { consumer: Consumer; types: SessionEventType[]; brief?: true };
// The mark of an input that the topics plugin gave the session of its topic as a digest (see Topic.given). A record of an earlier release
// may still hold a line for an input instead, which the thread showed once a turn took the input; nothing reads it, and it goes with its
// input.
export type Given = { digest: true };
// A message whose input waits for its outcome, marked with a reaction until its turn ends or it fails (see Reactions); its input is
// msg:<messageId>.
export type Reaction = { messageId: string; reactionId: string };
// The card of a request that the agent of the topic waits on (see RequestCards): the id of the request and when it opened (see
// RequestIdentity in sessions/session-types.ts); unsure while it says that an answer to the request got no result.
export type RequestCard = { request: string; openedAt?: number; messageId: string; title: string; unsure?: true };
// The open COT of the turn under way of a topic, under message origin, and whether it shows the agent waiting (see Cot).
export type TopicCot = Cot & { origin: string; waiting: boolean };
// Why a run that a service asked for through the interface failed (see ApiRuns): the agent did not start, the run took longer than its time
// allows, the agent waited for an answer that nobody can give (see followRun), the agent exited or was gone, or the control plane restarted while the run
// started.
export const apiRunFailures = ['start_failed', 'timeout', 'blocked', 'exited', 'interrupted', 'unconfirmed'] as const;
export type ApiRunFailure = (typeof apiRunFailures)[number];
// A run that a service asked for through the interface (see ApiRuns): one prompt to a fresh agent of an agent configuration, in a session of
// its own (see sessions/sessions.ts). The record keeps the name of the configuration and the machine and kind of the agent, so that it
// outlives a change of the configuration, and what it takes to read the conversation after the temporary workspace is gone (machine, kind,
// conversation, cwd). session is the session of the run. reply is the confirmed conclusion once the run is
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
  background?: import('./independent-run.ts').Background;
  denials?: import('./independent-run.ts').Denials;
  failure?: ApiRunFailure;
  reason?: string;
  workspaceId: string;
  cwd?: string;
  session?: string;
  conversation?: string;
  releasing?: true;
};
