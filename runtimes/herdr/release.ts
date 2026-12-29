import { createHash } from 'node:crypto';
import type { RuntimeSource, RuntimeTarget } from '../../machines/runtime-update.ts';
import { linuxTarget, macTarget, herdrProtocol } from './platform.ts';

export const herdrRelease: RuntimeSource = {
  name: 'herdr',
  repo: 'norn-ai/herdrnet',
  async resolve(files, to) {
    const tag = to === undefined ? await files.latest() : 'herdr-' + to.slice(0, 12);
    if (!/^herdr-[0-9a-f]{12}$/.test(tag)) throw Error('最新的发布版不是 Herdr 正式版');
    const body = await files.read(tag, 'release.json');
    const checksum = (await files.read(tag, 'release.json.sha256')).toString();
    if (checksum !== createHash('sha256').update(body).digest('hex') + '  release.json\n')
      throw Error('Herdr 清单 SHA-256 不匹配');
    const { schema, commit, release, protocol, endpoint_generation, handoff_versions, assets } = JSON.parse(
      body.toString(),
    );
    if (
      schema !== 1 ||
      release !== tag.slice(6) ||
      typeof commit !== 'string' ||
      !/^[0-9a-f]{40}$/.test(commit) ||
      !commit.startsWith(to ?? release)
    )
      throw Error('Herdr 发布清单与目标提交不符');
    if (protocol !== herdrProtocol || endpoint_generation !== 1 || JSON.stringify(handoff_versions) !== '[1,2]')
      throw Error('不支持此 Herdr 交接协议');
    const target: RuntimeTarget = { commit, assets: {}, metadata: { protocol } };
    for (const [platform, name] of [
      [linuxTarget, 'herdr-linux-x86_64'],
      [macTarget, 'herdr-macos-aarch64'],
    ]) {
      const asset = assets?.[platform];
      if (
        asset?.name !== name ||
        !Number.isSafeInteger(asset.size) ||
        asset.size < 1 ||
        typeof asset.sha256 !== 'string' ||
        !/^[0-9a-f]{64}$/.test(asset.sha256)
      )
        throw Error('Herdr 清单中的文件无效 ' + name);
      target.assets[platform] = { sha256: asset.sha256, size: asset.size };
      await files.cache(tag, name, target.assets[platform]);
    }
    return target;
  },
};
