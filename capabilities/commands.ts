import { isRecord } from '../store/core.ts';
import type { Machine } from '../store/state.ts';
import type { Sessions } from '../sessions/sessions.ts';

// The registry of the norn commands that agents run (see docs/tasks.md, 「调用方是谁」). A command reaches the control plane over the link
// of its machine as a kind, such as tasks or messages, an operation and a body (see machines/link.ts); the module that answers it registered
// it here under that kind and operation, with what it needs of its caller. run finds the command, checks the machine, identifies the caller
// once through the session layer (see Sessions.caller), checks what the command needs, runs the guards that plugins added to it, and then
// the command. The refusals that every command shares are worded here, once: a command that is not there, a request that names no agent,
// a machine that Bridge disconnected, and an agent that no session holds. Every other refusal is worded by the module that knows why.

// What a command needs of its caller, each need including the ones before it:
// - nothing: any request that reaches the control plane, from any machine whose client is in, such as norn call;
// - machine: a request from a machine that Bridge uses, such as norn skill;
// - agent: the reference of the agent that runs the command, which no session needs to hold, such as norn task bind;
// - session: an agent that a session holds, which is what most commands need.
export type Needs = 'nothing' | 'machine' | 'agent' | 'session';

// Who runs a command: the machine whose client passed the request on; the reference of the agent, when the request names one; and the
// session that holds that agent, with the labels by which the plugin of the session knows it, when one does.
export type Caller = { machine: Machine; agent?: string; session?: string; labels?: Record<string, string> };
// The caller that a command of each need is given: one that names an agent for agent, and one that a session holds for session.
export type CallerOf<N extends Needs> = N extends 'session'
  ? Caller & { agent: string; session: string; labels: Record<string, string> }
  : N extends 'agent'
    ? Caller & { agent: string }
    : Caller;

export type Command<N extends Needs = Needs> = {
  needs: N;
  // Resolves to what the agent reads, and rejects with what to tell it.
  run: (caller: CallerOf<N>, body: Record<string, unknown>) => unknown;
};

// A check that a plugin adds to commands that another module registered, for the sessions of its own: the text to refuse the caller
// with, or nothing when the plugin has nothing against it.
export type Guard = (caller: Caller) => string | undefined | Promise<string | undefined>;

// The word of each kind of command on the command line, which the shared refusals name: norn task, norn message, and so on.
const words: Record<string, string> = {
  tasks: 'task',
  messages: 'message',
  schedules: 'schedule',
  skills: 'skill',
  knowledge: 'knowledge',
  services: 'call',
};

const keyOf = (kind: string, op: string) => `${kind} ${op}`;

// The caller that agent, an agent of machine, is, with the session that holds it, if one does (see Sessions.caller).
export function identify(sessions: Pick<Sessions, 'caller'>, machine: Machine, agent: string): Caller {
  const found = sessions.caller(machine.id, agent);
  if ('session' in found) return { machine, agent, session: found.session, labels: found.labels };
  return { machine, agent };
}

export class Commands {
  #sessions: Pick<Sessions, 'caller'>;
  #commands = new Map<string, Command>();
  #guards: { kind: string; ops?: readonly string[]; check: Guard }[] = [];

  // sessions tell which session holds the agent that runs a command.
  constructor({ sessions }: { sessions: Pick<Sessions, 'caller'> }) {
    this.#sessions = sessions;
  }

  // Registers command as operation op of kind. A command is registered once: two modules answering one command is a wiring error.
  register<N extends Needs>(kind: string, op: string, command: Command<N>) {
    const key = keyOf(kind, op);
    if (this.#commands.has(key)) throw Error(`command ${key} is registered twice`);
    this.#commands.set(key, command as unknown as Command);
  }

  // Adds check to the commands of kind, to those among ops when given, else to every one of them, those registered later included.
  guard(kind: string, check: Guard, ops?: readonly string[]) {
    this.#guards.push({ kind, check, ...(ops && { ops }) });
  }

  // Operation op of kind, which the client of machine passed on with body: resolves to what the agent reads, and rejects with what to tell
  // it.
  async run(machine: Machine, kind: string, op: string, body: unknown): Promise<unknown> {
    const command = this.#commands.get(keyOf(kind, op));
    if (!command) throw Error('未知的操作：' + op);
    if (!isRecord(body)) throw Error('请求内容无效');
    const caller = this.#caller(machine, kind, command.needs, body);
    for (const guard of this.#guards) {
      if (guard.kind !== kind || (guard.ops && !guard.ops.includes(op))) continue;
      const refused = await guard.check(caller);
      if (refused) throw Error(refused);
    }
    return command.run(caller as CallerOf<Needs>, body);
  }

  // The caller of a request of kind from machine, which names its agent in body.agent, checked against what the command needs. The
  // reference is checked before the machine, so that a request that names no agent is told so wherever it comes from.
  #caller(machine: Machine, kind: string, needs: Needs, body: Record<string, unknown>): Caller {
    const agent = typeof body.agent === 'string' && body.agent ? body.agent : undefined;
    const command = 'norn ' + (words[kind] ?? kind);
    if (!agent && (needs === 'agent' || needs === 'session'))
      throw Error(`缺少 Agent 的引用：${command} 要由运行时里的 Agent 运行`);
    if (needs !== 'nothing' && !machine.enabled) throw Error(`Bridge 已断开机器 ${machine.name} 的桥接`);
    if (!agent) return { machine };
    const caller = identify(this.#sessions, machine, agent);
    if (caller.session) return caller;
    if (needs === 'session')
      throw Error(
        `这个 Agent 不属于 Bridge 的任何会话（飞书话题、后台会话、自动化任务运行或接口运行）：${command} 要由这些会话里的 Agent 运行；` +
          '你在终端里时，先用 norn task bind 把自己绑定到一个话题',
      );
    return caller;
  }
}
