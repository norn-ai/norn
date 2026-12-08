import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream } from 'node:stream/web';
import { layout, entries, currentRelease, readTrial, roles, upFileVariable } from './launcher.mts';
import type { Role } from './launcher.mts';
// A release on a machine (see docs/releases.md): how a release is named, whether the running code is one, and how a machine stages, checks
// and prunes releases in its installation (see launcher.mts for the layout). It uses only Node's built-in modules, like the client.

// A release: the first twelve hex digits of its commit (id), and the SHA-256 of its asset, which the machine that stages it checks.
export type Release = { id: string; sha256: string };
// An installation that the running code is a release of: its root, the release, and the commit that it was packed from.
export type Installation = { root: string; release: string; commit: string };

const idPattern = /^[0-9a-f]{12}$/;
const digestPattern = /^[0-9a-f]{64}$/;
// The release that v names, with only its fields, or null when v is not one. Ids go into paths, so nothing else passes.
export function releaseOf(v: unknown): Release | null {
  if (typeof v !== 'object' || v === null) return null;
  const { id, sha256 } = v as Record<string, unknown>;
  if (typeof id !== 'string' || !idPattern.test(id)) return null;
  if (typeof sha256 !== 'string' || !digestPattern.test(sha256)) return null;
  return { id, sha256 };
}
export const isReleaseId = (v: unknown): v is string => typeof v === 'string' && idPattern.test(v);

// The release that the code directory dir is, when it is versions/<id> of an installation with a release.json that names that id; null
// otherwise, as for a checkout of the repository, which never updates itself. dir is this code's own directory unless given.
export function installation(dir = path.resolve(import.meta.dirname, '..')): Installation | null {
  let real: string;
  try {
    real = fs.realpathSync(dir);
  } catch {
    return null;
  }
  if (path.basename(path.dirname(real)) !== 'versions') return null;
  const manifest = readManifest(real);
  if (manifest?.release !== path.basename(real)) return null;
  return { root: path.dirname(path.dirname(real)), release: manifest.release, commit: manifest.commit };
}

// The release.json of the release in dir: the release and the commit, which the workflow writes (see pack.ts).
function readManifest(dir: string) {
  try {
    const { release, commit } = JSON.parse(fs.readFileSync(path.join(dir, 'release.json'), 'utf8'));
    return isReleaseId(release) && typeof commit === 'string' ? { release, commit } : null;
  } catch {
    return null;
  }
}

// The asset of release id as GitHub has it and the installation keeps it: assets/norn-<id>.tar.gz, with the SHA-256 beside it in
// norn-<id>.tar.gz.sha256, in the format of sha256sum.
export const assetName = (id: string) => `norn-${id}.tar.gz`;
const assetsDir = (root: string) => path.join(root, 'assets');
export const assetFile = (root: string, id: string) => path.join(assetsDir(root), assetName(id));
// The SHA-256 of the asset of release id when the release is staged in root: unpacked in versions/<id> and its asset kept; else null.
export function stagedDigest(root: string, id: string) {
  if (readManifest(path.join(layout(root).versions, id))?.release !== id) return null;
  try {
    const digest = fs.readFileSync(assetFile(root, id) + '.sha256', 'utf8').split(/\s/)[0];
    return digestPattern.test(digest) ? digest : null;
  } catch {
    return null;
  }
}

export async function digestOf(file: string) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
// Writes the body of res, a response of fetch, to file: the asset of a release, which is too large to hold in memory.
export async function saveBody(res: Response, file: string) {
  if (!res.body) throw Error('回答没有内容');
  await pipeline(Readable.fromWeb(res.body as ReadableStream), fs.createWriteStream(file));
}
// The text of norn-<id>.tar.gz.sha256, as sha256sum writes it, which the workflow publishes and the installation keeps.
export const digestText = (release: Release) => `${release.sha256}  ${assetName(release.id)}\n`;

// Runs program with args and resolves once it exits 0; rejects with the end of what it wrote on stderr otherwise.
function run(program: string, args: string[], options: { timeoutMs: number; env?: NodeJS.ProcessEnv }) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(program, args, {
      stdio: ['ignore', 'ignore', 'pipe'],
      timeout: options.timeoutMs,
      env: options.env,
    });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => {
      stderr = (stderr + d).slice(-2000);
    });
    child.on('error', reject);
    child.on('close', (code, signal) =>
      code === 0
        ? resolve()
        : reject(Error(stderr.trim().slice(-500) || (signal ? `被 ${signal} 结束` : `退出码 ${code}`))),
    );
  });
}

// Stages release in the installation at root and resolves to its directory, versions/<id>. fetchAsset(file) writes the asset to file:
// from GitHub on the control plane, from the control plane on a client. The asset is kept only when its SHA-256 is the one that release
// names, and it is unpacked beside versions/<id> and moved there once whole, so that versions/<id> is never half a release. A release
// staged already is not fetched again. It fails, leaving nothing, when the asset cannot be fetched, has another SHA-256, or holds another
// release.
export async function stage(root: string, release: Release, fetchAsset: (file: string) => Promise<void>) {
  const { versions } = layout(root),
    dir = path.join(versions, release.id),
    asset = assetFile(root, release.id);
  if (stagedDigest(root, release.id) === release.sha256) return dir;
  fs.mkdirSync(assetsDir(root), { recursive: true });
  fs.mkdirSync(versions, { recursive: true });
  const fetching = `${asset}.${process.pid}.part`;
  try {
    await fetchAsset(fetching);
    const digest = await digestOf(fetching);
    if (digest !== release.sha256)
      throw Error(`${release.id} 的安装包校验不一致：应为 ${release.sha256}，实际是 ${digest}`);
    fs.renameSync(fetching, asset);
  } finally {
    fs.rmSync(fetching, { force: true });
  }
  const unpacking = path.join(versions, `.${release.id}.${process.pid}.part`);
  try {
    fs.mkdirSync(unpacking);
    await run('tar', ['-xzf', asset, '-C', unpacking], { timeoutMs: 120000 });
    const inside = readManifest(unpacking)?.release;
    if (inside !== release.id) throw Error(`安装包里是 ${inside ?? '未知的发布版'}，不是 ${release.id}`);
    // Another process of this machine (the control plane and the client of its host share the installation) may have staged it meanwhile:
    // then its copy stays.
    if (!fs.existsSync(dir)) fs.renameSync(unpacking, dir);
  } catch (e) {
    fs.rmSync(asset, { force: true });
    throw e;
  } finally {
    fs.rmSync(unpacking, { recursive: true, force: true });
  }
  fs.writeFileSync(asset + '.sha256', digestText(release));
  return dir;
}

// Tells the launcher that started this process that it runs release and is up (see upFileVariable in launcher.mts): the client once its
// hello succeeded, the control plane once it listens. A process that no launcher started has no one to tell.
export function signalUp(release: string, env: NodeJS.ProcessEnv = process.env) {
  const file = env[upFileVariable];
  if (file) fs.writeFileSync(file, release);
}

// Checks that the release in dir loads on this machine for role: its entry with --check loads every module that the role runs and exits
// 0 before it does anything (see bin/). Rejects with what the entry wrote on stderr. The entry never counts as up (see upFileVariable).
export async function check(dir: string, role: Role, timeoutMs = 60000) {
  const env = { ...process.env };
  delete env[upFileVariable];
  try {
    await run(process.execPath, [path.join(dir, entries[role]), '--check'], { timeoutMs, env });
  } catch (e) {
    throw Error(`${path.basename(dir)} 在这台机器上加载不了：${e.message}`);
  }
}

// Removes the releases of the installation at root that are not needed, with their assets: it keeps the release of current, those of a
// trial (the release on trial and the one before it), and the keep most recently staged others, to go back to. What an interrupted
// staging left (a .part file or directory) goes once it is an hour old.
export function prune(root: string, keep = 4) {
  const { versions } = layout(root),
    assets = assetsDir(root),
    needed = new Set([currentRelease(root)]);
  for (const role of roles) {
    const trial = readTrial(root, role);
    if (trial) needed.add(trial.release).add(trial.previous);
  }
  const staged = (fs.existsSync(versions) ? fs.readdirSync(versions) : [])
    .filter(isReleaseId)
    .map((id) => ({ id, at: fs.statSync(path.join(versions, id)).mtimeMs }))
    .sort((x, y) => y.at - x.at);
  let others = 0;
  for (const { id } of staged) {
    if (needed.has(id) || others++ < keep) continue;
    fs.rmSync(path.join(versions, id), { recursive: true, force: true });
    fs.rmSync(assetFile(root, id), { force: true });
    fs.rmSync(assetFile(root, id) + '.sha256', { force: true });
  }
  const hourAgo = Date.now() - 3600000;
  for (const parent of [versions, assets]) {
    if (!fs.existsSync(parent)) continue;
    for (const name of fs.readdirSync(parent)) {
      const file = path.join(parent, name);
      if (name.endsWith('.part') && fs.statSync(file).mtimeMs < hourAgo)
        fs.rmSync(file, { recursive: true, force: true });
    }
  }
}
