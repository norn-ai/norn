import { topicsWorkspaces, apiWorkspaces } from '../topics/workspaces.ts';
import { schedulesWorkspaces } from '../schedules/workspaces.ts';
import { asksWorkspaces } from '../asks/workspaces.ts';
import { importScheduleRoutes } from '../schedules/upgrade.ts';
import { importResidents } from '../topics/resident-records.ts';
import { importCards } from '../messages/upgrade.ts';
import { importTopicTasks } from '../tasks/upgrade.ts';
import { position } from '../machines/agent-runtime.ts';
import fs from 'node:fs';
import path from 'node:path';
import { openDatabase } from '../store/sqlite.ts';
import { isRecord } from '../store/core.ts';
import type { WorkspaceEntry } from '../capabilities/workspaces.ts';
import type { Store } from './storage.ts';
import type { ApiRun, Topic } from '../topics/contracts.ts';
import type { State } from './storage.ts';

// The migration of the state directory in this release (see docs/releases.md, 「最早能更新上来的发布版」): the control plane refuses a state
// that a release before norn-d3558129952d wrote (see refuseOlderState), takes away what the cutover to the event streams of the machines
// left (see dropCutoverRecords) and what the releases before left in the records and no release reads any more (see migrateState), and
// fills the workspace record of the capability layer once (see workspacesOfState). The projects that the releases before projects made of
// the directories of bindings are asked about once their machine is in (see convertAdopted).

// The release that a state directory must have been on before it updates to this one: the one that cut the owner's installation over from
// the polled runtime of 6A to the event streams of the machines.
export const minimumRelease = 'norn-d3558129952d';

// How many of the shapes that it found the refusal of the start check names (see refuseOlderState).
const namedFindings = 5;

// Refuses the state directory dir when a release before minimumRelease wrote it: one of the shapes that only those releases wrote, or that
// a migration or a cutover of one of them left for it to finish, is in its state file or in the database of the task core. The migrations
// and the cutover tools of those shapes are gone from this release, so such a state goes through minimumRelease first, whose
// docs/releases.md tells how (the state of the polled runtime of 6A takes the cutover that it describes, not an update). The refusal names
// the shapes that it found and where, so that whoever updates can tell which records are still to be finished (see docs/releases.md): the
// first few of them, and how many there are when there are more, so that a state with many old records still gives a line that one can
// read. The check reads the files as they are, and writes nothing: the release that the launcher goes back to then starts on the state as
// it was. A directory without a state file or a database passes.
export function refuseOlderState(dir: string) {
  const file = path.join(dir, 'state.json');
  const saved = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  const found = [...olderState(saved), ...olderDatabase(path.join(dir, 'tasks.db'))];
  if (!found.length) return;
  const named =
    found.slice(0, namedFindings).join('；') + (found.length > namedFindings ? ` 等 ${found.length} 处` : '');
  throw Error(`状态目录来自更早的发布版：先更新到 ${minimumRelease}，再更新到这个发布版。找到：${named}`);
}

// The fields among keys that a record has, in the order of keys.
const fieldsOf = (record: unknown, keys: string[]) =>
  isRecord(record) ? keys.filter((key) => Object.hasOwn(record, key)) : [];
// The records of collection name of a saved state file, none when it has no such list.
const listOf = (saved: Record<string, unknown>, name: string): Record<string, any>[] =>
  Array.isArray(saved[name]) ? saved[name].filter(isRecord) : [];
// What the refusal says of the fields of a record that only the releases before minimumRelease wrote: the record, then the fields.
const fieldsFound = (record: string, fields: string[]) => (fields.length ? [`${record} 的 ${fields.join('、')}`] : []);

// The shapes in saved, a state file as it was read, that only the releases before norn-ebdfd59e95ee wrote, or that the migration of
// norn-ebdfd59e95ee left, as the migrations of norn-ebdfd59e95ee recognised each, in words that name where each is:
// - the configuration of the latest binding at the top of the file;
// - a machine reached over SSH, with its type, host, port and path of herdr, or with the herdr session of its agents;
// - a binding with the machine, directory and kind of its topics, with the herdr workspaces of its topics, or with an agent configuration
//   of its own;
// - a topic that named the herdr pane of its agent, one that followed its agent itself (agentName), and an adopted topic whose agent the
//   migration of norn-ebdfd59e95ee left to be taken over again (adoptRef), which norn-ebdfd59e95ee does once the client of its machine is
//   in; and the proposal of a schedule of mode new;
// - a schedule of mode new, an active run that followed its agent itself, and a run that went to a topic before topics ran on sessions,
//   whose session is to be let go of rather than closed (release), which no release since writes;
// - a background ask that a topic asked by the topic's id;
// - what waited for a resident in the inbox of its chat.
function olderState(saved: Record<string, unknown>): string[] {
  const machineFields = ['type', 'host', 'port', 'binary', 'session'];
  const bindingFields = ['cwd', 'kind', 'machineId', 'workspaces', 'defaultAgentConfigId'];
  const topicFields = ['paneId', 'workspaceId', 'tabId', 'agentName', 'adoptRef'];
  const askedByTopic = (ask: Record<string, any>) =>
    [ask.asker, ...Object.values(isRecord(ask.askers) ? ask.askers : {})].some(
      (asker) => fieldsOf(asker, ['topic']).length,
    );
  const inboxes = listOf(saved, 'residentInboxes').length;
  return [
    ...(saved.lastAgentConfigId !== undefined ? ['state.json 的 lastAgentConfigId'] : []),
    ...listOf(saved, 'machines').flatMap((m) => fieldsFound(`机器 ${m.id}`, fieldsOf(m, machineFields))),
    ...listOf(saved, 'bindings').flatMap((b) => fieldsFound(`会话绑定 ${b.id}`, fieldsOf(b, bindingFields))),
    ...listOf(saved, 'topics').flatMap((t) => [
      ...fieldsFound(`话题 ${t.id}`, fieldsOf(t, topicFields)),
      ...(t.proposal?.fields?.mode === 'new' ? [`话题 ${t.id} 的定时任务提议的 mode new`] : []),
    ]),
    ...listOf(saved, 'schedules').flatMap((s) => [
      ...(s.mode === 'new' ? [`定时任务 ${s.id} 的 mode new`] : []),
      ...fieldsFound(`定时任务 ${s.id} 的 active`, fieldsOf(s.active, ['agent', 'agentName'])),
      ...(Array.isArray(s.releasing) ? s.releasing : [])
        .filter((r: unknown) => fieldsOf(r, ['release']).length)
        .map((r: { n: number }) => `定时任务 ${s.id} 的 releasing 里第 ${r.n} 次运行的 release`),
    ]),
    ...listOf(saved, 'asks')
      .filter(askedByTopic)
      .map((ask) => `后台会话 ${ask.id} 按话题 ID 记下的提请求方`),
    ...(inboxes ? [`residentInboxes 里的 ${inboxes} 个收件箱`] : []),
  ];
}

// SQLite may need to roll back a hot journal before even a schema read.
// Permit only that recovery, then reopen the database read-only for inspection.
function inspection(file: string) {
  if (fs.existsSync(file + '-journal')) {
    const recovery = openDatabase(file, 'preserve');
    try {
      recovery.exec('pragma query_only=on; select 1 from sqlite_schema limit 1');
    } finally {
      recovery.close();
    }
  }
  return openDatabase(file, 'readOnly');
}

// Whether cursor is a position in the event stream of a machine (see position), which the polled runtime of 6A had none of: its positions
// were sequence numbers of its own events.
function isStreamPosition(cursor: string) {
  try {
    position(cursor);
    return true;
  } catch {
    return false;
  }
}

// The shapes in the database of the task core at file that only the releases before minimumRelease wrote, in words that name where each
// is:
// - the table of the runs through the interface with the column of the releases before the session layer, which followed the agent of a
//   run themselves (agent_name);
// - the records of the polled runtime of 6A, which the cutover imported into the machines and dropped (runtime_processes,
//   runtime_deliveries, runtime_events), and a position of a machine in its events rather than in the stream of the machine;
// - a cutover that is not done: a machine still imports its processes, or the owner has not opened the business yet (runtime_migration).
// The tables that a fresh installation of 6A made and left empty are no such shape. The database is opened only to read, and only when it
// is there.
function olderDatabase(file: string): string[] {
  if (!fs.existsSync(file)) return [];
  const db = inspection(file);
  try {
    const table = (name: string) => !!db.prepare("select 1 from sqlite_schema where type='table' and name=?").get(name);
    const found: string[] = [];
    const columns = db.prepare('pragma table_info(api_runs)').all() as { name: string }[];
    if (columns.some((column) => column.name === 'agent_name')) found.push('tasks.db 的 api_runs 表的 agent_name 列');
    for (const name of ['runtime_processes', 'runtime_deliveries', 'runtime_events']) {
      if (table(name) && db.prepare(`select 1 from ${name} limit 1`).get()) {
        found.push(`tasks.db 的 ${name} 表里的运行记录`);
      }
    }
    if (table('session_runtime_cursors')) {
      const cursors = db.prepare('select machine, cursor from session_runtime_cursors').all();
      for (const { machine, cursor } of cursors) {
        if (!isStreamPosition(String(cursor))) found.push(`tasks.db 里机器 ${machine} 的运行时游标 ${cursor}`);
      }
    }
    if (table('runtime_migration')) {
      const unfinished = db.prepare('select batch from runtime_migration where complete = 0 or paused = 1').all();
      for (const { batch } of unfinished) found.push(`tasks.db 里没有完成的切换批次 ${batch}`);
    }
    return found;
  } finally {
    db.close();
  }
}

// Takes away what the cutover from the polled runtime of 6A to the event streams of the machines left in the state directory dir, which
// no release since reads: the seal of its batch (runtime-seal.json), and in the database of the task core its batch and the imports of
// the machines (runtime_migration, runtime_imports). refuseOlderState has made sure that the cutover is done. The seal goes first: a release
// from norn-d3558129952d on that finds the seal without the batch takes the directory for one that was sealed and not started yet, whereas
// without either it starts on the directory as on a fresh installation, so that going back to it needs no backup. A directory without a
// database has nothing of the cutover.
export function dropCutoverRecords(dir: string) {
  fs.rmSync(path.join(dir, 'runtime-seal.json'), { force: true });
  const file = path.join(dir, 'tasks.db');
  if (!fs.existsSync(file)) return;
  const db = openDatabase(file, 'preserve');
  try {
    db.exec('begin immediate; drop table if exists runtime_imports; drop table if exists runtime_migration; commit');
  } finally {
    db.close();
  }
}

// All owners validate the same candidate before any change reaches disk. The earlier cursor and conversation
// cleanup shares the replacement so recovery cannot observe a partially upgraded file.
export function migrateState(store: Store) {
  const data = structuredClone(store.data);
  const ids = new Set<string>();
  for (const t of data.topics) {
    if (typeof t.id !== 'string' || !t.id || ids.has(t.id)) throw Error('话题 ID 缺失或重复：' + t.id);
    ids.add(t.id);
  }
  let changed = importTopicTasks(data.topics, data.topicTasks);
  if (importScheduleRoutes(data.topics, data)) changed = true;
  if (importResidents(data.topics, data.residentSessions)) changed = true;
  if (importCards(data.topics, data.messageCards)) changed = true;
  const drop = (record: object | undefined, key: string) => {
    if (!record || !Object.hasOwn(record, key)) return;
    delete (record as Record<string, unknown>)[key];
    changed = true;
  };
  for (const s of data.schedules) drop(s.active, 'cursor');
  for (const ask of data.asks) drop(ask, 'cursor');
  for (const t of data.topics) drop(t, 'conversationLost');
  if (followFinalReplies(data.topics)) changed = true;
  if (nameStartWaitMachines(data)) changed = true;
  // Up to ad87d5b a consumer could name inputs of its session that what it was handed continued, and so could what waited for the session of
  // a topic. Now whoever waits for more than the outcomes of one input is the default consumer of the session (see Sessions.open) or
  // subscribes to it, and the names go.
  for (const t of data.topics) {
    for (const input of [...(t.carry ?? []), ...(t.handed ?? [])]) drop(input, 'continues');
    for (const message of t.pending ?? []) drop(message.replyTo, 'continues');
    for (const follower of t.subscribers ?? []) drop(follower.consumer, 'continues');
  }
  for (const ask of data.asks) {
    drop(ask.asker, 'continues');
    for (const asker of Object.values(ask.askers ?? {})) drop(asker, 'continues');
    drop(ask.delegation?.delegator, 'continues');
  }
  if (changed) {
    store.save(data);
    Object.assign(store.data, data);
  }
}

// Up to 03c587c the start of a topic that waited on its machine kept whether it waited on herdr or on an integration, and whether the thread
// was told. Now the thread hears nothing and the owner hears of the machines that the start waits on (see Topic.startWait), which a wait
// then names: the machine of the topic, none for one that is not routed, which names them at its next try, and the kind of its agent for
// an integration. Returns whether a wait changed.
function nameStartWaitMachines(data: Pick<State, 'topics' | 'agentConfigs'>) {
  let changed = false;
  for (const t of data.topics) {
    const old = t.startWait as (Topic['startWait'] & { integration?: true }) | undefined;
    if (!old || Array.isArray(old.machines)) continue;
    const kind = old.integration ? data.agentConfigs.find((c) => c.id === t.agentConfigId)?.kind : undefined;
    t.startWait = { since: old.since, machines: t.machineId ? [t.machineId] : [], ...(kind && { kind }) };
    changed = true;
  }
  return changed;
}

// Up to ad87d5b the agent that asked a topic in a chat followed every reply of the topic (a subscriber of reply). Now a reply is the outcome of
// no input, and the agent follows the ends of the turns of the topic, which carry their final replies (see AgentTasks.ask). Returns whether
// a follower changed.
function followFinalReplies(topics: Topic[]) {
  let changed = false;
  for (const t of topics)
    for (const follower of t.subscribers ?? []) {
      if (!follower.types.includes('reply')) continue;
      const types = follower.types.filter((type) => type !== 'reply');
      follower.types = types.includes('turn.ended') ? types : [...types, 'turn.ended'];
      changed = true;
    }
  return changed;
}

// The workspaces that the plugins held before the capability layer recorded them (see Workspaces), which the record starts from once, in
// the release that brings it: every topic that was routed to a machine, apart from those that adopted an agent, which have no workspace of
// their own; the active run of every schedule and the runs whose workspace waits to be removed; every background ask that was routed; and
// of apiRuns, the runs through the interface that are not over or still release what they used (see ApiRunRecords.unfinished), each that
// has a workspace, which has no project and no branch. The plugins did not keep how far the preparation of each got, so each counts as
// prepared: its release asks the machine to remove it, which changes nothing for a workspace that the machine never made (see
// AgentSpecs.releaseWorkspace).
export function workspacesOfState(
  data: Pick<State, 'topics' | 'schedules' | 'asks'>,
  apiRuns: ApiRun[],
): WorkspaceEntry[] {
  const entries: WorkspaceEntry[] = [];
  const add = (workspace: string, machineId: string, project: string | undefined, branch: string | undefined) => {
    entries.push({ workspace, machineId, ...(project && { project }), ...(branch && { branch }), prepared: true });
  };
  topicsWorkspaces(data.topics, add);
  schedulesWorkspaces(data.schedules, add);
  asksWorkspaces(data.asks, add);
  apiWorkspaces(apiRuns, add);
  return entries;
}
