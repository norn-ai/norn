import fs from 'node:fs';
import path from 'node:path';
import { isRecord } from '../store/core.ts';
import { definitionsIn } from '../settings/definitions.ts';
import type { PluginManifest, PluginPackage } from './plugin-api.ts';

const events = new Set([
  'topic.opened',
  'topic.closed',
  'message.received',
  'ref.delivered',
  'turn.ended',
  'input.failed',
]);
const builtin = new Set([
  'update',
  'client',
  'goal',
  'task',
  'message',
  'schedule',
  'skill',
  'knowledge',
  'call',
  'setting',
]);
const reserved = new Set([
  'agent-configs',
  'apps',
  'asks',
  'bindings',
  'chats',
  'client',
  'goals',
  'graph',
  'knowledge',
  'login',
  'logout',
  'machines',
  'pending',
  'plugins',
  'projects',
  'resident',
  'runs',
  'runtime-update',
  'schedules',
  'sessions',
  'settings',
  'skills',
  'state',
  'topics',
  'update',
]);
const validName = (name: unknown) => typeof name === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(name);
export const matches = (prefix: string, route: string) => route === prefix || route.startsWith(prefix + '/');

export function registration(manifest: PluginManifest) {
  const source = manifest.name;
  return {
    source,
    settings: [
      {
        key: 'plugin-' + source,
        name: '插件 ' + source,
        about: '打开时运行插件，关闭时停止插件并撤回还在排队的输入。',
        values: [
          { value: 'on', label: '打开' },
          { value: 'off', label: '关闭' },
        ],
        default: 'on',
      },
      ...(manifest.settings ?? []),
    ],
  };
}

export function checkPackage(pkg: PluginPackage, others: PluginManifest[]): PluginManifest {
  const { name, files } = pkg;
  if (!validName(name) || name.length > 57 || !isRecord(files) || !Object.hasOwn(files, 'plugin.json'))
    throw Error('需要插件名称和 plugin.json');
  let length = 0;
  for (const [file, b] of Object.entries(files)) {
    if (file.includes('\\') || file.includes('\0') || file.split('/').some((s) => !s || s === '.' || s === '..'))
      throw Error('插件文件路径无效');
    if (typeof b !== 'string' || Buffer.from(b, 'base64').toString('base64') !== b)
      throw Error('插件文件需要 base64 编码');
    length += Buffer.byteLength(b, 'base64');
  }
  if (length > 32 * 1024 * 1024) throw Error('插件包超过 32 MiB');
  const m: PluginManifest = JSON.parse(Buffer.from(files['plugin.json'], 'base64').toString());
  if (m.apiVersion !== 1) throw Error('不支持的插件接口版本');
  if (m.name !== name || typeof m.entry !== 'string' || !Object.hasOwn(files, m.entry))
    throw Error('插件名称或入口无效');
  for (const list of [m.commands, m.events, m.http, m.settings])
    if (list !== undefined && !Array.isArray(list)) throw Error('清单需要数组');
  if (m.events?.some((e) => !events.has(e))) throw Error('未知插件事件');
  const names = new Set([...builtin, ...others.flatMap((p) => p.commands ?? [])]);
  for (const command of m.commands ?? []) {
    if (!validName(command) || names.has(command)) throw Error('插件命令无效或重名：' + command);
    names.add(command);
  }
  const prefixes = others.flatMap((p) => p.http?.map((r) => r.prefix) ?? []);
  for (const { prefix, auth } of m.http ?? []) {
    const parts = prefix.split('/');
    if (
      !['authorized', 'bearer'].includes(auth) ||
      !parts.every(validName) ||
      reserved.has(parts[0]) ||
      prefixes.some((p) => matches(p, prefix) || matches(prefix, p))
    )
      throw Error('插件接口无效或冲突：' + prefix);
    prefixes.push(prefix);
  }
  definitionsIn(registration(m));
  return m;
}

// Extract into a fresh directory so no module left by the previous version can be imported.
export function extract(root: string, pkg: PluginPackage) {
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const dir = fs.mkdtempSync(path.join(root, 'code-'));
  try {
    for (const [file, data] of Object.entries(pkg.files)) {
      const target = path.join(dir, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, data, { encoding: 'base64', flag: 'wx' });
    }
    return dir;
  } catch (e) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}
