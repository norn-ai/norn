// The names of repositories on a machine, which the client gives its clones and the directories of a workspace (see workspace.ts), and
// which the control plane uses to tell an agent where the repositories of its project are (see projectLaunchPrompt in
// capabilities/agent-spec.ts) and to tell two URLs of one repository apart from two repositories.

// The host and the path of a repository URL, lower-cased host first, without user, port, trailing slashes and .git: what two URLs of one
// repository share, whether ssh or https.
export function repoKey(url: string) {
  const m = /^(?:\w+:\/\/)?(?:[^@/]+@)?([^/:]+)(?::\d+(?=\/))?[:/](.*)$/.exec(url.trim());
  if (!m) throw Error('仓库地址无效');
  return m[1].toLowerCase() + '/' + m[2].replace(/\/+$/, '').replace(/\.git$/, '');
}
// The name of a repository: the last part of its path.
export const repoName = (url: string) => repoKey(url).split('/').at(-1)!;
// The directory name of each repository inside a multi-repository workspace, in order: the last part of its path, with -2, -3, … when an
// earlier repository already took that name. The client names the directories it creates so, and the control plane names them so in the
// standing prompt of an agent.
export function repoDirNames(urls: string[]) {
  const taken = new Set<string>();
  return urls.map((url) => {
    const base = repoName(url);
    let n = base;
    for (let i = 2; taken.has(n); i++) n = `${base}-${i}`;
    taken.add(n);
    return n;
  });
}
