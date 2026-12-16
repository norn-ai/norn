import type { Call } from '../store/core.ts';
import type { Machine } from '../store/state.ts';
import type { ServiceRequest, ServiceAnswer } from './link.ts';
import type { Commands } from '../capabilities/commands.ts';
// What norn call asks of the control plane, by operation: call makes a request of a service of a machine, list names the services there are.
export type ServiceOps = {
  call: { request: ServiceRequest; answer: ServiceAnswer };
  list: { request: {}; answer: { services: string[] } };
};
// The machines whose client is in, enabled, with the names of the services that each announced in its hello.
type Offers = () => { machine: Machine; services: string[] }[];
// How long the control plane lets the offering client take for one request: above the client's own limit (see services.ts), below what norn call waits.
const forwardMs = 50000;
// The reason a call failed, as the one line that norn call prints. A message of the client's own is for the agent and carries no token.
function reason(m: Machine, service: string, e: any) {
  if (e?.code === 'client_offline') return `${m.name} 的 Bridge 客户端不在线`;
  if (e?.code === 'unknown_method') return `${m.name} 的 Bridge 客户端不支持调用服务，需要升级`;
  if (e?.code === 'service_unreachable' || e?.timedOut)
    return `服务「${service}」没有响应：请所有者检查 ${m.name} 上的服务`;
  return String(e?.message || '未知错误')
    .split('\n')[0]
    .slice(0, 300);
}
// The control plane's side of norn call: it routes a request to the connected, enabled machine that offers the service named in it, passes it on
// to that machine's client without looking into it, and resolves to the answer. A name that two machines offer is a config error: it is logged
// and its calls are refused until one machine drops it. Which machine asks does not matter: any agent may call a service, and what a service
// allows is bounded by the config of the machine that offers it.
export class ServiceCalls {
  declare deps: { offers: Offers; call: Call; log: (kind: string, message: string, level?: 'info' | 'error') => void };
  // offers is read at each call; call reaches a machine's client (see Clients.call); log writes to the console's log.
  constructor(deps: ServiceCalls['deps']) {
    this.deps = deps;
  }
  // Registers norn call and norn call --list, which need nothing of their caller: any agent may call a service, also on a machine that
  // Bridge disconnected, since what a service allows is bounded by the config of the machine that offers it.
  register(commands: Commands) {
    commands.register('services', 'list', { needs: 'nothing', words: 'norn call', run: () => this.list() });
    commands.register('services', 'call', {
      needs: 'nothing',
      words: 'norn call',
      run: (_caller, body) => this.call(body),
    });
  }
  // The names of the services there are.
  list(): ServiceOps['list']['answer'] {
    return { services: [...new Set(this.deps.offers().flatMap((o) => o.services))].sort() };
  }
  async call(request: Record<string, unknown>): Promise<ServiceOps['call']['answer']> {
    const offers = this.deps.offers();
    if (typeof request.service !== 'string' || !request.service) throw Error('请求内容无效：缺少 service');
    const service = request.service,
      by = offers.filter((o) => o.services.includes(service)).map((o) => o.machine);
    if (!by.length) {
      const names = [...new Set(offers.flatMap((o) => o.services))].sort();
      throw Error(
        `没有机器提供服务「${service.slice(0, 40)}」；${names.length ? '现有的服务：' + names.join('、') : '现在没有任何服务'}`,
      );
    }
    if (by.length > 1) {
      const message = `服务「${service}」同时由 ${by.map((m) => m.name).join('、')} 提供，配置有误，暂时不能调用`;
      this.deps.log('服务', message, 'error');
      throw Error(message + '：请所有者让一台机器去掉它');
    }
    try {
      return await this.deps.call(by[0], 'callService', request as ServiceRequest, { timeoutMs: forwardMs });
    } catch (e) {
      throw Error(reason(by[0], service, e));
    }
  }
}
