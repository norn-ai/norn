// What the durable runtime asks of the Herdr of its session before it starts or takes over agents (see DurableRuntime): what
// agent.events.info says about the journal of the service and about the integration of each kind of agent, whether the journal was never
// opened, and whether a live handoff is still under way.
import { agentKinds } from '../../machines/contracts.ts';
import type { Kind } from '../../machines/contracts.ts';
import { isRecord } from '../../store/core.ts';

const named = (v: unknown): v is string => typeof v === 'string' && !!v.trim();
const evidence = (v: unknown) => named(v) || (Array.isArray(v) && v.length > 0 && v.every(named));

// Older interactive integrations only publish progress, with no evidence of where a turn ends; the runtime starts no agent of
// such a kind (see requireIntegration in durable-runtime.ts).
const terminalEvidence = ['final', 'complete', 'cancel', 'tools'];
function progressMode(kind: Kind, item: Record<string, unknown>) {
  return (
    kind !== 'codex' &&
    item.mode === 'interactive' &&
    item.progress === true &&
    item.complete_paused === 'status_evidence_and_transcript_drain_pending' &&
    terminalEvidence.every((key) => item[key] === false)
  );
}

// Only the service behind this session can say which integrations are loaded.
// Empty answerable lists and missing tool start times are legitimate for some CLIs.
// The readiness of an integration and its failures do not gate a kind: the runtime
// checks journal faults against its own logs, stream by stream.
function integrationStatus(info: Record<string, unknown>, kind: Kind) {
  const integrations = info.integrations;
  const item = isRecord(integrations) ? integrations[kind] : undefined;
  if (!isRecord(item)) return { missing: ['integration'], progressOnly: false };
  const missing: string[] = [];
  for (const key of ['format', 'owner_evidence']) if (!named(item[key])) missing.push(key);
  for (const key of ['ownership', 'public_messages']) if (item[key] !== true) missing.push(key);
  if (!evidence(item.identity)) missing.push('identity');
  if (item.progress !== true && !evidence(item.progress)) missing.push('progress');
  const progressOnly = progressMode(kind, item);
  if (!progressOnly) {
    const expected =
      kind === 'codex'
        ? { complete: 'task_complete', cancel: 'turn_aborted', final: 'final_answer + task_complete' }
        : {
            mode: 'interactive',
            progress: true,
            complete: 'status',
            cancel: kind === 'claude' ? 'interrupted_message_and_idle' : 'canceled_step_and_idle',
            final: 'turn.ended.final',
            tools: false,
          };
    for (const [field, value] of Object.entries(expected)) if (item[field] !== value) missing.push(field);
    if (kind === 'codex' && !evidence(item.tools)) missing.push('tools');
    if ('complete_paused' in item) missing.push('complete_paused');
  }
  if (!Array.isArray(item.answerable) || !item.answerable.every(named)) missing.push('answerable');
  // Each failure names its reason and the log or the terminal that it is about.
  const describes = (failure: unknown) =>
    isRecord(failure) && named(failure.reason) && (named(failure.log_id) || named(failure.terminal_id));
  if (!Array.isArray(item.failures) || !item.failures.every(describes)) missing.push('failures');
  return { missing: [...new Set(missing)], progressOnly };
}

export const journalWaitMs = 25000;
export const journalFeatures = ['durable_accept', 'continuous_replay', 'ack', 'handoff'];
export const socketFeatures = ['control', 'max_wait_ms', 'wait_while_paused'];

// The opt-in journal records that this adapter can read: the root turn.started of a turn as soon as the
// transcript shows its prompt, and the start and end of each tool call. herdr publishes them for a journal
// only when its open asks for them, and lists per agent kind in agent.events.info which ones it can
// publish. An older herdr lists none, gets an open without features and publishes as before.
const readableFeatures = ['turn_started', 'tool_calls'];
export function openFeatures(info: unknown, kind: Kind) {
  const integrations = isRecord(info) ? info.integrations : undefined;
  const item = isRecord(integrations) ? integrations[kind] : undefined;
  const advertised = isRecord(item) && Array.isArray(item.features) ? item.features : [];
  return readableFeatures.filter((feature) => advertised.includes(feature));
}

// What info, the answer of agent.events.info, lacks for the runtime: missing names what the service lacks, kinds what the integration
// of each kind of agent lacks, and progressOnly the kinds whose integration publishes only progress.
export function assess(info: unknown) {
  const data = isRecord(info) ? info : {};
  const missing: string[] = [];
  if (data.generation !== 2) missing.push('generation');
  for (const key of ['server_instance', 'log_id']) if (!named(data[key])) missing.push(key);
  if (data.control !== 'agent.control') missing.push('control');
  if (!Number.isSafeInteger(data.max_wait_ms) || Number(data.max_wait_ms) < journalWaitMs) missing.push('max_wait_ms');
  if (data.wait_while_paused !== true) missing.push('wait_while_paused');
  for (const key of [...journalFeatures, 'ready']) if (data[key] !== true) missing.push(key);
  // The generation-two fixture uses inclusive, nonnegative sequence bounds.
  const range = data.replay_range;
  if (
    range !== null &&
    (!Array.isArray(range) ||
      range.length !== 2 ||
      !range.every((n) => Number.isSafeInteger(n) && n >= 0) ||
      range[0] > range[1])
  )
    missing.push('replay_range');
  const { registered, active } = data;
  if (!Array.isArray(registered) || !registered.every(named)) missing.push('registered');
  if (
    !Array.isArray(active) ||
    active.some(
      (feed) =>
        !isRecord(feed) ||
        !named(feed.terminal_id) ||
        (Array.isArray(registered) &&
          registered.includes(feed.terminal_id) &&
          !agentKinds.some((kind) => feed.cli === kind)),
    )
  )
    missing.push('active');
  if (!Array.isArray(data.retiring) || data.retiring.length) missing.push('retiring');
  const kinds = {} as Record<Kind, string[]>;
  const progressOnly: Kind[] = [];
  for (const kind of agentKinds) {
    const integration = integrationStatus(data, kind);
    kinds[kind] = integration.missing;
    if (integration.progressOnly && !integration.missing.length) progressOnly.push(kind);
  }
  return { missing, kinds, progressOnly, info };
}

// Before the first live stream, only a generation-one publication is available.
export function unopened(info: unknown) {
  return isRecord(info) && info.generation === 1 && isRecord(info.journal) && info.journal.error === 'journal_not_open';
}

// A handoff still in progress has no authoritative binding snapshot yet.
export function transferring(journal: Record<string, unknown>) {
  // The last barrier failure is historical even after a verified handoff.
  const { transfer } = journal;
  return (
    transfer != null &&
    transfer !== 'verified' &&
    transfer !== 'recovered' &&
    transfer !== 'handoff_interrupted' &&
    transfer !== 'release_unconfirmed'
  );
}
