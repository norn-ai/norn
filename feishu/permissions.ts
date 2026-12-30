import { registerApp } from '@larksuite/channel';
import { uuid, isRecord } from '../store/core.ts';
import type { App, PermissionCheck, PermissionGrant, PermissionKey } from './contracts.ts';
import { Confirmations } from './confirmation.ts';
import { accountsHost, openPlatformUrl, request } from './auth-http.ts';

// alternatives are single permissions that Feishu accepts in place of scope.
type Requirement = { scope: string; alternatives?: string[] };

// An alternative counts only when the documentation of every endpoint that norn calls with the permission, or of the event that it
// receives with it, names it under the same identity. When in doubt the permission is reported as missing: asking for one too many costs
// the owner a click, while a wrong "granted" hides why a feature fails.
//
// The references below are relative to https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/, and reference/ in it holds the im-v1 pages.
const bot: Requirement[] = [
  // reference/im-v1/message/{create,reply,patch} all accept im:message. The older im:message:send and im:message:update cover these calls
  // only together, and nothing says that they cover the COT messages, whose endpoints document no permission.
  { scope: 'im:message:send_as_bot', alternatives: ['im:message'] },
  // reference/im-v1/message/events/receive says which messages each permission delivers. This one names the older scope as equal.
  { scope: 'im:message.p2p_msg:readonly', alternatives: ['im:message.p2p_msg'] },
  // The same page: the mentions by users come with the older scope, with the mentions by users and bots, and with every message of the
  // users. It lists im:message.group_msg:readonly without saying what it delivers.
  {
    scope: 'im:message.group_at_msg:readonly',
    alternatives: [
      'im:message.group_at_msg',
      'im:message.group_at_msg.include_bot:readonly',
      'im:message.group_msg',
      'im:message.group_msg.include_bot:read',
    ],
  },
  // The page of bot/v3/info asks for no permission, so it names nothing in place of the one requested at registration.
  { scope: 'application:bot.basic_info:read' },
  // reference/im-v1/message-reaction/{create,delete} both accept im:message.
  { scope: 'im:message.reactions:write_only', alternatives: ['im:message'] },
  // The commands are listed with one permission and changed with the other. Neither is known to have a substitute.
  { scope: 'application:app_slash_command:read' },
  { scope: 'application:app_slash_command:write' },
  // reference/im-v1/message/{get,list} and message-resource/get all accept im:message. im:message.history:readonly is not among the
  // permissions of message/get, with which norn reads the message that a thread or a chain of replies starts from.
  { scope: 'im:message:readonly', alternatives: ['im:message'] },
  // reference/im-v1/chat/get, chat-members/get and chat/events/updated all accept im:chat. im:chat:read is not enough for the members of
  // a group, which norn reads for the names of the senders.
  { scope: 'im:chat:readonly', alternatives: ['im:chat'] },
  // norn only uploads images with this permission, and reference/im-v1/image/create accepts the upload scope. Downloads go through
  // message-resource/get above.
  { scope: 'im:resource', alternatives: ['im:resource:upload'] },
  // reference/im-v1/message/events/receive names this permission alone for the messages of users and other bots together.
  { scope: 'im:message.group_msg.include_bot:read' },
];
const owner: Requirement[] = [
  // reference/im-v1/message/{create,reply} require both permissions together for sending as a user.
  { scope: 'im:message' },
  { scope: 'im:message.send_as_user' },
  // reference/im-v1/message/{get,list} require one more permission for each type of chat.
  { scope: 'im:message.group_msg:get_as_user' },
  { scope: 'im:message.p2p_msg:get_as_user' },
  // reference/im-v1/chat-members/get accepts any of these four permissions.
  { scope: 'im:chat.members:read', alternatives: ['im:chat', 'im:chat:readonly', 'im:chat.group_info:readonly'] },
  // authentication-management/access-token/refresh-user-access-token-v3 requires offline_access for renewal.
  { scope: 'offline_access' },
];
const groups = [
  { key: 'bot', name: '收发消息', identity: 'tenant', requirements: bot },
  { key: 'owner', name: '以你的身份发送', identity: 'user', requirements: owner },
] as const;

export const botScopes = () => bot.map((r) => r.scope);

function select(r: Requirement, granted: Set<string>) {
  return [r.scope, ...(r.alternatives ?? [])].find((scope) => granted.has(scope));
}
export function missingOwnerScopes(granted: Set<string>) {
  return owner.filter((r) => !select(r, granted)).map((r) => r.scope);
}

async function grantedScopes(fetch: typeof globalThis.fetch, a: App, signal: AbortSignal) {
  const base = openPlatformUrl(a.domain) + '/open-apis';
  const fail = Error('未能查询应用权限，请检查应用凭证后重试');
  const token = await request(
    fetch,
    base + '/auth/v3/tenant_access_token/internal',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ app_id: a.appId, app_secret: a.appSecret }),
    },
    signal,
  );
  if (token.code !== 0 || typeof token.tenant_access_token !== 'string' || !token.tenant_access_token) throw fail;
  const result = await request(
    fetch,
    base + '/application/v6/scopes',
    {
      headers: { authorization: 'Bearer ' + token.tenant_access_token },
    },
    signal,
  );
  if (result.code !== 0 || !isRecord(result.data) || !Array.isArray(result.data.scopes)) throw fail;
  const scopes = { tenant: new Set<string>(), user: new Set<string>() };
  for (const item of result.data.scopes) {
    if (
      isRecord(item) &&
      typeof item.scope_name === 'string' &&
      item.grant_status === 1 &&
      (item.scope_type === 'tenant' || item.scope_type === 'user')
    ) {
      scopes[item.scope_type].add(item.scope_name);
    }
  }
  return scopes;
}

// Request the actual member scope the app has when it already uses a documented equivalent.
export async function loginScopes(fetch: typeof globalThis.fetch, a: App, signal: AbortSignal) {
  const { user } = await grantedScopes(fetch, a, signal);
  return owner.map((r) => select(r, user) ?? r.scope);
}

// The secret that Feishu returned for an app at the end of a grant. It belongs to the App ID and the domain that the app had when the grant
// began, and is of use only as long as signal, which ends with the grant, has not aborted.
export type ReturnedSecret = { appId: string; domain: App['domain']; secret: string; signal: AbortSignal };

export class Permissions extends Confirmations<PermissionGrant> {
  private readonly fetch: typeof globalThis.fetch;
  private readonly register: typeof registerApp;
  private readonly rotate: (app: App, returned: ReturnedSecret) => Promise<void>;
  private readonly lifetime = new AbortController();
  constructor(fetch: typeof globalThis.fetch, rotate: Permissions['rotate'], register = registerApp) {
    super();
    this.fetch = fetch;
    this.rotate = rotate;
    this.register = register;
  }
  override stop() {
    super.stop();
    this.lifetime.abort();
  }
  async check(a: App, signal = this.lifetime.signal): Promise<PermissionCheck> {
    const granted = await grantedScopes(this.fetch, a, signal);
    return {
      groups: groups.map(({ key, name, identity, requirements }) => {
        const missing = requirements
          .filter((r) => !select(r, granted[identity]))
          .map(({ scope }) => ({ scope, identity }));
        return { key, name, missing, granted: !missing.length };
      }),
      checkedAt: Date.now(),
    };
  }
  start(a: App, key: PermissionKey) {
    const host = accountsHost(a.domain);
    // The owner may edit the app before Feishu answers.
    const { appId, domain } = a;
    const group = groups.find((g) => g.key === key);
    if (!group) throw Error('权限组无效');
    const active = this.active();
    if (active) {
      if (active.appId === a.id && active.key === key) return this.status()!;
      throw Error('请先完成或取消正在进行的权限申请');
    }
    return this.begin(
      { id: uuid(), appId: a.id, key, status: 'starting', message: '正在生成权限申请链接…' },
      async (run) => {
        const check = async () => (await this.check(a, run.signal)).groups.find((g) => g.key === key)!;
        const { missing } = await check();
        run.signal.throwIfAborted();
        if (!missing.length) return run.finish('granted', '权限已开通。');
        const result = await this.register({
          source: 'herdr-bridge',
          domain: host,
          appId,
          signal: run.signal,
          addons: { preset: false, scopes: { [group.identity]: missing.map((m) => m.scope) } },
          onQRCodeReady: (info) => run.pending(info.url, info.expireIn, '请扫码或打开链接，确认权限申请。'),
        });
        run.confirmed();
        if (result.client_id !== appId) return run.finish('error', '飞书返回的 App ID 与当前应用不一致。');
        if (!result.client_secret) throw Error('缺少应用密钥');
        await this.rotate(a, { appId, domain, secret: result.client_secret, signal: run.signal });
        run.signal.throwIfAborted();
        if ((await check()).granted) run.finish('granted', '权限已开通。');
        else run.finish('submitted', '权限申请已提交，尚未全部开通。请在飞书查看审批进度。');
      },
    );
  }
}
