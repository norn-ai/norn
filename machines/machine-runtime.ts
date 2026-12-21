import { randomUUID } from 'node:crypto';
import type { Call } from './operations.ts';
import type { Machine } from './contracts.ts';
import type { AgentRuntime, RuntimeEvent } from './agent-runtime.ts';

export function runtimeFailure(method: string, e: Error & { code?: string; timedOut?: boolean }) {
  if (e.code === 'client_offline' || e.code === 'disconnected')
    return Object.assign(Error(e.message, { cause: e }), e, {
      notSent: e.code === 'client_offline',
      code: 'machine_offline',
    });
  // A transport timeout needs reconciliation. A local uncertain write is a terminal delivery result.
  if (e.timedOut && (!e.code || method !== 'deliver'))
    return Object.assign(Error(e.message, { cause: e }), e, { code: 'runtime_unreachable' });
  return e;
}

export function machineRuntime(call: Call) {
  const readers = new Map<string, AbortController>();
  function of(m: Machine): AgentRuntime {
    const run: Call = async (machine, method, params, options) => {
      if (!machine.enabled) throw Object.assign(Error('机器已停用'), { code: 'machine_offline' });
      try {
        return await call(machine, method, params, options);
      } catch (e) {
        throw runtimeFailure(method, e);
      }
    };
    return {
      start: (spec, operationId) => run(m, 'start', { spec, operationId }, { timeoutMs: 150000 }),
      attach: (ref, operationId) => run(m, 'attach', { ref, operationId }),
      deliver: (process, input, options) => run(m, 'deliver', { process, input, ...options }),
      answer: async (process, request, answer) => {
        await run(m, 'answer', { process, request, answer });
      },
      retry: async (process) => {
        await run(m, 'retry', { process });
      },
      interrupt: async (process) => {
        await run(m, 'interrupt', { process });
      },
      close: async (process) => {
        await run(m, 'close', { process });
      },
      detach: async (process) => {
        await run(m, 'detach', { process });
      },
      cancel: async (operation) => {
        await run(m, 'cancelOperation', { operation });
      },
      async *events(after, options = {}): AsyncIterable<RuntimeEvent> {
        const reader = randomUUID();
        const controller = new AbortController();
        const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
        if (signal.aborted) return;
        if (readers.has(m.id)) throw Error('runtime reader already active');
        readers.set(m.id, controller);
        const cancel = () => {
          if (readers.get(m.id) !== controller) return;
          readers.delete(m.id);
          void call(m, 'cancelEvents', { reader }).catch(() => {});
        };
        signal.addEventListener('abort', cancel);
        try {
          while (!signal.aborted) {
            const batch = await run(m, 'runtimeEvents', { reader, after }, { timeoutMs: 25000 });
            if (signal.aborted) return;
            if (after !== undefined && batch.previous !== after) throw Error('runtime predecessor mismatch');
            options.checkpoint?.(batch.previous);
            for (const event of batch.events) {
              if (signal.aborted) return;
              yield event;
              after = event.cursor;
            }
          }
        } finally {
          signal.removeEventListener('abort', cancel);
          cancel();
        }
      },
    };
  }
  return {
    of,
    processes: (m: Machine) => call(m, 'processes', {}),
    latestReply: (m: Machine, ref: string) => call(m, 'latestReply', { ref }),
  };
}
export type MachineRuntime = ReturnType<typeof machineRuntime>;
