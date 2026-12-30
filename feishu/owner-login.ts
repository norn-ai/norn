import fs from 'node:fs';
import path from 'node:path';
import timers from 'node:timers/promises';
import { uuid, isRecord } from '../store/core.ts';
import { Confirmations, loginHosts } from './confirmation.ts';
import type { App, OwnerLogin, OwnerLoginFlow, OwnerLoginRemoval } from './contracts.ts';
import type { Store } from './storage.ts';
import { accountsHost, openPlatformUrl, request } from './auth-http.ts';
import { loginScopes, missingOwnerScopes } from './permissions.ts';

type Login = {
  id: string;
  appId: string;
  domain: App['domain'];
  openId: string;
  name: string;
  authorizedAt: number;
  expiresAt: number;
  missing: string[];
  credentials?: { access: string; refresh?: string; refreshExpiresAt?: number };
};
const renewAhead = 5 * 60000;
const invalid = '飞书登录已失效，请重新授权。';
const retry = '暂时无法续期飞书登录，请稍后重试。';
const positive = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;
const nonempty = (s: unknown): s is string => typeof s === 'string' && !!s.trim();

function tokens(body: Record<string, unknown>) {
  if (body.error || !nonempty(body.access_token) || !positive(body.expires_in) || typeof body.scope !== 'string')
    throw Error(retry);
  const granted = new Set(body.scope.split(/\s+/));
  const missing = missingOwnerScopes(granted);
  const expiresAt = Date.now() + body.expires_in * 1000;
  if (!granted.has('offline_access')) return { missing, expiresAt, credentials: { access: body.access_token } };
  if (!nonempty(body.refresh_token) || !positive(body.refresh_token_expires_in)) throw Error(retry);
  return {
    missing,
    expiresAt,
    credentials: {
      access: body.access_token,
      refresh: body.refresh_token,
      refreshExpiresAt: Date.now() + body.refresh_token_expires_in * 1000,
    },
  };
}
function summary(login: Login): OwnerLogin {
  const { name, authorizedAt, expiresAt, missing, credentials } = login;
  const reason = missing.length
    ? '缺少权限 ' + missing.join('、') + '，请开通后重新授权。'
    : !credentials?.refresh || !credentials.refreshExpiresAt || credentials.refreshExpiresAt <= Date.now()
      ? invalid
      : undefined;
  return { name, authorizedAt, expiresAt, missing, valid: !reason, ...(reason && { reason }) };
}
function matches(login: Login, a: App | undefined) {
  return a && a.appId === login.appId && a.domain === login.domain && a.allowedUsers.includes(login.openId);
}

export class OwnerLogins extends Confirmations<OwnerLoginFlow> {
  private readonly store: Store;
  private readonly file: string;
  private readonly fetch: typeof globalThis.fetch;
  private readonly logins = new Map<string, Login>();
  // Once Feishu has answered, a disk failure must retry the write, never the single-use exchange.
  private readonly unsaved = new Map<string, Login>();
  private readonly renewing = new Map<string, { login: Login; done: Promise<Login | undefined> }>();
  private readonly lifetime = new AbortController();
  private timer?: NodeJS.Timeout;

  constructor(store: Store, fetch: typeof globalThis.fetch) {
    super();
    this.store = store;
    this.fetch = fetch;
    this.file = path.join(store.dir, 'owner-logins.json');
    if (!fs.existsSync(this.file)) return;
    let saved: Login[];
    try {
      saved = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch {
      // JSON syntax errors include fragments of the input, which may be credentials.
      throw Error('无法读取飞书登录凭证文件。');
    }
    for (const login of saved) {
      if (matches(login, this.app(login.id))) {
        accountsHost(login.domain);
        this.logins.set(login.id, login);
      }
    }
    if (this.logins.size !== saved.length) this.save();
  }
  private app(id: string) {
    return this.store.data.apps.find((a) => a.id === id);
  }
  // Save the complete next snapshot before publishing the rotated token to any caller.
  private save(next?: Login) {
    const snapshot = new Map(this.logins);
    if (next) snapshot.set(next.id, next);
    const tmp = this.file + '.' + uuid();
    try {
      fs.writeFileSync(tmp, JSON.stringify([...snapshot.values()]), { mode: 0o600, flag: 'wx' });
      fs.renameSync(tmp, this.file);
    } catch {
      fs.rmSync(tmp, { force: true });
      throw Error('无法保存飞书登录凭证，请检查状态目录。');
    }
    if (next) {
      this.logins.set(next.id, next);
      this.unsaved.delete(next.id);
    }
  }
  summary(a: App) {
    const login = this.logins.get(a.id);
    if (login && matches(login, a)) return summary(login);
  }
  private forget(id: string) {
    if (this.current?.view.appId === id) {
      this.cancel(this.current.view.id);
      this.current = null;
    }
    const login = this.logins.get(id);
    if (!login) return;
    this.logins.delete(id);
    try {
      this.save();
      this.unsaved.delete(id);
    } catch (e) {
      this.logins.set(id, login);
      throw e;
    }
  }
  async remove(id: string): Promise<OwnerLoginRemoval> {
    const a = this.app(id);
    const login = this.logins.get(id);
    const pending = this.renewing.get(id);
    const latest = this.unsaved.get(id) ?? login;
    this.forget(id);
    if (!a || !login || !matches(login, a)) return { ok: true };
    const { appId, appSecret, domain } = a;
    // A renewal that already left the control plane may consume the refresh token we just removed.
    const rotated = pending?.login === login ? await pending.done.catch(() => undefined) : undefined;
    const credentials = (rotated ?? latest)?.credentials;
    if (!credentials) return { ok: true };
    try {
      // The official Lark CLI uses the accounts host and prefers the refresh token (internal/auth/revoke.go).
      const result = await request(
        this.fetch,
        'https://' + accountsHost(domain) + '/oauth/v1/revoke',
        {
          method: 'POST',
          body: new URLSearchParams({
            client_id: appId,
            client_secret: appSecret,
            token: credentials.refresh ?? credentials.access,
            token_type_hint: credentials.refresh ? 'refresh_token' : 'access_token',
          }),
        },
        this.lifetime.signal,
        true,
      );
      if (result.error || (result.code != null && result.code !== 0)) throw Error();
      return { ok: true };
    } catch {
      return { ok: true, warning: '本地登录凭证已删除，未能确认飞书已撤销授权。请在飞书检查授权状态。' };
    }
  }

  changed(id: string) {
    const login = this.logins.get(id);
    if (login && !matches(login, this.app(id))) this.forget(id);
    else if (this.active()?.appId === id) this.cancel(this.current!.view.id);
  }

  private token(a: App, grant: Record<string, string>, signal: AbortSignal) {
    return request(
      this.fetch,
      openPlatformUrl(a.domain) + '/open-apis/authen/v2/oauth/token',
      {
        method: 'POST',
        body: new URLSearchParams({ client_id: a.appId, client_secret: a.appSecret, ...grant }),
      },
      signal,
    );
  }
  start(a: App) {
    const host = accountsHost(a.domain);
    const active = this.active();
    if (active) {
      if (active.appId === a.id) return this.status()!;
      throw Error('请先完成或取消正在进行的登录');
    }
    return this.begin({ id: uuid(), appId: a.id, status: 'starting', message: '正在生成登录链接…' }, async (run) => {
      const { signal } = run;
      const scopes = await loginScopes(this.fetch, a, signal);
      signal.throwIfAborted();
      const device = await request(
        this.fetch,
        'https://' + host + '/oauth/v1/device_authorization',
        {
          method: 'POST',
          headers: { authorization: 'Basic ' + Buffer.from(a.appId + ':' + a.appSecret).toString('base64') },
          body: new URLSearchParams({ client_id: a.appId, scope: scopes.join(' ') }),
        },
        signal,
      );
      const url = device.verification_uri_complete;
      if (
        !nonempty(device.device_code) ||
        !positive(device.interval) ||
        !positive(device.expires_in) ||
        !nonempty(url) ||
        [device.device_code, a.appSecret].some((secret) => decodeURIComponent(url).includes(secret))
      )
        throw Error('无效的登录链接');
      run.pending(url, device.expires_in, '请扫码或打开链接，确认授权登录。', loginHosts);
      const result = await this.poll(a, device.device_code, device.interval, signal);
      run.confirmed();
      const data = tokens(result);
      const user = await request(
        this.fetch,
        openPlatformUrl(a.domain) + '/open-apis/authen/v1/user_info',
        {
          headers: { authorization: 'Bearer ' + result.access_token },
        },
        signal,
      );
      signal.throwIfAborted();
      if (user.code !== 0 || !isRecord(user.data) || !nonempty(user.data.open_id) || !nonempty(user.data.name))
        throw Error('未能获取授权用户');
      const name: string = user.data.name;
      if (
        [device.device_code, a.appSecret, result.access_token, result.refresh_token].some(
          (secret) => nonempty(secret) && name.includes(secret),
        )
      )
        throw Error('无效的用户名');
      if (!a.allowedUsers.includes(user.data.open_id))
        return run.finish('error', '授权账号不在这个应用的允许名单中，未保存登录凭证。');
      const login = {
        id: a.id,
        appId: a.appId,
        domain: a.domain,
        openId: user.data.open_id,
        name,
        authorizedAt: Date.now(),
        ...data,
      };
      this.save(login);
      run.finish('completed', summary(login).reason ?? '已授权登录。');
    });
  }

  private async poll(a: App, deviceCode: string, seconds: number, signal: AbortSignal) {
    let interval = seconds * 1000;
    while (!signal.aborted) {
      await timers.setTimeout(interval, undefined, { signal });
      const result = await this.token(
        a,
        { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: deviceCode },
        signal,
      );
      if (result.error === 'authorization_pending') continue;
      if (result.error === 'slow_down') {
        interval += 5000;
        continue;
      }
      if (result.error) throw { code: result.error };
      return result;
    }
    throw Error('已停止等待确认');
  }

  // A timer and concurrent senders must share the same exchange. Logout, replacement and app edits
  // invalidate the record by identity, so a late answer cannot recreate an old login.
  private async renew(a: App, login: Login, refresh: string) {
    const unsaved = this.unsaved.get(a.id);
    if (unsaved) {
      this.save(unsaved);
      return unsaved;
    }
    const result = await this.token(a, { grant_type: 'refresh_token', refresh_token: refresh }, this.lifetime.signal);

    // The refresh endpoint documents mismatch, invalid, expired, revoked and consumed respectively.
    // Network and server errors are inconclusive and must leave the original token on disk.
    const invalidGrant = result.error === 'invalid_grant' || [20024, 20026, 20037, 20064, 20073].includes(result.code);
    const next = invalidGrant ? { ...login, credentials: undefined } : { ...login, ...tokens(result) };
    if (this.logins.get(a.id) === login && matches(login, this.app(a.id)) && !this.lifetime.signal.aborted) {
      this.unsaved.set(a.id, next);
      this.save(next);
    }
    return next;
  }
  private requireLogin(id: string) {
    const a = this.app(id);
    const login = this.logins.get(id);
    if (!a || !login || !matches(login, a)) throw Error('此应用还没有所有者登录，请先授权登录。');
    const { reason } = summary(login);
    if (reason) throw Error(reason);
    const credentials = login.credentials;
    if (!credentials?.refresh || !credentials.refreshExpiresAt) throw Error(invalid);
    return {
      a,
      login,
      access: credentials.access,
      refresh: credentials.refresh,
      refreshExpiresAt: credentials.refreshExpiresAt,
    };
  }
  // This method is for control-plane senders only. Errors can be shown directly to the owner.
  async accessToken(id: string): Promise<string> {
    const { a, login, refresh, refreshExpiresAt } = this.requireLogin(id);
    if (login.expiresAt <= Date.now() + renewAhead || refreshExpiresAt <= Date.now() + renewAhead) {
      let pending = this.renewing.get(id);
      if (!pending) {
        pending = { login, done: this.renew(a, login, refresh).finally(() => this.renewing.delete(id)) };
        this.renewing.set(id, pending);
      }
      try {
        await pending.done;
      } catch {
        if (this.unsaved.has(id)) throw Error('无法保存飞书登录凭证，请检查状态目录。');
        // A failed early refresh does not make a still valid access token unusable.
      }
    }
    const { login: current, access } = this.requireLogin(id);
    if (current.authorizedAt !== login.authorizedAt || current.openId !== login.openId)
      throw Error('授权账号已变化，请重试。');
    if (current.expiresAt <= Date.now() || this.lifetime.signal.aborted) throw Error(retry);
    return access;
  }
  schedule() {
    if (this.timer || this.lifetime.signal.aborted) return;
    const tick = () => {
      for (const [id, login] of this.logins) {
        if (summary(login).valid) void this.accessToken(id).catch(() => {});
      }
    };
    tick();
    this.timer = setInterval(tick, 60000);
    this.timer.unref();
  }
  override stop() {
    super.stop();
    clearInterval(this.timer);
    this.lifetime.abort();
  }
}
