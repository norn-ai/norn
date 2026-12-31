import type { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Permissions, type ReturnedSecret } from './permissions.ts';
import { OwnerLogins } from './owner-login.ts';
import { openPlatformUrl } from './auth-http.ts';
import { LongConnectionAgent } from './long-connection.ts';
import { createLarkChannel, type registerApp } from '@larksuite/channel';
import type {
  LarkChannel,
  LarkChannelOptions,
  NormalizedMessage,
  CardActionEvent,
  CardActionResponse,
} from '@larksuite/channel';
import { text, uuid, enqueue, isRecord } from '../store/core.ts';
import type { Store } from './storage.ts';
import { registerCommands } from '../topics/commands.ts';
import { isBotMessage, isOwner, membersOpenTopics, openToMembers } from '../topics/access.ts';
import type { App, AppDomain, Binding, SeenBot, UnboundGroupDefault } from './contracts.ts';
import type { TriggerMessage } from '../schedules/contracts.ts';
import type { Click } from './request-cards.ts';
import type { Attachment } from './attachments.ts';
import { threadMessageOf } from './thread-messages.ts';
import type { FeishuMessage, ThreadMessage } from './thread-messages.ts';
import { retryWindowMs } from './received-messages.ts';
import type { ReceivedMessages } from './received-messages.ts';
const avatarLimit = 1024 * 1024;
// How many messages of a chat are read to find the replies of one chain (see Platforms.replyChain).
const maxScanned = 500;
// The domain of an app from what the caller gave: lark, or an https address (a host with an optional port, nothing after it) kept without
// a trailing slash. Anything else is Feishu, except text that looks like an address and is not one of these, which is refused.
function domainOf(value: unknown): AppDomain {
  if (value === 'lark') return 'lark';
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value)) return 'feishu';
  const bad = Error('自定义域名请填写 https 地址，例如 https://open.example.com');
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw bad;
  }
  if (url.protocol !== 'https:' || url.pathname !== '/' || url.search || url.hash || url.username || url.password)
    throw bad;
  return url.origin as AppDomain;
}
// Feishu codes of a call that the app has no scope for.
const missingScope = [99991672, 99991640];
// What the note of an image says when Feishu refuses the upload for want of the permission.
export const missingImagePermission = '应用缺少权限 im:resource，请所有者在飞书开发者后台开通并发布新版本';
// An OpenAPI call that the SDK does not cover, through the raw client of channel. Resolves to the data of a response with code 0, or to the
// body of one without that envelope; rejects with Feishu's code otherwise, also for an HTTP error status, which the client throws with the
// body attached.
export type OpenApiOptions = Parameters<LarkChannel['rawClient']['request']>[0];
// Feishu's data, as it arrives.
export type OpenApi = (options: OpenApiOptions) => Promise<any>;
export async function openApi(channel: LarkChannel, options: OpenApiOptions) {
  let d;
  try {
    d = await channel.rawClient.request(options);
  } catch (e) {
    if (e.response?.data?.code == null) throw e;
    d = e.response.data;
  }
  if (d?.code != null && d.code !== 0)
    throw Object.assign(Error(`飞书接口错误 ${d.code}：${d.msg || ''}`), { code: d.code });
  return d?.data ?? d;
}
// Feishu's codes for a call whose root message was already withdrawn: creating a COT under it answers 10011 (see createCot in cot.ts),
// replying under it one of 230011, 230017 or 230020. Some answers carry no business code at all, only an HTTP 400 whose body says "The
// message was withdrawn" in English, so isRootWithdrawn also checks the message text, in whichever field carries it: the message of an
// error that openApi already unwrapped into its own {飞书接口错误 code：msg} shape, or the raw response body of one it could not (see
// openApi, which rethrows as it came when the body has no numeric code).
const withdrawnRootCodes = new Set([10011, 230011, 230017, 230020]);
export function isRootWithdrawn(e: unknown): boolean {
  const code = (e as { code?: unknown } | null)?.code;
  if (typeof code === 'number' && withdrawnRootCodes.has(code)) return true;
  const message = [
    (e as { message?: unknown } | null)?.message,
    (e as { response?: { data?: { msg?: unknown } } } | null)?.response?.data?.msg,
  ].find((m): m is string => typeof m === 'string');
  return message != null && /withdrawn/i.test(message);
}
// Raster types only: an SVG can carry script and avatars are served from the console's own origin.
const avatarTypes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
// SDK event IDs can be identical when a message mentions two apps. Keep their caches separate.
export function channelCache(): NonNullable<LarkChannelOptions['cache']> {
  const entries = new Map<string, { value: unknown; expires: number }>();
  return {
    async get(key, options = {}) {
      const k = JSON.stringify([options.namespace || '', String(key)]),
        entry = entries.get(k);
      if (!entry) return;
      if (entry.expires <= Date.now()) {
        entries.delete(k);
        return;
      }
      return entry.value;
    },
    async set(key, value, expire = Infinity, options = {}) {
      const k = JSON.stringify([options.namespace || '', String(key)]);
      entries.delete(k);
      entries.set(k, { value, expires: expire });
      while (entries.size > 10000) entries.delete(entries.keys().next().value!);
      return true;
    },
  };
}
export function normalizeApp(
  b: {
    name?: unknown;
    appId?: unknown;
    appSecret?: unknown;
    domain?: unknown;
    allowedUsers?: unknown;
    [field: string]: unknown;
  },
  old: Partial<App> = {},
): App {
  const appId = text(b.appId, 100);
  if (!/^cli_[a-zA-Z0-9]+$/.test(appId)) throw Error('App ID 应以 cli_ 开头');
  const allowedUsers = Array.isArray(b.allowedUsers) ? [...new Set(b.allowedUsers)] : [];
  if (allowedUsers.some((x) => typeof x !== 'string' || !/^ou_[a-zA-Z0-9]+$/.test(x)))
    throw Error('允许操作的用户请填写 open_id（ou_…）');
  const secret = b.appSecret ? text(b.appSecret, 400) : old.appId === appId ? old.appSecret : '';
  if (!secret) throw Error('请填写 App Secret');
  return {
    id: old.id || uuid(),
    name: text(b.name, 60),
    appId,
    appSecret: secret,
    domain: domainOf(b.domain),
    allowedUsers,
    enabled: false,
    verifiedAt: null,
  };
}
// What a binding is made of, every field still to be checked: the defaults of its chat. name is the chat's name in Feishu.
export type BindingFields = {
  name?: unknown;
  defaultProjectId?: unknown;
  agentConfigId?: unknown;
  requireMention?: unknown;
  access?: unknown;
  enabled?: unknown;
  resident?: unknown;
  [field: string]: unknown;
};
type BindingData = Pick<Store['data'], 'projects' | 'agentConfigs'> & { bindings: readonly Binding[] };
// The default project of a binding of a chat of chatType, once checked: a group has a project that exists and a direct chat has none. One
// that does not exist is refused with the code unknown_project, which a caller of the API reads (see ApiTopics).
function defaultProject(
  chatType: Binding['chatType'],
  projectId: unknown,
  data: BindingData,
): Pick<Binding, 'defaultProjectId'> {
  if (chatType === 'p2p') {
    if (projectId != null && projectId !== '') throw Error('私聊不固定项目');
    return {};
  }
  const project = data.projects.find((p) => p.id === projectId);
  if (!project) throw Object.assign(Error('项目不存在'), { code: 'unknown_project' });
  return { defaultProjectId: project.id };
}
// The access of a binding of a chat of chatType as the binding stores it, from what the caller gave: owner (or none) leaves it out, members
// opens a group to its members, and replies lets them talk in the topics that an owner opened (see Binding.access). Anything else is
// refused, and so is opening a direct chat either way.
function accessOf(chatType: Binding['chatType'], access: unknown): Pick<Binding, 'access'> {
  if (access == null || access === 'owner') return {};
  if (access !== 'members' && access !== 'replies') throw Error('字段无效：access');
  if (chatType === 'p2p') throw Error('私聊不能对群成员开放');
  return { access };
}
// The agent configuration that a binding of a chat of chatType fixes, once checked, given the access it will have: a group's may fix one
// that exists, null or an empty id leaves it routed, and a direct chat cannot fix one. A group whose members open topics (see
// membersOpenTopics) only fixes a configuration that is open to members, because a topic that a member opens never runs as another (see
// startableConfigs). One where only the owners open topics (replies) fixes any: which configuration a topic runs as goes by who opened it.
function fixedAgentConfig(
  chatType: Binding['chatType'],
  access: Binding['access'],
  configId: unknown,
  data: BindingData,
): Pick<Binding, 'agentConfigId'> {
  if (configId == null || configId === '') return {};
  if (chatType === 'p2p') throw Error('私聊不固定 Agent 配置');
  const config = data.agentConfigs.find((c) => c.id === configId);
  if (!config) throw Error('Agent 配置不存在');
  if (config.apiOnly) throw Error('「只给接口运行用」的 Agent 配置不能固定给群');
  if (membersOpenTopics({ chatType, access }) && !config.openToMembers)
    throw Error('这个群允许群成员说话，只能固定对群成员开放的 Agent 配置');
  return { agentConfigId: config.id };
}
// The resident agent of a binding of a chat of chatType as the binding stores it (see Binding.resident), from what the caller gave: a
// project and an agent configuration that exist, both or neither. Nothing, null, or an object with neither leaves it out; only a direct
// chat may have one, since the owner alone talks there.
function residentOf(chatType: Binding['chatType'], resident: unknown, data: BindingData): Pick<Binding, 'resident'> {
  if (resident == null) return {};
  if (typeof resident !== 'object' || Array.isArray(resident)) throw Error('字段无效：resident');
  const { projectId, agentConfigId } = resident as { projectId?: unknown; agentConfigId?: unknown };
  const project = projectId != null && projectId !== '';
  const config = agentConfigId != null && agentConfigId !== '';
  if (!project && !config) return {};
  if (chatType !== 'p2p') throw Error('群聊不能设置常驻 Agent');
  if (!project || !config) throw Error('常驻 Agent 要同时选项目和 Agent 配置');
  if (!data.projects.some((p) => p.id === projectId)) throw Error('项目不存在');
  const configured = data.agentConfigs.find((c) => c.id === agentConfigId);
  if (!configured) throw Error('Agent 配置不存在');
  if (configured.apiOnly) throw Error('「只给接口运行用」的 Agent 配置不能做常驻 Agent');
  return { resident: { projectId: projectId as string, agentConfigId: agentConfigId as string } };
}
// A binding routes one chat of an app to a default project, a group's; every topic in that chat gets an agent of its own, whose
// configuration routing picks (see Lifecycle.route), unless the binding fixes one. app, chat and its type come from Feishu, never from the
// client, and a direct chat needs no mention. A group whose caller gives no access takes the one that its app sets for new groups (see
// App.unboundGroups); this is the one place that applies it, so that every way of making a binding follows the setting.
export function normalizeBinding(
  b: BindingFields,
  chat: { appId: string; chatId: string; chatType: Binding['chatType'] },
  data: BindingData & { apps: readonly Readonly<App>[] },
): Binding {
  if (data.bindings.some((x) => x.appId === chat.appId && x.chatId === chat.chatId))
    throw Error('该聊天已有绑定，请先移除旧绑定');
  const appDefault =
    chat.chatType === 'group' ? data.apps.find((a) => a.id === chat.appId)?.unboundGroups?.access : undefined;
  const access = accessOf(chat.chatType, b.access ?? appDefault);
  return {
    id: uuid(),
    name: text(b.name, 60),
    appId: chat.appId,
    chatId: chat.chatId,
    chatType: chat.chatType,
    requireMention: chat.chatType === 'group' && b.requireMention !== false,
    enabled: true,
    ...access,
    ...defaultProject(chat.chatType, b.defaultProjectId, data),
    ...fixedAgentConfig(chat.chatType, access.access, b.agentConfigId, data),
    ...residentOf(chat.chatType, b.resident, data),
  };
}
// Creates the binding that b describes for chat and stores it.
export function addBinding(store: Store, b: BindingFields, chat: Parameters<typeof normalizeBinding>[1]) {
  const binding = normalizeBinding(b, chat, store.data);
  store.data.bindings.push(binding);
  store.save();
  store.log('会话绑定', `${binding.name} → ${bindingTarget(binding, store.data)}`);
  return binding;
}
// The name of a binding for a chat of chatType whose name in Feishu is name: a direct chat has none and is called 私聊; a group keeps its
// name, cut to the length of a name, and is called 群聊 while Bridge does not know it.
export function chatLabel(chatType: Binding['chatType'], name?: unknown) {
  if (chatType === 'p2p') return '私聊';
  let label = '';
  for (const c of typeof name === 'string' ? name.trim() : '') {
    if ((label + c).length > 60) break;
    label += c;
  }
  return label || '群聊';
}
// The name that a binding of group chatId of app a gets: its name in Feishu, which the bot reads through chatName, else 群聊 with a log
// line when it cannot, for example because the bot is not in the group yet. Never rejects.
export async function groupLabel(
  store: Pick<Store, 'log'>,
  chatName: (a: App, chatId: string) => Promise<string | undefined>,
  a: App,
  chatId: string,
) {
  try {
    return chatLabel('group', await chatName(a, chatId));
  } catch (e) {
    store.log('会话绑定', `${a.name}：未能读取群名称，${e.message}`, 'error');
    return chatLabel('group');
  }
}
// What a binding sends its topics to, as people read it: a group's project, or for a direct chat that the project is chosen per task.
export function bindingTarget(b: Binding, data: Pick<Store['data'], 'projects'>) {
  if (!b.defaultProjectId) return '按任务自动选择';
  return data.projects.find((p) => p.id === b.defaultProjectId)?.name ?? '?';
}
// Changes the defaults of a binding: the project (a group's), the agent configuration it fixes (null or an empty id lets the chat be
// routed again), whether a group needs the mention, who may write to the bot in a group (access), the resident agent of a direct chat
// (null turns it off) and whether the binding is on. A field
// that b lacks stays as it is, and nothing else changes: the name follows Feishu, the chat is fixed. Topics already open keep the project and
// configuration they started with. Nothing changes when a field is invalid, which includes a combination that the fields make: the
// configuration is checked against the access that the binding will have.
export function changeBinding(binding: Binding, b: BindingFields, data: BindingData) {
  const given = (k: keyof BindingFields) => Object.hasOwn(b, k);
  const next = defaultProject(
    binding.chatType,
    given('defaultProjectId') ? b.defaultProjectId : binding.defaultProjectId,
    data,
  );
  for (const k of ['requireMention', 'enabled'] as const)
    if (given(k) && typeof b[k] !== 'boolean') throw Error('字段无效：' + k);
  const access = given('access') ? accessOf(binding.chatType, b.access) : undefined;
  const nextAccess = access ? access.access : binding.access;
  const config = fixedAgentConfig(
    binding.chatType,
    nextAccess,
    given('agentConfigId') ? b.agentConfigId : binding.agentConfigId,
    data,
  );
  const resident = given('resident') ? residentOf(binding.chatType, b.resident, data) : undefined;
  if (next.defaultProjectId) binding.defaultProjectId = next.defaultProjectId;
  if (config.agentConfigId) binding.agentConfigId = config.agentConfigId;
  else delete binding.agentConfigId;
  if (given('requireMention') && binding.chatType === 'group') binding.requireMention = b.requireMention as boolean;
  if (access) {
    if (access.access) binding.access = access.access;
    else delete binding.access;
  }
  if (given('enabled')) binding.enabled = b.enabled as boolean;
  if (resident) {
    if (resident.resident) binding.resident = resident.resident;
    else delete binding.resident;
  }
}
// What App.unboundGroups is made of, once checked, from what the console or an API caller gave: who may @ the bot in a new group, and, for a
// group that binds itself, its default project and the agent configuration it fixes, under exactly the same checks as a binding's own fields
// of the same name (see defaultProject, accessOf and fixedAgentConfig above), since the binding that comes of them is a group binding in
// every other respect. A configuration is only fixed together with a project, because without one no binding is made automatically and the
// binding card fixes none. Nothing to set is no setting.
export type UnboundGroupsFields = { projectId?: unknown; agentConfigId?: unknown; access?: unknown };
export function normalizeUnboundGroups(b: UnboundGroupsFields, data: BindingData): App['unboundGroups'] {
  const access = accessOf('group', b.access);
  if (b.projectId == null) {
    if (b.agentConfigId != null && b.agentConfigId !== '') throw Error('固定 Agent 配置要同时选默认项目');
    return access.access && { access: access.access };
  }
  const project = defaultProject('group', b.projectId, data);
  const config = fixedAgentConfig('group', access.access, b.agentConfigId, data);
  return {
    projectId: project.defaultProjectId!,
    ...(config.agentConfigId && { agentConfigId: config.agentConfigId }),
    ...(access.access && { access: access.access }),
  };
}
// Whether a message whose send failed with e may still have gone out: the send timed out, or failed in a way that the channel library could
// not tell (its codes send_timeout and unknown, which a network error that came after the request left also gets). Any other failure, such as
// Feishu refusing the message or the app not being connected, kept it from going out.
export const mayHaveSent = (e: { code?: unknown }) => e.code === 'send_timeout' || e.code === 'unknown';
// The uuid of a message that says one thing (see Platforms.reply and Platforms.send), from the names that tell this thing from any other, so
// that it is the same when the message is sent again after a restart. Feishu takes at most 50 characters.
export const messageUuid = (...names: (string | number)[]) =>
  createHash('sha256').update(JSON.stringify(names)).digest('hex').slice(0, 32);
// The codes of a call to Feishu that did not get an answer in time or could not reach Feishu: those of the HTTP client (a timeout, a
// connection that was reset or refused, a name that did not resolve, the network) and the channel library's send that timed out.
const unreachedCodes = new Set([
  'ECONNABORTED',
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'EAI_AGAIN',
  'ENOTFOUND',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'EPIPE',
  'ERR_NETWORK',
  'send_timeout',
]);
// Feishu's code for a call that came too often.
const frequencyLimitCode = 99991400;
// Whether a call to Feishu that failed with e may pass when it is made again a few seconds later: Feishu did not answer in time, could not
// be reached, said that it was called too often (code 99991400, HTTP 429) or failed on its side (HTTP 5xx). A call that Feishu refused, and
// one that found the app not connected, would fail again. Whether making it again is safe is the caller's business: a call that timed out
// may have been done (see mayHaveSent).
export function transient(e: unknown) {
  const { code, response } = (e ?? {}) as { code?: unknown; response?: { status?: unknown } };
  const status = typeof response?.status === 'number' ? response.status : 0;
  return (
    (typeof code === 'string' && unreachedCodes.has(code)) ||
    code === frequencyLimitCode ||
    status === 429 ||
    status >= 500
  );
}
// The code of a call that found the app not connected to Feishu, as while the control plane starts.
const notConnectedCode = 'app_not_connected';
// Whether a call to Feishu that failed with e may pass once Feishu is back, for a caller that keeps what it has to say for as long as that
// takes: one that may pass in a few seconds (see transient), and one that found the app not connected.
export const passesLater = (e: unknown) => transient(e) || (e as { code?: unknown })?.code === notConnectedCode;
// Bridge takes every message of a person. Mentions are left to routing and topic handling.
export const routable = (msg: Pick<NormalizedMessage, 'senderType' | 'senderId'>) =>
  msg.senderType === 'user' && Boolean(msg.senderId);

type RawSender = { sender?: { id?: unknown; sender_id?: { open_id?: unknown; app_id?: unknown } } };

// Extracts the best available sender ID from a normalized bot message, checking the raw Feishu event when @larksuite/channel left senderId
// empty (for instance when sender_id only carries app_id).
export function botSenderId(msg: Pick<NormalizedMessage, 'senderId' | 'raw'>): string {
  if (msg.senderId) return msg.senderId;
  const raw = msg.raw as RawSender | undefined;
  const id = raw?.sender?.sender_id?.open_id ?? raw?.sender?.sender_id?.app_id ?? raw?.sender?.id;
  return typeof id === 'string' ? id : '';
}

// Whether a bot message was sent by Bridge's own Feishu app (matching either its bot open_id or its cli_ app_id).
export function isOwnBot(
  a: Pick<App, 'appId' | 'botOpenId'>,
  senderId: string,
  msg?: Pick<NormalizedMessage, 'raw'>,
): boolean {
  if (senderId && (senderId === a.botOpenId || senderId === a.appId)) return true;
  const raw = msg?.raw as RawSender | undefined;
  const ids = [raw?.sender?.sender_id?.open_id, raw?.sender?.sender_id?.app_id, raw?.sender?.id];
  return ids.some((id) => typeof id === 'string' && Boolean(id) && (id === a.botOpenId || id === a.appId));
}

const seenBotLimit = 50;

// Records another bot observed posting in a bound group so the owner can restrict message-triggered tasks to specific bots.
function recordSeenBot(store: Store, b: Binding, id: string, name: string | undefined, at: number) {
  if (!id) return;
  const trimmedName = name?.trim() || undefined;
  const list: SeenBot[] = [...(b.seenBots ?? [])];
  const existing = list.find((x) => x.id === id);
  if (existing) {
    existing.lastSeenAt = at;
    if (trimmedName) existing.name = trimmedName;
  } else {
    list.push({ id, ...(trimmedName && { name: trimmedName }), lastSeenAt: at });
  }
  list.sort((x, y) => y.lastSeenAt - x.lastSeenAt);
  b.seenBots = list.slice(0, seenBotLimit);
  store.save();
}
// The kinds of messages whose content Bridge can hand to an agent: text, and rich text with its images and files, an image and a file (see
// attachments.ts). Bridge gets nothing out of the others, such as stickers, merged forwards and cards.
export const supported = (msg: Pick<NormalizedMessage, 'rawContentType'>) =>
  ['text', 'post', 'image', 'file'].includes(msg.rawContentType);
// The longest text that Bridge prompts an agent with, in characters: a person's message, the task of a schedule or the prompt of a caller of
// the API.
export const promptLimit = 16000;
// A message that Bridge can prompt an agent with: of a supported kind, with content of at most promptLimit characters.
export function forwardable(msg: Pick<NormalizedMessage, 'rawContentType' | 'content'>) {
  const content = msg.content?.trim();
  return supported(msg) && Boolean(content) && content.length <= promptLimit;
}
// A message of a supported kind in a thread that mentions the bot and holds nothing else. The channel library takes the mention of the bot
// out of the content, so a reply of only "@bot" arrives empty. In a thread it asks the bot to look at what the thread says (see
// Topics.handle); at the root of the chat there is nothing for it to refer to.
export function bareMention(
  msg: Pick<NormalizedMessage, 'rawContentType' | 'content'> &
    Partial<Pick<NormalizedMessage, 'mentionedBot' | 'rootId'>>,
) {
  return supported(msg) && !msg.content?.trim() && Boolean(msg.mentionedBot) && Boolean(msg.rootId);
}
// Whether the topics of a bound chat take message msg: what an agent can be prompted with, a bare mention in a thread, and the kinds that
// Bridge cannot forward, which get a notice (see Topics.handle). An empty message at the root of the chat and an overlong one are dropped.
const takenByTopics = (msg: NormalizedMessage) => forwardable(msg) || bareMention(msg) || !supported(msg);
// A failed download of a message resource: Feishu answers with a JSON body, which a stream response carries as a stream. Keeps Feishu's
// code like openApi; any other failure stays as it is.
async function resourceError(e: Error & { response?: { data?: any } }) {
  const body = e.response?.data;
  if (typeof body?.[Symbol.asyncIterator] !== 'function') return e;
  let text = '';
  try {
    for await (const chunk of body) {
      text += chunk;
      if (text.length > 4096) break;
    }
    const { code, msg } = JSON.parse(text);
    if (code) return Object.assign(Error(`飞书接口错误 ${code}：${msg || ''}`), { code });
  } catch {}
  return e;
}
const tooLarge = () => Object.assign(Error('超过下载上限'), { code: 'too_large' });
// How long the long connection of an app waits for an answer to a ping, in seconds (wsConfig.pingTimeout of the SDK). The client pings at
// the interval that Feishu gives it (PingInterval, 120 seconds by the SDK's default) and Feishu answers at once, so when nothing at all
// comes back within this time the connection counts as dead and the client connects again. Without it a connection whose peer went away
// without closing it lasted until the kernel gave up resending, about 15 minutes on Linux, and the events of that time were lost. 15
// seconds leaves room for a slow network or a busy process; a connection given up wrongly only costs a reconnect.
const pongTimeoutSeconds = 15;
// What the Feishu libraries pass to a log call, as one line, without what may hold a secret: a string as it is, an error by its message,
// and of an object, or of each object in an array, only the fields that hold a string, a number or a boolean. Nested objects are left out
// on purpose: the error of an HTTP call carries the request, whose headers hold the tenant token and whose body, for the token call, holds
// the app secret.
function libraryText(args: unknown[]) {
  const fieldsOf = (value: object) =>
    Object.entries(value)
      .filter(([, v]) => ['string', 'number', 'boolean'].includes(typeof v))
      .map(([k, v]) => `${k}=${v}`);
  const partsOf = (value: unknown): string[] => {
    if (typeof value === 'string') return [value];
    if (value instanceof Error) return [value.message];
    if (value && typeof value === 'object') return fieldsOf(value);
    return [];
  };
  return args
    .flatMap((value) => (Array.isArray(value) ? value.flatMap(partsOf) : partsOf(value)))
    .join(' ')
    .trim();
}
// The logger of the Feishu libraries for the channel of app a. Their warnings and errors, such as a connection given up because a ping
// went unanswered, a failed attempt to connect again or a call that Feishu refused, go to the log as errors of the connection, under the
// name that the app has at the time; what they report otherwise is routine and dropped, as is everything once the connection was stopped:
// what they still try then has to fail (see LongConnectionAgent).
function libraryLogger(
  store: Pick<Store, 'log'>,
  a: Pick<App, 'name' | 'appSecret'>,
  stopped: AbortSignal,
): NonNullable<LarkChannelOptions['logger']> {
  const secret = a.appSecret;
  const log = (...args: unknown[]) => {
    if (stopped.aborted) return;
    const text = libraryText(args).replaceAll(secret, '[已隐藏]').replaceAll(a.appSecret, '[已隐藏]');
    if (text) store.log('平台连接', `${a.name}：${text}`, 'error');
  };
  return { error: log, warn: log, info() {}, debug() {}, trace() {} };
}
// The connection of an app (see Platforms.channel). stopping aborts when the connection is done with (see Platforms.stop). failures counts
// the attempts to connect that failed in a row, and retry is the timer of the next attempt after them (see Platforms.failed).
type Runtime = {
  state: 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'error';
  error: string;
  stopping: AbortController;
  channel: LarkChannel;
  connecting?: Promise<void> | null;
  failures: number;
  retry?: NodeJS.Timeout;
};
// What the console shows for a failed connect: of an enabled app, which tries again by itself, and of an app that the owner was enabling,
// which stays disabled.
const retryingError = '飞书连接失败，正在自动重试；一直连不上请检查应用配置',
  failedError = '飞书连接失败，请检查应用配置',
  // What a request that was still going on gets when the owner stops the connection.
  stoppedError = '连接已停止';
// Settles as work does, but rejects as soon as rt is stopped: Feishu may take many seconds to answer, and the SDK cannot give up a call.
function unlessStopped<T>(rt: Runtime, work: Promise<T>) {
  const { signal } = rt.stopping;
  return new Promise<T>((resolve, reject) => {
    const stopped = () => reject(Error(stoppedError));
    if (signal.aborted) stopped();
    signal.addEventListener('abort', stopped, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stopped));
  });
}
// The wait before an enabled app tries to connect again after failures attempts in a row failed: 5 seconds after the first, twice as long
// after each further one, and at most 5 minutes. The failure that made the retry necessary was a call to Feishu that timed out right after
// a restart while the machine was busy, which passes within seconds, so the first retry comes soon. Doubling keeps the attempts few while
// Feishu or the network stays down for longer, and the cap bounds how long an app stays disconnected once the cause is gone; an attempt
// itself takes up to 25 seconds (10 for a call and 15 for the handshake, see channel), and the SDK waits 120 seconds between its own
// attempts to connect again, so 5 minutes is the same order.
function retryDelay(failures: number) {
  return Math.min(5000 * 2 ** (failures - 1), 5 * 60000);
}
// A wait of ms milliseconds as the log says it.
function waitText(ms: number) {
  return ms % 60000 ? `${ms / 1000} 秒` : `${ms / 60000} 分钟`;
}
type Deps = {
  onMessage: (app: App, binding: Binding, msg: NormalizedMessage) => unknown;
  onUnbound: (app: App, msg: NormalizedMessage) => unknown;
  onCardAction: (app: App, evt: Click) => CardActionResponse | Promise<CardActionResponse>;
  onBotMessage?: (app: App, binding: Binding, msg: TriggerMessage) => unknown;
  onConnected?: (app: App) => void;
  received: ReceivedMessages;
  channelFactory?: (options: LarkChannelOptions) => LarkChannel;
  fetch?: typeof globalThis.fetch;
  register?: typeof registerApp;
};
export class Platforms {
  readonly permissions: Permissions;
  readonly ownerLogins: OwnerLogins;
  declare store: Store;
  // Record the original bound message before any routing filters. Finish after the router has assigned a topic.
  onReceived?: (db: DatabaseSync, app: App, msg: NormalizedMessage, at: number) => void | ((senderId?: string) => void);
  declare onMessage: Deps['onMessage'];
  declare onUnbound: Deps['onUnbound'];
  declare onCardAction: Deps['onCardAction'];
  declare onBotMessage: Deps['onBotMessage'];
  declare onConnected: NonNullable<Deps['onConnected']>;
  declare received: ReceivedMessages;
  declare channelFactory: NonNullable<Deps['channelFactory']>;
  declare fetch: typeof globalThis.fetch;
  declare runtime: Map<string, Runtime>;
  // The binding that an app's unboundGroups default is making for a chat, by "appId,chatId", while groupLabel is still reading the chat's
  // name from Feishu; see autoBind, which uses it through enqueue so that two @-mentions that arrive before the first is done share one
  // binding instead of making two.
  declare autoBinding: Map<string, Promise<unknown>>;
  // The changes of each app that run or wait, by the id of the app (see inTurn).
  private readonly changes = new Map<string, Promise<unknown>>();
  // How often each app was disabled, which tells an enabling that waited for its turn that the owner has disabled the app since.
  private readonly disabled = new WeakMap<App, number>();
  // onMessage(app,binding,msg) receives every allowed message of a bound chat, a person's or another bot's that @-mentions the bot;
  // onUnbound(app,msg) those of an owner in a chat without a binding, which ask for one unless they reply to a card of a topic (see
  // Topics.handleUnbound); onCardAction(app,evt) every card click of a person on the allowlist and returns the callback response;
  // onBotMessage receives every message of other bots in enabled bound groups. onConnected(app) is called every time an app connects,
  // whether started or retrying (see start and failed), once its bot, the names of its bindings and its slash commands are synced, which
  // can be long after start resolved. received keeps the ids of the messages taken, so that a message that Feishu pushes
  // again is handled once. fetch downloads bot avatars.
  constructor(
    store: Store,
    {
      onMessage,
      onUnbound,
      onCardAction,
      onBotMessage,
      onConnected = () => {},
      received,
      channelFactory = createLarkChannel,
      fetch = globalThis.fetch,
      register,
    }: Deps,
  ) {
    this.store = store;
    this.onMessage = onMessage;
    this.onUnbound = onUnbound;
    this.onCardAction = onCardAction;
    this.onBotMessage = onBotMessage;
    this.onConnected = onConnected;
    this.received = received;
    this.channelFactory = channelFactory;
    this.fetch = fetch;
    this.permissions = new Permissions(fetch, (a, returned) => this.replaceSecret(a, returned), register);
    this.ownerLogins = new OwnerLogins(store, fetch);
    this.runtime = new Map();
    this.autoBinding = new Map();
  }
  app(id: string) {
    const a = this.store.data.apps.find((x) => x.id === id);
    if (!a) throw Error('应用不存在');
    return a;
  }
  status(a: App) {
    const r = this.runtime.get(a.id);
    const ownerLogin = this.ownerLogins.summary(a);
    return {
      ...a,
      appSecret: undefined,
      hasSecret: !!a.appSecret,
      ...(ownerLogin && { ownerLogin }),
      connection: a.enabled
        ? r?.state === 'error'
          ? 'error'
          : r?.channel.getConnectionStatus()?.state || r?.state || 'connecting'
        : 'disabled',
      error: r?.error || '',
    };
  }
  channel(a: App) {
    const existing = this.runtime.get(a.id);
    if (existing) return existing.channel;
    const stopping = new AbortController();
    const channel = this.channelFactory({
      appId: a.appId,
      appSecret: a.appSecret,
      domain: openPlatformUrl(a.domain),
      source: 'herdr-bridge',
      cache: channelCache(),
      httpTimeoutMs: 10000,
      connectTimeoutMs: 15000,
      // Keep raw event payload so bot messages that omit sender_id.open_id can still read sender_id.app_id.
      includeRawEvent: true,
      // The names of the senders are read from the chat's members, which needs the app's permission to read them; without it a sender is
      // shown by id (see senderTag).
      resolveSenderNames: true,
      resolveChatMode: false,
      // Mention requirements differ per binding. Bridge checks group senders as well as DM senders.
      policy: { requireMention: false, respondToMentionAll: false, dmMode: 'allowlist', dmAllowlist: a.allowedUsers },
      // Handle each platform message on its own: no merging while busy and no batching delay. Card clicks take a queue of their own, so
      // that a click never waits behind the chat's messages.
      // A message that Feishu pushes again carries the time it was sent, which the channel drops after a window of 30 minutes by default
      // as stale; a retry of a message that Bridge never got can come about 7 hours later (see retryWindowMs). One that did reach Bridge
      // is dropped by its id (see receive).
      safety: {
        chatQueue: { enabled: true, mergeWhileBusy: false, cardActions: 'separate' },
        batch: { text: { delayMs: 0 }, media: { delayMs: 0 } },
        staleMessageWindowMs: retryWindowMs,
      },
      // A send whose result is unknown is never repeated.
      outbound: { retry: { maxAttempts: 1 } },
      // A connection whose ping goes unanswered is given up and made again (see pongTimeoutSeconds). The channel's keepalive checks the
      // connection every 15 seconds and makes a new one when it has not been connected for three checks in a row while Feishu can be
      // reached, since the client's own attempts are 120 seconds apart after the first one fails, and it stops for good after an error
      // that it takes for final.
      wsConfig: { pingTimeout: pongTimeoutSeconds },
      keepalive: { enabled: true },
      agent: new LongConnectionAgent(stopping.signal),
      logger: libraryLogger(this.store, a, stopping.signal),
    });
    const rt: Runtime = { state: 'idle', error: '', stopping, channel, failures: 0 };
    this.runtime.set(a.id, rt);
    const current = () => this.current(a, rt);
    channel.on('message', (msg) => {
      if (current()) this.receive(a, msg);
    });
    channel.on('cardAction', (evt) => (current() ? this.cardAction(a, evt) : undefined));
    // The event of a change to a chat: its payload carries the chat's id and, for what changed, the new values (after_change).
    channel.onRawEvent('im.chat.updated_v1', (raw) => {
      if (current()) this.renamed(a, raw);
    });
    // Opening the direct chat needs no action. Acknowledge it so the SDK does not report a missing handler.
    channel.onRawEvent('im.chat.access_event.bot_p2p_chat_entered_v1', () => {});
    channel.on('error', () => {
      if (current()) {
        rt.error = '飞书连接异常';
        this.store.log('平台连接', a.name + ' 连接异常', 'error');
      }
    });
    channel.on('reconnecting', () => {
      if (current()) {
        rt.state = 'reconnecting';
        this.store.log('平台连接', a.name + ' 正在重连');
      }
    });
    channel.on('reconnected', () => {
      if (current()) {
        rt.state = 'connected';
        rt.error = '';
        this.store.log('平台连接', a.name + ' 已连接');
      }
    });
    return channel;
  }
  // Runs change after the changes of app a that were asked for before it. Enabling, editing, checking the credentials and connecting with a
  // new secret each take several steps on the settings and the connection of the app, and one that ran between the steps of another could
  // leave an app enabled without a connection. Rejects when the app was removed meanwhile. Disabling and removing do not take a turn,
  // because a change before them can wait for Feishu for a long time. They change the settings in one step and then stop the connection,
  // which ends such a wait, so every change checks after each wait whether the app is still there and enabled.
  private inTurn<T>(a: App, change: () => Promise<T>) {
    return enqueue(this.changes, a.id, () => {
      this.app(a.id);
      return change();
    });
  }
  verify(a: App) {
    return this.inTurn(a, async () => {
      // channel(a) keeps the runtime of the app.
      this.channel(a);
      await this.syncBot(a, this.runtime.get(a.id)!);
      a.verifiedAt = Date.now();
      this.store.save();
      return { verified: true, name: a.name };
    });
  }
  // Feishu is the source of the app name and the bot's open_id. A failed avatar download is only logged and keeps the previous avatar.
  // Rejects as soon as rt is stopped, after which nothing is stored any more.
  async syncBot(a: App, rt: Runtime) {
    const info = rt.channel.rawClient.request({ url: '/open-apis/bot/v3/info', method: 'GET' }).catch(() => {
      throw Error('应用凭证验证失败');
    });
    const d = await unlessStopped(rt, info);
    const bot = d.bot || d.data?.bot;
    if ((d.code !== undefined && d.code !== 0) || !bot?.open_id) throw Error('应用凭证验证失败');
    a.name = bot.app_name ? String(bot.app_name).slice(0, 60) : a.name;
    a.botOpenId = bot.open_id;
    this.store.save();
    try {
      await unlessStopped(rt, this.saveAvatar(a, rt, bot.avatar_url));
    } catch (e) {
      if (!this.current(a, rt)) throw e;
      this.store.log('应用信息', `${a.name}：头像未更新，${e.message}`, 'error');
    }
  }
  // Only an https PNG, JPEG, GIF or WebP image of at most 1 MB is stored, as avatars/<app id> in the state directory.
  async saveAvatar(a: App, rt: Runtime, url?: string) {
    if (!url) return;
    if (new URL(url).protocol !== 'https:') throw Error('头像地址不是 https');
    const r = await this.fetch(url, { signal: AbortSignal.timeout(10000) });
    if (r.url && new URL(r.url).protocol !== 'https:') throw Error('头像地址不是 https');
    if (!r.ok) throw Error('头像下载失败，HTTP ' + r.status);
    const type = (r.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!avatarTypes.has(type)) throw Error('头像不是 PNG、JPEG、GIF 或 WebP 图片');
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of r.body || []) {
      size += chunk.length;
      if (size > avatarLimit) throw Error('头像超过 1 MB');
      chunks.push(chunk);
    }
    // The app may have been disabled or removed while downloading.
    if (!this.current(a, rt)) return;
    const file = this.avatarFile(a.id);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file + '.tmp', Buffer.concat(chunks), { mode: 0o600 });
    fs.renameSync(file + '.tmp', file);
    a.avatar = { type, updatedAt: Date.now() };
    this.store.save();
  }
  avatarFile(id: string) {
    return path.join(this.store.dir, 'avatars', id);
  }
  // The stored avatar of an app as {type,body}, or null.
  async avatar(id: string | null) {
    const a = this.store.data.apps.find((x) => x.id === id);
    if (!a?.avatar) return null;
    try {
      return { type: a.avatar.type, body: await fs.promises.readFile(this.avatarFile(a.id)) };
    } catch {
      return null;
    }
  }

  // Saves a change of the apps that was already made in memory and concerns app id. When it cannot be saved, undo takes it back, so that
  // nothing changed and the owner can try again. The login, which the change may end, and the connection, which is the caller's, are
  // touched only after this.
  private commit(id: string, undo: () => void) {
    try {
      this.store.save();
    } catch (e) {
      undo();
      throw e;
    }
    this.ownerLogins.changed(id);
  }
  // Ends the permission grant of app id, which was removed or is another app in Feishu now. Any other edit leaves the grant alone, because
  // the secret that Feishu may return at its end is still the one of this app.
  private endGrant(id: string) {
    const grant = this.permissions.status();
    if (grant?.appId === id) this.permissions.cancel(grant.id);
  }

  // Puts the secret that Feishu returned for app a in place of the one it has, and connects an enabled app again with it. That interrupts
  // the app for a moment, which is acceptable because Feishu returns the same secret when it only adds permissions, and then nothing is
  // done. The changes that were asked for before this one run first, so only then does it show whether the secret is still wanted.
  private replaceSecret(a: App, { appId, domain, secret, signal }: ReturnedSecret) {
    return this.inTurn(a, async () => {
      const saved = a.appSecret;
      if (signal.aborted || a.appId !== appId || a.domain !== domain || saved === secret) return;
      a.appSecret = secret;
      try {
        this.store.save();
      } catch (e) {
        a.appSecret = saved;
        throw e;
      }
      await this.stop(a.id);
      // A failed attempt schedules the usual retries, and the check of the permissions does not need the connection.
      if (a.enabled && this.store.data.apps.includes(a)) await this.start(a).catch(() => {});
    });
  }
  // Adds an app, or changes the disabled app that b names with its id.
  async saveApp(b: Parameters<typeof normalizeApp>[0] & { id?: string }) {
    const old = b.id ? this.app(b.id) : undefined;
    if (!old) return this.writeApp(b);
    // The secret that the app has already is not a change. By the time this edit has its turn, Feishu may have returned a newer one.
    const unchanged = b.appId === old.appId && b.appSecret === old.appSecret;
    return this.inTurn(old, () => this.writeApp(unchanged ? { ...b, appSecret: undefined } : b, old));
  }
  private async writeApp(b: Parameters<typeof normalizeApp>[0], old?: App) {
    if (old?.enabled) throw Error('请先停用应用再编辑');
    if (old && old.appId !== b.appId && this.store.data.bindings.some((x) => x.appId === old.id))
      throw Error('该应用下还有会话绑定，不能更换 App ID，请新建应用');
    const a = normalizeApp(b, old);
    if (this.store.data.apps.some((x) => x.id !== a.id && x.appId === a.appId)) throw Error('该应用已添加');
    if (old) {
      const before = { ...old };
      Object.assign(old, a);
      this.commit(a.id, () => Object.assign(old, before));
      if (before.appId !== a.appId || before.domain !== a.domain) this.endGrant(a.id);
    } else {
      const { apps } = this.store.data;
      this.store.data.apps = [...apps, a];
      this.commit(a.id, () => (this.store.data.apps = apps));
    }
    await this.stop(a.id);
    return a;
  }
  // Enabling resolves once the app is connected (see start). Disabling takes effect at once, also on an enabling that is under way or
  // waits for its turn, which then rejects.
  setEnabled(a: App, enabled: boolean) {
    return enabled ? this.enable(a) : this.disable(a);
  }
  private enable(a: App) {
    const disabled = this.disabled.get(a);
    return this.inTurn(a, async () => {
      if (this.disabled.get(a) !== disabled) throw Error(stoppedError);
      try {
        await this.start(a);
        // The app may have been disabled or removed in the moment in which it got connected.
        if (!this.runtime.has(a.id)) throw Error(stoppedError);
        this.saveEnabled(a, true);
      } catch (e) {
        // A connection must not stand while the app stays disabled. One that failed keeps its error, which the console shows.
        if (!a.enabled && this.runtime.get(a.id)?.state !== 'error') await this.stop(a.id);
        throw e;
      }
    });
  }
  private async disable(a: App) {
    this.saveEnabled(a, false);
    this.disabled.set(a, (this.disabled.get(a) ?? 0) + 1);
    await this.stop(a.id);
  }
  private saveEnabled(a: App, enabled: boolean) {
    const before = a.enabled;
    a.enabled = enabled;
    try {
      this.store.save();
    } catch (e) {
      a.enabled = before;
      throw e;
    }
  }
  setUnboundGroups(id: string, groups: unknown) {
    const a = this.app(id);
    if (groups != null && !isRecord(groups)) throw Error('请求内容无效');
    const next = isRecord(groups) ? normalizeUnboundGroups(groups, this.store.data) : undefined;
    if (next) a.unboundGroups = next;
    else delete a.unboundGroups;
    this.store.save();
  }
  saveBinding(x: Binding, b: BindingFields) {
    changeBinding(x, b, this.store.data);
    this.store.log('会话绑定', `${x.name}：${bindingTarget(x, this.store.data)}，之后新开的话题生效`);
  }
  removeBinding(id: string) {
    this.store.data.bindings = this.store.data.bindings.filter((x) => x.id !== id);
    this.store.save();
  }
  // Takes effect at once, like disabling (see inTurn).
  async remove(id: string) {
    const a = this.app(id);
    if (this.store.data.bindings.some((x) => x.appId === id)) throw Error('请先移除该应用的会话绑定');
    const { apps } = this.store.data;
    this.store.data.apps = apps.filter((x) => x !== a);
    this.commit(id, () => (this.store.data.apps = apps));
    this.endGrant(id);
    await this.stop(id);
    try {
      fs.rmSync(this.avatarFile(id), { force: true });
    } catch (e) {
      // The app is gone by now, so this is no reason to report that removing it failed.
      this.store.log('应用信息', `${a.name}：头像未删除，${e.message}`, 'error');
    }
  }
  async dispose(channel: LarkChannel) {
    // SDK 0.7.1 disconnect() returns early before the handshake; also close that pending socket.
    channel.rawWsClient?.close({ force: true });
    await channel.disconnect();
  }
  // Ends the connection of app id and whatever waits for Feishu on it.
  async stop(id: string) {
    const rt = this.runtime.get(id);
    if (!rt) return;
    rt.stopping.abort();
    clearTimeout(rt.retry);
    this.runtime.delete(id);
    try {
      await this.dispose(rt.channel);
    } catch {}
  }
  // Connects app a now, also when a retry of an earlier failure waits (see failed), and resolves once it is connected and its bot is read.
  // The rest is synced after that (see syncRest). A failure rejects for the caller to show, such as the console or the start of the control
  // plane, and an enabled app goes on trying by itself.
  async start(a: App) {
    if (!a.allowedUsers.length) throw Error('启用前至少指定一位允许操作的飞书用户');
    // channel(a) keeps the runtime of the app.
    this.channel(a);
    const rt = this.runtime.get(a.id)!;
    if (rt.state === 'connected') return;
    if (rt.connecting) return rt.connecting;
    clearTimeout(rt.retry);
    rt.state = 'connecting';
    rt.error = '';
    return this.attempt(a, rt);
  }
  // Whether rt is still the runtime of app a: a runtime that was stopped, or replaced by a later start, is done with.
  current(a: App, rt: Runtime) {
    return !rt.stopping.signal.aborted && this.runtime.get(a.id) === rt;
  }
  // One attempt to connect runtime rt of app a, made by start or by a retry. Resolves once it is connected and its bot is read; a failure
  // rejects with what the console shows (see failed). Rejects as soon as rt is stopped.
  attempt(a: App, rt: Runtime) {
    const { channel } = rt;
    rt.connecting = (async () => {
      const connected = channel.connect();
      try {
        await unlessStopped(rt, connected);
        if (!this.current(a, rt)) throw Error(stoppedError);
        a.verifiedAt = Date.now();
        rt.state = 'connected';
        rt.error = '';
        rt.failures = 0;
        this.store.save();
        this.store.log('平台连接', a.name + ' 已连接');
      } catch {
        // The channel may get connected only after it is closed here, and then begins to check its connection, until it is closed again.
        connected.then(() => this.dispose(channel)).catch(() => {});
        await this.dispose(channel).catch(() => {});
        throw Error(this.current(a, rt) ? this.failed(a, rt) : stoppedError);
      } finally {
        rt.connecting = null;
      }
      // The connection stands even when the bot profile cannot be read.
      await this.syncBot(a, rt).catch((e) => {
        if (!this.current(a, rt)) throw e;
        this.store.log('应用信息', `${a.name}：未能读取机器人信息，${e.message}`, 'error');
      });
      // What Feishu refuses is in the log already, and nobody waits for the result.
      void this.syncRest(a, rt).catch(() => {});
    })();
    return rt.connecting;
  }
  // Syncs the names of the bindings and the slash commands of an app that just connected, and then calls onConnected. This takes a request
  // for each group and several for the commands, each of which can take 10 seconds, so nothing waits for it. It ends when rt is stopped.
  private async syncRest(a: App, rt: Runtime) {
    await this.syncNames(a, rt);
    await this.syncCommands(a, rt);
    if (this.current(a, rt)) this.onConnected(a);
  }
  // Records a failed attempt of runtime rt and returns what the console shows for it. An enabled app tries again after retryDelay, for as
  // long as rt is its runtime, which stop ends, and the console says so, since a wrong configuration fails the same way. An app that is not
  // enabled yet is one that the owner is enabling: it stays disabled and does not retry, and the owner sees the failure there. The caller
  // of the first attempt reports its failure, so the log has a line for the retries only, when the failures in a row reach 2, 4, 8 and so
  // on: an app that stays unreachable for a day adds about ten lines to a log that keeps its last 200.
  failed(a: App, rt: Runtime) {
    rt.state = 'error';
    rt.failures++;
    if (!a.enabled) {
      rt.error = failedError;
      return rt.error;
    }
    rt.error = retryingError;
    const delay = retryDelay(rt.failures);
    rt.retry = setTimeout(() => this.retry(a, rt), delay);
    // A retry alone does not keep the process running.
    rt.retry.unref();
    if (rt.failures > 1 && Number.isInteger(Math.log2(rt.failures))) {
      this.store.log('平台连接', `${a.name}：飞书连接已连续失败 ${rt.failures} 次，${waitText(delay)}后重试`, 'error');
    }
    return rt.error;
  }
  // The attempt that a failure scheduled, unless the runtime is done with, the app was disabled or another attempt is under way. The
  // console keeps showing the failure while it tries; the attempt schedules the next one when it fails again (see failed).
  retry(a: App, rt: Runtime) {
    if (!this.current(a, rt) || !a.enabled || rt.connecting) return;
    this.attempt(a, rt).catch(() => {});
  }
  // The name of chat chatId in Feishu, or undefined when it has none. Rejects without a connection or when Feishu refuses.
  async chatName(a: App, chatId: string) {
    return (await this.connected(a).getChatInfo(chatId)).name?.trim() || undefined;
  }
  // Names the bindings of app a after their chats (see chatLabel) on every connection, which also names the bindings that a migration left
  // with a name of their own. A group whose name cannot be read, or that has none, keeps its name; one line counts the first. Changes nothing
  // more once rt is stopped.
  async syncNames(a: App, rt: Runtime) {
    let failed = 0,
      first = '';
    for (const b of this.store.data.bindings.filter((x) => x.appId === a.id)) {
      try {
        if (b.chatType === 'p2p') this.rename(b, chatLabel('p2p'));
        else {
          const name = (await rt.channel.getChatInfo(b.chatId)).name;
          if (!this.current(a, rt)) return;
          // The binding may have been removed while its name was read.
          if (name?.trim() && this.store.data.bindings.includes(b)) this.rename(b, chatLabel('group', name));
        }
      } catch (e) {
        if (!this.current(a, rt)) return;
        if (!failed++)
          first = missingScope.includes(e.response?.data?.code)
            ? '应用缺少权限 im:chat:readonly'
            : String(e.message).replaceAll(a.appSecret, '[已隐藏]');
      }
    }
    if (failed) this.store.log('会话绑定', `${a.name}：${failed} 个会话绑定的名称未能读取，${first}`, 'error');
  }
  // The change event of a chat: a group that got a new name renames its binding. Anything else about the chat is not Bridge's.
  renamed(a: App, raw: unknown) {
    const { chat_id, after_change } = (raw ?? {}) as { chat_id?: unknown; after_change?: { name?: unknown } },
      name = after_change?.name;
    if (typeof chat_id !== 'string' || typeof name !== 'string' || !name.trim()) return;
    for (const b of this.store.data.bindings)
      if (b.appId === a.id && b.chatId === chat_id && b.chatType === 'group') this.rename(b, chatLabel('group', name));
  }
  rename(b: Binding, name: string) {
    if (b.name === name) return;
    this.store.log('会话绑定', `${b.name} → ${name}`);
    b.name = name;
    this.store.save();
  }
  // Offers the bridge's commands in the slash command panel of the app on every connection and deletes those it no longer has. Without the
  // scopes, or when Feishu refuses, one line is logged and the commands still work when typed. Sends and logs nothing more once rt is stopped.
  async syncCommands(a: App, rt: Runtime) {
    const request: OpenApi = async (o) => {
      if (!this.current(a, rt)) throw Error(stoppedError);
      return openApi(rt.channel, o);
    };
    try {
      const { registered, removed } = await registerCommands(request),
        list = (names: string[]) => names.map((c) => '/' + c).join('、');
      if (registered.length) this.store.log('斜杠命令', `${a.name}：已注册斜杠命令 ${list(registered)}`);
      if (removed.length) this.store.log('斜杠命令', `${a.name}：已删除斜杠命令 ${list(removed)}`);
    } catch (e) {
      if (!this.current(a, rt)) return;
      this.store.log(
        '斜杠命令',
        `${a.name}：未能注册斜杠命令，${missingScope.includes(e.code) ? '应用缺少权限 application:app_slash_command:read / write；命令仍可手动输入' : String(e.message).replaceAll(a.appSecret, '[已隐藏]')}`,
        'error',
      );
    }
  }
  // The binding that app a's settings for new groups make for its group chat chatId, the first time someone they allow @-mentions the bot
  // (see receiveFromPerson): the project and, when given, the agent configuration and access, named like any binding a card or the API
  // makes, by the group's name in Feishu. settings are those in force when the mention arrived, and all three come from them: the owner may
  // change them while the name is being read, and a mix of the two versions is a setting that nobody chose. The access is therefore given
  // explicitly, 'owner' where the settings have none, so that normalizeBinding does not read the app's current one. Reuses addBinding, so
  // the binding is checked the same way and logged the same "name → project" line. enqueue serializes calls by chat: a second @-mention
  // that arrives before the first is bound waits behind it and then finds the binding already there, so the two land in the one binding
  // instead of making two (see enqueue in store/core.ts).
  autoBind(a: App, chatId: string, settings: UnboundGroupDefault) {
    return enqueue(this.autoBinding, JSON.stringify([a.id, chatId]), async () => {
      const already = this.store.data.bindings.find((x) => x.appId === a.id && x.chatId === chatId);
      if (already) return already;
      const { projectId, agentConfigId, access = 'owner' } = settings,
        name = await groupLabel(this.store, (app, id) => this.chatName(app, id), a, chatId),
        binding = addBinding(
          this.store,
          { name, defaultProjectId: projectId, agentConfigId, access },
          { appId: a.id, chatId, chatType: 'group' },
        );
      this.store.log(
        '会话绑定',
        `${a.name}：群「${binding.name}」被 @，按默认配置绑定（项目 ${bindingTarget(binding, this.store.data)}）`,
      );
      return binding;
    });
  }
  // A message to app a from a person (see receiveFromPerson) or from another bot (see receiveFromBot); a disabled app takes neither. Feishu
  // pushes a message again when it took the first push for lost (see retryWindowMs), over this connection, another one or after Bridge
  // restarted, while the channel library drops a copy only within the same channel. So every message is taken once here, by its id, which
  // is stored before anything is done with the message.
  receive(a: App, msg: NormalizedMessage) {
    if (!a.enabled) return;
    const at = Date.now();
    let finish: ((senderId?: string) => void) | undefined;
    if (
      msg.messageId &&
      !this.received.add(a.id, msg.messageId, at, (db) => {
        if (this.onReceived && this.store.data.bindings.some((b) => b.appId === a.id && b.chatId === msg.chatId))
          finish = this.onReceived(db, a, msg, at) || undefined;
      })
    )
      return;
    if (isBotMessage(msg) && msg.messageId) return this.receiveFromBot(a, msg, finish);
    try {
      if (routable(msg)) return this.receiveFromPerson(a, msg);
    } finally {
      finish?.();
    }
  }
  // A message of an owner goes to the chat's binding, or asks for one; a message of anyone else only to a binding that is open to the members
  // of its group (see toTopics), or triggers an app's automatic binding where members may open topics, which is checked before falling
  // back to the binding card (see autoBind). Direct chats never get the automatic default: only a group can have a project, and only the
  // owner talks in a direct chat anyway. Chats without a binding are otherwise the owners' alone.
  receiveFromPerson(a: App, msg: NormalizedMessage) {
    const owner = isOwner(a, msg.senderId),
      b = this.store.data.bindings.find((x) => x.appId === a.id && x.chatId === msg.chatId);
    if (b) return this.toTopics(a, b, msg, owner);
    // An unbound group whose app has a default project for new groups gets its binding the moment someone it allows mentions the bot, and the
    // message that triggered it starts right away, like any message of a chat that was already bound. That message opens the first topic
    // of the chat, so a member triggers it only where members open topics (see membersOpenTopics).
    const settings = a.unboundGroups;
    if (
      msg.chatType === 'group' &&
      msg.mentionedBot &&
      settings?.projectId &&
      (owner || membersOpenTopics({ chatType: 'group', access: settings.access }))
    ) {
      // Returned, not fired and forgotten, so a caller that awaits receive (such as a test) sees the binding and the message land
      // before it goes on; the event handler that calls receive otherwise never awaits it.
      return this.autoBind(a, msg.chatId, settings)
        .then((bound) => this.toTopics(a, bound, msg, owner))
        .catch((e) => this.store.log('会话绑定', `${a.name}：按默认配置绑定未能完成，${e.message}`, 'error'));
    }
    // A chat without a binding asks for one, whatever the message holds: a direct chat with any message, a group only by mentioning the bot.
    if (owner && (msg.chatType === 'p2p' || msg.mentionedBot)) this.onUnbound(a, msg);
  }
  // Passes message msg of bound chat b to its topics (see Topics.handle), the one way there for a person and another bot alike: when its
  // sender may write to the bot in the chat, which an owner always may and anyone else only where the binding is open to the members of its
  // group (see openToMembers), and when the binding is on and the topics take the message (see takenByTopics). Where members talk only in
  // the topics of the owners, the topics decide, since only they know whether the message opens a topic (see Topics.take).
  toTopics(a: App, b: Binding, msg: NormalizedMessage, owner: boolean) {
    if (!owner && !openToMembers(b)) return;
    if (b.enabled && takenByTopics(msg)) this.onMessage(a, b, msg);
  }
  // A message of another bot in an enabled group binding, which Feishu delivers only to an app that may read the messages of bots in
  // groups; other chats ignore it. Its sender comes from the event (see botSenderId), else from the message API, since Feishu's events
  // for bots sometimes carry no sender id. The read of the message API is returned, not fired and forgotten, so that a caller that
  // awaits receive (such as a test) sees where the message went.
  receiveFromBot(a: App, msg: NormalizedMessage, finish?: (senderId?: string) => void) {
    const b = this.store.data.bindings.find((x) => x.appId === a.id && x.chatId === msg.chatId);
    const known = botSenderId(msg);
    if (!b || !b.enabled || b.chatType !== 'group') return finish?.(known);
    const dispatch = (senderId: string) => {
      try {
        this.dispatchFromBot(a, b, msg, senderId);
      } finally {
        finish?.(senderId);
      }
    };
    if (known) return dispatch(known);
    return this.getMessage(a, msg.messageId)
      .then(
        (item) => item?.sender?.id ?? '',
        () => '',
      )
      .then(dispatch);
  }
  // A message of another bot in group binding b, sent by senderId, which is empty when Bridge could not tell who sent it. The bot's own
  // messages are dropped. Every other one, whatever its kind, cards too, goes to the automations that wait for messages of bots (see
  // Schedules.receiveMessage) and is recorded in the binding's seenBots. One that @-mentions the bot is also a request to it, as a
  // member's would be: it takes a member's way to the topics (see toTopics), so the binding's access decides whether it opens a topic
  // or speaks in one, and Topics tags it as another bot (see senderOf). One without a known sender stays out of the topics, where a
  // message without a sender would count as the owner's.
  dispatchFromBot(a: App, b: Binding, msg: NormalizedMessage, senderId: string) {
    if (isOwnBot(a, senderId, msg)) return;
    const at = msg.createTime || Date.now();
    recordSeenBot(this.store, b, senderId, msg.senderName, at);
    this.onBotMessage?.(a, b, {
      messageId: msg.messageId,
      chatId: msg.chatId,
      senderId,
      ...(msg.senderName?.trim() && { senderName: msg.senderName.trim() }),
      createTime: at,
      contentType: msg.rawContentType || '',
      content: (msg.content || '').trim(),
    });
    if (msg.mentionedBot && senderId) this.toTopics(a, b, { ...msg, senderId }, false);
  }
  // Every card of Bridge asks for a decision of an owner: a permission request, a draft, a schedule, an adoption, a binding. A click of anyone
  // else, who can click in a chat that is open to its members, is answered here with a toast, before any card handler sees it. The value of
  // the button is the one that Bridge drew (see ButtonValue), which Feishu returns as it is.
  cardAction(a: App, evt: CardActionEvent) {
    if (!a.enabled || !isOwner(a, evt.operator?.openId))
      return { toast: { type: 'error', content: '只有机器人的所有者可以操作' } };
    return this.onCardAction(a, evt as Click);
  }
  // A reply inside the topic thread; replying in thread is what turns a plain group message into a topic. content is {card} with a card
  // JSON, which goes out as one message whatever its size; resolves to the id of the message sent. Calls the OpenAPI directly (see
  // openApi), not channel's own send: channel's sendOneWithFallback drops replyTo and falls back to a plain top-level message in the chat
  // when rootId's message was withdrawn, which would answer where nobody is looking any more and, for a topic, duplicate whatever else
  // already answered the same event. Bridge instead lets the rejection through, so the caller can end the topic instead of posting
  // anywhere (see isRootWithdrawn and Lifecycle.abandonWithdrawnRoot). With a uuid, Feishu posts at most one message for all the replies
  // that carry it within an hour, so a reply whose answer did not come can be sent again under the same uuid without posting it twice.
  async reply(a: App, chatId: string, rootId: string, content: { card: object }, { uuid }: { uuid?: string } = {}) {
    const d = await openApi(this.connected(a), {
      method: 'POST',
      url: `/open-apis/im/v1/messages/${encodeURIComponent(rootId)}/reply`,
      data: {
        content: JSON.stringify(content.card),
        msg_type: 'interactive',
        reply_in_thread: true,
        ...(uuid && { uuid }),
      },
    });
    if (!d?.message_id) throw Error('飞书未返回 message_id');
    return d.message_id as string;
  }
  // A reply in the main flow of the chat that quotes message messageId, without opening a thread under it, which is how the resident agent
  // of a direct chat answers (see Topics.post). content is {card} like for reply; resolves to the id of the message sent.
  async quote(a: App, chatId: string, messageId: string, content: { card: object }) {
    return (await this.connected(a).send(chatId, content, { replyTo: messageId, replyInThread: false })).messageId;
  }
  // The members of a chat (people, not bots) with a name, as the channel library lists and caches them. Rejects when Feishu refuses, for
  // example without the permission to read group members.
  async members(a: App, chatId: string) {
    const list = await this.connected(a).getChatMembers(chatId);
    return list.flatMap((m) => (m.name ? [{ openId: m.id, name: m.name }] : []));
  }
  // The message messageId as the message API gives it, or nothing when Feishu has none. Rejects when Feishu refuses.
  async getMessage(a: App, messageId: string): Promise<FeishuMessage | undefined> {
    const found = await this.request(a, { url: `/open-apis/im/v1/messages/${messageId}`, method: 'GET' });
    return found?.items?.[0];
  }
  // The message messageId read back from Feishu like the messages of a thread (see threadMessages), or nothing when it is gone. Rejects
  // when Feishu refuses.
  async message(a: App, messageId: string) {
    const item = await this.getMessage(a, messageId);
    return item && threadMessageOf(item);
  }
  // The messages of the thread that message messageId is in, newest first, as { messages, truncated }: messages created after the time
  // after, when given, and at most limit of them; truncated says that older messages that fit neither were left out. A message that is not
  // in a thread has none, and the thread is not asked for. Rejects when Feishu refuses, for example without the permission to read the
  // messages of the chat.
  async threadMessages(a: App, messageId: string, { after = 0, limit }: { after?: number; limit: number }) {
    const threadId = (await this.getMessage(a, messageId))?.thread_id;
    const messages: ThreadMessage[] = [];
    if (!threadId) return { messages, truncated: false };
    let pageToken: string | undefined;
    do {
      const page = await this.request(a, {
        url: '/open-apis/im/v1/messages',
        method: 'GET',
        params: {
          container_id_type: 'thread',
          container_id: threadId,
          sort_type: 'ByCreateTimeDesc',
          page_size: Math.min(limit, 50),
          ...(pageToken && { page_token: pageToken }),
        },
      });
      for (const item of (page?.items ?? []) as FeishuMessage[]) {
        const message = threadMessageOf(item);
        if (!message) continue;
        if (message.createdAt <= after) return { messages, truncated: false };
        if (messages.length === limit) return { messages, truncated: true };
        messages.push(message);
      }
      pageToken = page?.has_more ? page.page_token : undefined;
    } while (pageToken);
    return { messages, truncated: false };
  }
  // The chain of quoted replies that has root message rootId, as read from the chat chatId: { root, messages, truncated }. root is the
  // root message, or nothing when it is gone; messages are the replies of the chain created before the time before, when given, newest
  // first and at most limit of them. Feishu lists the messages of a chat and not the replies to one message, so the chat is read from the
  // time of the root to the time of the end, and the replies are picked out by their root_id; at most maxScanned messages are read. truncated
  // says that older replies that fit neither were left out, or that the chat had more messages in between than were read. Rejects when
  // Feishu refuses, for example without the permission to read the messages of the chat.
  async replyChain(
    a: App,
    chatId: string,
    rootId: string,
    { before = Infinity, limit }: { before?: number; limit: number },
  ) {
    const rootItem = await this.getMessage(a, rootId);
    const root = rootItem && threadMessageOf(rootItem);
    const messages: ThreadMessage[] = [];
    if (!root) return { root, messages, truncated: false };
    let scanned = 0,
      pageToken: string | undefined;
    do {
      const page = await this.request(a, {
        url: '/open-apis/im/v1/messages',
        method: 'GET',
        params: {
          container_id_type: 'chat',
          container_id: chatId,
          sort_type: 'ByCreateTimeDesc',
          page_size: 50,
          start_time: String(Math.floor(root.createdAt / 1000)),
          ...(before !== Infinity && { end_time: String(Math.ceil(before / 1000)) }),
          ...(pageToken && { page_token: pageToken }),
        },
      });
      for (const item of (page?.items ?? []) as FeishuMessage[]) {
        scanned++;
        const message = threadMessageOf(item);
        if (!message || message.rootId !== rootId || message.createdAt >= before) continue;
        if (messages.length === limit) return { root, messages, truncated: true };
        messages.push(message);
      }
      if (scanned >= maxScanned && page?.has_more) return { root, messages, truncated: true };
      pageToken = page?.has_more ? page.page_token : undefined;
    } while (pageToken);
    return { root, messages, truncated: false };
  }
  // A message of the bot in the chat itself, outside any thread, which can be the root of a topic (see schedules.ts). to is the id of the
  // chat (oc_…), or the open_id of a person (ou_…), whose direct chat with the bot gets it, whether or not it has a binding (see
  // ownerChats); the channel sends by the receive_id_type that the prefix says. content is {card} like for reply; resolves to the id of the
  // message sent. Feishu refuses a person outside the availability of the app. Whether a message whose send failed may still have gone out
  // is told by mayHaveSent. A uuid works as for reply, so that a message whose answer did not come can be sent again. The channel library takes
  // none, so such a message calls the OpenAPI directly (see openApi).
  async send(a: App, to: string, content: { card: object }, { uuid }: { uuid?: string } = {}) {
    if (!uuid) return (await this.connected(a).send(to, content)).messageId;
    const d = await openApi(this.connected(a), {
      method: 'POST',
      url: '/open-apis/im/v1/messages',
      params: { receive_id_type: to.startsWith('ou_') ? 'open_id' : 'chat_id' },
      data: { receive_id: to, msg_type: 'interactive', content: JSON.stringify(content.card), uuid },
    });
    if (!d?.message_id) throw Error('飞书未返回 message_id');
    return d.message_id as string;
  }
  // Replaces the whole content of a card the bot sent.
  async updateCard(a: App, messageId: string, card: object) {
    await this.connected(a).updateCard(messageId, card);
  }
  // The bot's emoji reaction on a message. Resolves to the reaction id, which is the only way to remove it again.
  async react(a: App, messageId: string, emojiType: string) {
    return this.connected(a).addReaction(messageId, emojiType);
  }
  async unreact(a: App, messageId: string, reactionId: string) {
    await this.connected(a).removeReaction(messageId, reactionId);
  }
  // An OpenAPI call that the SDK does not cover, such as the COT calls (see openApi).
  async request(a: App, options: OpenApiOptions) {
    return openApi(this.connected(a), options);
  }
  // Uploads content, the bytes of an image, as an image for messages of app a, and resolves to its image_key, which a card shows (see
  // withUploadedImages). The SDK sends it as multipart. Rejects with Feishu's code (see openApi); for an app that lacks the permission
  // im:resource, whose answer Feishu gives with the code of a missing scope, the message names it, so that the owner reads at once what to
  // open in the developer console.
  async uploadImage(a: App, content: Buffer) {
    let key;
    try {
      key = (await this.connected(a).rawClient.im.v1.image.create({ data: { image_type: 'message', image: content } }))
        ?.image_key;
    } catch (e) {
      const body = e.response?.data;
      if (missingScope.includes(body?.code)) throw Object.assign(Error(missingImagePermission), { code: body.code });
      if (body?.code != null)
        throw Object.assign(Error(`飞书接口错误 ${body.code}：${body.msg || ''}`), { code: body.code });
      throw e;
    }
    if (!key) throw Error('飞书没有返回 image_key');
    return key;
  }
  // Resource r ({type, fileKey}, type image or file) of message messageId, received by app a, as {body, type}, type its content type without
  // parameters. A body over limit bytes is refused with code too_large: by the length the response announces before any of the body is read,
  // and by what arrives when it announces none or too little. Feishu's own failures keep their code (see resourceError).
  async download(a: App, messageId: string, r: Pick<Attachment, 'type' | 'fileKey' | 'fileName'>, limit: number) {
    let response;
    try {
      response = await this.connected(a).rawClient.im.v1.messageResource.get({
        path: { message_id: messageId, file_key: r.fileKey },
        params: { type: r.type },
      });
    } catch (e) {
      throw await resourceError(e);
    }
    const header = (name: string) =>
      response.headers?.[name] ?? response.headers?.[name.replace(/(^|-)./g, (c) => c.toUpperCase())];
    const stream = response.getReadableStream();
    if (Number(header('content-length')) > limit) {
      stream.destroy();
      throw tooLarge();
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of stream) {
      size += chunk.length;
      if (size > limit) {
        stream.destroy();
        throw tooLarge();
      }
      chunks.push(chunk);
    }
    return {
      body: Buffer.concat(chunks),
      type: String(header('content-type') || '')
        .split(';')[0]
        .trim()
        .toLowerCase(),
    };
  }
  connected(a: App) {
    const channel = this.runtime.get(a.id)?.channel;
    if (!channel || channel.getConnectionStatus()?.state !== 'connected')
      throw Object.assign(Error('飞书未连接'), { code: notConnectedCode });
    return channel;
  }
}
