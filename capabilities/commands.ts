import type { Identity } from '../machines/link.ts';
import { isRecord } from '../store/core.ts';
import type { Machine } from '../machines/contracts.ts';
import type { SessionCaller } from '../sessions/session-types.ts';
type Resolver = { caller(machine: string, process: string): SessionCaller };

// The registry of the norn commands that agents run (see docs/tasks.md, 「调用方是谁」). A command reaches the control plane over the link
// of its machine as a kind, such as tasks or messages, an operation and a body (see machines/link.ts); the module that answers it registered
// it here under that kind and operation, with what it needs of its caller. run finds the command, checks the machine, identifies the caller
// once through the session layer (see Sessions.caller), checks what the command needs, runs the guards that plugins added to it, and then
// the command. The refusals that every command shares are worded here, once: a command that is not there, a request that names no agent,
// a machine that is disabled, and an agent that no session holds. Every other refusal is worded by the module that knows why.

// What a command needs of its caller, each need including the ones before it:
// - nothing: any request that reaches the control plane, from any machine whose client is connected, also one that is disabled in the
//   console (which the refusals call 断开了桥接) while its client stays connected, such as norn call;
// - machine: a request from a machine that is enabled, such as norn skill;
// - agent: the reference of the agent that runs the command, which no session needs to hold, such as norn task bind;
// - session: an agent that a session holds, which is what most commands need.
export type Needs = 'nothing' | 'machine' | 'agent' | 'session';

// Who runs a command: the machine whose client passed the request on; the reference of the agent, when the request names one; and the
// session that holds that agent, with the labels by which the plugin of the session knows it, when one does.
export type Caller = {
  machine: Machine;
  process?: string;
  agent?: string;
  session?: string;
  labels?: Record<string, string>;
};
// The caller that a command of each need is given: one that names an agent for agent, and one that a session holds for session.
export type CallerOf<N extends Needs> = N extends 'session'
  ? Caller & { process: string; session: string; labels: Record<string, string> }
  : N extends 'agent'
    ? Caller & ({ agent: string } | { process: string; session: string })
    : Caller;

export type Command<N extends Needs = Needs> = {
  needs: N;
  // What an agent types to run the command, such as norn task, which the shared refusals name.
  words: string;
  // Resolves to what the agent reads, and rejects with what to tell it.
  run: (caller: CallerOf<N>, body: Record<string, unknown>) => unknown;
};

// A check that a plugin adds to commands that another module registered, for the sessions of its own: the text to refuse the caller
// with, or nothing when the plugin has nothing against it.
export type Guard = (caller: Caller) => string | undefined | Promise<string | undefined>;

const keyOf = (kind: string, op: string) => `${kind} ${op}`;

export function identify(sessions: Resolver, machine: Machine, identity: Identity): Caller {
  if ('reason' in identity) return { machine };
  if ('agent' in identity) return { machine, agent: identity.agent };
  const found = sessions.caller(machine.id, identity.process);

  return { machine, process: identity.process, session: found.session, labels: found.labels };
}
export class Commands {
  // Run the command and its result annotation under the same verified identity.
  around?: (
    caller: Caller,
    kind: string,
    op: string,
    body: Record<string, unknown>,
    run: () => unknown,
  ) => Promise<unknown>;

  #sessions: Resolver;
  #commands = new Map<string, Command>();
  #guards: { kind: string; ops?: readonly string[]; check: Guard }[] = [];

  // sessions tell which session holds the agent that runs a command.
  constructor({ sessions }: { sessions: Resolver }) {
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
  async run(machine: Machine, kind: string, op: string, body: unknown, identity?: Identity): Promise<unknown> {
    const command = this.#commands.get(keyOf(kind, op));
    if (!command) throw Error('未知的操作：' + op);
    if (!isRecord(body)) throw Error('请求内容无效');
    const caller = this.#caller(machine, command, identity);
    for (const guard of this.#guards) {
      if (guard.kind !== kind || (guard.ops && !guard.ops.includes(op))) continue;
      const refused = await guard.check(caller);
      if (refused) throw Error(refused);
    }
    const run = () => command.run(caller as CallerOf<Needs>, body);
    return this.around ? this.around(caller, kind, op, body, run) : run();
  }

  #caller(machine: Machine, { needs, words }: Command, identity?: Identity): Caller {
    if ((!identity || 'reason' in identity) && (needs === 'agent' || needs === 'session'))
      throw Error(`缺少 Agent 的引用：${words} 要由运行时里的 Agent 运行`);
    if (needs !== 'nothing' && !machine.enabled) throw Error(`Bridge 已断开机器 ${machine.name} 的桥接`);
    const caller: Caller = identity ? identify(this.#sessions, machine, identity) : { machine };
    if (!caller.session && needs === 'session')
      throw Error(`这个 Agent 不属于 Bridge 的任何会话：${words} 要由会话里的 Agent 运行`);
    return caller;
  }
}
