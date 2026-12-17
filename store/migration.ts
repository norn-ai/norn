import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isRecord, publicText } from './core.ts';
import { repoUrl, uniqueName } from '../capabilities/projects.ts';
import { repoKey, repoName } from '../machines/repos.ts';
import { runIdOf } from '../schedules/schedules.ts';
import type { WorkspaceEntry } from '../capabilities/workspaces.ts';
import type { Store } from './core.ts';
import type { ApiRun, Machine, Project, State } from './state.ts';

// The migration of the state directory in this release (see docs/releases.md, 「最早能更新上来的发布版」): the control plane refuses a state
// that a release before norn-ebdfd59e95ee wrote (see refuseOlderState), takes away what the releases before left in the records and no
// release reads any more (see dropStaleFields), and fills the workspace record of the capability layer once (see workspacesOfState). The
// projects that the releases before projects made of the directories of bindings are asked about once their machine is in (see
// convertAdopted).

// The release that a state directory must have been on before it updates to this one.
export const minimumRelease = 'norn-ebdfd59e95ee';

// How many of the shapes that it found the refusal of the start check names (see refuseOlderState).
const namedFindings = 5;

// Refuses the state directory dir when a release before minimumRelease wrote it: one of the shapes that only those releases wrote, or that
// the migration of minimumRelease left for minimumRelease to finish, is in its state file or in the database of the task core. The
// migrations of those shapes went with this release, so such a state goes through minimumRelease first, which migrates it. The refusal
// names the shapes that it found and where, so that whoever updates can tell which records minimumRelease still has to finish (see
// docs/releases.md): the first few of them, and how many there are when there are more, so that a state with many old records still gives
// a line that one can read. The check reads the files as they are, and writes nothing: the release that the launcher goes back to then
// starts on the state as it was. A directory without a state file or a database passes.
export function refuseOlderState(dir: string) {
  const file = path.join(dir, 'state.json');
  const saved = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  const found = [...olderState(saved), ...olderApiRuns(path.join(dir, 'tasks.db'))];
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

// The shapes in saved, a state file as it was read, that only the releases before minimumRelease wrote, or that the migration of
// minimumRelease left, as the migrations of minimumRelease recognised each, in words that name where each is:
// - the configuration of the latest binding at the top of the file;
// - a machine reached over SSH, with its type, host, port and path of herdr, or with the herdr session of its agents;
// - a binding with the machine, directory and kind of its topics, with the herdr workspaces of its topics, or with an agent configuration
//   of its own;
// - a topic that named the herdr pane of its agent, one that followed its agent itself (agentName), and an adopted topic whose agent the
//   migration of minimumRelease left to be taken over again (adoptRef), which minimumRelease does once the client of its machine is in;
//   and the proposal of a schedule of mode new;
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

// What the refusal says when the table of the runs through the interface in the database at file has the columns of the releases before
// the session layer, which followed the agent of a run themselves. The database is opened only to read, and only when it is there.
function olderApiRuns(file: string): string[] {
  if (!fs.existsSync(file)) return [];
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const columns = db.prepare('pragma table_info(api_runs)').all() as { name: string }[];
    return columns.some((column) => column.name === 'agent_name') ? ['tasks.db 的 api_runs 表的 agent_name 列'] : [];
  } finally {
    db.close();
  }
}

// Takes away from the records of store what the releases before the session layer read for the runs of schedules and background asks
// (how far they read the events of their sessions, cursor), which the session layer has read for them since, and the conversation that the
// migration of the topics of minimumRelease dropped (conversationLost), which the thread of the topic was to hear of at its next start; no
// release reads them any more. Saves once, when there was something to take away; a second run finds nothing.
export function dropStaleFields(store: Store) {
  let dropped = false;
  const drop = (record: object | undefined, key: string) => {
    if (!record || !Object.hasOwn(record, key)) return;
    delete (record as Record<string, unknown>)[key];
    dropped = true;
  };
  for (const s of store.data.schedules) drop(s.active, 'cursor');
  for (const ask of store.data.asks) drop(ask, 'cursor');
  for (const t of store.data.topics) drop(t, 'conversationLost');
  if (dropped) store.save();
}

// The name that the releases before projects gave a project that they made of the directory of a binding, which a person may have changed
// since: the last part of its directory, with a number.
const given = (p: Project) =>
  new RegExp(`^${path.posix.basename(p.adopted!.dir).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}( \\d+)?$`).test(p.name);
// Asks the client of machine m about the directory that each project adopted there and that nobody asked about yet, one project after the
// other, with inspect(m,dir), which resolves to {origin} (see inspectDirectory in link.ts). A directory that is the root of a repository
// with an origin turns its project into an isolated project of that repository: it loses the directory, is named after the repository if
// it still has the name it was given, and goes into a repository project that has that repository alone already, which then has its
// bindings and topics; a topic keeps the directory it started in. Any other directory, also that of an origin which is no remote address (a
// path), is marked as asked, once. A project that was removed or changed while the client answered stays as it is, and a directory the
// client cannot be asked about is asked again next time. Never rejects.
export async function convertAdopted(
  store: Store,
  m: Machine,
  inspect: (m: Machine, dir: string) => Promise<{ origin: string | null }>,
) {
  const { data } = store;
  for (const p of data.projects.filter((x) => x.adopted?.machineId === m.id && !x.adopted.inspected)) {
    const dir = p.adopted!.dir;
    let origin;
    try {
      ({ origin } = await inspect(m, dir));
    } catch (e) {
      store.log('数据迁移', `项目「${p.name}」的目录没能检查：${e.message}`, 'error');
      continue;
    }
    if (!data.projects.includes(p) || p.adopted?.dir !== dir || p.adopted.inspected) continue;
    if (!origin) {
      p.adopted.inspected = true;
      store.save();
      continue;
    }
    // An origin that is a path on the machine, or no address that a clone of Bridge could take, is no repository for a project: the
    // directory stays.
    try {
      origin = repoUrl(origin);
    } catch {
      p.adopted.inspected = true;
      store.log(
        '数据迁移',
        `项目「${p.name}」的目录是仓库，但它的 origin（${publicText(origin)}）不是可以 clone 的远程地址，仍是共用目录的项目`,
        'error',
      );
      store.save();
      continue;
    }
    const same = data.projects.find(
      (q) =>
        q !== p &&
        !q.adopted &&
        q.workMode === 'isolated' &&
        q.repos.length === 1 &&
        repoKey(q.repos[0]) === repoKey(origin),
    );
    if (same) {
      for (const b of data.bindings) if (b.defaultProjectId === p.id) b.defaultProjectId = same.id;
      for (const t of data.topics) if (t.projectId === p.id) t.projectId = same.id;
      same.skills = [...new Set([...same.skills, ...p.skills])];
      data.projects = data.projects.filter((x) => x !== p);
      store.log('数据迁移', `项目「${p.name}」的仓库与项目「${same.name}」相同，已合并到它`);
      store.save();
      continue;
    }
    const renamed = given(p)
        ? uniqueName(
            repoName(origin),
            data.projects.filter((x) => x !== p).map((x) => x.name),
          )
        : p.name,
      was = p.name;
    Object.assign(p, { name: renamed, repos: [origin], workMode: 'isolated' });
    delete p.adopted;
    store.log('数据迁移', `项目「${was}」改为仓库 ${origin} 的项目${renamed !== was ? `，改名为「${renamed}」` : ''}`);
    store.save();
  }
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
  for (const t of data.topics) {
    if (t.routed && t.machineId && !t.adopted) add(t.workspace ?? t.id, t.machineId, t.projectId, t.branch);
  }
  for (const s of data.schedules) {
    const { active } = s;
    if (active?.machineId) add(runIdOf(s, active.n), active.machineId, active.projectId, active.branch);
    for (const r of s.releasing ?? []) {
      if (r.workspace) add(runIdOf(s, r.n), r.machineId, r.workspace.projectId, r.workspace.branch);
    }
  }
  for (const ask of data.asks) {
    if (ask.machineId) add(ask.id, ask.machineId, ask.projectId, ask.branch);
  }
  for (const run of apiRuns) {
    if (run.cwd) add(run.workspaceId, run.machineId, undefined, undefined);
  }
  return entries;
}
