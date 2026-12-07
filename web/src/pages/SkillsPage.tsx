import type { Skill } from '../../../state.ts';
import { request } from '../api.ts';
import { ActionButton } from '../components/ActionButton.tsx';
import { Badge } from '../components/Badge.tsx';
import { EmptyState } from '../components/EmptyState.tsx';
import { Icon } from '../components/Icon.tsx';
import type { SkillWithFiles } from '../model.ts';
import type { PageProps } from './pageInfo.ts';

type Props = PageProps & { openSkill: (skill: SkillWithFiles) => void };

// How a skill reaches agents, as the card names it.
const loading = (preload: boolean) => (preload ? '默认加载' : '按需读取');

// A skill of the platform, loaded by default (preload) or read on demand. One loaded by default is placed in the global skill directories
// of every machine, which every agent session there reads; agents read the others when they need them. Only a skill read on demand can be
// removed, so that a click cannot take one away from every session. Editing reads the skill with its files first (see SkillDialog).
function SkillCard({ skill: s, refresh, toast, confirm, openSkill }: Omit<Props, 'state'> & { skill: Skill }) {
  async function act(path: string, body: unknown, message?: string) {
    await request(path, body);
    if (message) toast(message);
    await refresh();
  }
  async function edit() {
    openSkill(await request<SkillWithFiles>(`/skills/read?name=${encodeURIComponent(s.name)}`));
  }
  const other = loading(!s.preload);
  return (
    <article className="card">
      <div className="card-head">
        <span className="card-icon card-icon--generic">
          <Icon name="skill" />
        </span>
        <div className="card-title">
          <div className="card-title-row">
            <strong className="mono">{s.name}</strong>
            <Badge tone={s.preload ? 'ok' : 'neutral'}>{loading(s.preload)}</Badge>
          </div>
        </div>
        <div className="card-actions">
          <ActionButton
            run={() => act('/skills/preload', { name: s.name, preload: !s.preload }, `${s.name} 已设为${other}`)}
            onError={(message) => toast(message, 'error')}
          >{`设为${other}`}</ActionButton>
          <ActionButton run={edit} onError={(message) => toast(message, 'error')}>
            编辑
          </ActionButton>
          {!s.preload && (
            <button
              type="button"
              className="text-button danger"
              onClick={() =>
                confirm({
                  title: '删除 skill？',
                  body: `删除「${s.name}」后，所有机器上的这份 skill 都会被移走。`,
                  confirmLabel: '删除',
                  onConfirm: () => act('/skills/remove', { name: s.name }),
                })
              }
            >
              删除
            </button>
          )}
        </div>
      </div>
      <div className="card-detail">
        <span>{s.description}</span>
      </div>
    </article>
  );
}

export function SkillsPage({ state, refresh, toast, confirm, openSkill }: Props) {
  return (
    <section className="page">
      <div className="section-heading">
        <h2>Agent 的 skill</h2>
      </div>
      <div className="stack">
        {state.skills.length ? (
          state.skills.map((s) => (
            <SkillCard key={s.name} skill={s} refresh={refresh} toast={toast} confirm={confirm} openSkill={openSkill} />
          ))
        ) : (
          <EmptyState icon="skill" title="暂无 skill" />
        )}
      </div>
    </section>
  );
}
