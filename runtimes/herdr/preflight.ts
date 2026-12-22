import { agentKinds } from '../../machines/contracts.ts';
import type { Kind } from '../../machines/contracts.ts';
import { isRecord } from '../../store/core.ts';
import { askHerdr, herdrSocket } from './relay.ts';

const named = (v: unknown): v is string => typeof v === 'string' && !!v.trim();
const evidence = (v: unknown) => named(v) || (Array.isArray(v) && v.length > 0 && v.every(named));

// A user's other terminals do not participate in the migration. Registration
// is explicit and must be renewed after a service handoff.
function activeSources(info: Record<string, unknown>, kind: string) {
  const { registered, active } = info;
  if (!Array.isArray(registered) || !Array.isArray(active)) return [];
  return active.filter(isRecord).filter((feed) => feed.cli === kind && registered.includes(feed.terminal_id));
}

// Older interactive integrations only publish progress and still need polling.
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
const pending = (paused: unknown) => paused === 'checking' || paused === 'awaiting_metadata';

// Only the service behind this session can say which integrations are loaded.
// Empty answerable lists and missing tool start times are legitimate for some CLIs.
function integrationStatus(info: Record<string, unknown>, kind: Kind, perStream: boolean) {
  const integrations = info.integrations;
  const item = isRecord(integrations) ? integrations[kind] : undefined;
  if (!isRecord(item)) return { missing: ['integration'], progressOnly: false };
  const missing: string[] = [];
  if (!perStream && item.ready !== true) missing.push('ready');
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
  if (!Array.isArray(item.failures)) missing.push('failures');
  else
    for (const failure of item.failures) {
      if (isRecord(failure) && named(failure.log_id) && named(failure.reason)) {
        // A running adapter checks journal faults against its own log IDs.
        if (!perStream) missing.push(failure.reason);
      } else if (!isRecord(failure) || !named(failure.terminal_id) || !named(failure.reason)) missing.push('failures');
      else if (!perStream && Array.isArray(info.registered) && info.registered.includes(failure.terminal_id))
        missing.push(failure.reason);
    }
  if (!perStream)
    for (const feed of activeSources(info, kind)) {
      if (pending(feed.paused)) continue;
      if (feed.paused) missing.push(String(feed.paused));
      if (!named(feed.instance) || !named(feed.session_id) || !named(feed.generation)) missing.push('active');
    }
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

export function assess(machine: string, session: string, info: unknown, perStream = false) {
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
    const integration = integrationStatus(data, kind, perStream);
    kinds[kind] = integration.missing;
    if (integration.progressOnly && integration.missing.every((key) => key === 'ready')) progressOnly.push(kind);
  }
  // A declaration can qualify for the cutover without any registered stream.
  // Surface the limits of that evidence independently of capability failures.
  const uncheckedStreams = agentKinds.flatMap((kind) =>
    activeSources(data, kind)
      .filter((feed) => pending(feed.paused))
      .map((feed) => ({
        kind,
        terminal: feed.terminal_id,
        session: feed.session_id,
        generation: feed.generation,
        reason: feed.paused,
      })),
  );
  const declarationOnly = agentKinds.filter(
    (kind) => !kinds[kind].length && !activeSources(data, kind).some((feed) => !feed.paused),
  );
  const unverified = unverifiedMessage(uncheckedStreams, declarationOnly);
  const storage =
    !perStream &&
    isRecord(data.journal) &&
    named(data.journal.error) &&
    data.journal.error !== 'journal_not_open' &&
    (data.generation === 1 || data.journal.error === 'retry_storage')
      ? data.journal.error
      : undefined;
  if (storage) missing.push(storage);
  const status = storage
    ? 'partial'
    : data.generation === 1
      ? 'first'
      : data.generation !== 2
        ? 'invalid'
        : missing.length || agentKinds.some((k) => kinds[k].length)
          ? 'partial'
          : 'ready';
  return {
    machine,
    session,
    status,
    missing,
    kinds,
    progressOnly,
    uncheckedStreams,
    declarationOnly,
    hasUnverified: !!unverified,
    unverified,
    registered: Array.isArray(registered) ? registered.filter(named).sort() : [],
    info,
  };
}

export function unverifiedMessage(streams: unknown[], declarations: Kind[], unmatched: string[] = []) {
  const groups = [];
  if (unmatched.length) groups.push('未匹配的进程');
  if (streams.length) groups.push('待核验的流');
  if (declarations.length) groups.push('仅有声明的种类');
  return groups.length ? groups.join('、') + '未验证实际文件读取。' : undefined;
}

// Herdr terminal IDs are opaque and cannot be inferred from pane references.
// A conversation match is diagnostic. Only conflicting matches block sealing.
export function sourceInstances(report: Report, kind: string, conversation: string) {
  if (!isRecord(report.info)) return [];
  return activeSources(report.info, kind)
    .filter((feed) => feed.session_id === conversation && !pending(feed.paused))
    .map((feed) => feed.instance)
    .filter(named);
}

// Cache size, log positions and the order of maps and sets vary between reads.
// Bind the digest to service, capabilities and source identities only.
export function reportEvidence(report: Report) {
  const info = isRecord(report.info) ? report.info : {};
  const bindings = agentKinds
    .flatMap((kind) =>
      activeSources(info, kind).map((feed) =>
        JSON.stringify([kind, feed.terminal_id, feed.session_id, feed.instance, feed.generation]),
      ),
    )
    .sort();
  const capabilities = agentKinds.map((kind) => {
    const item = isRecord(info.integrations) ? info.integrations[kind] : null;
    return [
      kind,
      [...report.kinds[kind]].sort(),
      isRecord(item)
        ? Object.keys(item)
            .sort()
            .map((key) => [
              key,
              key === 'failures' && Array.isArray(item.failures)
                ? item.failures
                    .filter(isRecord)
                    .map((f) => JSON.stringify([f.terminal_id, f.reason, f.recovery]))
                    .sort()
                : item[key],
            ])
        : null,
    ];
  });
  return JSON.stringify([
    report.machine,
    report.session,
    info.server_instance,
    info.generation,
    info.log_id,
    report.missing,
    capabilities,
    report.registered,
    bindings,
  ]);
}

export type Report = ReturnType<typeof assess>;

export async function probe(machine: string, session: string, env: NodeJS.ProcessEnv): Promise<Report> {
  function failed(status: string) {
    return { ...assess(machine, session, null), status, missing: ['agent.events.info', status] };
  }
  try {
    const response = await askHerdr(
      herdrSocket(session, env),
      { id: 'probe', method: 'agent.events.info', params: {} },
      5000,
    );
    if (!isRecord(response)) return failed('invalid');
    // Official 0.9.0 and 0.9.1 lose the id when rejecting an unknown method.
    if (isRecord(response.error))
      return failed(
        response.error.code === 'invalid_request' && (response.id === '' || response.id === 'probe')
          ? 'unsupported'
          : 'invalid',
      );
    if (response.id !== 'probe') return failed('invalid');
    const result = response.result;
    if (!isRecord(result) || result.type !== 'agent_events_info') return failed('invalid');
    return assess(machine, session, result.info);
  } catch (e) {
    return failed(e.code === 'herdr_invalid_response' ? 'invalid' : 'unreachable');
  }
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
