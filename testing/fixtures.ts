import strictAssert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import net from 'node:net';
import http from 'node:http';
import { operations, Store } from '../store/core.ts';
import { Skills } from '../skill-platform/skills.ts';
import { Platforms } from '../feishu/platform.ts';
import { Topics } from '../topics/topics.ts';
import { ownerLookup } from '../sessions/owners.ts';
import { threadSink, threadSinkName } from '../topics/thread-sink.ts';
import { Tasks } from '../tasks/task-core.ts';
import { sinkName as ownerSinkName } from '../messages/messages.ts';
import { Judgments } from '../messages/draft-judgments.ts';
import { AgentTasks } from '../tasks/agent-tasks.ts';
import { AgentHistory } from '../tasks/agent-history.ts';
import { Waiting } from '../tasks/waiting.ts';
import { Schedules } from '../schedules/schedules.ts';
import { AgentSpecs } from '../capabilities/agent-spec.ts';
import { PolledRuntimes } from '../machines/polled-runtime.ts';
import { Sessions } from '../sessions/sessions.ts';
import { Asks } from '../asks/asks.ts';
import { AgentSchedules } from '../schedules/agent-schedules.ts';
import { main as runCommand } from '../schedules/schedule-command.ts';
import { Registrations } from '../feishu/registration.ts';
import type { AddressInfo } from 'node:net';
import { Clients } from '../machines/clients.ts';
import { fakeRuntimeConfig, fakeRuntimes } from './fake-runtime.ts';
import { machineRuntime } from '../machines/machine-runtime.ts';
import type { FakeHost, FakeRuntimes } from './fake-runtime.ts';
import type { RuntimeMethods } from '../machines/runtime-client.ts';
import type { AgentRequest, ListedAgent } from '../machines/runtime.ts';
import { fakeHerdrProgram } from '../runtimes/herdr/fake-herdr-program.ts';
import type { App, Binding, Machine, Topic, AgentConfig, Project } from '../store/state.ts';
import type { Call } from '../store/core.ts';
import type { ThreadMessage } from '../feishu/thread-messages.ts';
import type { ScheduleOps } from '../schedules/agent-schedules.ts';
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
  runtimeOf = (channel: object) => ({ channel: fakeChannel(channel) }) as Runtime;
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
    platforms: new Platforms(store, {
      onMessage: (...args) => messages.push(args),
      onUnbound: (...args) => unbound.push(args),
      ...options,
    } as DepsOf<typeof Platforms>),
    close() {
      removeDir(dir);
    },
  };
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
  const registrations = new Registrations(store, {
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
// The bindings of a state file from before projects and agent configurations: the machine, directory, kind and permission mode were their own.
export const oldBinding = (id: string, fields: Record<string, unknown>) => ({
  id,
  name: '飞书群聊',
  appId: 'a',
  chatId: 'oc_' + id,
  requireMention: true,
  enabled: true,
  ...fields,
});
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
    skills: new Skills(store, call as Call),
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
// The fake client of a machine whose runtime is one of rt (see fakeRuntimes): Clients.call as the control plane's runtime calls use it
// (see machine-runtime.ts), with the timeoutMs that the caller asked for, if any.
export const runtimeCall = (rt: FakeRuntimes) =>
  ((m: Machine, method: keyof RuntimeMethods, params: object, options?: { timeoutMs?: number }) => {
    const answer = rt.client(m.id)[method] as (params: object) => Promise<unknown>;
    return answer({ ...params, timeoutMs: options?.timeoutMs });
  }) as Call;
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
// The binding's machine m is machine-b; machines are further machines of the store. The topics reach the runtimes of the machines through
// fake clients, f.rt (see fakeRuntimes), whose own fields are the runtime of m. f.api records the Feishu OpenAPI requests of the topics,
// the COT calls: a COT is created as c<n> in message om_cot_<n>. With cot false Feishu refuses every request, like for an app without the
// scope. restart() reads the state file into a new Topics with the same fakes, as after a Bridge restart. now, when given, is the clock of the
// topics.
// f.downloads records every attachment download as [app id, message id, type, file key, limit]; f.resources[file key], when present,
// answers it, an error by throwing it, else the body is 'data:<file key>' of type image/png. f.stored records every file written as
// [machine id, root, dir, name, body as text], which resolves to its path with ~/ as /home/u/; f.removed every directory removed as
// [machine id, dir]. f.placed records every placement of Bridge's skills as [machine id, directory, agent kind, names of the project's
// skills, number of runtime operations before it]; it resolves to f.fake.placing, by default no skills of others, or rejects with it when
// it is an Error; a promise is waited for first, as for a machine that takes a while to place them.
// The operations of the client that prepare a topic (see ClientApi in link.ts) are faked on whichever machine, and fail like its runtime
// when the machine is down (see FakeHost). f.prepared records prepareWorkspace as [machine id, params, timeoutMs], and its dir is the adopted
// directory, else /ws/<project id> for a shared project and /ws/<project id>/<topic id> for an isolated one; f.dropped records
// removeWorkspace the same way, and f.launched prepareLaunch as [machine id, params], which answers with the model and permission mode
// as flags of the agent, and resumes a session to resume that f.fake.sessions holds, as the client resumes one that it finds on its
// machine (see prepareLaunch in launch.ts). f.fail.prepare, .remove and .launch, when set, make that operation reject with it; f.fail.kept is what
// removeWorkspace reports as branchKept. f.fake.removing, when set, is waited for before removeWorkspace answers, as for a machine that is
// slow to answer. f.model answers askModel from its prompt, by default a PROJECT=NONE line when the prompt asks
// for a project and BRANCH=feat/add-login, as text or an Error to reject with; f.naming records the prompt of each call.
export type TopicOptions = {
  binding?: Partial<Binding>;
  config?: Partial<AgentConfig>;
  project?: Partial<Project>;
  machine?: Partial<Machine>;
  machines?: Machine[];
  cot?: boolean;
  now?: () => number;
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
  fail?: Error;
};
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
};
export function topicFixture({ binding, config, project, machine, machines = [], cot = true, now }: TopicOptions = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-topics-')),
    store = new Store(dir),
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
    launched: unknown[][] = [],
    naming: { prompt: string }[] = [],
    imageReads: [string, string][] = [],
    uploads: Buffer[] = [],
    thread: ThreadFake = { messages: [], chat: [], chainCalls: [], members: [], calls: [], titleReads: [] };
  const fake: Fake = {
    fail: {},
    model: (prompt) => (prompt.includes('PROJECT=') ? 'PROJECT=NONE\n' : '') + 'BRANCH=feat/add-login\n',
    sessions: [],
    images: {},
  };
  store.data.machines = [m, ...machines];
  store.data.projects = [{ ...routeProject, ...project }];
  store.data.agentConfigs = [{ ...routeConfig, ...config }];
  store.data.bindings = [{ ...route, ...binding }];
  store.save();
  const b = store.data.bindings[0];
  let sent = 0,
    cots = 0;
  const reach = (m: Machine) => {
    const { down } = rt.hosts[m.id] ?? rt;
    if (down) throw down instanceof Error ? down : Error(down);
  };
  // Every reply, in a thread or in the main flow of the chat (quote and send, which f.quotes and f.posted record), resolves to the next
  // message id om_bot_<n>. Without runs, only the topics hold agents (see sessions/owners.ts); scheduleFixture adds the runs of its
  // schedules.
  const deps: Omit<DepsOf<typeof Topics>, 'tasks'> & { tasks?: Tasks } = {
    ownerOf: ownerLookup([(machineId, ref) => topics.holding(machineId, ref)]),
    // What a session of the resident agent opens with: what waits on the owner among the topics of the fixture (see waitingOf).
    waiting: () => waitingOf({ store, topics }).view(),
    runtime: machineRuntime(runtimeCall(rt)),
    machine: (id) => {
      const x = store.data.machines.find((y) => y.id === id);
      if (!x) throw Error('机器连接不存在');
      return x;
    },
    // A machine whose runtime is down with the error of a client that is offline has no client connected (see Clients.online).
    online: (m) => {
      const { down } = rt.hosts[m.id] ?? rt;
      return !(down instanceof Error && (down as Thrown).code === 'client_offline');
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
    // The message of the thread or the chat of the test with that id, as Platforms.message reads it.
    message: async (a, messageId) => {
      thread.titleReads.push([a.id, messageId]);
      await null;
      if (thread.fail) throw thread.fail;
      return [...thread.messages, ...thread.chat].find((x) => x.messageId === messageId);
    },
    members: async () => thread.members,
    storeFile: async (m, root, dir, name, body) => {
      stored.push([m.id, root, dir, name, String(body)]);
      await null;
      return root.replace(/^~\//, '/home/u/') + '/' + dir + '/' + name;
    },
    removeDirectory: async (m, dir) => {
      removed.push([m.id, dir]);
      await null;
    },
    placeSkills: async (m, cwd, kind, skills) => {
      placed.push([m.id, cwd, kind, skills, rt.calls.length]);
      await null;
      const placing = await fake.placing;
      if (placing instanceof Error) throw placing;
      return placing || [];
    },
    prepareWorkspace: async (m, params, options) => {
      prepared.push([m.id, params, options?.timeoutMs]);
      await null;
      reach(m);
      if (fake.fail.prepare) throw fake.fail.prepare;
      return {
        dir:
          params.project.adoptedDir ??
          `/ws/${params.project.id}${params.project.workMode === 'isolated' ? '/' + params.topicId : ''}`,
      };
    },
    removeWorkspace: async (m, params, options) => {
      dropped.push([m.id, params, options?.timeoutMs]);
      await null;
      reach(m);
      await fake.removing;
      if (fake.fail.remove) throw fake.fail.remove;
      return { branchKept: Boolean(fake.fail.kept) };
    },
    prepareLaunch: async (m, params) => {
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
    },
    askModel: async (prompt) => {
      naming.push({ prompt });
      await null;
      const r = fake.model(prompt);
      if (r instanceof Error) throw r;
      return r;
    },
    reply: async (a, chatId, rootId, content) => {
      replies.push([a.id, chatId, rootId, content as { card: Card }]);
      return 'om_bot_' + ++sent;
    },
    quote: async (a, chatId, messageId, content) => {
      quotes.push([a.id, chatId, messageId, content as { card: Card }]);
      return 'om_bot_' + ++sent;
    },
    send: async (a, chatId, content) => {
      posted.push([a.id, chatId, content as { card: Card }]);
      return 'om_bot_' + ++sent;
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
    ...(now && { now }),
  };
  // The task core of the topics, on the clock of the topics: the thread sink posts where the topic talks through topics.post, which posts
  // into the topic's thread through topics.reply; tests may replace either. What goes out as the owner waits for the owner's approval, as
  // the policy of server.ts has it, and then goes nowhere, failing with fake.fail.ownerSend when a test sets it.
  const tasks = new Tasks(':memory:', {
    sinks: {
      [threadSinkName]: threadSink({
        store,
        app: deps.app,
        post: (...args) => topics.post(...args),
        members: async () => [],
        // Reads a file of fake.images as the client of the machine would, and uploads as Feishu would: the n-th upload gets the key img_n.
        readImage: async (t, file) => {
          imageReads.push([t.machineId, file]);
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
    now: now ?? Date.now,
  });
  deps.tasks = tasks;
  const topics = new Topics(store, deps as DepsOf<typeof Topics>);
  const send = (msg: Partial<NormalizedMessage>) =>
    topics.handle(allowed, b, {
      senderType: 'user',
      senderId: 'ou_user',
      chatId: 'oc_1',
      rawContentType: 'text',
      ...msg,
    } as NormalizedMessage);
  const restart = () => {
    const s = new Store(dir);
    const restarted: Topics = new Topics(s, {
      ...deps,
      ownerOf: ownerLookup([(machineId, ref) => restarted.holding(machineId, ref)]),
      waiting: () => waitingOf({ store: s, topics: restarted }).view(),
    } as DepsOf<typeof Topics>);
    return { store: s, topics: restarted };
  };
  return {
    dir,
    store,
    rt,
    m,
    topics,
    tasks,
    config: store.data.agentConfigs[0],
    project: store.data.projects[0],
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
    restart,
    close() {
      // Work that a test leaves running, such as the loop of an inbox that a notice ran, has no state file to write any more.
      store.save = () => {};
      void tasks.close();
      removeDir(dir);
    },
  };
}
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
// An agent list with the agents of fixture f as they are, changed by fields.
export const list = (f: { rt: FakeRuntimes }, fields: Partial<ListedAgent>) =>
  f.rt.agents.map((a) => ({ ...a, ...fields }));
export const later = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
// The params of the start of the agent of topic t of the fixture's binding with its default configuration, in directory cwd.
export const startOf = (t: Topic, cwd = '~/work', command = ['--permission-mode', 'default']) => ({
  kind: 'claude',
  name: t.agentName,
  cwd,
  group: '飞书 · 个人助手',
  title: t.title,
  command,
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
// A ready topic whose agent runs in a1, with the COT c1 of its first message om_1 open unless the fixture options refuse it;
// snapshot(seq) is an agent list in which that agent reports replySeq seq. om_1 mentions the bot, as a binding that requires it needs.
export async function readyTopic(options?: TopicOptions) {
  const f = topicFixture(options);
  await f.send({ messageId: 'om_1', content: 'one', mentionedBot: true });
  f.rt.calls.length = 0;
  f.replies.length = 0;
  f.api.length = 0;
  return {
    ...f,
    t: f.store.data.topics[0],
    snapshot: (replySeq: number) => f.rt.agents.map((a) => ({ ...a, replySeq })),
  };
}
// The task of the topic of fixture f as the core has it.
export const taskView = (f: { tasks: Tasks; store: Store }) => f.tasks.get(f.store.data.topics[0].taskId!);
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
// A ready topic whose agent in a1 waits on requests. pending(ids) is an agent list that reports those request ids; cards() the cards
// sent into the thread; value(card,decision) the callback value of a button; click(...) a click by an allowed person; settled() waits for
// the answers that clicks started.
export async function requestTopic(...requests: AgentRequest[]) {
  const f = await readyTopic();
  f.rt.requests['a1'] = requests;
  return {
    ...f,
    pending: (ids = f.rt.requests['a1'].map((r) => r.id), fields: Partial<ListedAgent> = {}) =>
      list(f, { requestIds: ids, ...fields }),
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
    settled: () => Promise.all([...f.topics.requestCards.answering.values(), ...f.topics.adoption.answering.values()]),
  };
}
// The prompts that the agents of fixture f were given, in order.
export const promptsOf = (f: { rt: FakeRuntimes }) =>
  f.rt.calls.filter((c) => c[0] === 'prompt').map((c) => c[1].text as string);
// Adoption. On machine-b (machine m), besides the ready bridge topic om_1 in a1 with its open COT c1, workspace w2 (herdr) holds: in tab 1, a
// Claude with the Herdr name review, a session and two retained replies in the pane labelled 示例重构; in tab 出题, a Codex attached to its
// background app-server without a session or replies in a pane without a label; and a pane without an agent. machine-a cannot be reached, machine-c
// runs no agent and the disconnected machine-d is left out.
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
  return {
    ...f,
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
    settled: () => Promise.all([...f.topics.requestCards.answering.values(), ...f.topics.adoption.answering.values()]),
    // Sends /adopt, which mentions the bot, and submits agent adopt on its picker, which is reply om_bot_<n>.
    async adopt(rootId: string, adopt: unknown, n = 1) {
      await f.send({ messageId: rootId, content: '/adopt', mentionedBot: true });
      f.topics.click(allowed, {
        messageId: 'om_bot_' + n,
        chatId: 'oc_1',
        operator: { openId: 'ou_user' },
        action: { tag: 'button', name: 'submit', value: { adopt: true, render: n }, formValue: formValue(adopt) },
      } as Click);
      await Promise.all([...f.topics.requestCards.answering.values(), ...f.topics.adoption.answering.values()]);
      return f.store.data.topics.find((t) => t.rootId === rootId);
    },
  };
}
// The AgentHistory of fixture f (see norn task agents and history): it lists the agents of the fake runtime, the holders of the agents are
// those of the topics of f (see Topics.ownerOf), the background asks are those of f.asks (none without it), every machine that the runtime
// reaches is online, and reading a transcript fails, unless overrides say otherwise.
export function agentHistoryOf(
  f: {
    store: Store;
    topics: Topics;
    tasks: Tasks;
    rt: FakeRuntimes;
    deps: { online: (m: Machine) => boolean };
    asks?: Asks;
  },
  overrides: Partial<DepsOf<typeof AgentHistory>> = {},
) {
  return new AgentHistory(f.store, {
    topics: f.topics,
    asks: { described: async (id) => f.asks?.described(id), transcriptOf: async (id) => f.asks?.transcriptOf(id) },
    tasks: f.tasks,
    agentsOf: () => f.rt.agents,
    online: f.deps.online,
    ownerOf: (machineId, ref) => f.topics.ownerOf(machineId, ref),
    readTranscript: async () => {
      throw Error('no transcript in this test');
    },
    ...overrides,
  });
}
// What waits on the owner and what the owner waits on (see norn task waiting) over the topics of fixture f: their stuck agents and unanswered
// request cards, and the stuck agents of the background asks of f.asks; the open topics of the direct chats and the requests of norn task ask, those in a chat and those in the background of
// f.asks, when it has them. A fixture without Messages and agent schedules has no drafts and no schedule cards to list.
export function waitingOf(f: { store: Store; topics: Topics; asks?: Asks }) {
  return new Waiting(f.store, {
    onOwner: [
      () => f.topics.requestCards.stuckAgents(),
      () => f.topics.requestCards.waitingCards(),
      async () => (await f.asks?.stuckAgents()) ?? [],
    ],
    ownerOn: [
      () => f.topics.handovers.openInDirectChats(),
      () => f.topics.handovers.unansweredAsks(),
      async () => (await f.asks?.unanswered()) ?? [],
    ],
    ownerOf: (machineId, ref) => f.topics.ownerOf(machineId, ref),
    readyTopic: (owner) => f.topics.readyTopic(owner),
  });
}
// The runs of automation tasks and the sessions that the agent tasks of a fixture without schedules see: no agent does a run and no session
// holds an agent, so norn task end from an agent without a topic is refused, and nothing is handed over when an agent binds itself.
export const noRuns: Pick<Schedules, 'handOver'> = { handOver: (_owner, link) => link() };
export const noSessions = {
  holding: () => undefined,
  end: async () => {
    throw Error('no session in this fixture');
  },
};
// The background asks that the agent tasks of a fixture without them see: there are none, and nothing asks in the background.
export const noAsks: Pick<Asks, 'ask' | 'continue' | 'find' | 'ownedBy'> = {
  ask: () => {
    throw Error('no background asks in this fixture');
  },
  continue: async () => {
    throw Error('no background asks in this fixture');
  },
  find: () => undefined,
  ownedBy: () => undefined,
};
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
  const api = new AgentTasks(f.store, {
    topics: f.topics,
    lifecycle: f.topics.lifecycle,
    adoption: f.topics.adoption,
    handovers: f.topics.handovers,
    tasks: f.tasks,
    history: agentHistoryOf(f),
    waiting: waitingOf(f),
    runs: noRuns,
    sessions: noSessions,
    asks: noAsks,
    ownerOf: (machineId, ref) => f.topics.ownerOf(machineId, ref),
    app: f.deps.app,
    online: f.deps.online,
    send: async (a, chatId, content) => {
      if (post.failing) throw post.failing;
      posted.push([a.id, chatId, (content as { card: object }).card]);
      return 'om_root_' + posted.length;
    },
  });
  return {
    ...f,
    api,
    posted,
    post,
    bind: (request: object) =>
      api.call(f.m, 'bind', { agent: 'w2:p1', chat: '个人助手', title: '整理周报', ...request }),
    open: (request: object) =>
      api.call(f.m, 'open', {
        agent: 'w2:p1',
        chat: '个人助手',
        title: '修登录问题',
        prompt: '把登录页的报错修掉',
        ...request,
      }),
  };
}
export const at = (iso: string) => Date.parse(iso);
// The agent specs of the capability layer over the machine operations of topic fixture f, which record what they do in f.prepared, f.placed
// and f.dropped, with the projects of its store and no knowledge bases.
export function agentSpecsOf(f: Pick<ReturnType<typeof topicFixture>, 'topics' | 'store'>) {
  return new AgentSpecs({
    prepareWorkspace: f.topics.prepareWorkspace,
    removeWorkspace: f.topics.removeWorkspace,
    placeSkills: f.topics.placeSkills,
    knowledgeForProject: () => [],
    machine: f.topics.machine,
    project: (id) => f.store.data.projects.find((p) => p.id === id),
  });
}
// The session layer of topic fixture f as the control plane builds it (see server.ts): the polled runtime over the fixture's runtime f.rt,
// the sessions on it and the agent specs of the capability layer, with their records in tasks.db of the fixture's state directory and the
// clock now. observe() hands the list of each machine of f.rt to the polled runtime, as the control plane's poll does; rebuild() stops the
// sessions and builds all of it again over the same records, as a restart of the control plane does. runtimes, sessions and agentSpecs are
// the latest that were built.
export function sessionStack(
  f: Pick<ReturnType<typeof topicFixture>, 'dir' | 'topics' | 'store' | 'rt'>,
  now: () => number,
) {
  const database = path.join(f.dir, 'tasks.db');
  const build = () => {
    const runtimes = new PolledRuntimes({
      runtime: f.topics.runtime,
      prepareLaunch: f.topics.prepareLaunch,
      machine: f.topics.machine,
      database,
      now,
    });
    const sessions = new Sessions({ runtime: (machine) => runtimes.of(machine), database, now });
    return { runtimes, sessions, agentSpecs: agentSpecsOf(f) };
  };
  const stack = {
    ...build(),
    database,
    async observe() {
      for (const m of f.store.data.machines) await stack.runtimes.observe(m, (f.rt.hosts[m.id] ?? f.rt).agents);
    },
    async rebuild() {
      await stack.sessions.stop();
      Object.assign(stack, build());
    },
  };
  return stack;
}
// Schedules over the topics of a topic fixture (see topicFixture), with the clock of both at f.clock.now, which f.at(iso) sets, and their
// runs on the session layer of sessionStack. f.posted records every message the bot posts into a chat outside a thread as [app id, chat id,
// content], which resolves to the next om_post_<n>; with f.postFails set it rejects with that error instead.
// f.poll() hands the runtime's lists to the polled runtime, as the control plane's poll does, and waits until the sessions and the schedules
// have taken what follows; f.tick() is the 10-second tick of both. f.restartRuns(between) stops the schedules and the session layer and
// builds them again over the same records, as a restart of the control plane does, running between before they start. f.schedules,
// f.sessions, f.runtimes and f.agentSpecs are the latest that were built.
export function scheduleFixture(options: TopicOptions = {}) {
  // postFails, when a test sets it, is what a post of the bot into the chat fails with.
  const clock = { now: at('2026-11-06T08:00:00+08:00') },
    f: ReturnType<typeof topicFixture> & {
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
  const stack = sessionStack(f, now);
  const build = () =>
    new Schedules(f.store, {
      topics: f.topics,
      lifecycle: f.topics.lifecycle,
      sessions: stack.sessions,
      agents: stack.agentSpecs,
      askModel: f.topics.askModel,
      machine: f.topics.machine,
      online: f.topics.online,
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
  stack.sessions.start();
  schedules.start();
  f.topics.ownerOf = ownerLookup([
    (machineId, ref) => f.topics.holding(machineId, ref),
    (machineId, ref) => schedules.holding(machineId, ref),
  ]);
  f.topics.findScheduleMessage = (bindingId, ids) => schedules.findSentMessage(bindingId, ids);
  const settle = () => schedules.settled();
  const close = f.close;
  // The getters keep naming the latest that were built; Object.assign would copy what they are now.
  Object.defineProperties(f, {
    schedules: { get: () => schedules },
    sessions: { get: () => stack.sessions },
    runtimes: { get: () => stack.runtimes },
    agentSpecs: { get: () => stack.agentSpecs },
  });
  const current = f as typeof f & {
    schedules: Schedules;
    sessions: Sessions;
    runtimes: PolledRuntimes;
    agentSpecs: AgentSpecs;
  };
  return Object.assign(current, {
    posted,
    clock,
    at: (iso: string) => {
      clock.now = at(iso);
    },
    settle,
    async poll() {
      await stack.observe();
      await settle();
    },
    async tick() {
      await stack.sessions.tick();
      await schedules.tick();
      await settle();
    },
    async restartRuns(between?: () => void) {
      schedules.stop();
      await stack.rebuild();
      between?.();
      schedules = build();
      stack.sessions.start();
      schedules.start();
      await settle();
    },
    close() {
      schedules.stop();
      void stack.sessions.stop();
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
// opens a ready topic.
export function agentFixture(options: TopicOptions = {}) {
  const f = scheduleFixture(options);
  const deps: DepsOf<typeof AgentSchedules> = {
    topics: f.topics,
    ownerOf: (machineId, ref) => f.topics.ownerOf(machineId, ref),
    schedules: f.schedules,
    app: fixtureApp,
    updateCard: (...args) => f.topics.updateCard(...args),
    now: () => f.clock.now,
  };
  const agents = new AgentSchedules(f.store, deps);
  return Object.assign(f, {
    agents,
    deps,
    // The answer, read as JSON.
    // The answer of an operation (see ScheduleOps), none for another.
    call: <K extends string>(op: K, fields: Record<string, unknown> = {}, t = f.store.data.topics[0]) =>
      agents.call(f.m, op, { agent: t.agent, ...fields }) as Promise<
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
    requests.push([req.method, req.url, req.headers['content-type'], body]);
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
export async function bridgeServer(state: string, port: number, env: Record<string, string> = {}) {
  const server = spawn(process.execPath, ['server/server.ts'], {
    cwd: bridgeDir,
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
  const clients = new Clients(store, options),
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
// operations of the control plane through it (see machine-runtime.ts) and ops its other operations (see operations in core.ts).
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
// norn task ask: the agent of a ready topic A asks a bound chat for work, and the asked topic B gives its final replies and its failures back.
// Besides the groups that A may ask, the owner's direct chat (私聊) is bound, the projects webapp and notes exist, and a configuration is on
// machine-d, which is disabled, so that a request can name a project and an agent configuration as open does, and be refused one.
// f.t is A, whose agent is free; the bot posts roots as om_root_<n>, recorded in f.posted as [app id, chat id, card]; f.ask(request) and
// f.again(request) are the two requests as norn task sends them from A's agent; f.asked() resolves to the topic that the latest request
// opened, once its start went through; f.says(b, seq, text) makes the agent of b reply, as an agent list reports it; f.naming records
// what routing asked the model since.
// A request without a chat is a background ask (see asks/asks.ts), on the session layer of sessionStack: f.asks, f.sessions and f.runtimes
// are the latest that were built. f.poll() hands the runtime's lists to the polled runtime and waits until the sessions and the asks have
// taken what follows; f.tick() is the 10-second tick of both; f.restartAsks(between) stops them and builds them again over the same records,
// as a restart of the control plane does, running between before they start, while f.restart() still builds the topics again (see
// readyTopic); f.later(ms) moves the clock of the topics, the sessions and the asks on by ms.
export async function askFixture() {
  const clock = { offset: 0 };
  const now = () => Date.now() + clock.offset;
  const f = await readyTopic({ now });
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
  const stack = sessionStack(f, now);
  const buildAsks = () =>
    new Asks(f.store, {
      sessions: stack.sessions,
      agents: stack.agentSpecs,
      topics: f.topics,
      askModel: f.topics.askModel,
      online: f.deps.online,
      now,
    });
  let asks = buildAsks();
  stack.sessions.start();
  asks.start();
  f.topics.ownerOf = ownerLookup([
    (machineId, ref) => f.topics.holding(machineId, ref),
    (machineId, ref) => asks.holding(machineId, ref),
  ]);
  const withAsks = Object.defineProperties(f, {
    asks: { get: () => asks },
    sessions: { get: () => stack.sessions },
    runtimes: { get: () => stack.runtimes },
  }) as typeof f & { asks: Asks; sessions: Sessions; runtimes: PolledRuntimes };
  const api = new AgentTasks(f.store, {
    topics: f.topics,
    lifecycle: f.topics.lifecycle,
    adoption: f.topics.adoption,
    handovers: f.topics.handovers,
    tasks: f.tasks,
    history: agentHistoryOf(withAsks),
    waiting: waitingOf(withAsks),
    runs: noRuns,
    get sessions() {
      return stack.sessions;
    },
    get asks() {
      return asks;
    },
    ownerOf: (machineId, ref) => f.topics.ownerOf(machineId, ref),
    app: (id) => f.topics.app(id),
    online: f.deps.online,
    send: async (a, chatId, content) => {
      if (post.failing) throw post.failing;
      posted.push([a.id, chatId, (content as { card: object }).card]);
      return 'om_root_' + posted.length;
    },
  });
  const settle = () => asks.settled();
  const close = f.close;
  const free = async (fields: Partial<ListedAgent> = {}) => {
    Object.assign(agent, { status: 'idle', stateSeq: agent.stateSeq + 1, ...fields });
    await f.topics.sync(f.m, f.rt.agents);
  };
  await free();
  f.rt.calls.length = 0;
  f.naming.length = 0;
  // What the asking topic sent to Feishu until now, its first message marked and its turn's COT done, is not what a test looks at.
  for (const sent of [f.replies, f.quotes, postedByTopics, f.reacted, f.unreacted, f.updated, f.api]) sent.length = 0;
  const g = Object.assign(withAsks, {
    agent,
    api,
    posted,
    post,
    free,
    settle,
    async poll() {
      await stack.observe();
      await settle();
    },
    async tick() {
      await stack.sessions.tick();
      await asks.tick();
      await settle();
    },
    async restartAsks(between?: () => void) {
      asks.stop();
      await stack.rebuild();
      between?.();
      asks = buildAsks();
      stack.sessions.start();
      asks.start();
      await settle();
    },
    later(ms: number) {
      clock.offset += ms;
    },
    close() {
      asks.stop();
      void stack.sessions.stop();
      close();
    },
    ask: (request: object = {}) =>
      api.call(f.m, 'ask', {
        agent: 'a1',
        chat: '评审群',
        title: '评审 MR',
        text: '请评审 MR !12',
        ...request,
      }),
    again: (request: object = {}) => api.call(f.m, 'continue', { agent: 'a1', topic: '', text: '继续', ...request }),
    async asked() {
      const b = f.store.data.topics.at(-1)!;
      await f.topics.queue(b, async () => {});
      return b;
    },
    list: () => f.rt.agents,
    // The agent of topic b writes reply seq, which the runtime reports with the agent from then on, to a list and to a prompt alike.
    async says(b: Topic, seq: number, text: string) {
      (f.rt.replies[b.agent] ??= []).push({ seq, text });
      const agent = f.rt.agents.find((x) => x.ref === b.agent);
      if (agent) agent.replySeq = seq;
      await f.topics.sync(f.m, g.list());
    },
    prompts: (agent: string) =>
      f.rt.calls.filter((c) => c[0] === 'prompt' && c[1].agent === agent).map((c) => String(c[1].text)),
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
  return g;
}
// The resident agent of a direct chat (see Binding.resident and resident.ts). The fixture is the owner's direct chat with the resident on,
// in project p with configuration c; clock.now is the clock of the topics, which a test moves. Times are local times of the control plane,
// like the 04:00 at which a session ends.
export const localTime = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute).getTime();
export const residentSetting = { projectId: 'p', agentConfigId: 'c' };
export function residentFixture(binding: Partial<Binding> = { resident: residentSetting }) {
  const clock = { now: localTime(7, 10) };
  const f = topicFixture({ binding: { ...direct, ...binding }, now: () => clock.now });
  return { ...f, clock };
}
// The agents of fixture f as a list reports them once the turn that a prompt started has ended, with stateSeq and the reply of seq
// replySeq, if any.
export const turnEndedList = (f: { rt: FakeRuntimes }, stateSeq: number, replySeq?: number) =>
  list(f, { status: 'idle', stateSeq, ...(replySeq != null && { replySeq }) });
// The prompts that agent got in fixture f, in order.
export const promptsTo = (f: { rt: FakeRuntimes }, agent: string) =>
  f.rt.calls.filter((c) => c[0] === 'prompt' && c[1].agent === agent).map((c) => String(c[1].text));
// norn task open, from the side of the topic that opens: the agent may name the project and the agent configuration of the new topic, and
// Bridge tells the opening topic when the opened one ends its task, waits in the terminal, exits or cannot start. The fixture is askFixture,
// whose direct chat, projects and configurations open can name as well. f.t is the opening topic; f.open(request) opens a topic as its
// agent, by default in the direct chat, and resolves to the new topic once its start went through. f.agentOf(t) is the agent of topic t as
// the runtime lists it, which a test changes before f.sync(); f.notices() are the texts that wait for the agent of f.t, and
// f.progressLogs() the log lines of what was not given to it.
export const openedHeading = (title: string, id: string) => `[Bridge] 你开的话题「${title}」（话题 ID ${id}）`;
export const openedExited = (title: string, id: string) =>
  `${openedHeading(title, id)}：Agent 意外退出了，任务还没有结束。所有者在那个话题里再发一条消息，Bridge 会重新启动它。`;
export async function openerFixture() {
  const f = await askFixture();
  return {
    ...f,
    async open(request: object = {}) {
      await f.api.call(f.m, 'open', { agent: 'a1', title: '修登录', prompt: '把登录页的报错修掉', ...request });
      return f.asked();
    },
    agentOf: (t: Topic) => f.rt.agents.find((x) => x.ref === t.agent)!,
    sync: () => f.topics.sync(f.m, f.list()),
    notices: () => (f.t.handbacks ?? []).map((h) => h.text),
    progressLogs: () => f.store.data.logs.filter((l) => l.kind === '话题进展').map((l) => [l.level, l.message]),
  };
}
// The resident agent as the topic that opens: residentFixture with the agent tasks, whose bot posts roots as om_root_<n>; f.settled(t)
// resolves to topic t once what its queue holds is done.
export function residentOpener() {
  const f = residentFixture();
  const api = new AgentTasks(f.store, {
    topics: f.topics,
    lifecycle: f.topics.lifecycle,
    adoption: f.topics.adoption,
    handovers: f.topics.handovers,
    tasks: f.tasks,
    history: agentHistoryOf(f),
    waiting: waitingOf(f),
    runs: noRuns,
    sessions: noSessions,
    asks: noAsks,
    ownerOf: (machineId, ref) => f.topics.ownerOf(machineId, ref),
    app: f.deps.app,
    online: f.deps.online,
    send: async () => 'om_root_' + f.store.data.topics.length,
  });
  const settled = async (t: Topic) => {
    await f.topics.queue(t, async () => {});
    return t;
  };
  return { ...f, api, settled };
}
// The texts that wait in the inbox of the resident agent of fixture f, in order.
export const waitingFor = (f: { store: Store }) =>
  (f.store.data.residentInboxes[0]?.items ?? []).map((item) =>
    item.kind === 'message' ? item.message.content : item.text,
  );
// Removes a test directory. A process that was just stopped, or a child of it, can still be writing into the directory while it goes,
// which makes the removal fail with ENOTEMPTY or EBUSY; Node retries those two errors when it is given maxRetries, so a short wait is
// enough. Wait for the processes of the test to exit before calling this; the retries only cover what that cannot.
export function removeDir(dir: string) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
}
