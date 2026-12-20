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

// Only the service behind this session can say which integrations are loaded.
// Empty answerable lists and missing tool start times are legitimate for some CLIs.
function integrationMissing(info: Record<string, unknown>, kind: Kind) {
  const integrations = info.integrations;
  const item = isRecord(integrations) ? integrations[kind] : undefined;
  if (!isRecord(item)) return ['integration'];
  const missing: string[] = [];
  for (const key of ['format', 'owner_evidence']) if (!named(item[key])) missing.push(key);
  for (const key of ['ownership', 'public_messages']) if (item[key] !== true) missing.push(key);
  for (const key of ['identity', 'progress', 'final', 'complete', 'cancel', 'tools'])
    if (!(key === 'progress' && item[key] === true) && !evidence(item[key])) missing.push(key);
  if (!Array.isArray(item.answerable) || !item.answerable.every(named)) missing.push('answerable');
  if (item.paused) missing.push(String(item.paused));
  if (item.complete_paused) missing.push(String(item.complete_paused));
  if (!Array.isArray(item.failures)) missing.push('failures');
  else
    for (const failure of item.failures) {
      if (!isRecord(failure) || !named(failure.terminal_id) || !named(failure.reason)) missing.push('failures');
      else if (Array.isArray(info.registered) && info.registered.includes(failure.terminal_id))
        missing.push(failure.reason);
    }
  for (const feed of activeSources(info, kind)) {
    if (feed.paused) missing.push(String(feed.paused));
    if (!named(feed.instance) || !named(feed.session_id) || !named(feed.generation)) missing.push('active');
  }
  return [...new Set(missing)];
}

export function assess(machine: string, session: string, info: unknown) {
  const data = isRecord(info) ? info : {};
  const missing: string[] = [];
  if (data.generation !== 2) missing.push('generation');
  for (const key of ['server_instance', 'log_id']) if (!named(data[key])) missing.push(key);
  for (const key of ['durable_accept', 'continuous_replay', 'ack', 'handoff', 'ready'])
    if (data[key] !== true) missing.push(key);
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
  const kinds = Object.fromEntries(agentKinds.map((kind) => [kind, integrationMissing(data, kind)])) as Record<
    Kind,
    string[]
  >;
  const status =
    data.generation === 1
      ? 'first'
      : data.generation !== 2
        ? 'invalid'
        : missing.length || agentKinds.some((k) => kinds[k].length)
          ? 'partial'
          : 'ready';
  return { machine, session, status, missing, kinds, info };
}

export function sourceInstance(report: Report, kind: string, conversation: string) {
  const info = report.info;
  if (!isRecord(info)) return;
  const feeds = activeSources(info, kind).filter((feed) => feed.session_id === conversation);
  if (feeds.length === 1 && named(feeds[0].instance)) return feeds[0].instance;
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
