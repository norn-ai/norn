// A module declares its command locator fields before opening machine-local state.
import type { Timed } from './owner-channel.ts';
import type { CallNotice, ControlApi, Peer } from './link.ts';
// The control plane as the agent network reaches it: the link of the client to it (see ControlApi in link.ts).
export type NetworkCenter = Peer<Pick<ControlApi, 'forward' | 'listAgents' | 'notice'>>;
// The agent network, through which the agents of this runtime reach the agents on other machines; the control plane routes between the
// machines by name (see network.ts).
// - join: takes part in the network as machine machine, which each hello of the control plane names. What the agents here ask of other
//   machines goes to center(), the control plane while the client is connected to it, else null. Joining again under the same name does
//   nothing, and under another name moves the runtime to that name.
// - leave: no longer takes part.
// - run: runs request, which an agent on another machine sent, and resolves to the runtime's response as it is, success or error.
// - deliver: hands notice to the calling agent here, and resolves to the runtime's response.
// - agents: the agents of this runtime as the network lists them to the agents of other machines, each in the runtime's own shape; the
//   control plane adds the machine of each (see Network.listAgents).
// run, deliver and agents reject with runtime_unreachable, runtime_invalid_response, timed_out or invalid_params.
export type AgentNetwork = {
  join(machine: string, center: () => NetworkCenter | null): void;
  leave(): void;
  run(params: Timed<{ request: object }>): Promise<object>;
  deliver(params: Timed<{ notice: CallNotice }>): Promise<object>;
  agents(params?: Timed<{}>): Promise<object[]>;
};

// What the client gives every runtime: env, the environment in which it runs programs (the environment of the user's login shell, see
// loginEnvironment in machine.ts), and log, which writes a line to the client's log. watchesCommands resolves to whether the client wants
// to hear of the shell commands of the agents before they run (see command-watch.ts): the runtime asks it whenever it starts an agent, and
// gives the agent a hook that reports them to the socket of the client when it does. It never rejects. Nothing asks when it is missing.
export type RuntimeContext = {
  env: NodeJS.ProcessEnv;
  log: (line: string) => void;
  watchesCommands?: () => Promise<boolean>;
};
// open gives a runtime changed, which it calls when the head of its events moved, with nothing, or when its agents are out of reach, with
// what the control plane shows (error) and how long ago it last reached them (unavailableMs); the next call with nothing says that they are
// back.
// The runtime alone decides that its agents are out of reach: the client tells the control plane so only then, and on every connection
// until they are back (see client.ts).
export type Runtime = {
  name: string;
  fields: string[];
  network?: AgentNetwork;
  updateEnabled?: boolean;
  updater?: import('./runtime-update.ts').RuntimeUpdater;
  open(scope: {
    address: string;
    machine: string;
    create: boolean;
    changed: (error?: string, unavailableMs?: number) => void;
  }): Promise<import('./agent-runtime.ts').LocalRuntime>;
};
export type RuntimeFactory = (settings: unknown, context: RuntimeContext) => Runtime;
