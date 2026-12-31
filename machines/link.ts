import type { RuntimeRequest, RuntimeResult } from './runtime-update.ts';
// The one WebSocket between the control plane and the client of a machine (see clients.ts and client.ts) carries requests both ways,
// several at a time, each a JSON text frame. A request is {id, method, params}; its answer has the same id and {result} or
// {error:{message, code}}. Each side numbers its own requests, so a frame with a method is a request of the other side and one without
// is the answer to a request of this side. It uses only addEventListener, send and readyState, which Node's WebSocket on the client and
// the ws package on the control plane both have, and imports only types: the client runs without node_modules.

import type { WatchedCommand } from './command-watch.ts';
import type { Kind, WorkMode } from './contracts.ts';
import type { OwnerApi, Timed } from './owner-channel.ts';
import type { Release } from '../releases/release.ts';
import type { StartSpec, Input, Answer, RuntimeEvent, ProcessInfo } from './agent-runtime.ts';
export type Identity = { process: string } | { agent: string } | { reason: string };
export type Snapshot = { agents: ProcessInfo[]; head: string; unavailable?: Record<string, string> };
export type CommandEnvelope = { op: string; body: unknown; caller?: Identity };
// The version of what the two sides send each other. The control plane refuses a client of another version (see Clients.hello). 2: the
// client passes the requests of bridge-schedule on (schedules), which a client of 1 has no socket for. 3: the control plane does everything
// it does on a machine through its client (see machine.ts), whose methods a client of 2 lacks. 4: placeSkills takes the skills of the
// platform one by one, keeps each in the store on its own and takes away those no longer loaded by default, where a client of 3 takes
// one bundle with one digest; the client passes the reads of bridge-skill on (skills) and puts a skill read into its store (stockSkill). 5: the
// client prepares the workspace of a topic, launches agents and inspects directories for projects (see ClientApi), and nameBranch is
// askCheapModel. 6: the control plane asks the model itself, so askCheapModel is gone, and describeRepos returns the READMEs instead of a description.
// 7: the control plane keeps the store of skills of every machine in line with the platform (compareSkills, stockSkill, pruneSkills), which a
// client of 6 cannot answer. 8: the client of the machine that reaches the owner's Feishu reads chats and messages and sends messages as the
// owner (the methods that 14 renamed), and every client passes the requests of bridge-message on (messages). 9: every client passes the requests of bridge-task on (tasks).
// 10: a client offers the local HTTP services of its config by name (its hello names them) and performs a request of one for an agent
// (callService), and every client passes the requests of bridge-call on (services). 11: prepareLaunch takes the session of a finished topic
// to resume (resume) and answers whether its arguments resume it (resumed), which a client of 10 would ignore and start a new session.
// 12: the owner's channel sends images and files (the methods that 14 renamed), reads whether a
// message is inside a thread (inThread) and replies into it (thread, threadRoot), which a client of 11 lacks or ignores; the client passes on
// requests of bridge-message of up to 72 MiB, which carry the images and files of a draft.
// 13: every client registers as the relay of its machine's Herdr and carries the requests and notices that Herdr hands it between machines
// through the control plane (forward, listAgents and notice of ControlApi; runRequest and deliverNotice of ClientApi, see runtimes/herdr/relay.ts and
// network.ts); the hello names the machine's Herdr session, and the control plane ends the connection of a machine whose name or session
// changed with closeCodes.changed, so that its client registers again under the new ones (15 drops the session). A client of 12 has none of it.
// 14: the owner channel is a module that a client loads from its config (see owner-channel.ts), so its methods are named for the channel, not
// for the implementation that was the only one (ownerMessage, ownerChat, ownerReply, ownerSend, ownerImage, ownerFile, ownerDocAccess), and a
// client that has one names it in its hello (ownerChannel); the control plane routes by that and not by a name in its environment.
// 15: a client loads a runtime module from its config (see runtime.ts), names it in its hello (runtime) and serves the operations of the
// runtime (agentStart and the others of ClientApi), which replace the herdr method that ran herdr commands for the control plane; the
// relay of the agent network goes through the module, which reaches its own session, so runRequest and deliverNotice no longer take one
// and reject with the codes of the runtime (runtime_unreachable for herdr_unreachable). The machine of a hello has no session either:
// where the agents of a machine run is the runtime's own business.
// 16: prepareLaunch takes the project's standing prompt (prompt), which a client of 15 would ignore and start the agent without it.
// 17: readTranscript reads recent conversation entries from the local transcript file of an agent session; a client of 16 lacks it and is refused.
// 18: every client passes the requests of bridge-knowledge on (knowledge); a client of 17 rejects /knowledge/<op> on its local socket and is refused.
// 19: removeWorkspace keeps the whole workspace of a topic while one of its worktrees has changes that are not committed and rejects with
// code uncommitted_changes, where a client of 18 removes them with it. Topics whose agent sat idle end since (see Lifecycle.exitIdle), so
// the daily sweep reaches far more workspaces, and a control plane that ends them must not meet a client that would lose such work.
// 20: machines update themselves to the release that the control plane runs (see docs/releases.md). The hello names the release that the
// client runs and those that did not come up on its machine (release, failedReleases), and its answer the release that the control plane
// runs (release), to which the client switches when it differs from its own; prepareRelease has a client stage a release before the
// control plane switches to it. A client of 19 has none of it: it is refused, dials again and again, and never updates itself, so the
// first move of a machine to the release layout is done by hand. From 20 on, a client that is refused for another protocol still learns
// the release of the control plane and fetches it outside this protocol, which is why that part must never change, for any client of any
// later version to find its way: GET <url of its config, http(s) for ws(s)>/release with Authorization: Bearer <its machine token>
// answers {id, sha256}, the release that the control plane runs, and GET <same>/release/<id> answers the asset of a release that the
// control plane holds, which the client checks against that SHA-256 (see releaseUrl in follow.ts and answerRelease in updates.ts). The
// asset carries release.json, and the client starts its entries with --check, and a switch is a trial that the launcher reads (see
// launcher.mts): those do not change either.
// 21: prepareLaunch accepts the permission mode dontAsk (Claude only) and commands with fixed words after the program name, such as
// `mkdir -p images`, which the agent configurations of runs through the interface use (apiOnly). A client of 20 rejects both with
// invalid_params, so a start with such a configuration would fail on it; the three machines update together, so none is left behind.
// 22: readImage reads one image file of the machine for the control plane to show it in the reply of an agent (see read-image.ts). A client
// of 21 lacks it and is refused, so that the control plane never meets a machine that answers every image of a reply with unknown_method.
// 23: Process operations including retry for a paused journal, acknowledged machine streams, status and machine-resolved callers replace agent RPCs and launch preparation.
// The first hello during cutover requests a frozen batch or supplies the missing machine’s sealed plan; runtimeStatus returns its committed receipt.
// Protocol 22 clients are refused with 4002 and follow the running release through the unchanged HTTP endpoints.
// Still 23: deliver no longer takes intoRunningTurn, since a client types every input at once, also into a working agent. A client of
// 23 from before reads the missing option as false and answers busy while the agent works, so that input waits for the agent to be free,
// as all inputs but the owner's messages did; the control plane and the machines update together, so this lasts only for the switch.
// Still 23: the hello no longer answers migration and runtimeStatus no longer takes receipt, since the cutover from 22 is done on every
// machine and the control plane refuses a state whose cutover is not (see refuseOlderState). Both were optional and set only for a machine
// that still had to import its processes, so nothing else changes: a control plane of 23 from before sends migration to no machine once
// all imported, and a client of 23 from before sends receipt only in answer to it.
// Still 23: a client no longer reads the markers of herdr; it counts each input with a turn by when it was typed. Its events keep their
// shape, but it no longer holds a reply back with attributionPending and sends reply.attributed only once, for the replies that a client
// of 23 from before left waiting in its runtime.db. A control plane of 23 from before handles both as before; a control plane from now
// on ignores both when a client of 23 from before still sends them during the switch.
// Still 23: neither side knows reply.attributed or attributionPending any more. A client drops the tables that a client from before the
// line above left in its runtime.db without sending reply.attributed for them, and the control plane takes the inputs of a turn.started
// only from its deliveries. Every machine runs a client from after the line above, whose events are the same as those of a client from
// now on, so a control plane of 23 from before reads them as before. A client from before the line above would still connect: its
// reply.attributed would change nothing, and the input that starts one of its turns would count as taken only when the turn ends.
// Still 23: a client sends runtimeStatus with error only when its runtime says that its agents are out of reach or cannot be opened, no
// longer when a listing of the agents fails, and the herdr runtime no longer takes herdr's own failures, such as journal reads that time
// out, for an outage (see docs/machines.md). The message is the same: a client of 23 from before sends such errors more often, which a
// control plane from now on handles as before.
// Still 23: a client says on every connection that its runtime is out of reach for as long as it is, not only on the connection on which
// the runtime said so. The message is the same, so a control plane of 23 from before handles it as before.
// Still 23: attach of an agent whose records the machine cannot read fails with start_failed and the message session_unreadable, and the
// journal event of a pause that a new stream does not end has the recovery unreadable. A control plane of 23 from before takes the first
// for any other failed takeover, and the second, which has the reason of the pause before it, changes nothing for it. A client of 23 from
// before takes such an agent over and sends neither, so the topic hears nothing of it, as before.
// Still 23: the exited event of an agent that norn took over and that a restart of herdr ended has the reason restarted and names in
// restored what attach takes to go on with the agent that herdr restored. attach keeps its shape. A client of 23 from before sends neither,
// so the session ends when herdr restarts, as before. A control plane of 23 from before ignores both and ends the session too, and never
// attaches what restored names. So either side may be updated first.
// Still 23: only clients that advertise runtimeUpdate in hello receive the optional runtimeUpdate request.
// Older clients omit it and continue to follow norn. Older control planes ignore the flag.
// Still 23: runtimeUpdateEnabled in hello reports local opt-in separately from support for status queries.
// Older clients do not opt in. Older control planes ignore it and still ask the client to probe.
// 24: clients forward norn goal as goals. A client of 23 rejects /goals/<op> on its socket, so it is refused
// with 4002 and follows the running release via HTTP.
// Still 24: turn.ended can include the upstream error when there is no final reply. Older clients omit it
// and older control planes ignore it. Both settle the same inputs as before.
// Still 24: lead and unlead use the existing goals envelope. Older clients forward
// any operation name. Their CLI lacks these commands and omits the new place details.
// Still 24: session names use the same envelope, with a label operation and an optional label on join. Older CLIs
// lack both and omit the names that places now carry.
// Still 24: ownerChat and ownerMessage can include openChatId and topicGroup of the chat, and root and own of a message. They can carry
// officialIds, which asks for those that the channel has to look up. An owner channel or a client from before ignores it and omits them.
// Drafts to that chat or thread then go out through the channel as before, and the card of a reply to the owner's own message says that it
// mentions them. An older control plane never asks, and ignores what it gets.
// Still 24: the sender of an ownerMessage can say whether it is a bot (bot). An owner channel or a client from before omits it: a reply to a
// message of a bot is then taken for one to a person, whom Feishu does not name, and goes out through the channel after a click that does
// not send it. An older control plane ignores it.
// Still 24: a client whose owner channel has docAccessAt says so in its hello, and is asked for it as ownerDocAccessAt. A client from before, or
// one with an older channel, does not say so: a draft that opens docs then goes out through the channel as before, and its card says why.
// An older control plane ignores the flag and never asks.
// Still 24: clients forward norn setting as settings. A client from before rejects /settings/<op> on its socket, but the norn command of
// its machine comes from the same release and lacks norn setting too. It connects as before and follows the running release from the hello,
// which brings both. An older control plane answers the command with unknown_method.
// Still 24: done takes the convention by which an agent decides for the owner, in the same goals envelope. Older CLIs lack --convention and
// do not say so of a todo that was decided like that.
// Still 24: a client asks what commands the control plane watches (commandWatch) and, before an agent runs one that matches, whether the
// agent has something to read first (checkCommand), and then for what that is (stopCommand). A client from before sends none of them and
// gives its agents no hook, so their commands run as before. An older control plane answers commandWatch with unknown_method, which the client
// takes for watching nothing, so it never sends the others.
// 25: the plugins envelope carries arbitrary command names and argv. A client of 24 cannot forward it
// and is refused with 4002. It can still follow the running release over HTTP. Additional package commands
// and settings do not change this protocol.
export const protocol = 25;

// Close codes with which the control plane refuses or ends a client connection; a short reason goes with each, and the client logs both.
export const closeCodes = { token: 4001, version: 4002, host: 4003, replaced: 4004, hello: 4005, changed: 4006 };
// What one side may ask of the other: the params of each method and what it resolves to. A side's methods (see link) are async functions
// of the params.
export type Api = { [method: string]: { params: object; result: unknown } };
export type Methods<A extends Api> = {
  [K in keyof A]: (params: A[K]['params']) => A[K]['result'] | Promise<A[K]['result']>;
};
// One entry read from an agent's local transcript file (see transcript.ts): either input received by the agent (owner) or its final reply (agent).
// truncated tells which end was cut when the text exceeded the character limit: 'start' (kept the end), 'end' (kept the start), or false.
export type TranscriptEntry = {
  from: 'owner' | 'agent';
  at?: string;
  text: string;
  truncated: false | 'start' | 'end';
};
// Result of readTranscript on a machine: found is false when the session's transcript file cannot be found on this machine.
export type TranscriptResult = {
  found: boolean;
  entries: TranscriptEntry[];
  incomplete: boolean;
};
// What a command on a machine resolves to whatever its exit status; code is null when a signal ended it.
export type Ran = { code: number | null; stdout: string; stderr: string };
// A skill as it goes to a machine: its name, the digest of its files and the files, {relative path: base64}.
export type SkillFiles = { name: string; digest: string; files: Record<string, string> };
// A skill as the control plane lists it to a machine to compare: its name and the digest of its files.
export type SkillDigest = { name: string; digest: string };
// A project as the client needs it to prepare or remove the workspace of a topic: its id, the URLs of its repositories (none for a project
// without any), how its topics share their directory, and the directory that the project adopted on this machine, if it did.
export type WorkspaceProject = { id: string; repos: string[]; workMode: WorkMode; adoptedDir?: string };
// A request of an agent to a service of a machine (see services.ts): service, the name of the service; method; path, relative to the root of the
// service, with no query or fragment; query, its pairs; body, the JSON text of a POST, PUT or PATCH (the client sends {} when there is none); and
// headers, the request headers that the service lets an agent pass, by lower-case name. It carries no credential: the client of the machine that
// offers the service builds the request itself.
export type ServiceRequest = {
  service: string;
  method: string;
  path: string;
  query?: [string, string][];
  body?: string;
  headers?: Record<string, string>;
};
// What the service answered: status, contentType, and the body, as text when it is text (encoding text) and else base64 of its bytes.
export type ServiceAnswer = { status: number; contentType: string; encoding: 'text' | 'base64'; body: string };
// What norn call asks of the control plane, by operation: call makes a request of a service of a machine, list names the services there are.
export type ServiceOps = {
  call: { request: ServiceRequest; answer: ServiceAnswer };
  list: { request: {}; answer: { services: string[] } };
};
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
// A notice of a call that an agent of one machine made to an agent of another (see Network.notice and Relay), with the fields that Herdr
// names in its notice message and takes in agent.deliver_call_notice: pane_id and agent are the calling agent's pane and agent kind on its
// machine, call_id is the call's id on the Herdr of the target, and text is the one line that the calling agent gets.
export type CallNotice = { pane_id: string; agent: string; call_id: number; text: string };
// v with only the fields of a CallNotice, or null when it is not one.
export function callNoticeOf(v: unknown): CallNotice | null {
  if (!isObject(v)) return null;
  const { pane_id, agent, call_id, text } = v;
  if (typeof pane_id !== 'string' || !pane_id) return null;
  if (typeof agent !== 'string' || typeof text !== 'string') return null;
  if (typeof call_id !== 'number' || !Number.isSafeInteger(call_id)) return null;
  return { pane_id, agent, call_id, text };
}
const minute = 60000;
const day = 24 * 60 * minute;
// How long a request that the Herdr of one machine handed its relay may take on the Herdr of another (see Network.forward and Relay):
// - the timeout that the request names, plus a minute, when it names one (timeout_ms of agent.start_in_new_workspace, wait.timeout_ms of
//   agent.prompt), so that Herdr's own timeout answers first;
// - a day when it waits without one: agent.prompt with wait and no timeout_ms waits as long as the agent works, as it does on its own
//   machine;
// - five minutes for any other request, which a working Herdr answers at once.
// It is never more than a day. A forward ends sooner, refused as offline, once a connection that carries it drops: the link of either
// client to the control plane, or the connection of the target's client to its Herdr.
export function forwardLimitMs(request: unknown) {
  const params = isObject(request) && isObject(request.params) ? request.params : {};
  const wait = isObject(params.wait) ? params.wait : null;
  const named = params.timeout_ms ?? wait?.timeout_ms;
  if (typeof named === 'number' && named >= 0) return Math.min(named + minute, day);
  if (wait) return day;
  return 5 * minute;
}
// What the control plane asks of the client of a machine (see machine.ts). A request carries timeoutMs, the most that a command it runs
// may take (see Clients.call), except the heartbeat's ping.
export type ClientApi = OwnerApi & {
  ping: { params: {}; result: {} };
  start: { params: Timed<{ spec: StartSpec; operationId: string }>; result: { process: string } };
  attach: {
    params: Timed<{ ref: string; operationId: string }>;
    result: { process: string; repliesIncomplete?: true };
  };
  deliver: {
    params: Timed<{ process: string; input: Input }>;
    result: import('./agent-runtime.ts').DeliverResult;
  };
  answer: { params: Timed<{ process: string; request: string; answer: Answer }>; result: {} };
  retry: { params: Timed<{ process: string }>; result: {} };
  interrupt: { params: Timed<{ process: string }>; result: {} };
  close: { params: Timed<{ process: string }>; result: {} };
  detach: { params: Timed<{ process: string }>; result: {} };
  processes: { params: Timed<{}>; result: Snapshot };
  latestReply: { params: Timed<{ ref: string }>; result: { text: string; truncated: boolean } | null };
  runtimeEvents: {
    params: Timed<{ after?: string; reader: string }>;
    result: { previous: string; events: RuntimeEvent[] };
  };
  cancelOperation: { params: Timed<{ operation: string }>; result: {} };
  cancelEvents: { params: Timed<{ reader: string }>; result: {} };
  storeFile: { params: Timed<{ root: string; dir: string; name: string; body: string }>; result: string };
  removeDirectory: { params: Timed<{ path: string }>; result: {} };
  inspectDirectory: { params: Timed<{ path: string }>; result: { origin: string | null } };
  // inspectDirectory: the origin URL of the repository whose root path is, null when path is no root or the repository has no origin.
  // The following four are the machine side of projects, where the paths on the machine are the client's business and the control plane never
  // builds one. They take long (a clone, a fetch, a model), so callers give them a timeoutMs of minutes.
  // prepareWorkspace: the directory in which the agent of topic topicId starts, once it exists. A project with an adoptedDir works in that
  // directory as it is, whatever its repos and work mode. Otherwise, shared: the project's fixed directory, with each repo checked out in it,
  // cloned when missing; isolated: a directory of this topic, with a worktree of each repo in it on branch (the branch is given for a project with
  // repos), made from origin: it fetches, checks out the existing branch or else creates it from the default branch of origin. A project without
  // repos gets an empty directory, fixed when shared and of this topic when isolated. It can be called again for a topic that has its
  // workspace, as the way to restore one whose worktrees were removed: what exists stays, what is missing is recreated from the branch.
  // dir is the worktree or checkout itself for a project of one repo (not adopted), else the directory that holds them; a shared project
  // fetches its checkouts and fast-forwards each clean checkout whose HEAD tracks origin's default branch, reporting any checkout it left
  // untouched in warnings, and an adoptedDir is dir itself, in which existing checkouts are fetched only and missing repos are cloned.
  // removeWorkspace: removes what prepareWorkspace made for the topic (its directory and the worktrees in it), never the fixed directory of a
  // shared project or an adoptedDir. It deletes branch in each repo when the branch has no commit of its own (nothing beyond the default
  // branch) and keeps it otherwise; branchKept tells whether it kept the branch in any repo. Called again for a workspace that is gone, it
  // succeeds. While a worktree has changes that are not committed (files that Git does not track among them, what it ignores not), it
  // removes nothing and rejects with code uncommitted_changes, naming those repos.
  // describeRepos: the README of each repository, cloned when missing, up to 4000 characters, for the control plane to describe the project
  // from; a repository that cannot be cloned or has no README is left out, and it fails only when none is left.
  prepareWorkspace: {
    params: Timed<{ project: WorkspaceProject; topicId: string; branch?: string }>;
    result: { dir: string; warnings?: string[] };
  };
  removeWorkspace: {
    params: Timed<{ project: WorkspaceProject; topicId: string; branch?: string }>;
    result: { branchKept: boolean };
  };
  describeRepos: { params: Timed<{ repos: string[] }>; result: { readmes: { name: string; text: string }[] } };
  // readTranscript reads recent conversation entries from the local transcript file of sessionId for kind (see transcript.ts).
  readTranscript: {
    params: Timed<{ kind: Kind; sessionId: string; cwd?: string; limit?: number }>;
    result: TranscriptResult;
  };
  // readImage reads the file at path, an absolute path of this machine, which an agent named in its reply as a Markdown image, and resolves to
  // its content as base64. It rejects with code refused, whose message says why, for a path that is no regular file (a missing one, a symbolic
  // link, a directory, a device), a file that is not a PNG, JPEG, GIF or WebP image by its first bytes, a file over 50 MB and a GIF or WebP
  // over 10 MB; nothing of such a file crosses the link. A PNG or JPEG over 10 MB is compressed by the client into a JPEG of at most 10 MB,
  // so the content is always at most 10 MB; the params and the result did not change for it, and so the protocol did not either.
  readImage: { params: Timed<{ path: string }>; result: { body: string } };
  placeSkills: {
    params: Timed<{ store: string; skills: SkillFiles[]; dir: string; as: 'link' | 'copy'; cwd: string }>;
    result: string[];
  };
  stockSkill: { params: Timed<{ store: string; skill: SkillFiles }>; result: string };
  // compareSkills: the names of those of skills that the store lacks or holds with another digest, from which the control plane sends those
  // with stockSkill, one at a time. pruneSkills: takes away the skills of the store that Bridge put there (those with its marker) and that
  // are not in names; it resolves to the names it took away. Together they keep the store in line with the platform (see Skills.sync).
  compareSkills: { params: Timed<{ store: string; skills: SkillDigest[] }>; result: { stale: string[] } };
  pruneSkills: { params: Timed<{ store: string; names: string[] }>; result: { removed: string[] } };
  // The owner channel, on the machine whose client loaded one (see owner-channel.ts, where the methods and what they do are). On a machine whose
  // client has none, they reject with code channel_unconfigured, which is not a machine that is offline.
  // callService makes one request of the service request.service of the client's config with that service's token, and resolves to its answer,
  // also when the status is an error. It rejects with code service_unknown for a name that the config lacks; method_not_allowed and
  // header_not_allowed for a method or header that the service's config does not allow; invalid_params for a request that is not as
  // ServiceRequest, or whose path leaves the root of the service; service_unreachable when the service did not answer within timeoutMs;
  // response_too_large for an answer over 20 MB. Their messages are for the agent and carry no token.
  callService: { params: Timed<ServiceRequest>; result: ServiceAnswer };
  // The agent network (see AgentNetwork in runtime.ts and network.ts), which the client's runtime reaches on a connection of its own for each
  // request. runRequest sends request, a JSON API request that the runtime of
  // another machine handed its relay, and resolves to the one response that the runtime writes back, success or error, as it wrote it.
  // deliverNotice hands notice to the runtime and resolves to its response, which ends the notice whether it is a success or an error. Both
  // reject with code runtime_unreachable when the runtime does not listen or closes the connection without an answer,
  // runtime_invalid_response for an answer that is not a JSON object, and timed_out after timeoutMs; the notice is then still to be delivered.
  // A runtime without a network rejects with runtime_refused.
  runRequest: { params: Timed<{ request: object }>; result: { response: object } };
  deliverNotice: { params: Timed<{ notice: CallNotice }>; result: { response: object } };
  // networkAgents: the agents of the runtime as the network lists them to other machines (see AgentNetwork.agents), with the same codes.
  networkAgents: { params: Timed<{}>; result: { agents: object[] } };
  // Only clients that advertise this method can be asked to probe, start or report a runtime update.
  runtimeUpdate: { params: Timed<{ runtime: string; request: RuntimeRequest }>; result: RuntimeResult };
  // prepareRelease: stages release on this machine from the control plane and checks that it loads (see ClientRelease.prepare in
  // follow.ts), without switching to it: the client switches once the control plane runs it. A release that did not come up here before is
  // tried again, since the owner asked for the update. It rejects with code not_installed on a machine that does not run an installed
  // release, and with why when the release cannot be fetched, does not match its digest or does not load here.
  prepareRelease: { params: Timed<{ release: Release }>; result: {} };
};
// What the client of a machine asks of the control plane (see Clients): the hello with which its connection gets in, and the requests of
// norn schedule, norn skill, norn message, norn task and norn call, which the client passes on without looking into them (see serve in client.ts).
// The hello names the services of the client's config (services; the names only), the owner channel that it loaded (ownerChannel, the
// channel's name, left out when it has none, and docAccessAt, true when the channel has that operation), the runtime that it loaded
// (runtime, the runtime's name), the release that it runs (release, null when it does not run an installed release) and the releases that
// did not come up on its machine (failedReleases), and its answer the machine and the release that the control plane runs (null when it does
// not run an installed release).
// forward, listAgents and notice are what the Herdr of the client's machine hands its relay (see Network): forward runs request on the
// Herdr of machine and resolves to its response; listAgents resolves to the agents of every machine in the network, each with its machine;
// notice delivers notice to the calling agent on machine, or keeps it to deliver later. They reject with code unknown_machine for a machine
// that Bridge does not know, and offline when the machine is not in the network now or its Herdr did not answer, why in the message.
export type ControlApi = {
  hello: {
    params: {
      protocol: number;
      host: string;
      services: string[];
      ownerChannel?: string;
      docAccessAt?: boolean;
      runtime: string;
      runtimeUpdate?: boolean;
      runtimeUpdateEnabled?: boolean;
      release: string | null;
      failedReleases: string[];
    };
    result: {
      generation: string;
      create: boolean;
      machine: { id: string; name: string };
      heartbeatMs: number;
      release: Release | null;
    };
  };
  runtimeStatus: {
    params: { generation: string } & ({ error: string; unavailableMs?: number } | Snapshot);
    result: {};
  };
  forward: { params: { machine: string; request: object }; result: { response: object } };
  listAgents: { params: {}; result: { agents: object[] } };
  notice: { params: { machine: string; notice: CallNotice }; result: {} };
  schedules: { params: CommandEnvelope; result: unknown };
  skills: { params: CommandEnvelope; result: unknown };
  messages: { params: CommandEnvelope; result: unknown };
  tasks: { params: CommandEnvelope; result: unknown };
  services: { params: CommandEnvelope; result: unknown };
  plugins: { params: CommandEnvelope; result: unknown };
  goals: { params: CommandEnvelope; result: unknown };
  settings: { params: CommandEnvelope; result: unknown };
  knowledge: { params: CommandEnvelope; result: unknown };
  // The commands that the control plane watches (see command-watch.ts), or null while it watches none.
  commandWatch: { params: {}; result: { watched: WatchedCommand[] | null } };
  // An agent of the machine is about to run a command that matches the watched ones with the IDs entries, in the conversation context: stops
  // says whether it has something to read instead of running it. Nothing is recorded, since the client may have let the command run before
  // the answer comes.
  checkCommand: { params: MatchedCommand; result: { stops: boolean } };
  // The client stops the command that checkCommand answered with stops to the same params: reason is what the agent reads instead of running
  // it, and counts as read from then on. It is null when there is nothing left to read, as after another command that the agent ran at the
  // same time, and then the command runs.
  stopCommand: { params: MatchedCommand; result: { reason: string | null } };
};
// What the control plane gets of a command of an agent that matches (see command-watch.ts), and never the command itself.
type MatchedCommand = { caller: Identity; entries: string[]; context: string };
// The other side of a link (see link).
export type Peer<Theirs extends Api> = {
  call<K extends keyof Theirs & string>(
    method: K,
    params: Theirs[K]['params'],
    options?: { timeoutMs?: number },
  ): Promise<Theirs[K]['result']>;
};
// What link needs of a WebSocket.
type Socket = {
  addEventListener(type: 'message', listener: (e: { data: unknown }) => void): void;
  addEventListener(type: 'close', listener: () => void): void;
  send(data: string): void;
  readyState: number;
};
const open = 1;
const disconnected = () => Object.assign(Error('连接已断开'), { code: 'disconnected' });
// Links socket, whose requests go to methods: an object of async functions of the params that resolve to the result. A request for any
// other method is refused with the code unknown_method. call sends a request and resolves to its result; it rejects with the other side's
// error and its code, after timeoutMs (the error has timedOut), and with the code disconnected when the connection closes before the answer
// or was not open.
// Mine are the methods of this side, Theirs those of the other.
export function link<Mine extends Api, Theirs extends Api>(
  socket: Socket,
  methods: Partial<Methods<Mine>>,
): Peer<Theirs> {
  // A result is the other side's JSON, received as it is.
  const pending = new Map<
    number,
    { resolve: (result: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }
  >();
  let next = 0;
  const send = (frame: object) => {
    try {
      socket.send(JSON.stringify(frame));
    } catch {}
  };
  socket.addEventListener('message', async (e) => {
    let f;
    try {
      f = JSON.parse(String(e.data));
    } catch {
      return;
    }
    if (typeof f?.method !== 'string') {
      const p = pending.get(f?.id);
      if (p) {
        pending.delete(f.id);
        clearTimeout(p.timer);
        if (f.error) p.reject(Object.assign(Error(f.error.message), { code: f.error.code }));
        else p.resolve(f.result);
      }
      return;
    }
    try {
      if (!Object.hasOwn(methods, f.method))
        throw Object.assign(Error('不支持的操作：' + f.method), { code: 'unknown_method' });
      send({ id: f.id, result: await methods[f.method]!(f.params ?? {}) });
    } catch (err) {
      send({ id: f.id, error: { message: String(err?.message ?? err), ...(err?.code && { code: err.code }) } });
    }
  });
  socket.addEventListener('close', () => {
    for (const p of pending.values()) {
      clearTimeout(p.timer);
      p.reject(disconnected());
    }
    pending.clear();
  });
  return {
    call(method, params, { timeoutMs = 12000 } = {}) {
      if (socket.readyState !== open) return Promise.reject(disconnected());
      return new Promise((resolve, reject) => {
        const id = ++next,
          timer = setTimeout(() => {
            pending.delete(id);
            reject(Object.assign(Error('请求超时：' + method), { timedOut: true }));
          }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        send({ id, method, params });
      });
    },
  };
}
