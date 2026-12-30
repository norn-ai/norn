import { repliesPrivately } from '../tasks/upstream.ts';
import { skillFiles, attachmentRoot } from '../capabilities/machine-files.ts';
import strictAssert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import net from 'node:net';
import http from 'node:http';
import { operations } from '../machines/operations.ts';
import { Store } from '../server/storage.ts';
import { Skills } from '../skill-platform/skills.ts';
import { Platforms } from '../feishu/platform.ts';
import { ReceivedMessages } from '../feishu/received-messages.ts';
import { askRetryHint, Topics, allEventTypes, topicConsumer, topicLabels } from '../topics/topics.ts';
import { TopicViews } from '../topics/topic-views.ts';
import { FeishuLinks } from '../topics/feishu-links.ts';
import { MachineAgents } from '../capabilities/machine-agents.ts';
import { Commands } from '../capabilities/commands.ts';
import { threadSink, threadSinkName } from '../topics/thread-sink.ts';
import { Tasks } from '../tasks/task-core.ts';
import { sinkName as ownerSinkName } from '../messages/messages.ts';
import { Judgments } from '../messages/draft-judgments.ts';
import { OfficialIds } from '../messages/official-ids.ts';
import { OfficialLookup } from '../messages/official-lookup.ts';
import { Routes } from '../messages/routes.ts';
import { OwnerMessages } from '../feishu/owner-messages.ts';
import { AgentTasks } from '../tasks/agent-tasks.ts';
import { AgentHistory } from '../tasks/agent-history.ts';
import { OwnerWaits } from '../tasks/owner-waits.ts';
import { SessionGraph } from '../tasks/session-graph.ts';
import { Waiting } from '../tasks/waiting.ts';
import { Schedules } from '../schedules/schedules.ts';
import { Workspaces } from '../capabilities/workspaces.ts';
import { workspacesOfState } from '../server/migration.ts';
import { ApiRunRecords } from '../topics/api-run-records.ts';
import { AgentSpecs } from '../capabilities/agent-spec.ts';
import type { KnowledgeStore } from '../knowledge/knowledge.ts';
import { FakeAgentRuntime } from './fake-agent-runtime.ts';
import { Sessions } from '../sessions/sessions.ts';
import type { SessionCaller } from '../sessions/session-types.ts';
import { Asks, consumerOf as askConsumer } from '../asks/asks.ts';
import { AgentSchedules } from '../schedules/agent-schedules.ts';
import { main as runCommand } from '../schedules/schedule-command.ts';
import { Registrations } from '../feishu/registration.ts';
import type { AddressInfo } from 'node:net';
import { Clients } from '../machines/clients.ts';
import { fakeRuntimeConfig, fakeRuntimes } from './fake-runtime.ts';
import { machineRuntime } from '../machines/machine-runtime.ts';
import type { FakeHost, FakeRuntimes } from './fake-runtime.ts';
import type { RuntimeMethods } from '../machines/runtime-client.ts';
import type { AgentRequest, AgentState, ListedAgent } from '../runtimes/herdr/terminal.ts';
import { fakeHerdrProgram } from '../runtimes/herdr/fake-herdr-program.ts';
import type { App, Binding } from '../feishu/contracts.ts';
import type { Machine } from '../machines/contracts.ts';
import type { Topic } from '../topics/contracts.ts';
import type { AgentConfig, Project } from '../capabilities/contracts.ts';
import type { Call } from '../machines/operations.ts';
import type { MachineFiles } from '../capabilities/machine-files.ts';
import type { ThreadMessage } from '../feishu/thread-messages.ts';
import type { ScheduleOps } from '../schedules/agent-schedules.ts';
import type { TaskOps } from '../tasks/agent-tasks.ts';
import type { Click } from '../feishu/request-cards.ts';
import type { NormalizedMessage, LarkChannel } from '@larksuite/channel';
// The assertions of node:assert/strict without narrowing what they check: a test checks the same value again after it changed.
type Narrowing = 'equal' | 'deepEqual' | 'ok';
type Assert = Omit<typeof strictAssert, Narrowing> & {
  [K in Narrowing]: (...args: Parameters<(typeof strictAssert)[K]>) => void;
};
export const assert: Assert = strictAssert;
// The dependencies that a class of Bridge takes, which the fixtures fake.
export type DepsOf<C extends abstract new (...args: never[]) => unknown> = NonNullable<ConstructorParameters<C>[1]>;
// An error as an assertion reads it: with the fields that Bridge puts on errors (see coded).
export type Thrown = Error & { code?: unknown; timedOut?: boolean; usage?: boolean };
// The runtime of an app whose channel has only what a test gives it (see Runtime in platform.ts).
type Runtime = Platforms['runtime'] extends Map<string, infer R> ? R : never;
export const fakeChannel = (channel: object) => channel as LarkChannel,
  runtimeOf = (channel: object) => ({ channel: fakeChannel(channel), stopping: new AbortController() }) as Runtime;
// What Bridge sends a fake of a machine's client, read field by field (see ClientApi in link.ts).
export type Sent = Record<string, any>;
// JSON that a test reads as it arrives, from a response of Bridge or a frame of a link.
export type Json = any;
// What Bridge answers to a request of the console: the status and the JSON.
export type Answer = { status: number; body: Json };
// A fake for a dependency of type F that resolves to what a test chooses, such as nothing where Bridge expects a message id.
export const loose = <F extends (...args: never[]) => unknown>(fake: (...args: Parameters<F>) => unknown) =>
  fake as unknown as F;
// The handlers that a fake channel was given, which a test calls with events it makes up.
export type Handlers = Record<string, (...args: any[]) => any>;
// A fixture without onCardAction has no card clicks.
export function platformFixture(options?: Partial<DepsOf<typeof Platforms>>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-platform-')),
    store = new Store(dir),
    messages: Parameters<DepsOf<typeof Platforms>['onMessage']>[] = [],
    unbound: Parameters<DepsOf<typeof Platforms>['onUnbound']>[] = [];
  return {
    dir,
    store,
    messages,
    unbound,
    platforms: new Platforms(store.feishu, {
      onMessage: (...args) => messages.push(args),
      onUnbound: (...args) => unbound.push(args),
      received: new ReceivedMessages(':memory:'),
      ...options,
    } as DepsOf<typeof Platforms>),
    close() {
      removeDir(dir);
    },
  };
}
// Resolves to what work gives, which has to be there as soon as everything that already has its answer has run, without waiting for Feishu.
export async function atOnce<T>(work: Promise<T>) {
  let done = false;
  const settled = work.finally(() => (done = true));
  settled.catch(() => {});
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(done, 'still waiting');
  return settled;
}
// Starts app a and waits until what follows on its own once it is connected is done too: the names of its bindings and its slash commands.
export async function startSynced(platforms: Platforms, a: App) {
  const synced = new Promise<void>((resolve) => (platforms.onConnected = () => resolve()));
  await platforms.start(a);
  await synced;
}
// The project and the agent configuration of the binding below: a project that adopted ~/work on machine m, and Claude there.
export const routeProject: Project = {
  id: 'p',
  name: 'work',
  description: '',
  repos: [],
  skills: [],
  workMode: 'shared',
  adopted: { machineId: 'm', dir: '~/work' },
};
export const routeConfig: AgentConfig = {
  id: 'c',
  name: 'machine-b · Claude',
  machineId: 'm',
  kind: 'claude',
  permissionMode: 'default',
};
export const route: Binding = {
  id: 'b',
  name: '个人助手',
  enabled: true,
  appId: 'a',
  chatId: 'oc_1',
  chatType: 'group',
  requireMention: false,
  defaultProjectId: 'p',
};
// A person's message as the SDK makes it, with the fields that Bridge reads.
export const inbound = {
  senderType: 'user',
  senderId: 'ou_user',
  chatId: 'oc_1',
  messageId: 'om_1',
  rawContentType: 'text',
  content: 'private prompt',
} as NormalizedMessage;
// An app as far as the tests need one.
// The judgments of drafts that digests read: none, as before the judgment.
export const noJudgments = new Judgments(':memory:');
// The name of the owner channel that the fake channel of these tests has, and the function that says it.
export const channel = () => 'fake-chat';
export const allowed = { id: 'a', appId: 'cli_a', name: 'bot', enabled: true, allowedUsers: ['ou_user'] } as App;
// A second app of the same owner, whose chats a test binds besides those of allowed.
export const otherApp = { ...allowed, id: 'a2', name: 'other-bot' } as App;
// The app of the fixtures with Bridge's id id, as Platforms.app finds one; throws for any other, as that does for an app that is gone.
export function fixtureApp(id: string) {
  const a = [allowed, otherApp].find((x) => x.id === id);
  if (!a) throw Error('应用不存在');
  return a;
}
export const plainText = (content: string) => ({ tag: 'div', text: { tag: 'plain_text', content } });
// What Bridge posts into a thread besides request and adoption cards: cards without a header whose summary, which the chat list and
// notifications show, is the beginning of the text, the whole text unless given. A notice shows plain text, a reply its markdown in the
// full width.
export const untitledOf = (summary: string, elements: object[], config?: object) => ({
  schema: '2.0',
  config: { ...config, summary: { content: summary } },
  body: { elements },
});
export const notice = (text: string, summary = text) => ({ card: untitledOf(summary, [plainText(text)]) });
// The card in which the bot posts into a thread what an agent says with norn task ask --topic.
export const agentMessage = (text: string) => ({
  card: {
    ...cardOf('Agent 的消息', 'wathet', [plainText(text)]),
    config: { update_multi: true, summary: { content: `Agent 的消息：${text}` } },
  },
});
export const replyOf = (text: string, summary = text, ...after: object[]) => ({
  card: untitledOf(summary, [{ tag: 'markdown', content: text }, ...after], { width_mode: 'fill' }),
});
export type RegisterApp = NonNullable<DepsOf<typeof Registrations>['register']>;
// register stands for the SDK's registerApp, and resolves to the fields of its result that Bridge reads.
export function registrationFixture(
  register: (o: Parameters<RegisterApp>[0]) => Promise<unknown>,
  options: Omit<DepsOf<typeof Registrations>, 'register'> = {},
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-registration-')),
    store = new Store(dir);
  const registrations = new Registrations(store.feishu, {
    register: register as RegisterApp,
    qr: async () => 'data:image/png;base64,test',
    ...options,
  });
  return {
    store,
    registrations,
    close() {
      registrations.stop();
      removeDir(dir);
    },
  };
}
// A store in a temporary directory with the machines machine-a (m1) and machine-b (m2), the skill helper and what the tests add.
export function managedStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-manage-')),
    store = new Store(dir);
  store.data.machines = [
    { id: 'm1', name: 'machine-a', enabled: true },
    { id: 'm2', name: 'machine-b', enabled: true },
  ];
  store.data.skills = [{ name: 'helper', description: '', preload: false, digest: 'd' }];
  store.save();
  return {
    dir,
    store,
    close() {
      removeDir(dir);
    },
  };
}
// What the SDK makes of an image message with image key key, and of a sticker.
// A message as the SDK makes it, with the fields that a test gives.
export type Received = Partial<NormalizedMessage> & Pick<NormalizedMessage, 'rawContentType' | 'content'>;
export const imageOf = (key: string): Received => ({
    rawContentType: 'image',
    content: `![image](${key})`,
    resources: [{ type: 'image', fileKey: key }],
  }),
  sticker: Received = {
    rawContentType: 'sticker',
    content: '<sticker key="stk_1"/>',
    resources: [{ type: 'sticker', fileKey: 'stk_1' }],
  };
// Skills on the control plane (skills.ts). The files of a skill as the console and norn skill send them, {relative path: base64}; a
// SKILL.md with a frontmatter of name and description.
export const encoded = (files: Record<string, string>) =>
  Object.fromEntries(Object.entries(files).map(([p, text]) => [p, Buffer.from(text).toString('base64')]));
export const skillText = (name: string, description: string, body = '') =>
  `---\nname: ${name}\ndescription: ${description}\n---\n${body}`;
// The skills of a platform with its state in a directory of its own; call, when given, is how they reach the clients of machines (see Clients.call).
// Without call, a test reaches no machine.
export function skillsFixture(call?: Call) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-skill-store-')),
    store = new Store(dir);
  return {
    dir,
    store,
    skills: new Skills(store.skills, skillFiles(call as Call)),
    close() {
      removeDir(dir);
    },
  };
}
// Two skills of the platform for the placement tests, both loaded by default unless preload is false: alpha, with a file in a subdirectory and
// text that a shell would change, and beta.
export function skillSource(skills: Skills, { preload = true } = {}) {
  skills.put(
    'alpha',
    encoded({ 'SKILL.md': skillText('alpha', 'a', 'secret-marker \' " $(id) `id`\n'), 'ref/notes.md': 'notes\n' }),
  );
  skills.put('beta', encoded({ 'SKILL.md': skillText('beta', 'b') }));
  if (preload) {
    skills.flag('alpha', true);
    skills.flag('beta', true);
  }
}
// What directory dir holds, through a link: {relative path: text} of its files.
export const tree = (dir: string) =>
  Object.fromEntries(
    fs
      .readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => {
        const p = path.join(e.parentPath, e.name);
        return [path.relative(dir, p), fs.readFileSync(p, 'utf8')];
      }),
  );
// The files and the upload of a thread sink in a test that shows no images: nothing reads or uploads any.
export const noImages = {
  directoryOf: async (): Promise<string | undefined> => {
    throw Error('no image in this test');
  },
  readImage: async (): Promise<Buffer> => {
    throw Error('no image in this test');
  },
  uploadImage: async (): Promise<string> => {
    throw Error('no image in this test');
  },
};
export const coded = (code: unknown, message: string) => Object.assign(Error(message), { code });
// Git for the throwaway repositories of the tests: without the user's or the system's configuration and the HERDR_* variables, in English.
const gitEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('HERDR_'))),
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.com',
  LC_ALL: 'C',
};
export const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' }).trim();
// An agent of a runtime's list, as a test sets it up: ref, with the fields given.
export const listed = (ref: string, fields: Partial<ListedAgent> = {}): ListedAgent => ({
  ref,
  status: 'idle',
  claimed: false,
  requestIds: [],
  stateSeq: 1,
  labels: [],
  ...fields,
});
export const cotPath = '/open-apis/im/v1/message_cot';
// The binding's machine m is machine-b; machines are further machines of the store. The topics run on the session layer of the fixture
// (f.sessions), over the machine event source (f.runtimes) of the runtimes of the machines, which it reaches through fake clients, f.rt (see
// fakeRuntimes), whose own fields are the runtime of m; f.commit() commits events at the source.
// f.settle() waits until all that follows is done. f.api records the Feishu OpenAPI requests of the topics, the COT calls: a COT
// is created as c<n> in message om_cot_<n>. With cot false Feishu refuses every request, like for an app without the scope. restart()
// builds the store, the session layer and the topics again over the same records, with the same fakes, as after a Bridge restart. now,
// when given, is the clock of the topics and the session layer.
// f.downloads records every attachment download as [app id, message id, type, file key, limit]; f.resources[file key], when present,
// answers it, an error by throwing it, else the body is 'data:<file key>' of type image/png. f.stored records every file written as
// [machine id, root, dir, name, body as text], which resolves to its path with ~/ as /home/u/; f.removed every directory removed as
// [machine id, dir]. f.placed records every placement of Bridge's skills as [machine id, directory, agent kind, names of the project's
// skills, number of runtime operations before it]; it resolves to f.fake.placing, by default no skills of others, or rejects with it when
// it is an Error; a promise is waited for first, as for a machine that takes a while to place them.
// The operations of the client that prepare a topic (see ClientApi in link.ts) are faked on whichever machine, and fail like its runtime
// when the machine is down (see FakeHost). f.prepared records prepareWorkspace as [machine id, params, timeoutMs], and its dir is the adopted
// directory, else /ws/<project id> for a shared project and /ws/<project id>/<topic id> for an isolated one; f.dropped records
// removeWorkspace the same way, and f.launched launchArgs as [machine id, params], which answers with the model and permission mode
// as flags of the agent, and resumes a session to resume that f.fake.sessions holds, as the client resumes one that it finds on its
// machine (see launchArgs in launch.ts). f.fail.prepare, .remove and .launch, when set, make that operation reject with it; f.fail.kept is what
// removeWorkspace reports as branchKept. f.fake.removing, when set, is waited for before removeWorkspace answers, as for a machine that is
// slow to answer. f.workspaces() are the directories of the workspaces that are on the machines now, as [machine id, dir]: a prepared one
// is there, and a removed one is gone once its removal answers. f.model answers askModel from its prompt, by default a PROJECT=NONE line when the prompt asks
// for a project and BRANCH=feat/add-login, as text or an Error to reject with; f.naming records the prompt of each call.
// f.sendsOf(input) counts the sends of an input to the session layer; the same input sent to one session more than 10 times is refused
// with the code send_limit, so that a loop that sends it without end fails its test instead of hanging it.
export type TopicOptions = {
  binding?: Partial<Binding>;
  config?: Partial<AgentConfig>;
  project?: Partial<Project>;
  machine?: Partial<Machine>;
  machines?: Machine[];
  cot?: boolean;
  now?: () => number;
  // The waits of the session layer before it tries again (see Sessions); real ones without it.
  sleep?: ConstructorParameters<typeof Sessions>[0]['sleep'];
  // The knowledge bases that the starts of agents show, as the server has them (see KnowledgeStore.launchBases); none without it.
  knowledge?: Pick<KnowledgeStore, 'launchBases'>;
};
// A card as a test reads it: the JSON that Bridge built.
export type Card = {
  schema?: string;
  config?: Record<string, any>;
  header?: { title: { tag?: string; content: string }; template: string };
  body: { elements: Record<string, any>[] };
  [field: string]: unknown;
};
// An OpenAPI request of Bridge as a test reads it.
export type ApiRequest = { method: string; url: string; data: Record<string, any>; params?: Record<string, any> };
// A message of a thread or of the chat: sent at time at by ou_<who> (or by the app when who is cli_bot), with content text.
export const threadMessage = (
  messageId: string,
  at: number,
  who: string,
  content: string,
  fields: Partial<ThreadMessage> = {},
) =>
  ({
    messageId,
    createdAt: at,
    senderId: who === 'cli_bot' ? 'cli_a' : 'ou_' + who,
    senderType: who === 'cli_bot' ? 'app' : 'user',
    content,
    resources: [],
    ...fields,
  }) as ThreadMessage;
// The thread of a topic fixture (see f.thread): its messages in any order, the members of the chat, f.thread.fail to refuse the reading
// with, and the readings as [app id, message id, after, limit].
type ThreadFake = {
  messages: ThreadMessage[];
  // The messages of the chat that are not in a thread, with the root of their reply chain in rootId, in any order (see
  // Platforms.replyChain), and the readings of a chain as [app id, chat id, root id, before, limit].
  chat: ThreadMessage[];
  chainCalls: unknown[][];
  members: { openId: string; name: string }[];
  calls: unknown[][];
  // The reads of one message for a title, as [app id, message id].
  titleReads: unknown[][];
  // The ids of the messages that were withdrawn: Feishu has them no more, and refuses a reply under them.
  withdrawn: string[];
  fail?: Error;
};
// The operations of a client that the fixture fakes (see operations in machines/operations.ts).
type ClientOps = ReturnType<typeof operations>;
type Fake = {
  fail: { prepare?: Error; remove?: Error; launch?: Error; kept?: boolean; ownerSend?: Error };
  model: (prompt: string) => string | Error;
  sessions: string[];
  placing?: string[] | Error | Promise<string[]>;
  removing?: Promise<unknown>;
  // The files of the machine of a topic that a reply may show as images, by path (an Error is what reading it fails with), and the failure
  // of the next uploads to Feishu.
  images: Record<string, Buffer | Error>;
  uploadFail?: Error;
  // Whether the agent of a session may read the full text of an input that has one (see Sessions), which a test that builds the links of the
  // tasks sets to what they answer (see AgentRefs.readsFull), as server.ts does; no agent may without it.
  readsFull?: (session: SessionCaller) => boolean;
  readsDiagnostic?: (session: SessionCaller) => boolean;
};
export function topicFixture({
  binding,
  config,
  project,
  machine,
  machines = [],
  cot = true,
  now,
  sleep,
  knowledge,
}: TopicOptions = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-topics-')),
    rt = fakeRuntimes(),
    replies: [string, string, string, { card: Card }][] = [],
    quotes: [string, string, string, { card: Card }][] = [],
    posted: [string, string, { card: Card }][] = [],
    reacted: string[][] = [],
    unreacted: string[][] = [],
    updated: [string, string, Card][] = [],
    api: ApiRequest[] = [],
    m = { id: 'm', name: 'machine-b', enabled: true, ...machine } as Machine;
  const downloads: unknown[][] = [],
    resources: Record<string, { body: Buffer<ArrayBuffer>; type: string } | Error> = {},
    stored: unknown[][] = [],
    removed: unknown[][] = [],
    placed: unknown[][] = [],
    prepared: unknown[][] = [],
    dropped: unknown[][] = [],
    launched: [string, import('../runtimes/herdr/launch.ts').LaunchOptions][] = [],
    naming: { prompt: string }[] = [],
    imageReads: [string, string][] = [],
    uploads: Buffer[] = [],
    thread: ThreadFake = {
      messages: [],
      chat: [],
      chainCalls: [],
      members: [],
      calls: [],
      titleReads: [],
      withdrawn: [],
    };
  const fake: Fake = {
    fail: {},
    model: (prompt) => (prompt.includes('PROJECT=') ? 'PROJECT=NONE\n' : '') + 'BRANCH=feat/add-login\n',
    sessions: [],
    images: {},
  };
  // The workspaces on the machines, as '<machine id> <dir>' (see f.workspaces): the directory of the project for a shared one, and one per
  // topic for an isolated one.
  const onMachines = new Set<string>();
  const workspaceDir = (project: { id: string; workMode: string }, topicId: string) =>
    `/ws/${project.id}${project.workMode === 'isolated' ? '/' + topicId : ''}`;
  let elapsed = 0;
  const clock = () => (now ?? Date.now)() + elapsed;
  const first = new Store(dir);
  first.data.machines = [m, ...machines];
  first.data.projects = [{ ...routeProject, ...project }];
  first.data.agentConfigs = [{ ...routeConfig, ...config }];
  first.data.bindings = [{ ...route, ...binding }];
  first.save();
  const b = first.data.bindings[0];
  let sent = 0,
    cots = 0;
  const sentByUuid = new Map<string, string>();
  const reach = (m: Machine) => {
    const { down } = rt.hosts[m.id] ?? rt;
    if (down) throw down instanceof Error ? down : Error(down);
  };
  // The operations of the clients of the machines that prepare and launch agents and keep their files (see ClientApi in link.ts), which
  // the capability layer and the machine event source call.
  const ops = {
    machine: (id: string) => {
      const x = current.store.data.machines.find((y) => y.id === id);
      if (!x) throw Error('机器连接不存在');
      return x;
    },
    placeSkills: async (m: Machine, cwd: string, kind: string, skills: string[]) => {
      placed.push([m.id, cwd, kind, skills, rt.calls.length]);
      await null;
      const placing = await fake.placing;
      if (placing instanceof Error) throw placing;
      return placing || [];
    },
    prepareWorkspace: (async (m, params, options) => {
      prepared.push([m.id, params, options?.timeoutMs]);
      await null;
      reach(m);
      if (fake.fail.prepare) throw fake.fail.prepare;
      const dir = params.project.adoptedDir ?? workspaceDir(params.project, params.topicId);
      onMachines.add(`${m.id} ${dir}`);
      return { dir };
    }) as ClientOps['prepareWorkspace'],
    removeWorkspace: (async (m, params, options) => {
      dropped.push([m.id, params, options?.timeoutMs]);
      await null;
      reach(m);
      await fake.removing;
      if (fake.fail.remove) throw fake.fail.remove;
      onMachines.delete(`${m.id} ${workspaceDir(params.project, params.topicId)}`);
      return { branchKept: Boolean(fake.fail.kept) };
    }) as ClientOps['removeWorkspace'],
    launchArgs: (async (m, params) => {
      launched.push([m.id, params]);
      await null;
      reach(m);
      if (fake.fail.launch) throw fake.fail.launch;
      const resume = params.resume !== undefined && fake.sessions.includes(params.resume) ? params.resume : undefined,
        resumed = resume !== undefined;
      if (params.kind === 'codex')
        return {
          args: [
            ...(resumed ? ['resume'] : []),
            ...(params.model ? ['-m', params.model] : []),
            '-c',
            `projects={"${params.dir}"={trust_level="trusted"}}`,
            ...(resumed ? [resume] : []),
          ],
          resumed,
        };
      if (params.kind === 'agy')
        return {
          args: [
            '--settings',
            JSON.stringify({ trustedWorkspaces: [params.dir], toolPermission: 'always-proceed' }),
            ...(resumed ? ['--conversation', resume] : []),
          ],
          resumed,
        };
      return {
        args: [
          ...(params.permissionMode ? ['--permission-mode', params.permissionMode] : []),
          ...(params.model ? ['--model', params.model] : []),
          ...(resumed ? ['--resume', resume] : []),
        ],
        resumed,
      };
    }) as (
      m: Machine,
      params: import('../runtimes/herdr/launch.ts').LaunchOptions,
    ) => Promise<{ args: string[]; resumed: boolean }>,
  };
  const files = {
    storeFile: (async (m, cwd, dir, name, body) => {
      const root = attachmentRoot(cwd);
      stored.push([m.id, root, dir, name, String(body)]);
      await null;
      return root.replace(/^~\//, '/home/u/') + '/' + dir + '/' + name;
    }) as MachineFiles['storeFile'],
    removeDirectory: (async (m, dir) => {
      removed.push([m.id, dir]);
      await null;
    }) as MachineFiles['removeDirectory'],
  };
  const runtime = rt;
  rt.launch = (id, params) => ops.launchArgs(ops.machine(id), params);
  // Every reply, in a thread or in the main flow of the chat (quote and send, which f.quotes and f.posted record), resolves to the next
  // message id om_bot_<n>.
  const deps: Omit<DepsOf<typeof Topics>, 'tasks' | 'sessions' | 'agentSpecs' | 'workspaces'> = {
    // What the resident opens a context with: what waits on the owner among the topics of the fixture (see waitingOf).
    waiting: () => waitingOf({ store: current.store, topics: current.topics, rt }).view(),
    files,
    agents: new MachineAgents(runtime, (m) => m.enabled),
    machine: ops.machine,
    // A machine whose runtime is down with the error of a client that is offline, or of herdr out of reach, is not ready (see ready in
    // server.ts).
    online: (m) => {
      const { down } = rt.hosts[m.id] ?? rt;
      return !(down instanceof Error && ['client_offline', 'runtime_unreachable'].includes((down as Thrown).code!));
    },
    app: fixtureApp,
    download: async (a, messageId, r, limit) => {
      downloads.push([a.id, messageId, r.type, r.fileKey, limit]);
      await null;
      const x = resources[r.fileKey];
      if (x instanceof Error) throw x;
      return x || { body: Buffer.from('data:' + r.fileKey), type: 'image/png' };
    },
    // The thread that a test sets up answers like Platforms.threadMessages: newest first, after the time given, at most limit of them.
    threadMessages: async (a, messageId, { after = 0, limit }) => {
      thread.calls.push([a.id, messageId, after, limit]);
      await null;
      if (thread.fail) throw thread.fail;
      const wanted = thread.messages.filter((x) => x.createdAt > after).sort((x, y) => y.createdAt - x.createdAt);
      return { messages: wanted.slice(0, limit), truncated: wanted.length > limit };
    },
    // The chat of the test answers like Platforms.replyChain: the root, and the messages whose rootId is it, newest first, before the time
    // given, at most limit of them.
    replyChain: async (a, chatId, rootId, { before = Infinity, limit }) => {
      thread.chainCalls.push([a.id, chatId, rootId, before === Infinity ? undefined : before, limit]);
      await null;
      if (thread.fail) throw thread.fail;
      const wanted = thread.chat
        .filter((x) => x.rootId === rootId && x.createdAt < before)
        .sort((x, y) => y.createdAt - x.createdAt);
      return {
        root: thread.chat.find((x) => x.messageId === rootId),
        messages: wanted.slice(0, limit),
        truncated: wanted.length > limit,
      };
    },
    // The message of the thread or the chat of the test with that id, as Platforms.message reads it. One that the test says nothing of has
    // no text, and only one that was withdrawn is gone.
    message: async (a, messageId) => {
      thread.titleReads.push([a.id, messageId]);
      await null;
      if (thread.fail) throw thread.fail;
      if (thread.withdrawn.includes(messageId)) return undefined;
      const known = [...thread.messages, ...thread.chat].find((x) => x.messageId === messageId);
      return known ?? threadMessage(messageId, 0, 'user', '');
    },
    members: async () => thread.members,
    topicLink: async (t) => 'https://topics.example/' + t.rootId,
    askModel: async (prompt) => {
      naming.push({ prompt });
      await null;
      const r = fake.model(prompt);
      if (r instanceof Error) throw r;
      return r;
    },
    // Messages that carry one uuid are one message, as Feishu has it.
    reply: async (a, chatId, rootId, content, { uuid } = {}) => {
      if (thread.withdrawn.includes(rootId))
        throw Object.assign(Error('飞书接口错误 230011：The message was withdrawn.'), { code: 230011 });
      const before = uuid && sentByUuid.get(uuid);
      if (before) return before;
      replies.push([a.id, chatId, rootId, content as { card: Card }]);
      const id = 'om_bot_' + ++sent;
      if (uuid) sentByUuid.set(uuid, id);
      return id;
    },
    quote: async (a, chatId, messageId, content) => {
      quotes.push([a.id, chatId, messageId, content as { card: Card }]);
      return 'om_bot_' + ++sent;
    },
    send: async (a, chatId, content, { uuid } = {}) => {
      const before = uuid && sentByUuid.get(uuid);
      if (before) return before;
      posted.push([a.id, chatId, content as { card: Card }]);
      const id = 'om_bot_' + ++sent;
      if (uuid) sentByUuid.set(uuid, id);
      return id;
    },
    react: async (a, messageId, emojiType) => {
      reacted.push([a.id, messageId, emojiType]);
      return 'r_' + messageId;
    },
    unreact: async (a, messageId, reactionId) => {
      unreacted.push([a.id, messageId, reactionId]);
    },
    updateCard: async (a, messageId, card) => {
      updated.push([a.id, messageId, card as Card]);
    },
    request: async (a, o) => {
      api.push(o as ApiRequest);
      await null;
      if (!cot) throw Object.assign(Error('飞书接口错误 99991672：Access denied'), { code: 99991672 });
      return o.method === 'POST' && o.url === cotPath ? { cot_id: 'c' + ++cots, message_id: 'om_cot_' + cots } : {};
    },
    now: clock,
  };
  // The task core of the topics, on the clock of the topics: the thread sink posts where the topic talks through topics.post, which posts
  // into the topic's thread through the fixture's reply; tests may replace either. What goes out as the owner waits for the owner's
  // approval, as the policy of server.ts has it, and then goes nowhere, failing with fake.fail.ownerSend when a test sets it.
  const tasks = new Tasks(':memory:', {
    sinks: {
      [threadSinkName]: threadSink({
        // The records of the latest store, which a restart builds again.
        store: {
          get data() {
            return current.store.topics.data;
          },
          get links() {
            return current.store.links;
          },
        },
        app: deps.app,
        post: (...args) => current.topics.post(...args),
        members: async () => [],
        directoryOf: (t) => current.topics.directoryOf(t),
        // Reads a file of fake.images as the client of the machine would, and uploads as Feishu would: the n-th upload gets the key img_n.
        readImage: async (t, file) => {
          imageReads.push([t.machineId!, file]);
          await null;
          const found = fake.images[file];
          if (found instanceof Error) throw found;
          if (!found) throw Error('文件不存在');
          return found;
        },
        uploadImage: async (_a, body) => {
          await null;
          if (fake.uploadFail) throw fake.uploadFail;
          uploads.push(body);
          return 'img_' + uploads.length;
        },
      }),
      [ownerSinkName]: {
        send: async () => {
          if (fake.fail.ownerSend) throw fake.fail.ownerSend;
          return {};
        },
      },
    },
    policy: {
      deliver: (_task, _output, target) => ('sink' in target && target.sink === ownerSinkName ? 'approve' : 'allow'),
      end: () => 'allow',
    },
    now: clock,
  });
  // The control plane over the records of the fixture's state directory: the store, the machine event source over the fake runtimes, the session
  // layer on it, the capability layer over the fake operations, and the topics. build() makes them again over the same records, as a
  // restart of the control plane does.
  const database = path.join(dir, 'tasks.db');
  // Every input sent to the session layer, as [session, input id], across restarts (see f.sendsOf). An input that was sent to the same
  // session sendLimit times already is refused from then on with the code send_limit, which the session layer never does: a loop that
  // sends one input again and again ends, and its test fails on what the agent got and the thread heard, instead of never ending.
  const sends: [string, string][] = [];
  const sendLimit = 10;
  const limitSends = (sessions: Sessions) => {
    const send = sessions.send.bind(sessions);
    sessions.send = async (id, input, options) => {
      const before = sends.filter(([session, inputId]) => session === id && inputId === input?.id).length;
      sends.push([id, input?.id]);
      if (before >= sendLimit) throw coded('send_limit', `输入 ${input.id} 已经发给会话 ${id} ${sendLimit} 次`);
      return send(id, input, options);
    };
  };
  const build = (store: Store) => {
    const runtimes = rt;
    const sessions = new Sessions({
      runtime: (machine) => runtimes.of(machine),
      database,
      now: clock,
      sleep,
      readsFull: (session) => fake.readsFull?.(session) ?? false,
      readsDiagnostic: (session) => fake.readsDiagnostic?.(session) ?? false,
      retryHint: askRetryHint,
      restartSettings: store.restartSettings,
    });
    limitSends(sessions);
    // A database without the record of the workspaces gets it filled from what the plugins hold, as server.ts fills it: a test that takes
    // the record away before a restart starts on the records of a release before it.
    const apiRunRecords = new ApiRunRecords(database);
    const workspaces = new Workspaces(database, {
      initial: () => workspacesOfState(store.data, apiRunRecords.unfinished()),
    });
    const agentSpecs = new AgentSpecs({
      workspaces,
      prepareWorkspace: ops.prepareWorkspace,
      removeWorkspace: ops.removeWorkspace,
      placeSkills: ops.placeSkills,
      knowledgeForProject: (project) => knowledge?.launchBases(project) ?? [],
      machine: (id) => store.data.machines.find((x) => x.id === id),
      online: (m) => deps.online(m),
      project: (id) => store.data.projects.find((p) => p.id === id),
    });
    // The topics get f.deps itself, so that a test that replaces one of them reaches the topics as the wiring of server.ts does.
    const topics = new Topics(
      store.topics,
      Object.assign(deps, { tasks, sessions, agentSpecs, workspaces }) as DepsOf<typeof Topics>,
    );
    return { store, runtimes, sessions, workspaces, agentSpecs, topics };
  };
  const current = build(first);
  current.sessions.start();
  const send = (msg: Partial<NormalizedMessage>) =>
    current.topics.handle(allowed, b, {
      senderType: 'user',
      senderId: 'ou_user',
      chatId: 'oc_1',
      rawContentType: 'text',
      ...msg,
    } as NormalizedMessage);
  const agentOf = (ref: string) => {
    const host = Object.values(rt.hosts).find((h) => h.agents.some((a) => a.ref === ref)) ?? rt;
    const agent = host.agents.find((a) => a.ref === ref);
    if (!agent) throw Error(`no agent ${ref} in the fake runtimes`);
    return agent;
  };
  const f = {
    dir,
    rt,
    m,
    tasks,
    ops,
    files,
    replies,
    quotes,
    posted,
    reacted,
    unreacted,
    updated,
    api,
    downloads,
    resources,
    thread,
    stored,
    removed,
    placed,
    prepared,
    dropped,
    launched,
    naming,
    imageReads,
    uploads,
    fake,
    deps,
    b,
    send,
    // The agent ref as the fake runtime lists it, which a test changes before commit.
    agentOf,
    workspaces: () => [...onMachines].map((x) => x.split(' ')),
    // How many times input inputId was sent to the session layer, to any session.
    sendsOf: (inputId: string) => sends.filter(([, id]) => id === inputId).length,
    // Waits until the topics, the sessions and the runtime have done all that follows from what happened so far.
    settle: () => current.topics.settled(),
    // Commits the changes at each source and waits for the event consumers.
    async commit() {
      for (const x of current.store.data.machines) await current.runtimes.commit(x);
      await current.topics.settled();
    },
    // The 10-second tick of the control plane: the sessions and the topics.
    async waitForNotice() {
      elapsed += 30000;
      await current.sessions.tick();
      await current.topics.settled();
    },
    async tick() {
      // The client of a machine says that it is back, which reconnects it, once its runtime is no longer down; it says nothing of a
      // machine whose events the control plane could not follow (sync_failed), which the session layer follows again by itself.
      for (const x of current.store.data.machines)
        if (
          !(rt.hosts[x.id] ?? rt).down &&
          current.sessions.paused(x.id) &&
          current.sessions.pause(x.id)?.reason !== 'sync_failed'
        )
          current.sessions.reconnect(x.id, rt.log(x.id).head(), () => {});
      await current.sessions.tick();
      await current.topics.tick();
      await current.topics.settled();
    },
    says(ref: string, text: string) {
      rt.stream(ref).reply(text);
    },
    endTurn(ref: string, text?: string) {
      rt.stream(ref).finish(text);
    },
    // The texts that agent ref got as prompts, in order.
    prompts: (ref: string) =>
      rt.calls.filter((c) => c[0] === 'prompt' && c[1].agent === ref).map((c) => String(c[1].text)),
    // Stops the topics and the session layer and builds them again over the same records, as a restart of the control plane does, running
    // between before they start; from then on the fixture names the new ones. Resolves once the topics went on from their records.
    async restart(between?: () => void) {
      current.topics.stop();
      await current.sessions.stop();
      current.workspaces.close();
      between?.();
      Object.assign(current, build(new Store(dir)));
      current.sessions.start();
      await current.topics.start();
      await current.topics.settled();
      return { store: current.store, topics: current.topics };
    },
    close() {
      // Work that a test leaves running has no state file to write any more.
      current.store.save = () => {};
      current.topics.stop();
      void current.sessions.stop();
      current.workspaces.close();
      void tasks.close();
      removeDir(dir);
    },
  };
  // The getters keep naming the latest that were built; a spread would copy what they are now.
  return Object.defineProperties(f, {
    store: { get: () => current.store, enumerable: true },
    topics: { get: () => current.topics, enumerable: true },
    sessions: { get: () => current.sessions, enumerable: true },
    runtimes: { get: () => current.runtimes, enumerable: true },
    agentSpecs: { get: () => current.agentSpecs, enumerable: true },
    workspaceRecord: { get: () => current.workspaces, enumerable: true },
    config: { get: () => current.store.data.agentConfigs[0], enumerable: true },
    project: { get: () => current.store.data.projects[0], enumerable: true },
  }) as typeof f & {
    store: Store;
    topics: Topics;
    sessions: Sessions;
    runtimes: FakeRuntimes;
    agentSpecs: AgentSpecs;
    workspaceRecord: Workspaces;
    config: AgentConfig;
    project: Project;
  };
}
export type TopicFixture = ReturnType<typeof topicFixture>;
// The COT calls of fixture f in order: ['create', message the COT answers], ['update', cot id, ...[event type, event]] and ['complete', cot
// id, reason].
export const cotLog = (f: { api: ApiRequest[] }) =>
  f.api.map((o) =>
    o.method === 'PUT'
      ? [
          'update',
          o.data.cot_id,
          ...o.data.events.map((e: { event_type: string; content: string }) => [e.event_type, JSON.parse(e.content)]),
        ]
      : o.url.startsWith(cotPath + '/complete/')
        ? ['complete', o.url.slice(cotPath.length + '/complete/'.length), o.params!.reason]
        : ['create', o.data.origin_message_id],
  );
export const later = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
// The params of a start of an agent of topic t of the fixture's binding with its default configuration, in directory cwd, as the fake
// runtime records them without the name, which the machine event source gives each process (see starts).
export const startOf = (t: Topic, cwd = '~/work', command = ['--permission-mode', 'default']) => ({
  kind: 'claude',
  cwd,
  group: '飞书 · 个人助手',
  title: t.title,
  command,
});
// The params of the starts that fixture f asked of its runtimes, without the names of the processes.
export const starts = (f: { rt: FakeRuntimes }) =>
  f.rt.calls
    .filter((c) => c[0] === 'start')
    .map(([, params]) => {
      const { name, ...rest } = params;
      return rest;
    });
// The command lines of the starts that fixture f asked of its runtimes.
export const startCommands = (f: { rt: FakeRuntimes }) =>
  f.rt.calls.filter((c) => c[0] === 'start').map((c) => c[1].command);
// Projects for the tests of the start path: webapp has a repository and works in a worktree of its own per topic; notes has none and shares
// a fixed directory; portal is a second repository project..
export const webapp: Project = {
  id: 'g',
  name: 'webapp',
  description: '示例应用',
  repos: ['git@github.com:example/webapp.git'],
  skills: ['helper', 'gone'],
  workMode: 'isolated',
};
export const notes: Project = {
  id: 'n1',
  name: 'notes',
  description: '随手记',
  repos: [],
  skills: [],
  workMode: 'shared',
};
export const withProjects = (f: { store: Store }, ...projects: Project[]) => {
  f.store.data.projects.push(...projects);
  f.store.data.skills = [{ name: 'helper', description: 'x', preload: false, digest: 'd' }];
  f.store.save();
};
export const direct: Partial<Binding> = { chatType: 'p2p', defaultProjectId: undefined };
// A topic fixture with agent configurations on four machines besides the binding's own (c on machine-b, the default): c2, Codex on machine-c,
// and c5, Claude on machine-c too, whose machines are enabled and online; c3 on machine-d, which is disconnected, and c4 on machine-e, whose
// client is offline. The binding's project has no repositories, so only the configuration is open. f.offline(id) takes the client of a
// machine offline.
export function configsFixture(options: TopicOptions = {}) {
  const f = topicFixture({
    ...options,
    machines: [
      { id: 'n', name: 'machine-c', enabled: true },
      { id: 'o', name: 'machine-d', enabled: false },
      { id: 'q', name: 'machine-e', enabled: true },
    ],
  });
  f.store.data.agentConfigs.push(
    { id: 'c2', name: 'machine-c · Codex', machineId: 'n', kind: 'codex', description: '写代码和改需求' },
    { id: 'c3', name: 'machine-d · Codex', machineId: 'o', kind: 'codex' },
    { id: 'c4', name: 'machine-e · Codex', machineId: 'q', kind: 'codex' },
    { id: 'c5', name: 'machine-c · Claude', machineId: 'n', kind: 'claude', permissionMode: 'auto' },
  );
  f.store.data.defaultAgentConfigId = 'c';
  f.store.save();
  const offline = (id: string) => {
    f.rt.hosts[id] = {
      agents: [],
      replies: {},
      toolCalls: {},
      requests: {},
      down: coded('client_offline', `机器 ${id} 离线：它的 Bridge 客户端没有连上`),
    };
  };
  offline('q');
  return Object.assign(f, { offline });
}
// An open topic whose agent a1 works on its first message om_1, which mentions the bot, as a binding that requires it needs, with the COT
// c1 of that turn open unless the fixture options refuse it. What went to the runtime and to Feishu until then is cleared.
export async function readyTopic(options?: TopicOptions) {
  const f = topicFixture(options);
  await f.send({ messageId: 'om_1', content: 'one', mentionedBot: true });
  await f.settle();
  f.rt.calls.length = 0;
  f.replies.length = 0;
  f.api.length = 0;
  return Object.assign(f, { t: f.store.data.topics[0], agent: f.agentOf('a1') });
}
// The task of the topic of fixture f as the core has it.
export const taskView = (f: { tasks: Tasks; store: Store }) =>
  f.tasks.get(f.store.links.idFor(f.store.data.topics[0].id)!);
// The ids of the tasks that are read whole from now on, with every input, output and delivery (see Tasks.get) or every record of the journal,
// in the order of the reads. What looks at many tasks, or is done for every message, reply, turn or click, must read none so: with the records
// of a few months that takes seconds.
export function wholeReads(tasks: Tasks) {
  const get = tasks.get.bind(tasks),
    journal = tasks.journal.bind(tasks);
  const ids: string[] = [];
  tasks.get = (id) => {
    ids.push(id);
    return get(id);
  };
  tasks.journal = (id, after) => {
    if (!after) ids.push(id);
    return journal(id, after);
  };
  return ids;
}
// Requests as a runtime reports them.
export const bash: AgentRequest = {
  id: 1,
  kind: 'permission',
  toolName: 'Bash',
  description: '列出文件',
  inputPreview: 'ls -la',
  decisions: ['allow', 'allow_always', 'deny'],
};
export const cardOf = (title: string, template: string, elements: object[]) => ({
  schema: '2.0',
  config: { update_multi: true },
  header: { title: { tag: 'plain_text', content: title }, template },
  body: { elements },
});
// Every element with the tag, at any depth.
export const find = (x: any, tag: string): Record<string, any>[] =>
  x && typeof x === 'object' ? [...(x.tag === tag ? [x] : []), ...Object.values(x).flatMap((v) => find(v, tag))] : [];
// A topic with explicit remote request events and simulated clicks on the resulting cards.
export async function requestTopic(...requests: AgentRequest[]) {
  const f = await readyTopic();
  f.rt.requests['a1'] = requests;
  return Object.assign(f, {
    async openRequests(...ids: number[]) {
      for (const n of ids.length ? ids : f.rt.requests.a1.map((r) => r.id)) f.rt.stream('a1').open(n);
      await f.commit();
    },
    async withdrawRequest(n: number) {
      f.rt.stream('a1').withdraw(n);
      await f.commit();
    },
    cards: () => f.replies.filter((r) => r[3].card.header).map((r) => r[3].card),
    records: () => new Store(f.dir).data.topics[0].cards,
    value: (card: Card, decision?: string) =>
      find(card, 'button').find((b) => !decision || b.behaviors[0].value.decision === decision)!.behaviors[0].value,
    click: (messageId: string, value: object, formValue?: object, openId = 'ou_user') =>
      f.topics.click(allowed, {
        messageId,
        chatId: 'oc_1',
        operator: { openId },
        action: { tag: 'button', value, formValue },
      } as Click),
    settled: async () => {
      await Promise.all([f.topics.requestCards.settled(), ...f.topics.adoption.answering.values()]);
      await f.settle();
    },
  });
}
// The prompts that the agents of fixture f were given, in order.
export const promptsOf = (f: { rt: FakeRuntimes }) =>
  f.rt.calls.filter((c) => c[0] === 'prompt').map((c) => c[1].text as string);
// Adoption. On machine-b (machine m), besides the open topic om_1 in a1 with its open COT c1, the runtime holds: a Claude with the name
// review, a session and two retained replies, labelled 示例重构; a Codex with a session and no replies, labelled 出题; and an agent of no
// kind. machine-a cannot be reached, machine-c runs no agent and the disconnected machine-d is left out.
// Two agents of another machine's runtime that a topic can adopt, each with the labels that people gave where it runs, the most specific
// first (see ListedAgent).
export const claudeAgent = listed('w2:p1', {
  kind: 'claude',
  name: 'review',
  cwd: '/home/someone/code/webapp',
  status: 'idle',
  stateSeq: 4,
  replySeq: 2,
  session: 's-claude',
  labels: ['示例重构', '客户端'],
});
const codexAgent = listed('w2:p2', {
  kind: 'codex',
  cwd: '/srv/app',
  status: 'working',
  stateSeq: 7,
  session: 's-codex',
  labels: ['出题', '客户端'],
});
// What a submission of the picker form holds: the value of the chosen option, a raw string as is, or nothing when no option was chosen.
const formValue = (adopt: unknown) =>
  adopt === undefined ? {} : { agent: typeof adopt === 'string' ? adopt : JSON.stringify(adopt) };
export async function adoptFixture(binding?: Partial<Binding>) {
  const f = topicFixture({
    binding,
    machines: [
      { id: 'm2', name: 'machine-a', enabled: true },
      { id: 'm3', name: 'machine-c', enabled: true },
      { id: 'm4', name: 'machine-d', enabled: false },
    ] as Machine[],
  });
  await f.send({ messageId: 'om_1', content: 'bridge topic', mentionedBot: true });
  await f.settle();
  // The third agent has no kind, so no topic can adopt it.
  f.rt.agents.push(structuredClone(claudeAgent), structuredClone(codexAgent), listed('w2:p3', { name: 'shell' }));
  f.rt.replies['w2:p1'] = [
    { seq: 1, text: '旧回复' },
    { seq: 2, text: '\n改好了。\n\n- 修复了登录' },
  ];
  f.rt.hosts.m2 = { down: 'ssh: connect to host machine-a port 22: Connection timed out' } as FakeHost;
  f.rt.hosts.m3 = { agents: [], replies: {}, toolCalls: {}, requests: {} };
  f.rt.calls.length = 0;
  f.rt.machines.length = 0;
  f.reacted.length = 0;
  f.unreacted.length = 0;
  f.api.length = 0;
  const settled = async () => {
    await Promise.all([f.topics.requestCards.settled(), ...f.topics.adoption.answering.values()]);
    await f.settle();
  };
  return Object.assign(f, {
    // The topic whose thread starts at message id.
    topic: (id: string) => f.store.data.topics.find((t) => t.rootId === id),
    pickers: () => f.replies.filter((r) => r[3].card.header).map((r) => r[3].card),
    // A submission of picker messageId by an allowed person with agent adopt chosen (see formValue).
    pick: (messageId: string, adopt?: unknown, render = 1, openId = 'ou_user') =>
      f.topics.click(allowed, {
        messageId,
        chatId: 'oc_1',
        operator: { openId },
        action: { tag: 'button', name: 'submit', value: { adopt: true, render }, formValue: formValue(adopt) },
      } as Click),
    settled,
    // Sends /adopt, which mentions the bot, and submits agent adopt on its picker, which is reply om_bot_<n>.
    async adopt(rootId: string, adopt: unknown, n = 1) {
      await f.send({ messageId: rootId, content: '/adopt', mentionedBot: true });
      f.topics.click(allowed, {
        messageId: 'om_bot_' + n,
        chatId: 'oc_1',
        operator: { openId: 'ou_user' },
        action: { tag: 'button', name: 'submit', value: { adopt: true, render: n }, formValue: formValue(adopt) },
      } as Click);
      await settled();
      return f.store.data.topics.find((t) => t.rootId === rootId);
    },
  });
}
// The reference of the agent of the session of topic t in fixture f, as the fake runtimes list it.
export function refOf(f: TopicFixture, t: Topic) {
  for (const x of f.store.data.machines) {
    for (const agent of (f.rt.hosts[x.id] ?? f.rt).agents ?? []) {
      if (!f.rt.owns(x.id, agent.ref)) continue;
      const held = f.sessions.caller(x.id, agent.ref);
      if ('session' in held && held.session === t.session) return agent.ref;
    }
  }
  throw Error(`no agent holds the session of topic ${t.id}`);
}
// The registry of the norn commands of fixture f, as server.ts builds it: the commands of modules, and the rules that the topics of f, and
// its background asks when it has them, add for their own sessions. sessions is where the registry finds who holds an agent, the session
// layer of f unless a test makes it up.
export function commandsOf(
  f: { sessions: Pick<Sessions, 'caller'>; topics: Topics; asks?: Asks; rt?: FakeRuntimes },
  modules: { register(commands: Commands): void }[],
  sessions: Pick<Sessions, 'caller'> = { caller: (machine, ref) => f.sessions.caller(machine, ref) },
) {
  const commands = new Commands({ sessions });
  for (const module of modules) module.register(commands);
  f.topics.register(commands);
  f.asks?.register(commands);
  return fixtureCommands(
    commands,
    sessions,
    (id, ref) =>
      !!f.rt &&
      !f.rt.owns(id, ref) &&
      (f.rt.unowned.has(ref) || (f.rt.hosts[id] ?? f.rt).agents.some((a) => a.ref === ref && !a.claimed)),
  );
}
// The AgentHistory of fixture f (see norn task agents and history): it lists the agents of the fake runtime, the runs of automation tasks are
// those of f.schedules and the background asks those of f.asks (none without them), every machine that the runtime reaches is online, and
// reading a transcript fails, unless overrides say otherwise.
export function agentHistoryOf(
  f: {
    store: Store;
    topics: Topics;
    sessions: Pick<Sessions, 'caller'>;
    rt: FakeRuntimes;
    deps: { online: (m: Machine) => boolean };
    asks?: Asks;
    schedules?: Schedules;
  },
  overrides: Partial<DepsOf<typeof AgentHistory>> = {},
) {
  return new AgentHistory(f.store.tasks, {
    topics: f.topics,
    runs: { runOf: (caller) => f.schedules?.runOf(caller) },
    asks: {
      holds: (caller) => f.asks?.holds(caller) ?? false,
      described: async (id) => f.asks?.described(id),
      transcriptOf: async (id) => f.asks?.transcriptOf(id),
    },
    sessions: { caller: (machine, ref) => f.sessions.caller(machine, ref) },
    links: feishuLinksOf(f),
    agentsOf: (m) =>
      (f.rt.hosts[m.id]?.agents ?? f.rt.agents).map((a) => f.rt.info({ ...a, claimed: f.rt.owns(m.id, a.ref) })),
    online: f.deps.online,
    readTranscript: async () => {
      throw Error('no transcript in this test');
    },
    ...overrides,
  });
}
// The links to the topics of fixture f (see FeishuLinks), which read their root messages with getMessage; by default Feishu has none of
// them, so that no topic has a link.
export const feishuLinksOf = (
  f: { store: Store },
  getMessage: ConstructorParameters<typeof FeishuLinks>[1]['getMessage'] = async () => undefined,
) => new FeishuLinks(f.store.topics, { getMessage });
// The views of the topics of fixture f (see TopicViews), with the background asks of f.asks, the latest that were built, when it has them.
export const topicViewsOf = (f: { store: Store; topics: Topics; rt: FakeRuntimes; asks?: Asks }) =>
  new TopicViews({
    store: f.store.topics,
    topics: f.topics,
    asks: { find: (id) => f.asks?.find(id) },
    connected: (m) => clientConnected(f.rt, m),
  });
// Whether the client of machine m is connected to the control plane in a fixture whose runtimes are rt, as Clients.online tells it: only the
// error of a client that is offline says that it is not, and a runtime that is down for another reason has a client that is in.
function clientConnected(rt: FakeRuntimes, m: Machine) {
  const { down } = rt.hosts[m.id] ?? rt;
  return !(down instanceof Error && (down as Thrown).code === 'client_offline');
}
// What waits on the owner and what the owner waits on over the topics of fixture f (see OwnerWaits), put together as server.ts does it, with
// the background asks of f.asks, the latest that were built, when it has them. A fixture without Messages and agent schedules has no drafts
// and no schedule cards to list.
export function ownerWaitsOf(
  f: Parameters<typeof topicViewsOf>[0],
  modules: Partial<Pick<ConstructorParameters<typeof OwnerWaits>[0], 'messages' | 'agentSchedules'>> = {},
) {
  const nothing = { items: [], unread: [] };
  return new OwnerWaits({
    topicViews: topicViewsOf(f),
    asks: {
      waitingAgents: async () => (await f.asks?.waitingAgents()) ?? nothing,
      unanswered: async () => (await f.asks?.unanswered()) ?? nothing,
    },
    messages: { waitingDrafts: async () => nothing },
    agentSchedules: { waitingProposals: async () => nothing },
    ...modules,
    log: () => {},
  });
}
// The graph of root sessions over the records of fixture f, whose asks and schedules are the latest that were built, when it has them.
export const sessionGraphOf = (f: Parameters<typeof topicViewsOf>[0] & { schedules?: Schedules }) =>
  new SessionGraph({
    topics: topicViewsOf(f),
    chats: f.topics.chats,
    asks: {
      graphFacts: async () => (await f.asks?.graphFacts()) ?? [],
      graphLinks: () => f.asks?.graphLinks() ?? [],
    },
    schedules: {
      consoleList: () => f.schedules?.consoleList() ?? [],
      graphLinks: () => f.schedules?.graphLinks() ?? [],
    },
    now: Date.now,
  });
// norn task waiting over fixture f (see ownerWaitsOf). The runs of automation tasks are those of f.schedules, and nothing runs through the
// interface.
export function waitingOf(f: Parameters<typeof topicViewsOf>[0] & { schedules?: Schedules }, waits = ownerWaitsOf(f)) {
  return new Waiting({
    waits,
    topics: f.topics,
    runs: { runOf: (caller) => f.schedules?.runOf(caller) },
    apiRuns: { holds: () => false },
    asks: { holds: (caller) => f.asks?.holds(caller) ?? false, find: (id) => f.asks?.find(id) },
  });
}
// The runs of automation tasks that the agent tasks of a fixture without schedules see: no agent does a run, so nothing is handed over when
// an agent binds itself.
export const noRuns: Pick<Schedules, 'runOf' | 'handOver' | 'nameOf'> = {
  runOf: () => undefined,
  nameOf: () => undefined,
  handOver: async () => {
    throw Error('no runs in this fixture');
  },
};
// The background asks that the agent tasks of a fixture without them see: there are none, and nothing asks in the background.
export const noAsks: Pick<Asks, 'ask' | 'continue' | 'delegate' | 'redelegate' | 'find' | 'askOf' | 'holds'> = {
  ask: () => {
    throw Error('no background asks in this fixture');
  },
  continue: async () => {
    throw Error('no background asks in this fixture');
  },
  delegate: () => {
    throw Error('no background asks in this fixture');
  },
  redelegate: async () => {
    throw Error('no background asks in this fixture');
  },
  find: () => undefined,
  askOf: () => undefined,
  holds: () => false,
};
// norn task as the agents of fixture f run it (see AgentTasks): the agent tasks over its topics and its session layer, with the agents and
// history and the waiting of the fixture (see agentHistoryOf and waitingOf), registered as server.ts registers them (see commandsOf). send is
// how the bot posts a root message, and overrides replace what the fixture has, such as its runs, its background asks or its history,
// getters as getters; waiting replaces the view of what waits, and sessions where the registry finds who holds an agent. run(m, op, body) is
// a request of norn task that the client of machine m passed on.
export function agentTasksOf(
  f: TopicFixture & { asks?: Asks; schedules?: Schedules },
  send: DepsOf<typeof AgentTasks>['send'],
  overrides: Partial<Omit<DepsOf<typeof AgentTasks>, 'history'>> & { history?: AgentHistory } = {},
  { waiting = waitingOf(f), sessions }: { waiting?: Waiting; sessions?: Pick<Sessions, 'caller'> } = {},
) {
  const history = overrides.history ?? agentHistoryOf(f);
  const deps: DepsOf<typeof AgentTasks> = {
    topics: f.topics,
    adoption: f.topics.adoption,
    views: topicViewsOf(f),
    links: feishuLinksOf(f),
    tasks: f.tasks,
    history,
    runs: noRuns,
    sessions: f.sessions,
    asks: noAsks,
    app: f.deps.app,
    online: f.deps.online,
    send,
  };
  const tasks = new AgentTasks(
    f.store.tasks,
    Object.defineProperties(deps, Object.getOwnPropertyDescriptors(overrides)),
  );
  const commands = commandsOf(f, [tasks, history, waiting], sessions);
  return {
    tasks,
    run: <K extends string>(m: Machine, op: K, body: unknown) =>
      commands.run(m, 'tasks', op, body) as Promise<K extends keyof TaskOps ? TaskOps[K]['answer'] : never>,
  };
}
// norn task chats and bind: an agent in a pane that no topic holds binds itself to a new topic in a bound chat. The fake bot posts the root
// messages as om_root_<n>; posted records them as [app id, chat id, card], and failing makes the next posts reject.
export async function selfBindFixture() {
  const f = await adoptFixture();
  f.store.data.bindings.push(
    { ...route, id: 'dm', name: '私聊', chatId: 'oc_dm', chatType: 'p2p' },
    { ...route, id: 'off', name: '停用群', chatId: 'oc_off', enabled: false },
    { ...route, id: 'twin1', name: '同名群', chatId: 'oc_twin1' },
    { ...route, id: 'twin2', name: '同名群', chatId: 'oc_twin2' },
  );
  const posted: [string, string, unknown][] = [],
    post = { failing: null as Error | null };
  const api = agentTasksOf(f, async (a, chatId, content) => {
    if (post.failing) throw post.failing;
    posted.push([a.id, chatId, (content as { card: object }).card]);
    return 'om_root_' + posted.length;
  });
  return Object.assign(f, {
    api,
    posted,
    post,
    bind: (request: object) =>
      api.run(f.m, 'bind', { agent: 'w2:p1', chat: '个人助手', title: '整理周报', ...request }),
    open: (request: object) =>
      api.run(f.m, 'open', {
        agent: 'w2:p1',
        chat: '个人助手',
        title: '修登录问题',
        prompt: '把登录页的报错修掉',
        ...request,
      }),
  });
}
export const at = (iso: string) => Date.parse(iso);
// Schedules over the topics of a topic fixture (see topicFixture), with the clock of both at f.clock.now, which f.at(iso) sets, and their
// runs on the session layer of the fixture. f.posted records every message the bot posts into a chat outside a thread as [app id, chat id,
// content], which resolves to the next om_post_<n>; with f.postFails set it rejects with that error instead.
// f.commit() commits pending events and waits until the sessions, the topics and
// the schedules have taken what follows; f.tick() is the 10-second tick of them. f.restartRuns() stops the schedules, the topics and the
// session layer and builds them again over the same records, as a restart of the control plane does. f.schedules is the latest that was
// built.
export function scheduleFixture(options: TopicOptions = {}) {
  // postFails, when a test sets it, is what a post of the bot into the chat fails with.
  const clock = { now: at('2026-11-06T08:00:00+08:00') },
    f: TopicFixture & {
      postFails?: Error | null;
      chatMembers?: { openId: string; name: string }[];
    } = topicFixture({
      ...options,
      // A run in the background cannot be routed to a configuration that asks before each command (see startableConfigs).
      config: { permissionMode: 'auto', ...options.config },
      now: () => clock.now,
    }),
    posted: unknown[][] = [];
  let n = 0;
  const now = () => clock.now;
  const build = () =>
    new Schedules(f.store.schedules, {
      topics: f.topics,
      sessions: f.sessions,
      agents: f.agentSpecs,
      workspaces: f.workspaceRecord,
      askModel: f.deps.askModel,
      machine: f.deps.machine,
      online: f.deps.online,
      app: fixtureApp,
      send: async (a, chatId, content) => {
        posted.push([a.id, chatId, content]);
        await null;
        if (f.postFails) throw f.postFails;
        return 'om_post_' + ++n;
      },
      members: async () => f.chatMembers ?? [],
      now,
      // The timer of the schedules never comes in a test, which ticks them itself.
      every: 24 * 3600000,
    });
  let schedules = build();
  schedules.start();
  f.deps.findScheduleMessage = (bindingId, ids) => schedules.findSentMessage(bindingId, ids);
  f.deps.appOfSession = (session) => schedules.appOf(session.labels);
  const settle = async () => {
    await f.topics.settled();
    await schedules.settled();
    await f.topics.settled();
  };
  const close = f.close;
  const restart = f.restart;
  Object.defineProperties(f, { schedules: { get: () => schedules } });
  const current = f as typeof f & { schedules: Schedules };
  return Object.assign(current, {
    posted,
    clock,
    at: (iso: string) => {
      clock.now = at(iso);
    },
    settle,
    async commit() {
      for (const x of f.store.data.machines) await f.runtimes.commit(x);
      await settle();
    },
    async tick() {
      await f.sessions.tick();
      await schedules.tick();
      await f.topics.tick();
      await settle();
    },
    // between runs while the control plane is stopped, as in restart.
    async restartRuns(between?: () => void) {
      schedules.stop();
      await restart(between);
      schedules = build();
      schedules.start();
      await settle();
    },
    close() {
      schedules.stop();
      close();
    },
  });
}
export const daily = {
  bindingId: 'b',
  mode: 'run',
  cron: '0 9 * * *',
  timeZone: 'Asia/Shanghai',
  task: '总结昨天的提交',
};
export const scheduleLogs = (f: { store: Store }) =>
  f.store.data.logs.filter((l) => l.kind === '定时任务').map((l) => [l.level, l.message]);
// The agent schedules over a schedule fixture (see scheduleFixture), with its clock.
// f.call(op,fields,t) is a request of the agent of topic t (the first topic by default) that the client of its machine passed on;
// f.click(id,choice,openId) clicks 确认 or 取消 on the card of proposal id, and f.drawn() waits for the cards being redrawn. f.open(messageId)
// opens a topic.
export function agentFixture(options: TopicOptions = {}) {
  const f = scheduleFixture(options);
  const deps: DepsOf<typeof AgentSchedules> = {
    topics: f.topics,
    schedules: f.schedules,
    app: fixtureApp,
    updateCard: (...args) => f.deps.updateCard(...args),
    now: () => f.clock.now,
  };
  const agents = new AgentSchedules(f.store.schedules, deps);
  const commands = commandsOf(f, [agents]);
  return Object.assign(f, {
    agents,
    deps,
    // The answer, read as JSON.
    // The answer of an operation (see ScheduleOps), none for another.
    // A request of norn schedule as the client of machine m passed it on.
    run: (m: Machine, op: string, body: unknown) => commands.run(m, 'schedules', op, body),
    call: <K extends string>(op: K, fields: Record<string, unknown> = {}, t = f.store.data.topics[0]) =>
      commands.run(f.m, 'schedules', op, { agent: refOf(f, t), ...fields }) as Promise<
        K extends keyof ScheduleOps ? ScheduleOps[K]['answer'] : never
      >,
    click: (id: string, choice: string, openId = 'ou_user', a = agents) =>
      a.click(allowed, {
        messageId: 'om_any',
        chatId: 'oc_1',
        operator: { openId },
        action: { tag: 'button', value: { schedule: choice, proposal: id } },
      } as Click),
    drawn: () => Promise.all(agents.drawing.values()),
    open: async (messageId: string) => {
      await f.send({ messageId, content: 'topic ' + messageId });
      return f.store.data.topics.find((t) => t.rootId === messageId)!;
    },
  });
}
// The Bridge client of a machine as norn schedule sees it: an HTTP server on a Unix socket in a directory of its own, where answer(op,body)
// returns [status, data]. f.requests records each request as [method, path, content type, body].
export async function fakeClient(
  answer: (op: string, body: unknown) => [number, unknown] | Promise<[number, unknown]>,
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-agent-')),
    socket = path.join(dir, 'client.sock'),
    requests: unknown[][] = [];
  const server = http.createServer(async (req, res) => {
    let s = '';
    for await (const c of req) s += c;
    const body = JSON.parse(s);
    if (req.url?.startsWith('/schedules/')) {
      const locator = JSON.parse(Buffer.from(String(req.headers['x-norn-locator']), 'base64').toString());
      assert.ok(!('agent' in body));
      const agent = locator.ref ?? locator.env.FAKE_AGENT;
      if (!agent) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: 'no agent runs this command' }));
        return;
      }
      requests.push([req.method, req.url, req.headers['content-type'], { ...body, agent }]);
    } else requests.push([req.method, req.url, req.headers['content-type'], body]);
    const [code, data] = await answer(req.url!.replace(/^\/(schedules|skills)\//, ''), body);
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(data));
  });
  await new Promise<void>((r) => server.listen(socket, r));
  return {
    dir,
    socket,
    requests,
    close: () =>
      new Promise<void>((r) =>
        server.close(() => {
          removeDir(dir);
          r();
        }),
      ),
  };
}
// Runs norn schedule with args in env (the socket that of client, its pane w1:p1) and resolves to {code, out, err}.
export async function schedule(
  client: { socket: string },
  args: string[],
  { env = {} }: { env?: NodeJS.ProcessEnv } = {},
) {
  let out = '',
    err = '';
  const code = await runCommand(args, {
    env: {
      BRIDGE_CLIENT_SOCKET: client.socket,
      BRIDGE_CLIENT_CONFIG: fakeRuntimeConfig(),
      FAKE_AGENT: 'w1:p1',
      ...env,
    },
    stdout: {
      write: (s) => {
        out += s;
      },
    },
    stderr: {
      write: (s) => {
        err += s;
      },
    },
    timeZone: 'Asia/Shanghai',
  });
  return { code, out, err };
}
// Runs program with args in env without blocking, so that a fake Bridge of this process can answer it; resolves to {status, stdout, stderr}.
export function spawned(program: string, args: string[], env: NodeJS.ProcessEnv) {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const p = spawn(program, args, { env });
    let stdout = '',
      stderr = '';
    p.stdout.on('data', (d) => {
      stdout += d;
    });
    p.stderr.on('data', (d) => {
      stderr += d;
    });
    p.on('error', reject);
    p.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}
// The app's slash commands as Feishu lists them, by default the bridge's own with their descriptions.
export const slashPath = '/open-apis/application/v7/app_slash_commands',
  described = (text: string) => ({ default_value: text, i18n: { zh_cn: text } });
export const registered = [
  { command_id: 'c-adopt', command: 'adopt', description: described('接管正在运行的 Agent') },
  { command_id: 'c-release', command: 'release', description: described('结束接管') },
  { command_id: 'c-stop', command: 'stop', description: described('停止 Agent 当前的工作') },
];
// A connected channel whose bot info comes from info() and whose slash command calls are answered by commands(request); every avatar
// download is answered by avatar(url).
export type BotOptions = {
  info?: () => unknown;
  avatar?: (url: string) => Response | Promise<Response>;
  commands?: (o: ApiRequest) => unknown;
};
export function botFixture({
  info,
  avatar,
  commands = () => ({ code: 0, msg: 'success', data: { items: registered } }),
}: BotOptions = {}) {
  const requests: ApiRequest[] = [],
    downloads: string[] = [];
  const channel = {
    on() {},
    onRawEvent() {},
    connect: async () => {},
    disconnect: async () => {},
    getConnectionStatus: () => ({ state: 'connected' }),
    rawClient: {
      request: async (o: ApiRequest) => {
        requests.push(o);
        return o.url === '/open-apis/bot/v3/info' ? info!() : commands(o);
      },
    },
  };
  const f = platformFixture({
    channelFactory: () => fakeChannel(channel),
    fetch: async (url, options) => {
      downloads.push(String(url));
      assert.ok(options!.signal);
      return avatar!(String(url));
    },
  });
  const a = {
    id: 'app-1',
    name: '注册时的名称',
    appId: 'cli_test',
    appSecret: 'secret',
    domain: 'feishu',
    allowedUsers: ['ou_user'],
    enabled: true,
  } as App;
  f.store.data.apps = [a];
  f.store.save();
  return { ...f, a, requests, downloads, file: path.join(f.dir, 'avatars', 'app-1') };
}
// The client of a machine and its connection to the control plane (link.ts, clients.ts, client.ts).
export const bridgeDir = path.resolve(import.meta.dirname, '..');
// A port that nothing listens on (the address of a server listening on TCP).
export const freePort = () =>
  new Promise<number>((r) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => r(port));
    });
  });
// Polls check every 50 ms until it gives something truthy and resolves to that; fails naming what after ms.
export async function until<T>(check: () => T | Promise<T>, what: string, ms = 8000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end; await later(50)) {
    const v = await check();
    if (v) return v;
  }
  assert.fail('timed out waiting until ' + what);
}
// A WebSocket of Node to url with the token, once open; one that the other side refuses before the upgrade rejects.
export const dial = (url: string, token?: string) =>
  new Promise<WebSocket>((resolve, reject) => {
    const ws = new WebSocket(url, { headers: token ? { authorization: 'Bearer ' + token } : {} });
    ws.onopen = () => resolve(ws);
    ws.onerror = () => reject(Error('not upgraded'));
  });
// A config file of the client with mode.
export const configFile = (dir: string, name: string, text: string, mode = 0o600) => {
  const file = path.join(dir, name);
  fs.writeFileSync(file, text, { mode });
  fs.chmodSync(file, mode);
  return file;
};
// The environment of a client process: none of the test's Bridge, Herdr or proxy variables, nor its CLAUDE_CONFIG_DIR and CODEX_HOME, which
// would lead the client past its home to the developer's Claude and Codex (see launch.ts), then every proxy variable pointing at a closed port.
export const clientEnv = (env: Record<string, string>) => ({
  ...Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^(BRIDGE_|HERDR_)|proxy$|^(CLAUDE_CONFIG_DIR|CODEX_HOME)$/i.test(k)),
  ),
  ...Object.fromEntries(
    ['http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'all_proxy'].map((k) => [
      k,
      'http://127.0.0.1:9',
    ]),
  ),
  ...env,
});
// A client process (bin/bridge-client.ts) with the config file given and env. Its home is the HOME of env, or else a new temporary
// directory that goes once it exits, never the home of the developer: the control plane writes and prunes under ~/ of a client, and that
// home holds the skill store and the socket of the client of this machine, whose skills the agents here link to. Its socket is the
// BRIDGE_CLIENT_SOCKET of env, or else the default one under its home. log collects its stderr and exited resolves to its exit code.
export function bridgeClient(config: string, env: Record<string, string>) {
  const home = env.HOME ?? fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-client-home-'));
  const p = Object.assign(
    spawn(process.execPath, [path.join(bridgeDir, 'bin', 'bridge-client.ts')], {
      env: clientEnv({ BRIDGE_CLIENT_CONFIG: config, HOME: home, ...env }),
      stdio: ['ignore', 'ignore', 'pipe'],
    }),
    { log: '' },
  );
  if (!env.HOME) p.once('exit', () => removeDir(home));
  p.stderr.on('data', (d) => {
    p.log += d;
  });
  return Object.assign(p, { exited: new Promise<number | null>((r) => p.once('exit', (code) => r(code))) });
}
export type ClientProcess = ReturnType<typeof bridgeClient>;
// Bridge (server.ts) on port with the state directory state, once it listens; stop() ends it.
export async function bridgeServer(state: string, port: number, env: Record<string, string> = {}, cwd = bridgeDir) {
  const server = spawn(process.execPath, ['server/server.ts'], {
    cwd,
    env: { ...process.env, BRIDGE_STATE: state, PORT: String(port), BIND: '127.0.0.1', ...env },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise<void>((resolve, reject) => {
    server.stdout.on('data', (d) => {
      if (String(d).includes('listening')) resolve();
    });
    server.on('exit', () => reject(Error('server exited')));
  });
  return Object.assign(server, {
    stop: async () => {
      server.kill();
      if (server.exitCode === null && server.signalCode === null) await new Promise((r) => server.once('exit', r));
    },
  });
}
// Clients alone on an HTTP server of this process, with the machine machine-b of the Herdr session default and its token.
type ClientsFixture = Awaited<ReturnType<typeof clientsFixture>>;
export async function clientsFixture(options?: DepsOf<typeof Clients>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-clients-')),
    store = new Store(dir);
  store.data.machines.push({ id: 'm', name: 'machine-b', enabled: true });
  const clients = new Clients(store.machines, options),
    server = http.createServer((req, res) => res.end()).on('upgrade', (...args) => clients.upgrade(...args));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const token = clients.issue(store.data.machines[0]);
  return {
    store,
    clients,
    token,
    url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/api/client`,
    close() {
      clients.close();
      server.close();
      removeDir(dir);
    },
  };
}
// Stops the client processes started and closes the clients fixture f once none of its machines is online any more.
export async function stopClients(f: ClientsFixture, started: ClientProcess[]) {
  for (const c of started) c.kill();
  await Promise.all(started.map((c) => c.exited));
  await until(
    () => f.store.data.machines.every((m) => f.clients.status(m.id).state !== 'online'),
    'the clients are gone',
  );
  f.close();
}
// A real client process of machine m (see clientsFixture) connected to the control plane of the tests, with herdr, when given, as the herdr
// program of its runtime settings and env for its process, which gets a socket of its own; call is Clients.call, runtime the runtime
// operations of the control plane through it (see machine-runtime.ts) and ops its other operations (see operations in machines/operations.ts).
export async function machineFixture({ herdr, env = {} }: { herdr?: string; env?: Record<string, string> } = {}) {
  const f = await clientsFixture(),
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-machine-'));
  const client = bridgeClient(
    configFile(
      dir,
      'client.json',
      JSON.stringify({ url: f.url, token: f.token, ...(herdr && { runtime: { settings: { bin: herdr } } }) }),
    ),
    { BRIDGE_CLIENT_SOCKET: path.join(dir, 'client.sock'), ...env },
  );
  await until(() => f.clients.online('m'), 'the client is online');
  const call: Call = (...args) => f.clients.call(...args);
  return {
    ...f,
    m: f.store.data.machines[0],
    client,
    call,
    runtime: machineRuntime(call),
    ops: operations(call),
    async close() {
      await stopClients(f, [client]);
      removeDir(dir);
    },
  };
}
// The runtime of testing/scripted-runtime.ts for the configuration of a client, and the files of dir through which a test speaks to it: what it
// appends to events, and the commands that the runtime got.
export const scripted = (settings: object) => ({
  module: path.join(bridgeDir, 'testing/scripted-runtime.ts'),
  settings,
});
export function script(dir: string) {
  const events = path.join(dir, 'events'),
    calls = path.join(dir, 'calls');
  fs.writeFileSync(events, '');
  fs.writeFileSync(calls, '');
  return { events, calls, commands: () => fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean) };
}
// A fake herdr in dir (see fake-herdr-program.ts) for the commands that the herdr runtime module runs: a prompt of w1:p1 fails with
// herdr's error line after a line of noise, a prompt of w2:p1 waits for a child (its pid and the child's go to dir/pid and dir/child),
// an interrupt answers after 0.3 s and a snapshot answers an empty session.
export function scriptedHerdr(dir: string) {
  const program = fakeHerdrProgram(dir);
  const blocked = { id: 'cli:agent:prompt', error: { code: 'agent_blocked', message: 'agent w1:p1 is blocked' } };
  program.answer(['agent', 'prompt', 'w1:p1'], {
    stderr: 'warning: noise\n' + JSON.stringify(blocked) + '\n',
    exit: 1,
  });
  program.answer(['agent', 'prompt', 'w2:p1'], { hang: true });
  program.answer(['agent', 'send-keys'], { result: { type: 'ok' } }, { sleepMs: 300 });
  program.answer([], { result: { type: 'session_snapshot', snapshot: emptySession } });
  return program;
}
// A session of herdr without agents, as its snapshot prints it.
export const emptySession = { agents: [], panes: [], tabs: [], workspaces: [] };
// norn task ask: the agent of an open topic A asks a bound chat for work, and what comes of it goes back to A's session. Besides the groups
// that A may ask, the owner's direct chat (私聊) is bound, the projects webapp and notes exist, and a configuration is on machine-d, which
// is disabled, so that a request can name a project and an agent configuration as open does, and be refused one.
// f.t is A, whose agent a1 is free; the bot posts roots as om_root_<n>, recorded in f.posted as [app id, chat id, card]; f.ask(request) and
// f.again(request) are the two requests as norn task sends them from A's agent; f.asked() resolves to the topic that the latest request
// opened, once its start went through; f.naming records what routing asked the model since.
// A request without a chat is a background ask (see asks/asks.ts), on the session layer of the fixture: f.asks is the latest that was
// built. f.commit() commits pending events and waits until the sessions, the topics and the asks have taken what
// follows; f.tick() is the 10-second tick of them; f.restartAsks(between) stops them and builds them again over the same records, as a
// restart of the control plane does, running between before they start; f.later(ms) moves the clock of the topics, the sessions and the
// asks on by ms.
export async function askFixture(kind?: 'claude' | 'codex' | 'agy') {
  const clock = { offset: 0 };
  const now = () => Date.now() + clock.offset;
  const f = await readyTopic({ now, ...(kind && { config: { kind } }) });
  const agent = f.rt.agents[0];
  f.store.data.agentConfigs.push({ ...routeConfig, id: 'c-review', name: '评审用', kind: 'codex' });
  f.store.data.bindings.push(
    { ...route, id: 'review', name: '评审群', chatId: 'oc_review', agentConfigId: 'c-review' },
    { ...route, id: 'abroad', name: '外部群', appId: 'a2', chatId: 'oc_abroad' },
    { ...route, id: 'off', name: '停用群', chatId: 'oc_off', enabled: false },
    { ...route, id: 'twin1', name: '同名群', chatId: 'oc_twin1' },
    { ...route, id: 'twin2', name: '同名群', chatId: 'oc_twin2' },
    { ...route, id: 'dm', name: '私聊', chatId: 'oc_dm', chatType: 'p2p', defaultProjectId: undefined },
  );
  f.store.data.projects.push(webapp, notes);
  f.store.data.machines.push({ id: 'm4', name: 'machine-d', enabled: false } as Machine);
  f.store.data.agentConfigs.push({ ...routeConfig, id: 'c-off', name: '停用机器上的', machineId: 'm4' });
  const posted: [string, string, any][] = [],
    post = { failing: null as Error | null };
  // What the topics posted in the main flow of a chat, which g.posted below no longer names: it is what the agent tasks posted. The same for
  // the requests of the COT, which g.api below no longer names: it is the agent tasks.
  const postedByTopics = f.posted;
  const cotRequests = f.api;
  const buildAsks = () =>
    new Asks(f.store.asks, {
      sessions: f.sessions,
      agents: f.agentSpecs,
      workspaces: f.workspaceRecord,
      topics: f.topics,
      askModel: f.deps.askModel,
      online: f.deps.online,
      connected: (m) => clientConnected(f.rt, m),
      now,
    });
  let asks = buildAsks();
  f.fake.readsDiagnostic = (session) => repliesPrivately({ topics: f.topics, asks }, session);
  asks.start();
  f.deps.appOfSession = (session) => asks.appOf(session);
  const withAsks = Object.defineProperties(f, { asks: { get: () => asks } }) as typeof f & { asks: Asks };
  const send: DepsOf<typeof AgentTasks>['send'] = async (a, chatId, content) => {
    if (post.failing) throw post.failing;
    posted.push([a.id, chatId, (content as { card: object }).card]);
    return 'om_root_' + posted.length;
  };
  const buildApi = () =>
    agentTasksOf(withAsks, send, {
      get asks() {
        return asks;
      },
    });
  const api = buildApi();
  const settle = async () => {
    await f.topics.settled();
    await asks.settled();
    await f.topics.settled();
  };
  const close = f.close;
  const restart = f.restart;
  // The agent of the asking topic ends the turn of its first message.
  f.endTurn('a1');
  await f.commit();
  f.rt.calls.length = 0;
  f.naming.length = 0;
  // What the asking topic sent to Feishu until now, its first message marked and its turn's COT done, is not what a test looks at.
  for (const sent of [f.replies, f.quotes, postedByTopics, f.reacted, f.unreacted, f.updated, f.api]) sent.length = 0;
  return Object.assign(withAsks, {
    agent,
    api,
    posted,
    post,
    settle,
    async commit() {
      for (const x of f.store.data.machines) await f.runtimes.commit(x);
      await settle();
    },
    async tick() {
      await f.sessions.tick();
      await asks.tick();
      await f.topics.tick();
      await settle();
    },
    async restartAsks(between?: () => void) {
      asks.stop();
      await restart(between);
      asks = buildAsks();
      asks.start();
      // The commands of the agents reach the topics and the asks that run now.
      Object.assign(api, buildApi());
      await settle();
    },
    later(ms: number) {
      clock.offset += ms;
    },
    close() {
      asks.stop();
      close();
    },
    ask: (request: object = {}) =>
      api.run(f.m, 'ask', {
        agent: 'a1',
        chat: '评审群',
        title: '评审 MR',
        text: '请评审 MR !12',
        ...request,
      }),
    again: (request: object = {}) => api.run(f.m, 'continue', { agent: 'a1', topic: '', text: '继续', ...request }),
    async asked() {
      await settle();
      return f.store.data.topics.at(-1)!;
    },
    logs: () => f.store.data.logs.filter((l) => l.kind === '话题提问').map((l) => [l.level, l.message]),
    // Every call to Feishu that sends something, of the agent tasks and of the topics: root messages, messages in a thread or in the main
    // flow, reactions added and removed, cards updated, and the requests of the COT.
    feishu: () => [
      ...posted,
      ...postedByTopics,
      ...f.replies,
      ...f.quotes,
      ...f.reacted,
      ...f.unreacted,
      ...f.updated,
      ...cotRequests,
    ],
  });
}
// The resident agent of a direct chat (see Binding.resident and resident.ts). The fixture is the owner's direct chat with the resident on,
// in project p with configuration c; clock.now is the clock of the topics and the sessions, which a test moves. Times are local times of the
// control plane, like the 04:00 at which a context is renewed.
export const localTime = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute).getTime();
export const residentSetting = { projectId: 'p', agentConfigId: 'c' };
// project and knowledge are those of topicFixture: the project of the resident, and the knowledge bases that the starts of its agents show.
export function residentFixture(
  binding: Partial<Binding> = { resident: residentSetting },
  { cot = true, project, knowledge }: Pick<TopicOptions, 'cot' | 'project' | 'knowledge'> = {},
) {
  const clock = { now: localTime(7, 10) };
  const f = topicFixture({ binding: { ...direct, ...binding }, now: () => clock.now, cot, project, knowledge });
  return Object.assign(f, { clock });
}
// The prompts that agent got in fixture f, in order.
export const promptsTo = (f: { rt: FakeRuntimes }, agent: string) =>
  f.rt.calls.filter((c) => c[0] === 'prompt' && c[1].agent === agent).map((c) => String(c[1].text));
// norn task open, from the side of the topic that opens: the agent may name the project and the agent configuration of the new topic, and
// the session of the opening topic follows how the opened one goes (see openerTypes). The fixture is askFixture, whose direct chat,
// projects and configurations open can name as well. f.t is the opening topic; f.open(request) opens a topic as its agent, by default in
// the direct chat, and resolves to the new topic once its start went through.
export async function openerFixture() {
  const f = await askFixture();
  return Object.assign(f, {
    async open(request: object = {}) {
      await f.api.run(f.m, 'open', { agent: 'a1', title: '修登录', prompt: '把登录页的报错修掉', ...request });
      return f.asked();
    },
  });
}
// The resident agent as the topic that opens: residentFixture with the agent tasks, whose bot posts roots as om_root_<n>.
export function residentOpener() {
  const f = residentFixture();
  const roots: object[] = [];
  const api = agentTasksOf(f, async (a, chatId, content) => {
    roots.push((content as { card: object }).card);
    return 'om_root_' + f.store.data.topics.length;
  });
  return Object.assign(f, { api, roots });
}
// Removes a test directory. A process that was just stopped, or a child of it, can still be writing into the directory while it goes,
// which makes the removal fail with ENOTEMPTY or EBUSY; Node retries those two errors when it is given maxRetries, so a short wait is
// enough. Wait for the processes of the test to exit before calling this; the retries only cover what that cannot.
export function removeDir(dir: string) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
}
// Leaves in the database of the task core of state directory state what a control plane that ran the adopted topic topic, or the background
// ask ask, left when it stopped: the session of the topic or the ask under its id, with that as its consumer from its first event, holding
// agent of machine, which it took over as an adoption does (see Adoption). The machine answers the takeover as its client would: it claims
// the agent and lists it.
export async function adoptedSession(
  state: string,
  {
    machine,
    agent,
    ...holder
  }: { machine: Machine; agent: Pick<AgentState, 'ref'> & Partial<AgentState> } & ({ topic: string } | { ask: string }),
) {
  const database = path.join(state, 'tasks.db');
  const runtime = new FakeAgentRuntime();
  runtime.attach = async (ref) => ({ process: ref });
  const sessions = new Sessions({ runtime: () => runtime, database });
  const { id, labels, external } =
    'topic' in holder
      ? { id: holder.topic, labels: topicLabels(holder.topic), external: topicConsumer(holder.topic) }
      : { id: holder.ask, labels: { plugin: 'ask' }, external: askConsumer(holder.ask) };
  await sessions.open(
    { title: 't', labels, agent: { machine: machine.id, adopt: agent.ref } },
    { id, consumers: [{ consumer: { external }, types: allEventTypes }] },
  );
  await sessions.settled();
  await sessions.stop();
}

// A simulated local socket turns the test's terminal selector into a separate machine identity.
export function fixtureCommands(
  commands: Commands,
  sessions: { caller: (machine: string, process: string) => unknown },
  unowned: (machine: string, agent: string) => boolean = () => false,
) {
  const run = commands.run.bind(commands);
  commands.run = async (m, kind, op, request) => {
    if (!request || typeof request !== 'object' || !('agent' in request)) return run(m, kind, op, request);
    const { agent, ...body } = request;
    if (typeof agent !== 'string' || !agent) return run(m, kind, op, body);
    return run(m, kind, op, body, unowned(m.id, agent) ? { agent } : { process: agent });
  };
  return commands;
}
// How drafts go out while no app has a login of its owner: through the owner channel. Whatever would ask Feishu about it fails the test.
const unasked = (): never => {
  throw Error('Feishu was asked although no app has a login');
};
const unaskedMessages = new OwnerMessages({
  fetch: unasked,
  token: unasked,
  uploadImage: unasked,
  request: unasked,
});
export const noLogins = {
  routes: new Routes({
    officialSend: () => true,
    account: () => undefined,
    lookup: new OfficialLookup({
      ids: new OfficialIds(':memory:'),
      channel: unasked,
      messages: unaskedMessages,
      log: unasked,
    }),
    messages: unaskedMessages,
    outbox: { read: unasked },
    opensDocsAt: unasked,
  }),
  official: { app: unasked, account: () => undefined, messages: unaskedMessages },
};
