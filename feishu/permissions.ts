import { registerApp } from '@larksuite/channel';
import { uuid, isRecord } from '../store/core.ts';
import type { App, PermissionCheck, PermissionGrant, PermissionKey } from './contracts.ts';
import { Confirmations } from './confirmation.ts';
import { accountsHost, openPlatformUrl, request } from './auth-http.ts';

type Requirement = { scope: string; alternatives?: string[][] };

// The references below are relative to https://open.feishu.cn/document/. The im-v1 pages are
// under uAjLw4CM/ukTMukTMukTM/reference/ and authentication-management is under uAjLw4CM/ukTMukTMukTM/.
// A substitute must cover all operations that use a permission, under the same identity.
const bot: Requirement[] = [
  // The im-v1/message/{create,reply,patch} endpoints all accept im:message.
  // The older send scope can create and reply but also needs update to patch a card.
  { scope: 'im:message:send_as_bot', alternatives: [['im:message'], ['im:message:send', 'im:message:update']] },
  // im-v1/message/events/receive lists the older direct and mention scopes. All user messages include
  // mentions, whereas the group scope for users alone cannot deliver messages from other bots.
  { scope: 'im:message.p2p_msg:readonly', alternatives: [['im:message.p2p_msg']] },
  {
    scope: 'im:message.group_at_msg:readonly',
    alternatives: [
      ['im:message.group_at_msg'],
      ['im:message.group_at_msg.include_bot:readonly'],
      ['im:message.group_msg'],
      ['im:message.group_msg:readonly'],
      ['im:message.group_msg.include_bot:read'],
    ],
  },
  // ukTMukTMukTM/uAjMxEjLwITMx4CMyETM lists no required scope for bot/v3/info. It establishes no
  // substitute for the bot scope requested at registration, so check that grant literally.
  { scope: 'application:bot.basic_info:read' },
  // im-v1/message-reaction/{create,delete} each accept im:message.
  { scope: 'im:message.reactions:write_only', alternatives: [['im:message']] },
  // The public scope list (server-docs/application-scope/scope-list) did not establish that one
  // slash command grant covers both listing and changing commands. Keep checking each separately.
  { scope: 'application:app_slash_command:read' },
  { scope: 'application:app_slash_command:write' },
  // im-v1/message/list and im-v1/message-resource/get accept either of these for history and downloads.
  { scope: 'im:message:readonly', alternatives: [['im:message'], ['im:message.history:readonly']] },
  // server-docs/group/chat/get and chat/events/updated cover reading names and following renames.
  { scope: 'im:chat:readonly', alternatives: [['im:chat'], ['im:chat.moderation:read', 'im:chat:read']] },
  // im-v1/image/create also accepts the upload scope. Downloads use message-resource/get above.
  { scope: 'im:resource', alternatives: [['im:resource:upload']] },
  // im-v1/message/events/receive lists separate scopes for all user messages and all bot messages.
  {
    scope: 'im:message.group_msg.include_bot:read',
    alternatives: [
      ['im:message.group_msg', 'im:message.group_bot_msg:readonly'],
      ['im:message.group_msg:readonly', 'im:message.group_bot_msg:readonly'],
    ],
  },
];
const owner: Requirement[] = [
  // im-v1/message/{create,reply} explicitly require both scopes for sending as a user.
  { scope: 'im:message' },
  { scope: 'im:message.send_as_user' },
  // im-v1/message/list requires an additional user scope for each chat type.
  { scope: 'im:message.group_msg:get_as_user' },
  { scope: 'im:message.p2p_msg:get_as_user' },
  // server-docs/group/chat-member/get accepts any of these four scopes to list members.
  { scope: 'im:chat.members:read', alternatives: [['im:chat'], ['im:chat:readonly'], ['im:chat.group_info:readonly']] },
  // authentication-management/access-token/refresh-user-access-token-v3 requires offline_access for renewal.
  { scope: 'offline_access' },
];
const groups = [
  { key: 'bot', name: '收发消息', identity: 'tenant', requirements: bot },
  { key: 'owner', name: '以你的身份发送', identity: 'user', requirements: owner },
] as const;

export const botScopes = () => bot.map((r) => r.scope);

function select(r: Requirement, granted: Set<string>) {
  if (granted.has(r.scope)) return [r.scope];
  return r.alternatives?.find((scopes) => scopes.every((s) => granted.has(s)));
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
  return owner.flatMap((r) => select(r, user) ?? [r.scope]);
}

export class Permissions extends Confirmations<PermissionGrant> {
  private readonly fetch: typeof globalThis.fetch;
  private readonly register: typeof registerApp;
  private readonly rotate: (app: App, secret: string) => Promise<void>;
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
    const domain = accountsHost(a.domain);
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
          domain,
          appId: a.appId,
          signal: run.signal,
          addons: { preset: false, scopes: { [group.identity]: missing.map((m) => m.scope) } },
          onQRCodeReady: (info) => run.pending(info.url, info.expireIn, '请扫码或打开链接，确认权限申请。'),
        });
        run.confirmed();
        if (result.client_id !== a.appId) return run.finish('error', '飞书返回的 App ID 与当前应用不一致。');
        if (!result.client_secret) throw Error('缺少应用密钥');
        if (result.client_secret !== a.appSecret) await this.rotate(a, result.client_secret);
        run.signal.throwIfAborted();
        if ((await check()).granted) run.finish('granted', '权限已开通。');
        else run.finish('submitted', '权限申请已提交，尚未全部开通。请在飞书查看审批进度。');
      },
    );
  }
}
