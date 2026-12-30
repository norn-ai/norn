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
// write left behind is newer than the credentials file (see OwnerLogins.sortLeftovers).
type Snapshot = { revision: number; logins: Login[] };
// The logins in file, or undefined when its content is not complete. Throws when the file cannot be read, which says nothing about what
// is in it.
function readSnapshot(file: string): Snapshot | undefined {
  const content = fs.readFileSync(file, 'utf8');
  try {
    const snapshot = JSON.parse(content);
    if (positive(snapshot?.revision) && Array.isArray(snapshot.logins)) return snapshot;
  } catch {
    // The syntax error includes fragments of the content, which may be credentials.
  }
}
// Deletes file if it exists. The timer tries again when it cannot be deleted now (see OwnerLogins.schedule).
function discard(file: string) {
  try {
    fs.rmSync(file, { force: true });
  } catch {}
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

  // Reads the newest logins that were written, which are in a file beside the credentials file when that could not be replaced.
  private load() {
    let saved: Snapshot | undefined = { revision: 0, logins: [] };
    try {
      if (fs.existsSync(this.file)) saved = readSnapshot(this.file);
    } catch {
      saved = undefined;
    }
    if (!saved) throw Error('无法读取飞书登录凭证文件。');
    const { recovered, unread } = this.sortLeftovers(saved.revision);
    if (unread)
      this.log(`有 ${unread} 个续期后留下的登录凭证文件读取失败，文件已保留，下次启动时再读取，请检查状态目录。`);
    const { revision, logins } = recovered ?? saved;
    this.revision = revision;
    for (const login of logins) {
      const valid = matches(login, this.app(login.id));
      if (valid) {
        accountsHost(login.domain);
        this.logins.set(login.id, login);
      }
      if (recovered || !valid) this.unsaved.add(login.id);
    }
    if (this.unsaved.size) this.retrySave();
  }
  // A log line that cannot be saved must not keep the control plane down or turn a change that was made into one that failed.
  private log(message: string) {
    try {
      this.store.log('飞书登录', message, 'error');
    } catch {}
  }
  private temporary() {
    return this.file + '.tmp';
  }
  // The files of writes that did not replace the credentials file. A directory that cannot be listed counts as having none, because this
  // must fail neither the start nor a save that worked; the timer looks again.
  private leftovers() {
    const prefix = path.basename(this.file) + '.renewed-';
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.store.dir);
    } catch {}
    return names.filter((name) => name.startsWith(prefix)).map((name) => path.join(this.store.dir, name));
  }
  // Finds the newest logins that failed writes left behind, if they are newer than revision, and deletes the other files: those whose
  // content is not complete and those that a newer one makes useless. A file that cannot be read now may hold the only copy of a renewed
  // login, so it stays, and unread counts it.
  private sortLeftovers(revision: number) {
    let recovered: Snapshot | undefined;
    let newest: string | undefined;
    let unread = 0;
    discard(this.temporary());
    for (const file of this.leftovers()) {
      let snapshot;
      try {
        snapshot = readSnapshot(file);
      } catch {
        unread++;
        continue;
      }
      if (!snapshot || snapshot.revision <= (recovered?.revision ?? revision)) {
        discard(file);
        continue;
      }
      if (newest) discard(newest);
      recovered = snapshot;
      newest = file;
    }
    return { recovered, unread };
  }

  // Writes all logins to a new file and moves it over the credentials file. When that fails and the logins include the result of an
  // exchange, which cannot be had again, the new file stays for the next start, also when only flushing it failed, since its content may be
  // complete. A change that the owner is told has failed must not take effect later, so its file is deleted.
  private save(exchanged: boolean) {
    const next = exchanged ? this.file + '.renewed-' + uuid() : this.temporary();
    // The time makes the revision higher than that of any file written earlier, also of one that could not be read at the start.
    this.revision = Math.max(this.revision + 1, Date.now());
    const snapshot: Snapshot = { revision: this.revision, logins: [...this.logins.values()] };
    try {
      fs.writeFileSync(next, JSON.stringify(snapshot), { mode: 0o600, flush: true });
      fs.renameSync(next, this.file);
    } catch {
      // The new file also has the logins of the files that were left before it, so repeated failures do not add up.
      if (exchanged) this.sortLeftovers(0);
      else discard(next);
      throw Error(notSaved);
    }
    this.unsaved.clear();
    for (const file of [this.temporary(), ...this.leftovers()]) discard(file);
  }
  // Saves what a failed write left unsaved, and tells whether that worked. If not, the timer tries again, and the owner sees the reason
  // when the login is needed (see accessToken).
  private retrySave() {
    try {
      this.save(true);
      return true;
    } catch {
      return false;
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
    // The login of an app that changed may still be on the disk (see changed), and logging out has to delete that as well.
    if (login || this.unsaved.has(id)) this.replace(id);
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

  // Deletes the login of app id if it no longer fits the app, whose change or removal has been saved. This cannot fail: a login that is
  // still on the disk does no harm, because it is compared with the app at every start and use, and the timer goes on trying to delete it.
  changed(id: string) {
    const login = this.logins.get(id);
    if (!login || matches(login, this.app(id))) {
      if (this.active()?.appId === id) this.cancel(this.current!.view.id);
      return;
    }
    this.logins.delete(id);
    this.unsaved.add(id);
    this.forgetFlow(id);
    if (!this.retrySave())
      this.log('应用已变更，它的所有者登录已失效，但凭证文件未能更新，正在自动重试，请检查状态目录。');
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
      // A file that could not be read at the start may hold the successor of a token that Feishu refuses. It stays useful for the next
      // start only as long as nothing newer is saved, and the refusal need not be: Feishu repeats it.
      if (invalidGrant && this.leftovers().length) return next;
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
      else this.sortLeftovers(this.revision);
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
