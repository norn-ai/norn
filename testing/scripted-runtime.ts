import fs from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { FakeAgentRuntime } from './fake-agent-runtime.ts';

// The test appends to a file to commit new events in a separate client process. With waiting, both agents work on a turn and wait on a
// permission request, so that what is given to them waits; the commit withdraws the requests and ends the turns.
export default function scripted({
  events,
  calls,
  request,
  waiting,
  delay,
}: {
  events: string;
  calls: string;
  request: boolean;
  waiting: boolean;
  delay: number;
}) {
  return {
    name: 'herdr',
    fields: ['HERDR_PANE_ID', 'HERDR_SESSION'],
    async open({ machine }: { machine: string }) {
      if (delay) await wait(delay);
      const log = new FakeAgentRuntime();
      const primary = 'w1:p1';
      const refs = waiting ? [primary, 'w1:p2'] : [primary];
      const managed = machine === 'm' && (request || waiting);
      const permission = {
        id: '1',
        kind: 'permission' as const,
        toolName: 'Bash',
        inputPreview: 'ls -la',
        decisions: ['allow' as const],
      };
      if (managed && waiting)
        for (const ref of refs) {
          log.emit(ref, { type: 'turn.started' });
          log.emit(ref, { type: 'request.opened', request: permission });
        }
      if (managed && request) log.emit(primary, { type: 'request.opened', request: permission });
      let consumed = false;
      const commit = () => {
        if (consumed || !fs.readFileSync(events, 'utf8')) return;
        consumed = true;
        if (waiting)
          for (const ref of refs) {
            log.emit(ref, { type: 'request.closed', request: '1', how: 'withdrawn' });
            log.endTurn(ref, undefined);
          }
        else log.emit(primary, { type: 'reply', text: '第二条' });
      };
      const watcher = managed ? fs.watch(events, commit) : undefined;
      if (managed) commit();
      const attach = log.attach.bind(log);
      log.attach = async (ref, id) => {
        fs.appendFileSync(calls, 'attach ' + ref + '\n');
        return attach(ref, id);
      };
      const deliver = log.deliver.bind(log);
      log.deliver = async (process, input) => {
        fs.appendFileSync(calls, 'deliver ' + process + ' ' + input.id + ' ' + JSON.stringify(input.text) + '\n');
        return deliver(process, input);
      };
      log.detach = async (process) => {
        fs.appendFileSync(calls, 'detach ' + process + '\n');
        log.exit(process, 'detached');
      };
      return Object.assign(log, {
        processes: async () =>
          refs.map((displayRef) => ({
            displayRef,
            kind: 'claude',
            labels: ['评审'],
            status: waiting ? 'blocked' : 'idle',
            hidden: false,
            resume: 's-1',
            ...(managed ? { attached: true, process: displayRef } : { attached: false, ref: displayRef }),
          })),
        latestReply: async () => null,
        stop: async () => watcher?.close(),
        caller: async (env: NodeJS.ProcessEnv, ref?: string) => {
          if (!ref) (await import('../runtimes/herdr/durable-runtime.ts')).callerSession(env, 'default');
          const agent = ref ?? env.HERDR_PANE_ID;
          return managed && agent === primary ? { process: agent } : { agent };
        },
      });
    },
  };
}
