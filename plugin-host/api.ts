// Public API v1. The runner imports the entry only in the plugin process. All requests and replies carry JSON.
export type PluginManifest = {
  /** Unknown versions and conflicting registrations fail before activation. This version only gains optional fields. */
  apiVersion: 1;
  name: string;
  /** This package-relative ES module exports a PluginEntry as its default. */
  entry: string;
  /** Each name owns all arguments after norn <name>. No subcommand needs registration. */
  commands?: string[];
  /** A prefix matches whole segments below /api/. Only authorized also accepts console login. */
  http?: { prefix: string; auth: 'bearer' | 'authorized' }[];
  /** Own input outcomes always reach the handler, even without a subscription. */
  events?: PluginEvent['type'][];
  /** These use the existing settings format. The host adds plugin-<name> and owns its lifecycle. */
  settings?: {
    key: string;
    name: string;
    about: string;
    values: readonly { value: string; label: string }[];
    default: string;
  }[];
};

export type PluginPackage = { name: string; files: Record<string, string> };
// An unreadable package has only its installation name. It never claims any commands or routes.
export type PluginInfo = (
  { manifest: PluginManifest; invalid?: false } | { manifest: { name: string }; invalid: true }
) & {
  enabled: boolean;
  running: boolean;
  cursor: number;
  lastError?: string;
  lastSkipped?: { cursor: number; error: string };
};

/** An ask retains its actual session. Its topic and turn facts refer to the first topic up the original
 * chain of askers or delegators. Mixed turns count as member. Pending owner messages grant no authority. */
export type PluginCaller = {
  session: string;
  kind: 'topic' | 'ask' | 'schedule' | 'run';
  topicId?: string;
  turnSender: 'owner' | 'member' | 'pending' | 'unknown';
  actingMember: boolean;
  inDirectChat: boolean;
  /** This checks every reply path, including followers. Unknown destinations fail closed. */
  privateOutput: boolean;
};

/** A cursor orders committed facts across sources, may have gaps and remains stable on replay. Times are Unix ms.
 * Each plugin receives one event at a time, at least once. Successful completion advances its durable cursor.
 * After five failures (including crashes or exceeding 30 s) the host records the skip and alerts the owner. */
export type PluginEvent = { cursor: number; at: number } & (
  | { type: 'topic.opened'; topicId: string; caller?: PluginCaller }
  | { type: 'topic.closed'; topicId: string }
  | {
      /** Each message received in a bound chat is keyed by appId and messageId. Only routed messages have a topicId. */
      type: 'message.received';
      appId: string;
      chatId: string;
      topicId?: string;
      messageId: string;
      rootId?: string;
      replyToMessageId?: string;
      threadId?: string;
      content: string;
      sender?: { id: string; owner: boolean; name?: string; bot?: true };
      source?: 'agent' | 'bridge' | 'schedule';
    }
  | {
      /** A topic input was recorded once, possibly later than routing or after a restart. */
      type: 'message.recorded';
      topicId: string;
      messageId: string;
      role: 'owner' | 'member' | 'agent' | 'bridge' | 'schedule';
    }
  | {
      /** A background holder attributes the link to the original topic. */
      type: 'ref.delivered';
      topicId?: string;
      ref: {
        holder: string;
        key: string;
        url: string;
        label?: string;
        at: number;
        deliveredAt: number;
      };
    }
  /** A turn may settle several inputs. Only this plugin's original IDs appear, once per outcome. */
  | {
      type: 'turn.ended';
      session: string;
      /** The kind belongs to the actual session. An ask can carry its original topic's ID. */
      kind: PluginCaller['kind'];
      topicId?: string;
      inputs: string[];
      reason: 'completed' | 'cancelled' | 'unconfirmed';
      interrupted: boolean;
      finalReply?: { text: string; truncated?: true };
      error?: { id: string; category: string; message: string };
    }
  /** Unprocessed inputs settle here instead, including inputs withdrawn while the plugin was disabled. */
  | {
      type: 'input.failed';
      session: string;
      /** The kind belongs to the actual session. An ask can carry its original topic's ID. */
      kind: PluginCaller['kind'];
      topicId?: string;
      inputs: string[];
      reason: 'kind_unsupported' | 'exited' | 'closed' | 'start_failed' | 'not_delivered' | 'withdrawn';
    }
);

/** Commands receive argv unchanged and verified identity separately. Only help may run without a caller. */
export type PluginCommand = { name: string; argv: string[]; caller: PluginCaller | null };
/** Success prints text or the complete result with --json. Refusal uses 1 and incorrect usage uses 2. */
export type CommandAnswer = { exitCode: 0; text: string; result: unknown } | { exitCode: 1 | 2; text: string };
export type PluginRequest = { method: string; path: string; body?: Record<string, unknown> };
export type PluginResponse = { status: number; body: unknown };

export type PluginNote =
  | {
      when: 'turn';
      session: string;
      topicId: string;
      text: string;
      openedByOwner: boolean;
      sender?: { id: string; owner: boolean; name?: string; bot?: true };
      plugin?: string;
    }
  | { when: 'command'; caller: PluginCaller; name: string; op: string; result: unknown };

export type PluginInput = {
  id: string;
  text: string;
  /** Require a reachable idle session with no handoff, pending reply, request or other input. Never wait for it. */
  onlyWhenIdle?: boolean;
  /** Check all reply paths at acceptance and before delivering queued data. */
  ownerOnly?: boolean;
} & (
  | { session: string; topicId?: never; bindingId?: never }
  | { topicId: string; session?: never; bindingId?: never }
  | { bindingId: string; session?: never; topicId?: never }
);

/** Unknown targets differ from closed sessions and inactive topics. A binding may still be starting.
 * Busy means work is in progress. Pending means something else is waiting. Neither reserves the ID. */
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

/** Calls may overlap. Await a write before a dependent read. The host never retries an action automatically. */
export interface PluginActions {
  /** Call a local JSON HTTP endpoint with host authority. Paths include the query. HTTP refusals retain their status and body. */
  api(request: PluginRequest): Promise<PluginResponse>;
  /** A receipt commits the input to the inbox. On failure to receive it, resend the same request. The pair
   * (plugin name, id) yields the original receipt with created false even across restarts and withdrawals.
   * Reusing it for different content fails with id_conflict. The eventual outcome arrives through event. */
  send(input: PluginInput): Promise<SendResult>;
  /** Return only this plugin's withdrawn IDs in queue order. Repeated, missing, in-flight and settled IDs are skipped.
   * Invalid ID lists reject the call. Disabling the plugin withdraws all its queued inputs. */
  withdraw(request: { inputs: string[] }): Promise<string[]>;
}

export interface Plugin {
  event?(event: PluginEvent): Promise<void>;
  /** The agent alone sees the notes. The host asks once and appends in name order within 1 s total.
   * Missing, failed and late handlers add nothing. Notes may overlap event delivery. */
  note?(input: PluginNote): Promise<{ note: string } | void>;
  /** Commands and HTTP requests wait for earlier subscribed events. Each has a 30 s total limit.
   * Concurrent requests are unordered. Timeouts neither retry nor roll back committed changes. */
  command?(command: PluginCommand): Promise<CommandAnswer>;
  http?(request: PluginRequest): Promise<PluginResponse>;
  /** Shutdown allows 5 s. A crash may skip this call, so persist work before confirming an event. */
  stop?(): Promise<void>;
}

/** Resolve within 10 s to activate this version. A failed upgrade restores the previous package.
 * Only dataDir survives replacement. The host never loads plugin code into the control plane. */
export type PluginEntry = (context: { dataDir: string; actions: PluginActions }) => Promise<Plugin>;
