import QRCode from 'qrcode';
import type { Confirmation } from './contracts.ts';

// The hosts of the pages on which an owner creates an app or confirms its permissions. The console opens no other link for a new app, so
// one that was accepted here would leave the flow waiting for a confirmation that nobody can give.
const openHosts = ['open.feishu.cn', 'open.larkoffice.com', 'open.larksuite.com'];
// The device login also uses the accounts pages.
export const loginHosts = [...openHosts, 'accounts.feishu.cn', 'accounts.larkoffice.com', 'accounts.larksuite.com'];

export type ConfirmationOptions = {
  qr?: (url: string) => Promise<string>;
  timeoutMs?: number;
};

// Only the view can leave the control plane. In particular, the device code stays in the polling function.
export class Run<T extends Confirmation<string>> {
  readonly view: T;
  readonly controller = new AbortController();
  readonly signal = this.controller.signal;
  private timer?: NodeJS.Timeout;
  done?: Promise<void>;
  private readonly qr: (url: string) => Promise<string>;

  constructor(
    view: T,
    {
      timeoutMs = 25000,
      qr = (url) => QRCode.toDataURL(url, { width: 300, margin: 3, errorCorrectionLevel: 'M' }),
    }: ConfirmationOptions = {},
  ) {
    this.view = view;
    this.qr = qr;
    this.timer = setTimeout(() => this.finish('error', '生成链接超时，请稍后重试。'), timeoutMs);
    this.timer.unref();
  }

  pending(url: string, seconds: number, message: string, hosts = openHosts) {
    if (this.signal.aborted) return;
    const u = new URL(url);
    if (
      u.protocol !== 'https:' ||
      u.username ||
      u.password ||
      u.port ||
      !hosts.includes(u.hostname) ||
      ['device_code', 'access_token', 'refresh_token', 'client_secret', 'app_secret'].some((key) =>
        u.searchParams.has(key),
      ) ||
      !Number.isFinite(seconds) ||
      seconds <= 0
    )
      throw Error('确认链接无效');
    clearTimeout(this.timer);
    const ms = Math.min(3600, seconds) * 1000;
    Object.assign(this.view, { status: 'pending', url: u.href, expiresAt: Date.now() + ms, message });
    this.timer = setTimeout(() => this.finish('expired', '确认链接已过期，请重新生成。'), ms);
    this.timer.unref();
    // QR generation is local and optional. The link still works if rendering fails.
    void this.qr(u.href)
      .then((qr) => {
        if (this.view.url === u.href) this.view.qr = qr;
      })
      .catch(() => {});
  }

  confirmed() {
    this.signal.throwIfAborted();
    clearTimeout(this.timer);
    delete this.view.url;
    delete this.view.qr;
    delete this.view.expiresAt;
  }

  finish(status: T['status'], message: string) {
    if (this.signal.aborted) return;
    this.confirmed();
    this.view.status = status;
    this.view.message = message;
    this.controller.abort();
  }
}

// Each kind of confirmation has a single slot in /api/state. A late SDK callback can only change its own run.
export class Confirmations<T extends Confirmation<string>> {
  current: Run<T> | null = null;
  status(): T | null {
    return this.current ? { ...this.current.view } : null;
  }
  protected active() {
    return this.current && !this.current.signal.aborted ? this.current.view : null;
  }
  protected begin(view: T, work: (run: Run<T>) => Promise<void>, options?: ConfirmationOptions) {
    const run = new Run(view, options);
    this.current = run;
    run.done = work(run).catch((e) => {
      // Neither SDK errors nor OAuth descriptions are safe to display. They can contain the original request.
      if (e?.code === 'access_denied') run.finish('denied', '你已拒绝授权。');
      else if (e?.code === 'expired_token') run.finish('expired', '确认链接已过期，请重新生成。');
      else run.finish('error', '未能完成飞书确认，请检查应用配置后重试。');
    });
    return this.status()!;
  }
  cancel(id: string) {
    if (!this.current || this.current.view.id !== id) throw Error('确认流程已变化，请刷新后重试');
    this.current.finish('cancelled', '已停止等待确认。');
    return this.status()!;
  }
  stop() {
    this.current?.finish('cancelled', '已停止等待确认。');
  }
}
