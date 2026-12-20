import { text, uuid } from '../store/core.ts';
import type { Machine } from './contracts.ts';
import type { Store } from './storage.ts';
import type { ClientApi } from './link.ts';
// A machine of Bridge: a machine whose agents Bridge reaches through the client of the machine (see clients.ts), and whether Bridge uses
// it: enabled, which the console turns off to stop listing the machine's agents and opening or prompting topics there while its client
// stays connected. Where those agents run is the business of the client's runtime (see runtime.ts). The client's token is kept apart (see
// Clients.issue). The name is one that the agent network takes for a machine: 1 to 64 ASCII letters, digits, -, _ or .
export function normalizeMachine(b: {
  id?: string;
  name?: unknown;
  enabled?: unknown;
  [field: string]: unknown;
}): Machine {
  const name = text(b.name);
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(name))
    throw Error('机器名称只能由 1 到 64 个英文字母、数字、-、_ 或 . 组成：Agent 用它指明其他机器上的 Agent');
  return { id: b.id || uuid(), name, enabled: Boolean(b.enabled) };
}
// Saves the machine of request b (see normalizeMachine): a new machine without b.id, else the fields of machine b.id, which has to be
// disconnected (not enabled) first. A name that another machine has is refused: agents address the agents of other machines by the
// machine's name (<target>@<machine>). Returns the machine as the state holds it and whether its name changed, which its client learns
// only from a new hello.
export function saveMachine(store: Store, b: Parameters<typeof normalizeMachine>[0]) {
  const fields = normalizeMachine(b);
  const old = b.id ? store.data.machines.find((m) => m.id === b.id) : undefined;
  if (b.id && !old) throw Error('机器连接不存在');
  if (old?.enabled) throw Error('请先断开机器再编辑');
  const namesake = store.data.machines.find((m) => m.id !== fields.id && m.name === fields.name);
  if (namesake) throw Error(`已经有一台叫 ${fields.name} 的机器：机器名称不能重复，Agent 用它指明其他机器上的 Agent`);
  if (!old) {
    store.data.machines.push(fields);
    store.save();
    return { machine: fields, changed: false };
  }
  const changed = old.name !== fields.name;
  Object.assign(old, fields);
  store.save();
  return { machine: old, changed };
}
// What the control plane does on a machine m, each through the client of m with one of its methods (see machine.ts): call(m,method,params,
// {timeoutMs}) sends the request and resolves to the client's answer (see Clients.call), and rejects with the code client_offline while
// the client of m is offline. A leading ~/ of a path is the home there. The runtime of m has its own (see machine-runtime.ts).
// storeFile(m,root,dir,name,body) writes body as <root>/<dir>/<name> and resolves to the absolute path of the file. root is a directory that
// Bridge owns, a .herdr-bridge directory: it gets a .gitignore of * unless it has one, and its directories other than dir that have not
// changed for 7 days are removed along the way. Directories are created 0700 and the file 0600. The caller removes dir later with
// removeDirectory(m,dir), which removes only such a directory, with what it holds; one that is gone already is fine.
// inspectDirectory(m,path) resolves to {origin}, the
// URL of the origin remote when path is the root of a Git repository (or of a linked worktree) that has one, else null. prepareWorkspace,
// removeWorkspace, prepareLaunch and describeRepos take the params of their ClientApi entry (see link.ts, where their semantics are).
type Options = { timeoutMs?: number };
export type Call = <K extends keyof ClientApi>(
  m: Machine,
  method: K,
  params: ClientApi[K]['params'],
  options?: Options,
) => Promise<ClientApi[K]['result']>;
export type Operations = ReturnType<typeof operations>;
export function operations(call: Call) {
  return {
    storeFile: (m: Machine, root: string, dir: string, name: string, body: Uint8Array) =>
      call(m, 'storeFile', { root, dir, name, body: Buffer.from(body).toString('base64') }, { timeoutMs: 60000 }),
    removeDirectory: async (m: Machine, dir: string) => {
      await call(m, 'removeDirectory', { path: dir });
    },
    inspectDirectory: (m: Machine, p: string, options?: Options) => call(m, 'inspectDirectory', { path: p }, options),
    prepareWorkspace: (m: Machine, params: ClientApi['prepareWorkspace']['params'], options?: Options) =>
      call(m, 'prepareWorkspace', params, options),
    removeWorkspace: (m: Machine, params: ClientApi['removeWorkspace']['params'], options?: Options) =>
      call(m, 'removeWorkspace', params, options),
    prepareLaunch: (m: Machine, params: ClientApi['prepareLaunch']['params'], options?: Options) =>
      call(m, 'prepareLaunch', params, options),
    describeRepos: (m: Machine, params: ClientApi['describeRepos']['params'], options?: Options) =>
      call(m, 'describeRepos', params, options),
    readTranscript: (m: Machine, params: ClientApi['readTranscript']['params'], options?: Options) =>
      call(m, 'readTranscript', params, options),
    readImage: (m: Machine, path: string) => call(m, 'readImage', { path }, { timeoutMs: 60000 }),
  };
}

export function setEnabled(store: Store, m: Machine, enabled: boolean) {
  m.enabled = enabled;
  if (enabled) store.save();
  else store.log('机器连接', m.name + ' 已断开连接，机器上的 Agent 会话继续运行');
}

export function removeMachine(
  store: Store,
  m: Machine,
  disconnect: () => void,
  forgetCursor: (machine: string) => void,
) {
  store.data.machines = store.data.machines.filter((x) => x.id !== m.id);
  disconnect();
  store.save();
  forgetCursor(m.id);
}
