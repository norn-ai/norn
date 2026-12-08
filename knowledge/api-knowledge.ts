import type { Store } from '../state/core.ts';
import type { KnowledgeActor, KnowledgeStore } from './knowledge.ts';
import type { Project } from '../state/state.ts';

// Console and batch-import HTTP handlers for knowledge bases, entries, and revision history.
// Console endpoints are called under authorized(req) (session or access key); batch import is restricted to bearer(req) (access key only)
// in server.ts.

export const knowledgeImportLimit = 10 * 1024 * 1024;

export class ApiKnowledge {
  declare store: Store;
  declare knowledge: KnowledgeStore;

  constructor(store: Store, knowledge: KnowledgeStore) {
    this.store = store;
    this.knowledge = knowledge;
  }

  listBases() {
    return { bases: this.knowledge.listBases() };
  }

  saveBase(b: Record<string, unknown>) {
    const oldName = typeof b.oldName === 'string' && b.oldName.trim() ? b.oldName.trim() : undefined;
    const base = this.knowledge.saveBase(
      {
        oldName,
        name: b.name,
        description: b.description,
        shared: b.shared,
      },
      {
        onBeforeCommit: (prev, next) => {
          if (!prev || prev === next) return;
          const snapshots: { project: Project; before: string[] }[] = [];
          for (const project of this.store.data.projects) {
            if (!project.knowledgeBases?.includes(prev)) continue;
            snapshots.push({ project, before: [...project.knowledgeBases] });
            project.knowledgeBases = project.knowledgeBases.map((name) => (name === prev ? next : name));
          }
          if (!snapshots.length) return;
          try {
            this.store.save();
          } catch (e) {
            for (const { project, before } of snapshots) project.knowledgeBases = before;
            throw e;
          }
        },
      },
    );
    this.store.log('知识库', oldName ? `修改了知识库「${base.name}」` : `新建了知识库「${base.name}」`);
    return { base };
  }

  removeBase(b: Record<string, unknown>) {
    const existing = this.knowledge.getBase(b.name);
    const used = this.store.data.projects.filter((p) => p.knowledgeBases?.includes(existing.name));
    if (used.length) {
      throw Error(`请先从项目「${used.map((p) => p.name).join('、')}」移除这个知识库`);
    }
    this.knowledge.removeBase(existing.name, { kind: 'owner' });
    this.store.log('知识库', `删除了知识库「${existing.name}」`);
    return { ok: true };
  }

  listEntries(params: URLSearchParams) {
    return this.knowledge.listEntries({
      base: params.get('base') || undefined,
      kind: params.get('kind') || undefined,
      status: params.get('status') || undefined,
      query: params.get('query') || undefined,
      limit: params.get('limit') || undefined,
      offset: params.get('offset') || undefined,
    });
  }

  readEntry(id: string | null) {
    const entry = this.knowledge.getEntry(id);
    const revisions = this.knowledge.listRevisions({ entryId: entry.id });
    return { entry, revisions };
  }

  saveEntry(b: Record<string, unknown>) {
    const actor: KnowledgeActor = { kind: 'owner' };
    if (typeof b.id === 'string' && b.id.trim()) {
      const entry = this.knowledge.updateEntry(b.id.trim(), b, actor);
      return { entry };
    }
    const entry = this.knowledge.addEntry(b, actor);
    return { entry };
  }

  supersedeEntry(b: Record<string, unknown>) {
    const entry = this.knowledge.supersedeEntry(
      b.id,
      { supersededBy: b.supersededBy, reason: b.reason },
      { kind: 'owner' },
    );
    return { entry };
  }

  removeEntry(b: Record<string, unknown>) {
    this.knowledge.removeEntry(b.id, { kind: 'owner' });
    return { ok: true };
  }

  listRevisions(params: URLSearchParams) {
    return {
      revisions: this.knowledge.listRevisions({
        entryId: params.get('entryId') || undefined,
        base: params.get('base') || undefined,
        limit: params.get('limit') || undefined,
      }),
    };
  }

  importEntries(b: Record<string, unknown>) {
    const source = typeof b.source === 'string' && b.source.trim() ? b.source.trim().slice(0, 120) : undefined;
    const actor: KnowledgeActor = { kind: 'import', ...(source && { source }) };
    const result = this.knowledge.importEntries(b.entries, actor);
    this.store.log(
      '知识库',
      `批量导入${source ? `（${source}）` : ''}：新增 ${result.created} 条，更新 ${result.updated} 条，无变化 ${result.unchanged} 条，跳过 ${result.skipped} 条`,
    );
    return result;
  }
}
