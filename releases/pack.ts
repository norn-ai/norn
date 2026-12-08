import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { assetName, digestOf, digestText } from './release.ts';
// Packs the release of a commit, as the workflow does on every push to main (see .github/workflows/release.yml and docs/releases.md):
// `node releases/pack.ts <out>` in a checkout whose console is built writes norn-<id>.tar.gz and norn-<id>.tar.gz.sha256 to out and
// prints the id.
//
// The asset holds everything that a machine runs, so that no machine needs the npm registry or a build to update: the files of the commit
// (git archive, so nothing that the checkout has beside them), the built console in web/dist, the production packages, installed with
// their install scripts off (none of them needs one: they are plain JavaScript for every platform), and release.json, which names the
// release and its commit.

// Packs the commit of the checkout repo into out and resolves to the release with its asset file. Its programs (git, tar, npm) run with env.
export async function pack(repo: string, out: string, env = process.env) {
  const run = (program: string, args: string[], cwd: string) =>
    execFileSync(program, args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
  const commit = run('git', ['rev-parse', 'HEAD'], repo).trim(),
    id = commit.slice(0, 12),
    built = path.join(repo, 'web', 'dist');
  if (!fs.existsSync(path.join(built, 'index.html')))
    throw Error(`${built} 里没有构建好的管理台：先运行 npm run build`);
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'norn-pack-')),
    archive = staging + '.tar';
  try {
    run('git', ['archive', '--format=tar', '-o', archive, 'HEAD'], repo);
    run('tar', ['-xf', archive, '-C', staging], repo);
    fs.cpSync(built, path.join(staging, 'web', 'dist'), { recursive: true });
    run('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], staging);
    fs.writeFileSync(path.join(staging, 'release.json'), JSON.stringify({ release: id, commit }, null, 2) + '\n');
    fs.mkdirSync(out, { recursive: true });
    const file = path.join(out, assetName(id));
    run('tar', ['-czf', file, '-C', staging, '.'], repo);
    const release = { id, sha256: await digestOf(file) };
    fs.writeFileSync(file + '.sha256', digestText(release));
    return { ...release, file };
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
    fs.rmSync(archive, { force: true });
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = process.argv[2];
  if (!out || process.argv.length !== 3) {
    process.stderr.write('用法：node releases/pack.ts <输出目录>\n');
    process.exitCode = 2;
  } else {
    const packed = await pack(path.resolve(import.meta.dirname, '..'), path.resolve(out));
    process.stdout.write(packed.id + '\n');
  }
}
