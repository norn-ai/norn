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
// The content of the credentials file. Each write has a higher revision than the one before, which tells whether a file that a failed
// write left behind is newer than the credentials file (see OwnerLogins.load).
type Snapshot = { revision: number; logins: Login[] };
function readSnapshot(file: string): Snapshot {
  const snapshot = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!positive(snapshot?.revision) || !Array.isArray(snapshot.logins)) throw Error('unknown content');
  return snapshot;
}
const renewAhead = 5 * 60000;
// How long stop waits for exchanges that already went out. The launcher kills a control plane that has not exited 5 seconds after it was
// told to stop (see releases/launcher.mts), and an answer normally comes within a second, so this leaves the last second for the write.
const stopLimit = 4000;
const invalid = '飞书登录已失效，请重新授权。';
const retry = '暂时无法续期飞书登录，请稍后重试。';
const notSaved = '无法保存飞书登录凭证，请检查状态目录。';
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
  // The apps whose login changed since the last successful write. Feishu takes a refresh token once, so after an exchange whose result could
  // not be saved only the write is repeated, and the new token is neither used nor exchanged before it succeeds.
  private readonly unsaved = new Set<string>();
  private readonly renewing = new Map<string, { login: Login; done: Promise<Login> }>();
  private readonly lifetime = new AbortController();
  private revision = 0;
  private stopping = false;
  private timer?: NodeJS.Timeout;

  constructor(store: Store, fetch: typeof globalThis.fetch) {
    super();
    this.store = store;
    this.fetch = fetch;
    this.file = path.join(store.dir, 'owner-logins.json');
    this.load();
  }
  private app(id: string) {
    return this.store.data.apps.find((a) => a.id === id);
  }

  // Reads the newest logins that a write finished, which are in a file beside the credentials file when the write could not replace it.
  private load() {
    let newest: Snapshot = { revision: 0, logins: [] };
    let recovered = false;
    try {
      if (fs.existsSync(this.file)) newest = readSnapshot(this.file);
    } catch {
      // JSON syntax errors include fragments of the input, which may be credentials.
      throw Error('无法读取飞书登录凭证文件。');
    }
    for (const file of this.recoverable()) {
      try {
        const snapshot = readSnapshot(file);
        if (snapshot.revision <= newest.revision) continue;
        newest = snapshot;
        recovered = true;
      } catch {
        // The write was cut short, so the credentials file still has the newest logins that were saved.
      }
    }
    this.revision = newest.revision;
    for (const login of newest.logins) {
      const valid = matches(login, this.app(login.id));
      if (valid) {
        accountsHost(login.domain);
        this.logins.set(login.id, login);
      }
      if (recovered || !valid) this.unsaved.add(login.id);
    }
    if (this.unsaved.size) this.retrySave();
    else this.clean();
  }
  private recoverable() {
    const prefix = path.basename(this.file) + '.renewed-';
    return fs
      .readdirSync(this.store.dir)
      .filter((name) => name.startsWith(prefix))
      .map((name) => path.join(this.store.dir, name));
  }
  // Deletes the files that earlier writes left behind, except keep. They may hold credentials of a login that is gone, so what cannot be
  // deleted now is tried again by the timer.
  private clean(keep?: string) {
    try {
      for (const file of [this.temporary(), ...this.recoverable()]) if (file !== keep) fs.rmSync(file, { force: true });
    } catch {}
  }
  private temporary() {
    return this.file + '.tmp';
  }

  // Writes all logins to a new file and moves it over the credentials file. When only the move fails, the new file stays for the next start
  // if it holds the result of an exchange, which cannot be had again. A change that the owner is told has failed must not take effect
  // later, so its file is deleted.
  private save(exchanged: boolean) {
    const next = exchanged ? this.file + '.renewed-' + uuid() : this.temporary();
    const snapshot: Snapshot = { revision: ++this.revision, logins: [...this.logins.values()] };
    let written = false;
    try {
      fs.writeFileSync(next, JSON.stringify(snapshot), { mode: 0o600, flush: true });
      written = true;
      fs.renameSync(next, this.file);
    } catch {
      if (written && exchanged) {
        // The new file also has the logins of the files that were left before it.
        this.clean(next);
      } else {
        try {
          fs.rmSync(next, { force: true });
        } catch {}
      }
      throw Error(notSaved);
    }
    this.unsaved.clear();
    this.clean();
  }
  private retrySave() {
    try {
      this.save(true);
    } catch {
      // The timer tries again, and the owner sees the reason when the login is needed (see accessToken).
    }
  }
  // Puts next in place of the login of app id, or deletes the login without next. A change that cannot be saved is not made.
  private replace(id: string, next?: Login) {
    const login = this.logins.get(id);
    if (next) this.logins.set(id, next);
    else this.logins.delete(id);
    try {
      this.save(false);
    } catch (e) {
      if (login) this.logins.set(id, login);
      else this.logins.delete(id);
      throw e;
    }
  }

  summary(a: App) {
    const login = this.logins.get(a.id);
    if (login && matches(login, a)) return summary(login);
  }
  // The login of a with the open_id of its account, for control-plane senders, which have to go on as the same account (see official-way.ts).
  // accessToken gives the token of the account that this gives at the same moment, or rejects when another one logged in meanwhile.
  account(a: App) {
    const login = this.logins.get(a.id);
    if (login && matches(login, a)) return { ...summary(login), openId: login.openId };
  }
  private forgetFlow(id: string) {
    if (this.current?.view.appId !== id) return;
    this.cancel(this.current.view.id);
    this.current = null;
  }
  async remove(id: string): Promise<OwnerLoginRemoval> {
    const a = this.app(id);
    const login = this.logins.get(id);
    const pending = this.renewing.get(id);
    if (login) this.replace(id);
    this.forgetFlow(id);
    if (!a || !login || !matches(login, a)) return { ok: true };
    const { appId, appSecret, domain } = a;
    // A renewal that already left the control plane may consume the refresh token we just removed.
    const rotated = pending?.login === login ? await pending.done.catch(() => undefined) : undefined;
    const credentials = (rotated ?? login).credentials;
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

  // Saves a change of app id, which save does, and deletes the login if it does not fit the changed app. Both happen or neither: when one
  // of them fails, this throws and the login is as before.
  changed(id: string, save: () => void) {
    const login = this.logins.get(id);
    const ended = login && !matches(login, this.app(id));
    if (ended) this.replace(id);
    try {
      save();
    } catch (e) {
      if (ended) {
        this.logins.set(id, login);
        this.unsaved.add(id);
        this.retrySave();
      }
      throw e;
    }
    if (ended) this.forgetFlow(id);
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
      try {
        this.replace(a.id, login);
      } catch {
        return run.finish('error', notSaved);
      }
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
    const result = await this.token(a, { grant_type: 'refresh_token', refresh_token: refresh }, this.lifetime.signal);

    // The refresh endpoint documents mismatch, invalid, expired, revoked and consumed respectively.
    // Network and server errors are inconclusive and must leave the original token on disk.
    const invalidGrant = result.error === 'invalid_grant' || [20024, 20026, 20037, 20064, 20073].includes(result.code);
    const next = invalidGrant ? { ...login, credentials: undefined } : { ...login, ...tokens(result) };
    if (this.logins.get(a.id) === login && matches(login, this.app(a.id))) {
      this.logins.set(a.id, next);
      this.unsaved.add(a.id);
      this.save(true);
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
    if (this.unsaved.has(id)) this.save(true);
    const due = Math.min(login.expiresAt, refreshExpiresAt) <= Date.now() + renewAhead;
    if (due && !this.stopping) {
      let pending = this.renewing.get(id);
      if (!pending) {
        pending = { login, done: this.renew(a, login, refresh).finally(() => this.renewing.delete(id)) };
        this.renewing.set(id, pending);
      }
      // A failed early renewal does not make a still valid access token unusable. What it left is checked below.
      await pending.done.catch(() => {});
    }
    const { login: current, access } = this.requireLogin(id);
    if (current.authorizedAt !== login.authorizedAt || current.openId !== login.openId)
      throw Error('授权账号已变化，请重试。');
    if (this.unsaved.has(id)) throw Error(notSaved);
    if (current.expiresAt <= Date.now() || this.stopping) throw Error(retry);
    return access;
  }
  schedule() {
    if (this.timer || this.stopping) return;
    const tick = () => {
      if (this.unsaved.size) this.retrySave();
      else this.clean();
      for (const [id, login] of this.logins) {
        if (summary(login).valid) void this.accessToken(id).catch(() => {});
      }
    };
    tick();
    this.timer = setInterval(tick, 60000);
    this.timer.unref();
  }
  // Starts no more renewals and waits for those that went out: Feishu may already have used up their tokens, and the successors are only in
  // the answers.
  override async stop() {
    super.stop();
    clearInterval(this.timer);
    this.stopping = true;
    const limit = setTimeout(() => this.lifetime.abort(), stopLimit);
    await Promise.allSettled([...this.renewing.values()].map((r) => r.done));
    clearTimeout(limit);
    this.lifetime.abort();
    if (this.unsaved.size) this.retrySave();
  }
}
