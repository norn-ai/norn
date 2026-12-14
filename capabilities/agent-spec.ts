import { repoDirNames } from '../topics/projects.ts';
import type { Project } from '../store/state.ts';

// The capability layer's side of starting an agent: what an agent configuration and a project come to when an agent starts. The standing
// prompt and the permission mode are here, once, for every start: the starts of topics and schedules (see startAgentSession) and the
// agent specs of the session layer.
// The directory names of a project's repositories come from topics/projects.ts, which the client shares (see machines/workspace.ts); the
// projects move into this layer with the agent configurations.

// The permission mode of a Claude configuration; one that a migrated binding had without a mode uses default.
export const permissionMode = <T>(c: { permissionMode?: T }) => c.permissionMode || 'default';

export type LaunchKnowledgeBase = { name: string; description: string; activeCount: number };

// Builds the standing prompt passed to prepareLaunch for a project: when a project has two or more repositories, the agent starts in the
// parent directory above their checkouts or worktrees rather than inside a repository, so Bridge prepends one generated line naming those
// directories and how they are arranged; when the project (or all projects) has knowledge bases, Bridge also prepends a short section
// listing those knowledge bases and telling the agent to search them before acting, before the owner's own prompt.
export function projectLaunchPrompt(
  project: Project | undefined,
  branch?: string,
  knowledgeBases: LaunchKnowledgeBase[] = [],
) {
  let layout: string | undefined;
  if (project && project.repos.length >= 2) {
    const dirs = repoDirNames(project.repos)
      .map((name) => `${name}/`)
      .join('、');
    if (project.workMode === 'shared') {
      layout = `当前目录下有这些仓库：${dirs}，这个目录由项目的所有运行共用。`;
    } else if (branch) {
      layout = `当前目录下有这些仓库：${dirs}，都在分支 ${branch} 上。`;
    }
  }
  let knowledgeSection: string | undefined;
  if (knowledgeBases.length) {
    const lines = knowledgeBases.map((kb) =>
      kb.description
        ? `- ${kb.name}（${kb.activeCount} 条有效条目）：${kb.description}`
        : `- ${kb.name}（${kb.activeCount} 条有效条目）`,
    );
    knowledgeSection = [
      '当前可用的知识库（做事前先用 norn knowledge search 查阅，具体用法见 norn knowledge --help）：',
      ...lines,
    ].join('\n');
  }
  const owner = project?.prompt?.trim() || undefined;
  const parts = [layout, knowledgeSection, owner].filter((part): part is string => Boolean(part));
  return parts.length ? parts.join('\n') : undefined;
}
