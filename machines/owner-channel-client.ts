import os from 'node:os';
import { pathToFileURL } from 'node:url';
import type { Methods, ClientApi } from './link.ts';
import type { OwnerChannel, OwnerChannelErrorCode } from './owner-channel.ts';
// What the client of a machine does with the owner channel (see owner-channel.ts): reads its entry in the config file, loads the module it
// names, and answers the control plane's requests through the channel. It uses only Node's built-in modules, like the client.

// The ownerChannel entry of the config file: module, the file of the module, and settings, which the module's function takes.
export type OwnerChannelConfig = { module: string; settings: unknown };
type OwnerMethods = Pick<
  Methods<ClientApi>,
  | 'ownerMessage'
  | 'ownerChat'
  | 'ownerReply'
  | 'ownerSend'
  | 'ownerImage'
  | 'ownerFile'
  | 'ownerDocAccess'
  | 'ownerDocAccessAt'
>;
// The operations that every channel has. A channel may leave out docAccess and docAccessAt.
const required = ['message', 'chat', 'reply', 'send', 'image', 'file'] as const;
const channelName = /^[a-z][a-z0-9-]{0,31}$/;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const coded = (code: OwnerChannelErrorCode, message: string) => Object.assign(Error(message), { code });

// The ownerChannel entry of the config file at file, checked: the module's path is absolute, or under the home directory with ~/.
export function parseOwnerChannel(file: string, entry: unknown): OwnerChannelConfig {
  if (!isObject(entry))
    throw Error(`配置文件 ${file} 的 ownerChannel 必须是 {"module": 模块文件的路径, "settings": {…}}`);
  const { module, settings = {} } = entry;
  if (typeof module !== 'string' || !/^(~\/|\/)/.test(module))
    throw Error(`配置文件 ${file} 的 ownerChannel.module 必须是模块文件的绝对路径或 ~/ 开头的路径`);
  if (!isObject(settings)) throw Error(`配置文件 ${file} 的 ownerChannel.settings 必须是对象`);
  return { module, settings };
}
// Imports the module of config and makes the channel from its settings. It rejects with a reason that names the module: the client does
// not start with a channel that it cannot load.
export async function loadOwnerChannel({ module, settings }: OwnerChannelConfig, home = os.homedir()) {
  const file = module.replace(/^~\//, home + '/');
  const failed = (reason: string) => Error(`没能加载所有者通道的模块 ${file}：${reason}`);
  let channel: Partial<OwnerChannel>;
  try {
    const create = (await import(pathToFileURL(file).href)).default;
    if (typeof create !== 'function') throw Error('模块的默认导出必须是创建通道的函数');
    channel = await create(settings);
  } catch (e) {
    throw failed(e.message);
  }
  if (!isObject(channel) || typeof channel.name !== 'string') throw failed('模块的通道缺少 name');
  if (!channelName.test(channel.name))
    throw failed(`模块的通道名 ${channel.name} 不合法：小写字母、数字和连字符，字母开头，最多 32 个字符`);
  for (const operation of required)
    if (typeof channel[operation] !== 'function') throw failed(`模块的通道缺少 ${operation} 方法`);
  return channel as OwnerChannel;
}
// The methods of the owner channel of a client: each calls the channel. Without one every method rejects with channel_unconfigured.
export function ownerChannelMethods(channel: OwnerChannel | undefined): OwnerMethods {
  if (!channel) {
    const missing = async () => {
      throw coded('channel_unconfigured', '这台机器的 Bridge 客户端没有配置所有者通道');
    };
    return {
      ownerMessage: missing,
      ownerChat: missing,
      ownerReply: missing,
      ownerSend: missing,
      ownerImage: missing,
      ownerFile: missing,
      ownerDocAccess: missing,
      ownerDocAccessAt: missing,
    };
  }
  return {
    ownerMessage: (params) => channel.message(params),
    ownerChat: (params) => channel.chat(params),
    ownerReply: (params) => channel.reply(params),
    ownerSend: (params) => channel.send(params),
    ownerImage: (params) => channel.image(params),
    ownerFile: (params) => channel.file(params),
    ownerDocAccess: async (params) => {
      if (!channel.docAccess) throw coded('channel_refused', '这个所有者通道不能开放文档权限');
      return channel.docAccess(params);
    },
    ownerDocAccessAt: async (params) => {
      if (!channel.docAccessAt) throw coded('channel_refused', '这个所有者通道不能给不经它发出的消息开放文档权限');
      return channel.docAccessAt(params);
    },
  };
}
