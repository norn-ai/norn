import { brief } from './notices.ts';
import { permissionMode, prepareAgentDirectory } from '../capabilities/agent-spec.ts';
import type { Store, Operations } from '../store/core.ts';
import type { MachineRuntime } from '../machines/machine-runtime.ts';
import type { AgentConfig, Binding, Machine, Project } from '../store/state.ts';
import type { DirectoryDeps } from '../capabilities/agent-spec.ts';

// The start of the agent of a topic: the workspace, the skills, the launch and the claim. Routing, which decides the project, the branch and
// the configuration first, is in the capability layer (see capabilities/task-routing.ts).

// The group under which the runtime keeps the agents of a binding, such as the workspace of herdr; the runs of its automation tasks show
// under it too.
export const groupLabel = (b: Pick<Binding, 'name'>) => '飞书 · ' + b.name;

// How long preparing a launch may take.
export const launchTimeoutMs = 60000;

export type StartDeps = DirectoryDeps & Pick<Operations, 'prepareLaunch'> & { runtime: MachineRuntime };

// Whether a start in directory dir may ask the client to resume session: only when the session ran there. The client cannot see where an
// Antigravity conversation ran, and agy resumes a conversation in the directory where it first ran, while Bridge puts the project's
// instructions and the attachments in dir; so for every kind the directory recorded with the session (see Topics.keepSession) must be
// this one. A session recorded without a directory is left to the client, which checks the directory of a Claude or Codex session itself;
// such a session of Antigravity never gets here (see Lifecycle.resumable). The paths are compared as the client gave them, so a directory
// that the client gives in another form counts as another one and leads to a new session, never to one that resumes elsewhere.
const ranIn = (session: { dir?: string }, dir: string) => session.dir === undefined || session.dir === dir;

// Prepares the directory of the agent (see prepareAgentDirectory: the workspace, unless existingCwd is given for a legacy non-routed topic,
// the skills and the standing prompt), prepares the launch command, starts the agent through the runtime (retrying once without resume if
// resuming fails), and claims the agent. resume is the recorded session that the start resumes when it ran in this start's directory (see
// ranIn); otherwise the start logs why and starts a new one.
export async function startAgentSession(
  store: Store,
  deps: StartDeps,
  {
    machine,
    binding,
    config,
    project,
    workspaceId,
    branch,
    existingCwd,
    agentName,
    title,
    resume,
    onWorkspace,
    onAgent,
  }: {
    machine: Machine;
    binding: Pick<Binding, 'name'>;
    config: AgentConfig;
    project: Project | undefined;
    workspaceId: string;
    branch?: string;
    existingCwd?: string;
    agentName: string;
    title: string;
    resume?: { id: string; dir?: string };
    onWorkspace?: (dir: string) => void;
    onAgent?: (ref: string) => void;
  },
): Promise<{ dir: string; agent: string; resumed: boolean }> {
  const directory = existingCwd
    ? { kind: config.kind, project, existing: existingCwd }
    : { kind: config.kind, project, workspace: workspaceId, branch };
  const log = {
    workspace: (line: string) => store.log('Agent 会话', `${binding.name}：${line}`),
    skills: (line: string, level: 'info' | 'error') => store.log('skill', `${binding.name}：${line}`, level),
  };
  const { dir, instructions: prompt } = await prepareAgentDirectory(deps, machine, directory, log, onWorkspace);

  const launch = async (sessionToResume?: string): Promise<{ agent: string; resumed: boolean }> => {
    const { args, resumed } = await deps.prepareLaunch(
      machine,
      {
        kind: config.kind,
        ...(config.model && { model: config.model }),
        ...(config.kind === 'claude' && { permissionMode: permissionMode(config) }),
        ...(config.allowedCommands && { allowedCommands: config.allowedCommands }),
        dir,
        ...(sessionToResume && { resume: sessionToResume }),
        ...(prompt && { prompt }),
      },
      { timeoutMs: launchTimeoutMs },
    );
    const start = {
      kind: config.kind,
      name: agentName,
      cwd: dir,
      group: groupLabel(binding),
      title,
      command: args,
    };
    try {
      const agent = await deps.runtime.start(machine, start);
      onAgent?.(agent);
      return { agent, resumed };
    } catch (e) {
      if (!resumed) throw e;
      store.log(
        'Agent 会话',
        `${agentName}：未能恢复 Agent 会话 ${sessionToResume}，改为启动新的会话，${brief(e)}`,
        'error',
      );
      return launch(undefined);
    }
  };

  let toResume: string | undefined;
  if (resume && ranIn(resume, dir)) {
    toResume = resume.id;
  } else if (resume) {
    store.log(
      'Agent 会话',
      `${agentName}：Agent 会话 ${resume.id} 是在 ${resume.dir} 运行的，这次的工作目录是 ${dir}，改为启动新的会话`,
    );
  }
  const { agent, resumed } = await launch(toResume);
  await deps.runtime.claim(machine, agent);
  return { dir, agent, resumed };
}
