export type { Machine, Kind } from '../machines/contracts.ts';
import type { Kind, PermissionMode, WorkMode } from '../machines/contracts.ts';
// A project (see projects.ts): a name, a one-line description for routing, an optional standing prompt for every agent started in the
// project, the URLs of its git repositories (none or more), the names of the skills of the platform that its topics get besides those
// loaded by default, and how its topics share their directory. The machines hold its repositories and directories, which the client
// decides (see prepareWorkspace in link.ts), never the user. A project that a migrated binding became adopts that binding's directory on
// one machine: its topics work in it as before, until inspected tells that the control plane asked the machine whether it is the root of a
// repository, and either made the project a repository project, which has no adopted directory, or left it. A project with an adopted
// directory is shared and has no repos.
export type Project = {
  id: string;
  name: string;
  description: string;
  prompt?: string;
  repos: string[];
  skills: string[];
  knowledgeBases?: string[];
  workMode: WorkMode;
  adopted?: { machineId: string; dir: string; inspected?: true };
};
// An agent configuration (see agent-configs.ts): the kind of agent, its model and, for Claude, its permission mode and the commands it may
// run, on one machine. The machine is what selects the model environment. A Claude configuration always has a permission mode. description
// says what tasks it is for, which the model reads when it picks the configuration of a start (see routing.ts); openToMembers marks one that
// a topic whose agent members of a group talk to may run as (one that a member opened, or any topic of a group open to its members). apiOnly marks one that only a run through the interface may use (see ApiRuns): routing,
// norn task, bindings, the default and the resident agent never pick or fix it.
export type AgentConfig = {
  id: string;
  name: string;
  machineId: string;
  kind: Kind;
  model?: string;
  permissionMode?: PermissionMode;
  allowedCommands?: string[];
  description?: string;
  openToMembers?: true;
  apiOnly?: true;
};
// A person who wrote to the bot, in the ids of the open platform: id and name as Feishu gives them (the name is missing when Bridge cannot read
// the chat's members), and whether the person is an owner of the app (see isOwner in access.ts). Another bot that @-mentioned the bot is
// written the same way with bot: it counts as a member of the group, is never an owner and has no name (see senderOf in access.ts).
