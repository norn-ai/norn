import type { ConsoleProject } from '../../../console-state.ts';
import { request } from '../api.ts';
import { EmptyState } from '../components/EmptyState.tsx';
import { Icon } from '../components/Icon.tsx';
import { repoName, workModes } from '../model.ts';
import type { PageProps } from './pageInfo.ts';

type Props = PageProps & { openProject: (project: ConsoleProject) => void };

// A project: the repositories, skills and topic directory that its topics work with. The machines decide where its files are, so the card
// shows none. A project that a binding uses as its default, or that has topics running, cannot be deleted; the refusal comes back as a toast.
function ProjectCard({
  project: p,
  refresh,
  confirm,
  openProject,
}: Omit<Props, 'state'> & { project: ConsoleProject }) {
  async function remove() {
    await request('/projects/remove', { id: p.id });
    await refresh();
  }
  return (
    <article className="card">
      <div className="card-head">
        <span className="card-icon card-icon--generic">
          <Icon name="folder" />
        </span>
        <div className="card-title">
          <div className="card-title-row">
            <strong className="mono">{p.name}</strong>
            <span className="meta-tag">{workModes.find((m) => m.id === p.workMode)?.name}</span>
            {p.prompt && <span className="meta-tag">含 Agent 说明</span>}
          </div>
          {p.repos.length > 0 && (
            <p>
              {p.repos.map((url) => (
                <span key={url}>{repoName(url)}</span>
              ))}
            </p>
          )}
        </div>
        <div className="card-actions">
          <button type="button" className="secondary" onClick={() => openProject(p)}>
            编辑
          </button>
          <button
            type="button"
            className="text-button danger"
            onClick={() =>
              confirm({
                title: '删除项目？',
                body: `删除「${p.name}」后无法恢复。`,
                confirmLabel: '删除',
                onConfirm: remove,
              })
            }
          >
            删除
          </button>
        </div>
      </div>
      <div className="card-detail">
        <span>{p.description}</span>
        <span className="facts">
          <span>
            <b>{p.repos.length}</b>个仓库
          </span>
          <span>
            <b>{p.skills.length}</b>个 skill
          </span>
        </span>
      </div>
      {p.skills.length > 0 && (
        <div className="card-detail">
          <span>关联 skill</span>
          <span className="facts command-list">
            {p.skills.map((skill) => (
              <span key={skill}>
                <b>{skill}</b>
              </span>
            ))}
          </span>
        </div>
      )}
    </article>
  );
}

export function ProjectsPage({ state, refresh, toast, confirm, openProject }: Props) {
  return (
    <section className="page">
      <div className="section-heading">
        <h2>项目列表</h2>
      </div>
      <div className="stack">
        {state.projects.length ? (
          state.projects.map((p) => (
            <ProjectCard
              key={p.id}
              project={p}
              refresh={refresh}
              toast={toast}
              confirm={confirm}
              openProject={openProject}
            />
          ))
        ) : (
          <EmptyState icon="folder" title="暂无项目" />
        )}
      </div>
    </section>
  );
}
