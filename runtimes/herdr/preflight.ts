import { agentKinds } from '../../machines/contracts.ts';
import type { Kind } from '../../machines/contracts.ts';
import { isRecord } from '../../store/core.ts';
import { askHerdr, herdrSocket } from './relay.ts';

const named = (v: unknown): v is string => typeof v === 'string' && !!v.trim();
const evidence = (v: unknown) => named(v) || (Array.isArray(v) && v.length > 0 && v.every(named));

// Only the service behind this session can say which integrations are loaded.
// Empty answerable lists and missing tool start times are legitimate for some CLIs.
function integrationMissing(info: Record<string, unknown>, kind: Kind) {
  const integrations = info.integrations;
  const item = isRecord(integrations) ? integrations[kind] : undefined;
  if (!isRecord(item)) return ['integration'];
  const missing: string[] = [];
  for (const key of ['format', 'cli_version']) if (!named(item[key])) missing.push(key);
  for (const key of ['ownership', 'public_messages']) if (item[key] !== true) missing.push(key);
  for (const key of ['identity', 'progress', 'final', 'complete', 'cancel', 'tools'])
    if (!evidence(item[key])) missing.push(key);
  if (
    !Array.isArray(item.answerable) ||
    !item.answerable.every(named) ||
    (kind === 'claude' && !item.answerable.length)
  )
    missing.push('answerable');
  if (item.paused) missing.push(String(item.paused));
  if (Array.isArray(info.active))
    for (const feed of info.active) {
      if (isRecord(feed) && feed.cli === kind) {
        if (feed.paused) missing.push(String(feed.paused));
        if (
          !named(feed.instance) ||
          !named(feed.terminal_id) ||
          !named(feed.session_id) ||
          feed.cli_version !== item.cli_version
        )
          missing.push('active');
      }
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
    !Array.isArray(range) ||
    range.length !== 2 ||
    !range.every((n) => Number.isSafeInteger(n) && n >= 0) ||
    range[0] > range[1]
  )
    missing.push('replay_range');
  if (
    !Array.isArray(data.active) ||
    data.active.some((feed) => !isRecord(feed) || !agentKinds.some((kind) => feed.cli === kind))
  )
    missing.push('active');
  if (!Array.isArray(data.exited) || data.exited.length) missing.push('exited');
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
  if (!isRecord(info) || !Array.isArray(info.active)) return;
  const feeds = info.active.filter((feed) => isRecord(feed) && feed.cli === kind && feed.session_id === conversation);
  if (feeds.length === 1 && named(feeds[0].instance)) return feeds[0].instance as string;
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
    if (!isRecord(response) || response.id !== 'probe') return failed('invalid');
    if (isRecord(response.error)) return failed(response.error.code === 'invalid_request' ? 'unsupported' : 'invalid');
    const result = response.result;
    if (!isRecord(result) || result.type !== 'agent_events_info') return failed('invalid');
    return assess(machine, session, result.info);
  } catch (e) {
    return failed(e.code === 'herdr_invalid_response' ? 'invalid' : 'unreachable');
  }
}
