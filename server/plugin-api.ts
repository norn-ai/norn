// Version 1 of the external plugin API. The runner imports the entry in the plugin's own process.
// Only JSON data crosses the process boundary. Type imports below reuse public data shapes without loading norn.
import type { KnowledgeOps } from '../knowledge/agent-knowledge.ts';
import type { KnowledgeActor, KnowledgeEntrySummary } from '../knowledge/knowledge.ts';
import type { WatchedCommand } from '../machines/command-watch.ts';
import type { FinalReply, SessionEventBody } from '../sessions/session-types.ts';
import type { Definition } from '../settings/definitions.ts';
import type { Setting } from '../settings/settings.ts';
import type { TaskRef } from '../tasks/task-refs.ts';
import type { Held, TopicContext } from '../topics/api-digests.ts';
import type { RunView } from '../topics/api-runs.ts';
import type { Inbound } from '../topics/inbound.ts';
import type { TopicViews } from '../topics/topic-views.ts';
import type { PendingItem } from './api-pending.ts';
import type { ConsoleState } from './console-state.ts';

/** The owner uploads plugin.json with the code. Unknown versions and conflicting registrations fail before activation.
 * A version only gains optional capabilities. Built-in modules can use the same command and setting declarations.
 * Disabling removes all registrations from service, withdraws queued inputs and stops the process. Data survives. */
export type PluginManifest = {
  apiVersion: 1;
  name: string;
  /** This relative path names an ES module whose default export is a PluginEntry. */
  entry: string;
  /** Each name owns all arguments after norn <name>. Subcommands need no registration. */
  commands?: string[];
  /** Prefixes are paths relative to /api/. Each matches itself and descendants at segment boundaries.
   * Bearer requires the access key. Authorized also accepts the console login with its usual origin checks. */
  http?: { prefix: string; auth: 'bearer' | 'authorized' }[];
  /** Omission subscribes to nothing. Outcomes of the plugin's own inputs always reach its event handler. */
  events?: PluginEvent['type'][];
  /** The source is name. The automatic on/off switch has key plugin-<name> and is separate from these definitions. */
  settings?: Definition[];
};

/** Import replaces the entire package. Read returns the same files, including plugin.json, for backup and comparison. */
export type PluginPackage = { name: string; files: Record<string, string> };

/** Inspection survives restarts. Each skipped cursor and error also goes to the durable log and the owner. */
export type PluginInfo = {
  manifest: PluginManifest;
  enabled: boolean;
  running: boolean;
  cursor: number;
  lastError?: string;
  lastSkipped?: { cursor: number; error: string };
};

/** The host derives this snapshot at dispatch. An ask keeps its own session and the first topic in its chain of
 * askers or delegators. A missing origin never turns an ask into a schedule. Topic checks use that origin. */
export type PluginCaller = {
  session: string;
  kind: 'topic' | 'ask' | 'schedule' | 'run';
  topicId?: string;
  /** A direct chat alone is insufficient because another session may relay the reply to a group. */
  inDirectChat: boolean;
  /** Only a verified private path through all followers qualifies. Unknown destinations fail this check. */
  privateOutput: boolean;
  /** Mixed turns and queued member messages count as member. An unconfirmed owner message grants no authority. */
  turnSender: 'owner' | 'member' | 'pending' | 'unknown';
  /** This includes the effective member policy for continuations and turns without a confirmed sender. */
  actingMember: boolean;
};

/** Identity travels separately from the original argument vector, including repeated flags, --agent and --json. */
export type PluginCommand = {
  name: string;
  argv: string[];
  /** Only help can run without a caller. The host denies actions in that case. */
  caller: PluginCaller | null;
};

/** The plugin parses the arguments. Exit 1 reports a refusal or failure and exit 2 reports incorrect usage.
 * The CLI prints text to stdout on success and stderr on failure. For --json it prints the successful result unchanged. */
export type CommandAnswer = { exitCode: 0; text: string; result: unknown } | { exitCode: 1 | 2; text: string };

/** norn checks authorization before dispatch. The original path includes /api/ and the query string.
 * JSON fields and status pass through unchanged. Credentials and cookies stay in the host. */
export type PluginRequest = { method: string; path: string; body?: Record<string, unknown> };
export type PluginResponse = { status: number; body: unknown };

// An outcome uses the session vocabulary. Only this plugin's original input IDs appear in inputs.
// A subscribed observer also sees turns with an empty list. Resolve the final reply before its session expires.
type Turn = Extract<SessionEventBody, { type: 'turn.ended' }> & { finalReply?: FinalReply };
type Outcome = { session: string; topicId?: string } & (Turn | Extract<SessionEventBody, { type: 'failed' }>);

/** The cursor orders committed facts across sources. It is stable on replay and may have gaps. Times are Unix ms.
 * The source commits the event with its change. Each plugin advances its own durable cursor after handling it.
 * The host delivers one at a time, at least once, with a 30 s limit per attempt. After five failed attempts it
 * records and reports the skipped event before continuing. A plugin never supplies a business decision here. */
export type PluginEvent = { cursor: number; at: number } &
  /** Creation precedes the child's first command. Both open and ask with a chat identify the opener. */
  (
    | { type: 'topic.opened'; topicId: string; caller?: PluginCaller }
    /** Closing, releasing or removing a topic ends this opening even if the same topic can open again. */
    | { type: 'topic.closed'; topicId: string }
    /** Emit after routing so a topic input always has its topicId. Messages outside topics omit it.
     * The app and message ID identify a platform redelivery. Only original owner content counts as owner speech. */
    | ({ type: 'message.received'; appId: string; chatId: string; topicId?: string } & Inbound)
    /** The holder has received an external update. For an ask the topic is its original topic, if still known. */
    | { type: 'ref.delivered'; ref: TaskRef & { deliveredAt: number }; topicId?: string }
    /** Each accepted ID settles once in turn.ended or failed, including cancellation, withdrawal and exit.
     * Own outcomes survive disablement. A matching subscription never delivers a second copy of the same fact. */
    | Outcome
  );

/** A session selects that exact conversation. A topic selects its current session. A binding selects the
 * configured session of the chat, starting it if necessary. No closed topic is reopened by a send. */
type Target =
  | { session: string; topicId?: never; bindingId?: never }
  | { topicId: string; session?: never; bindingId?: never }
  | { bindingId: string; session?: never; topicId?: never };

export type PluginInput = Target & {
  /** The pair (plugin name, id) identifies one immutable request across retries, upgrades and restarts. */
  id: string;
  text: string;
  /** The host checks reachability, pending requests, handoffs and all waiting inputs atomically with acceptance.
   * If any work precedes this request it refuses immediately and never schedules a retry. */
  onlyWhenIdle?: boolean;
  /** The host verifies private output at acceptance and again before handing off queued data. */
  ownerOnly?: boolean;
};

/** A refusal never reserves an ID. A matching retry returns the original receipt with created false even
 * after the target changes or the input is withdrawn. A conflicting retry leaves the original request intact.
 * Unknown targets differ from a closed session or an inactive topic (including a reported end).
 * Starting means the binding has no ready session yet. Offline includes disabled and unreachable machines.
 * Busy covers running work and handoffs. Pending covers other inputs, questions, approvals and outstanding replies.
 * The last two and machine_offline apply to onlyWhenIdle. An unverified private route fails ownerOnly. */
export type SendResult =
  | { created: boolean; session: string; topicId?: string; acceptedAt: number; privateOutput: boolean }
  | {
      error: string;
      code:
        | 'invalid_params'
        | 'id_conflict'
        | 'session_not_found'
        | 'unknown_topic'
        | 'unknown_binding'
        | 'topic_not_live'
        | 'closed'
        | 'starting'
        | 'machine_offline'
        | 'busy'
        | 'pending'
        | 'private_output_required';
    };

// The cached place and recent messages have exactly the shapes used by the HTTP and command views.
type Place = ReturnType<TopicViews['places']> extends Map<string, infer P> ? P : never;
type TopicActivity = Place & { messages: ReturnType<TopicViews['recentMessages']> };

/** Each method makes one asynchronous request. Independent requests may overlap. Await a write before a dependent
 * read. The host never retries a call. Transport failure, shutdown or timeout can leave the result unknown.
 * The limit is 10 s per call or the enclosing callback's remaining time, whichever is shorter. HTTP refusals
 * reject with the existing status, code (when present) and error. Command refusals retain their message. */
export interface PluginActions {
  /** Read current bindings and topics, including the session and chat configuration used for routing. */
  'GET /api/state'(): Promise<ConsoleState>;
  /** Read only this source's settings on each use so that edits take effect without a restart. */
  'GET /api/settings'(): Promise<{ settings: Setting[] }>;
  /** Each item retains its node and gains its origin topic when known. A graph root may be a different topic. */
  'GET /api/pending'(): Promise<{ items: (PendingItem & { topicId?: string })[]; missing?: string[] }>;
  /** Read cached places in request order, omitting removed topics. With since, use the recent activity view,
   * newest first, with messages oldest first. Invalid times or pagination fail with invalid_params. */
  topics(query: { topicIds: string[] }): Promise<{ topics: Place[] }>;
  topics(query: { since: number; limit?: number; offset?: number }): Promise<{
    topics: TopicActivity[];
    nextOffset?: number;
  }>;

  /** Without an ID the list contains eligible live topics. A single read also checks the current audience.
   * Context and digest reject invalid_request, unknown_topic, topic_not_live or topic_open_to_members. */
  'GET /api/topics/context'(): Promise<{ topics: TopicContext[] }>;
  'GET /api/topics/context'(query: { topicId: string }): Promise<{ topic: TopicContext }>;
  /** A digest retains its framing and audience restrictions. Its key is the plugin input ID for settlement
   * and withdrawal. Repeated keys never deliver twice. A change in chat access withdraws queued digests. */
  'POST /api/topics/digest'(body: { topicId: string; key: string; text: string }): Promise<Held>;
  /** A run starts once per submission. Save its ID and poll it because repeating a submission starts another run.
   * Refusals are invalid_request, config_not_found and machine_offline. A missing or expired ID gives run_not_found. */
  'POST /api/runs'(body: {
    config: string;
    prompt: string;
    label?: string;
    timeoutSeconds?: number;
  }): Promise<{ id: string }>;
  /** Read the current result immediately. The run itself can outlive any one plugin callback. */
  'GET /api/runs/<id>'(query: { id: string }): Promise<RunView>;

  /** Enumerate active entries to prepare local match rules. This index grants no session access to a body. */
  'GET /api/knowledge/entries'(query: { status: 'active'; offset?: number; limit?: number }): Promise<{
    entries: KnowledgeEntrySummary[];
    total: number;
  }>;
  /** Read as the session of the current callback. The host rejects absent callers and inaccessible entries. */
  'norn knowledge read'(request: KnowledgeOps['read']['request']): Promise<KnowledgeOps['read']['answer']>;

  /** Acceptance only commits to the inbox. A suspended agent may resume, and the outcome arrives as an event.
   * Both send and digest require an event handler so that an accepted input always has a recipient for its outcome. */
  send(input: PluginInput): Promise<SendResult>;
  /** Recover a lost receipt without resending obsolete text. Null means no committed acceptance at read time. */
  inputAcceptedAt(request: { id: string }): Promise<number | null>;
  /** Withdraw only this plugin's queued inputs in queue order. Repeating this skips already withdrawn IDs.
   * Missing, in-flight and settled inputs are untouched. An invalid ID list fails with invalid_params. */
  withdraw(request: { inputs: string[] }): Promise<string[]>;
}

/** Hooks run once per occurrence, without replay, and may overlap event delivery. Absent or stopped plugins,
 * exceptions and late answers leave the original operation unchanged. Notes are appended in plugin name order.
 * Each time limit covers all participating plugins together, including calls back into the host. */
export interface PluginHooks {
  /** Before an input starts a turn, append an agent-only note within 1 s. It never enters the transcript.
   * Text is the original message content when present. The sender and opener are independent.
   * An input from a plugin identifies its source to prevent feedback. */
  beforeTurn?(input: {
    session: string;
    topicId: string;
    text: string;
    openedByOwner: boolean;
    sender?: Inbound['sender'];
    plugin?: string;
  }): Promise<{ note: string } | void>;

  /** Before returning a successful norn command, append to its note within 1 s. The command has committed.
   * A hook cannot veto it or replace its result. */
  beforeCommandResult?(input: {
    caller: PluginCaller;
    name: string;
    op: string;
    result: unknown;
  }): Promise<{ note: string } | void>;

  /** Before the topic reports a failed turn with this plugin's inputs, supply a notice within 1 s.
   * The first decision in name order wins. Equal keys suppress repeats until success or a different key.
   * Only a sent notice counts. Human participants still get an explanation. Private diagnostics stay out of groups. */
  beforeNotice?(
    input: Turn & {
      session: string;
      topicId: string;
      privateOutput: boolean;
      human: boolean;
    },
  ): Promise<{ text: string; key?: string } | void>;

  /** Matching and both phases belong to one interception point. Only local matches reach the last two methods.
   * The client allows 4 s total for identification, check and stop. The first refusal in name order wins.
   * A repeat execution is a new attempt. A lost final response can leave a recorded refusal unseen. */
  beforeCommand?: {
    /** Supply a complete replacement set within 3 s. IDs are scoped to the plugin. The client refreshes
     * every 20 s. An unmatched command makes no request and command text never leaves the machine. */
    commandWatch(): Promise<WatchedCommand[]>;
    /** A check has no side effects because the client may already have given up and let the command run. */
    checkCommand(input: CommandMatch): Promise<{ stops: boolean }>;
    /** Recheck visibility and record only a refusal actually returned. A null reason lets the command run. */
    stopCommand(input: CommandMatch): Promise<{ reason: string | null }>;
  };
}

/** Entries are the matching IDs in first-match order without duplicates. Context changes on compaction. */
export type CommandMatch = {
  caller: PluginCaller;
  actor: Extract<KnowledgeActor, { kind: 'topic' | 'ask' | 'schedule' }>;
  context: string;
  entries: string[];
};

/** A handler is required for each kind of registration in the manifest. The host waits for earlier subscribed
 * facts before dispatching a command or HTTP request. Each has a 30 s total limit, no automatic retry and no
 * ordering with concurrent requests. Expiry does not roll back committed effects. */
export interface Plugin extends PluginHooks {
  event?(event: PluginEvent): Promise<void>;
  command?(command: PluginCommand): Promise<CommandAnswer>;
  http?(request: PluginRequest): Promise<PluginResponse>;
  /** Shutdown allows 5 s for cleanup. Crashes may skip it, so persist work before acknowledging events. */
  stop?(): Promise<void>;
}

/** The runner calls this once per process. Resolve within 10 s to activate the registrations. A failed upgrade
 * restores the previous package and reports the failure. Only dataDir persists across replacements. */
export type PluginEntry = (context: { dataDir: string; actions: PluginActions }) => Promise<Plugin>;
