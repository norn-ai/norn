import { registerApp } from '@larksuite/channel';
import { normalizeApp } from './platform.ts';
import { botScopes } from './permissions.ts';
import { Confirmations, type Run, type ConfirmationOptions } from './confirmation.ts';
import { text, uuid } from '../store/core.ts';
import type { Store } from './storage.ts';
import type { App, Confirmation } from './contracts.ts';

type Registration = Confirmation<'connecting' | 'completed' | 'needs_owner' | 'connection_error'> & {
  name: string;
  appId?: string;
};
type Options = ConfirmationOptions & {
  register?: typeof registerApp;
  connect?: (a: App, signal: AbortSignal) => Promise<boolean>;
};

export class Registrations extends Confirmations<Registration> {
  readonly store: Store;
  readonly options: Options;
  constructor(store: Store, options: Options = {}) {
    super();
    this.store = store;
    this.options = options;
  }
  start(input: { name?: unknown }) {
    if (this.active()) return this.status()!;
    return this.begin(
      {
        id: uuid(),
        name: text(input.name || 'Herdr 工作助手', 60),
        status: 'starting',
        message: '正在生成飞书创建链接…',
      },
      (r) => this.run(r),
      this.options,
    );
  }
  private async run(r: Run<Registration>) {
    const result = await (this.options.register ?? registerApp)({
      source: 'herdr-bridge',
      createOnly: false,
      addons: {
        preset: false,
        scopes: { tenant: botScopes() },
        events: { items: { tenant: ['im.message.receive_v1', 'im.chat.updated_v1'] } },
        callbacks: { items: ['card.action.trigger'] },
      },
      signal: r.signal,
      appPreset: { name: r.view.name, desc: '通过 norn 在飞书里使用 Agent' },
      onQRCodeReady: (info) =>
        r.pending(info.url, Math.min(600, info.expireIn), '用飞书扫码或打开创建页，在官方页面确认应用与权限。'),
      onStatusChange: (info) => {
        if (!r.signal.aborted && info.status === 'slow_down') r.view.message = '等待飞书确认。';
      },
    });
    r.confirmed();
    const existing = this.store.data.apps.find((a) => a.appId === result.client_id);
    const brand = result.user_info?.tenant_brand;
    if (brand && brand !== 'feishu' && brand !== 'lark') throw Error('unknown_brand');
    const owner = result.user_info?.open_id;
    const a =
      existing ||
      normalizeApp({
        name: r.view.name,
        appId: result.client_id,
        appSecret: result.client_secret,
        domain: brand === 'lark' ? 'lark' : 'feishu',
        allowedUsers: typeof owner === 'string' && /^ou_[a-zA-Z0-9]+$/.test(owner) ? [owner] : [],
      });
    if (!existing) {
      a.createdVia = 'registration';
      this.store.data.apps.push(a);
    }
    try {
      this.store.save();
    } catch (e) {
      if (!existing) this.store.data.apps = this.store.data.apps.filter((x) => x !== a);
      throw e;
    }
    r.view.appId = a.id;
    if (!a.allowedUsers.length) {
      r.finish('needs_owner', '请补充可操作用户');
      return;
    }
    r.view.status = 'connecting';
    r.view.message = '正在连接';
    try {
      await this.options.connect?.(a, r.signal);
      r.signal.throwIfAborted();
    } catch {
      r.finish('connection_error', '应用已添加，连接未成功');
      return;
    }
    r.finish('completed', '已连接');
    this.store.log('应用接入', r.view.name + ' 已通过飞书官方流程接入');
  }
}
