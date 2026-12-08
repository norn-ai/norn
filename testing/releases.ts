import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { bridgeDir, git } from './fixtures.ts';
// Installations and releases that the tests of releases/ make in temporary directories (see launcher.mts and release.ts).

// A new installation root, empty: the tests add versions/, current and update/ as they need them.
export const fakeRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), 'norn-root-'));
// A release id made from n, twelve hex digits like the ids of real releases.
export const idOf = (n: number) => n.toString(16).padStart(12, '0');
// What the entries of a fake release do once started (see fakeRelease): signal that they are up, then after after ms exit with exit, or
// start a switch to switchTo (a trial of that release, as a running release does before it exits to switch), or else keep running until a
// signal ends them. check is what they answer to --check.
export type Plan = { up?: boolean; after?: number; exit?: number; switchTo?: string; check?: 'ok' | 'fail' };
// The entry of a fake release, the same for both roles. It records each start (started), the NORN_UP_FILE it was given (env) and the
// signal that ended it (stopped) in its release directory, where the tests read them.
const entry = (launcher: string) => `import fs from 'node:fs';
import path from 'node:path';
const dir = path.resolve(import.meta.dirname, '..');
const plan = JSON.parse(fs.readFileSync(path.join(dir, 'plan.json'), 'utf8'));
if (process.argv.includes('--check')) {
  if (plan.check === 'fail') {
    console.error('cannot load ' + plan.release);
    process.exit(1);
  }
  process.exit(0);
}
const role = path.basename(process.argv[1]) === 'bridge-server.ts' ? 'server' : 'client';
fs.appendFileSync(path.join(dir, 'started'), role + '\\n');
fs.writeFileSync(path.join(dir, 'env'), process.env.NORN_UP_FILE ?? '');
process.on('SIGTERM', () => {
  fs.appendFileSync(path.join(dir, 'stopped'), 'SIGTERM\\n');
  process.exit(0);
});
if (plan.up) fs.writeFileSync(process.env.NORN_UP_FILE, plan.release);
setTimeout(async () => {
  if (plan.switchTo) {
    const { startTrial } = await import(${JSON.stringify(launcher)});
    startTrial(path.resolve(dir, '..', '..'), role, { release: plan.switchTo, previous: plan.release });
    process.exit(0);
  }
  if (plan.exit !== undefined) process.exit(plan.exit);
}, plan.after ?? 0);
setInterval(() => {}, 1 << 30);
`;
// Writes release id into root/versions with the entries of a fake release that follow plan, and its release.json; returns its directory.
export function fakeRelease(root: string, id: string, plan: Plan = {}) {
  const dir = path.join(root, 'versions', id),
    launcher = pathToFileURL(path.join(bridgeDir, 'releases', 'launcher.mts')).href;
  fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type": "module"}\n');
  fs.writeFileSync(path.join(dir, 'release.json'), JSON.stringify({ release: id, commit: id.padEnd(40, '0') }));
  fs.writeFileSync(path.join(dir, 'plan.json'), JSON.stringify({ ...plan, release: id }));
  for (const name of ['bridge-client.ts', 'bridge-server.ts'])
    fs.writeFileSync(path.join(dir, 'bin', name), entry(launcher));
  return dir;
}
// What a fake release recorded (see entry): the roles it was started as, and the signals that ended it.
export const startsOf = (root: string, id: string) => linesOf(path.join(root, 'versions', id, 'started'));
export const stopsOf = (root: string, id: string) => linesOf(path.join(root, 'versions', id, 'stopped'));
const linesOf = (file: string) =>
  fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
// The asset of a fake release (see fakeRelease), packed like the workflow packs a real one: the files of the release at the top of a
// gzipped tar. file is where it is, and release its id with the SHA-256 of the file.
export function packedRelease(id: string, plan: Plan = {}) {
  const scratch = fakeRoot(),
    dir = fakeRelease(scratch, id, plan),
    file = path.join(scratch, `norn-${id}.tar.gz`);
  execFileSync('tar', ['-czf', file, '-C', dir, '.']);
  const sha256 = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  return { file, release: { id, sha256 }, remove: () => fs.rmSync(scratch, { recursive: true }) };
}
// A Git repository in a temporary directory with what the working tree of this repository holds (its tracked files as they are now and
// the files it does not ignore yet) committed, and the console built in web/dist, which npm test builds before the tests run: what the
// workflow packs, without waiting for a commit. commit() makes another commit, for a release of its own.
export function workingTreeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'norn-repo-'));
  const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
    cwd: bridgeDir,
    encoding: 'utf8',
  });
  for (const file of files.split('\0').filter(Boolean)) {
    const from = path.join(bridgeDir, file);
    if (!fs.existsSync(from)) continue;
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.copyFileSync(from, path.join(dir, file));
  }
  fs.cpSync(path.join(bridgeDir, 'web', 'dist'), path.join(dir, 'web', 'dist'), { recursive: true });
  git(dir, 'init', '-q');
  git(dir, 'add', '-A');
  const commit = (message: string) => {
    git(dir, 'commit', '-q', '--allow-empty', '-m', message);
    return git(dir, 'rev-parse', 'HEAD');
  };
  return { dir, commit, first: commit('release'), remove: () => fs.rmSync(dir, { recursive: true }) };
}
// A directory with an npm for the packing of a release: it links node_modules to those of this repository instead of installing them
// from the registry, and logs where it ran and with what arguments to npm.log beside it. env is the environment with it first on the PATH.
export function fakeNpm() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'norn-npm-')),
    npm = path.join(dir, 'npm');
  fs.writeFileSync(
    npm,
    `#!/bin/sh\necho "$PWD $*" >> ${JSON.stringify(path.join(dir, 'npm.log'))}\nln -s ${JSON.stringify(path.join(bridgeDir, 'node_modules'))} node_modules\n`,
    { mode: 0o755 },
  );
  return {
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
    log: () => fs.readFileSync(path.join(dir, 'npm.log'), 'utf8'),
    remove: () => fs.rmSync(dir, { recursive: true }),
  };
}
// A release that fakeGitHub publishes: its id, and its asset as body or as the file, else a text that names it. missing leaves out one of
// its two assets, and digest replaces what its .sha256 holds.
export type Published = { id: string; body?: string; file?: string; missing?: 'asset' | 'sha256'; digest?: string };
// GitHub for the releases of norn-ai/norn on a port of this machine: the API that the control plane asks (the latest release, the list),
// and downloads that answer with a redirect to another path, as GitHub's go to its storage. The last of releases is the latest; other names
// tags of releases that are not norn's. requests are what it was asked, with the User-Agent of each; digest(id) is the SHA-256 of an asset.
export async function fakeGitHub(releases: Published[], { other = [] }: { other?: string[] } = {}) {
  const repo = 'norn-ai/norn',
    requests: { url: string; userAgent?: string }[] = [];
  const find = (id: string) => releases.find((r) => r.id === id);
  const bodyOf = (r: Published) => (r.file ? fs.readFileSync(r.file) : Buffer.from(r.body ?? 'asset of ' + r.id));
  const digest = (id: string) =>
    crypto
      .createHash('sha256')
      .update(bodyOf(find(id)!))
      .digest('hex');
  const server = http.createServer((req, res) => {
    requests.push({ url: req.url!, userAgent: req.headers['user-agent'] });
    const url = new URL(req.url!, base);
    const json = (code: number, data: unknown) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    const asset = (r: Published, name: string) => ({
      name,
      browser_download_url: `${base}/download/norn-${r.id}/${name}`,
    });
    const described = (r: Published) => ({
      tag_name: `norn-${r.id}`,
      draft: false,
      prerelease: false,
      assets: [
        ...(r.missing === 'asset' ? [] : [asset(r, `norn-${r.id}.tar.gz`)]),
        ...(r.missing === 'sha256' ? [] : [asset(r, `norn-${r.id}.tar.gz.sha256`)]),
      ],
    });
    if (url.pathname === `/repos/${repo}/releases/latest`)
      return releases.length ? json(200, described(releases.at(-1)!)) : json(404, { message: 'Not Found' });
    if (url.pathname === `/repos/${repo}/releases`)
      return json(200, [
        ...[...releases].reverse().map(described),
        ...other.map((tag) => ({ tag_name: tag, draft: false, prerelease: false, assets: [] })),
      ]);
    const download = /^\/download\/norn-[0-9a-f]{12}\/(.+)$/.exec(url.pathname);
    if (download) {
      res.writeHead(302, { location: `${base}/objects/${download[1]}` });
      return res.end();
    }
    const stored = /^\/objects\/norn-([0-9a-f]{12})\.tar\.gz(\.sha256)?$/.exec(url.pathname),
      r = stored && find(stored[1]);
    if (!stored || !r) return json(404, { message: 'Not Found' });
    if (stored[2]) return res.end(r.digest ?? `${digest(r.id)}  norn-${r.id}.tar.gz\n`);
    res.end(bodyOf(r));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url: base,
    source: { repo, api: base },
    requests,
    digest,
    close: () => server.close(),
  };
}
