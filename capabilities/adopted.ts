import path from 'node:path';
import { publicText } from '../store/core.ts';
import { repoUrl, uniqueName } from './projects.ts';
import { repoKey, repoName } from '../machines/repos.ts';
import type { Machine } from '../machines/contracts.ts';
import type { Project } from './contracts.ts';
import type { Store } from './storage.ts';
// The name that the releases before projects gave a project that they made of the directory of a binding, which a person may have changed
// since: the last part of its directory, with a number.
const given = (p: Project) =>
  new RegExp(`^${path.posix.basename(p.adopted!.dir).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}( \\d+)?$`).test(p.name);
// Asks the client of machine m about the directory that each project adopted there and that nobody asked about yet, one project after the
// other, with inspect(m,dir), which resolves to {origin} (see inspectDirectory in link.ts). A directory that is the root of a repository
// with an origin turns its project into an isolated project of that repository: it loses the directory, is named after the repository if
// it still has the name it was given, and goes into a repository project that has that repository alone already, which then has its
// bindings and topics; a topic keeps the directory it started in. Any other directory, also that of an origin which is no remote address (a
// path), is marked as asked, once. A project that was removed or changed while the client answered stays as it is, and a directory the
// client cannot be asked about is asked again next time. Never rejects.
export async function convertAdopted(
  store: Store,
  m: Machine,
  inspect: (m: Machine, dir: string) => Promise<{ origin: string | null }>,
) {
  const { data } = store;
  for (const p of data.projects.filter((x) => x.adopted?.machineId === m.id && !x.adopted.inspected)) {
    const dir = p.adopted!.dir;
    let origin;
    try {
      ({ origin } = await inspect(m, dir));
    } catch (e) {
      store.log('数据迁移', `项目「${p.name}」的目录没能检查：${e.message}`, 'error');
      continue;
    }
    if (!data.projects.includes(p) || p.adopted?.dir !== dir || p.adopted.inspected) continue;
    if (!origin) {
      p.adopted.inspected = true;
      store.save();
      continue;
    }
    // An origin that is a path on the machine, or no address that a clone of Bridge could take, is no repository for a project: the
    // directory stays.
    try {
      origin = repoUrl(origin);
    } catch {
      p.adopted.inspected = true;
      store.log(
        '数据迁移',
        `项目「${p.name}」的目录是仓库，但它的 origin（${publicText(origin)}）不是可以 clone 的远程地址，仍是共用目录的项目`,
        'error',
      );
      continue;
    }
    const same = data.projects.find(
      (q) =>
        q !== p &&
        !q.adopted &&
        q.workMode === 'isolated' &&
        q.repos.length === 1 &&
        repoKey(q.repos[0]) === repoKey(origin),
    );
    if (same) {
      store.mergeProject(p.id, same.id);
      same.skills = [...new Set([...same.skills, ...p.skills])];
      data.projects = data.projects.filter((x) => x !== p);
      store.log('数据迁移', `项目「${p.name}」的仓库与项目「${same.name}」相同，已合并到它`);
      continue;
    }
    const renamed = given(p)
        ? uniqueName(
            repoName(origin),
            data.projects.filter((x) => x !== p).map((x) => x.name),
          )
        : p.name,
      was = p.name;
    Object.assign(p, { name: renamed, repos: [origin], workMode: 'isolated' });
    delete p.adopted;
    store.log('数据迁移', `项目「${was}」改为仓库 ${origin} 的项目${renamed !== was ? `，改名为「${renamed}」` : ''}`);
  }
}
