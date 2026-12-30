import { isRecord } from '../store/core.ts';
import type { AppDomain } from './contracts.ts';

// Apps can also be configured with the full HTTPS origin of their open platform.
export function openPlatformUrl(domain: string) {
  if (domain === 'lark') return 'https://open.larksuite.com';
  if (domain.startsWith('https://')) return domain;
  return 'https://open.feishu.cn';
}

export function accountsHost(domain: AppDomain) {
  switch (domain) {
    case 'feishu':
    case 'https://open.feishu.cn':
      return 'accounts.feishu.cn';
    case 'lark':
    case 'https://open.larksuite.com':
    case 'https://open.larkoffice.com':
      return 'accounts.larksuite.com';
    default:
      throw Error('此应用的域名不支持在线申请权限或所有者登录');
  }
}

// OAuth uses HTTP 400 for polling and for invalid grants. Leave those to the caller, but never expose
// network errors, malformed JSON or upstream descriptions, which can contain a copy of the request.
export async function request(
  fetch: typeof globalThis.fetch,
  url: string,
  init: RequestInit,
  signal: AbortSignal,
  revoke = false,
) {
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), 15000);
  try {
    signal.throwIfAborted();
    const res = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.any([signal, timeout.signal]) });
    if (!res.ok && (revoke || res.status !== 400)) throw Error();
    const text = await res.text();
    const body: unknown = revoke && !text ? {} : JSON.parse(text);
    if (!isRecord(body)) throw Error();
    // An answer that arrived is returned even when signal aborted since, because it may hold tokens that Feishu gives out once.
    return body;
  } catch {
    throw Error('飞书请求失败，请稍后重试');
  } finally {
    clearTimeout(timer);
  }
}
