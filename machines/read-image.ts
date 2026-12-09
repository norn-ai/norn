import fs from 'node:fs';
import path from 'node:path';
import { invalid, refused, string } from './machine-tools.ts';
import type { ClientApi, Methods } from './link.ts';
import { CannotCompress, compressImage } from './compress-image.ts';
// What a client reads of a file for the control plane to show as an image in the reply of an agent (see readImage): nothing but a regular
// file of an image format that Feishu takes, which the client checks here so that a file that cannot be shown never crosses the link. A PNG
// or JPEG over the size that Feishu allows is compressed here, on the machine of the agent, so that the link carries the small result and
// never the original (see compressImage).

// Feishu refuses an image over 10 MB when it is uploaded.
export const maxImageBytes = 10 * 1024 * 1024;
// The largest original that is read for compression, so that a huge file is not loaded into the memory of the client.
export const maxOriginalImageBytes = 50 * 1024 * 1024;
type ImageFormat = 'png' | 'jpeg' | 'gif' | 'webp';
// The format of an image by the first bytes of a file, or undefined when it is none of the four. The extension is not looked at: an agent
// may name a file as it likes, and a file that only claims to be an image would fail at Feishu.
export function imageFormat(head: Buffer): ImageFormat | undefined {
  const starts = (signature: number[]) => signature.every((byte, i) => head[i] === byte);
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'png';
  if (starts([0xff, 0xd8, 0xff])) return 'jpeg';
  if (head.subarray(0, 6).toString('latin1') === 'GIF87a' || head.subarray(0, 6).toString('latin1') === 'GIF89a')
    return 'gif';
  if (head.subarray(0, 4).toString('latin1') === 'RIFF' && head.subarray(8, 12).toString('latin1') === 'WEBP')
    return 'webp';
  return undefined;
}
const notImage = () => refused('不是 PNG、JPEG、GIF 或 WebP 图片');
// The content of the image file at file, an absolute path, as base64: the file itself when it fits maxImageBytes, otherwise a PNG or JPEG
// compressed into a JPEG that fits. It rejects with code refused, and a message for the owner and the agent, when the path is missing, is
// a symbolic link or anything but a regular file (a directory, a device, a pipe), does not start like an image, is over
// maxOriginalImageBytes, is a GIF or WebP over maxImageBytes, or cannot be compressed. The file is opened without following a link and
// checked again through the open handle, so that a file that is swapped for a link between the first look and the read is not read
// through it either.
export async function readImageFile(file: string) {
  const first = await fs.promises.lstat(file).catch((e) => {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') throw refused('文件不存在');
    throw refused('读不了这个文件：' + e.code);
  });
  if (first.isSymbolicLink()) throw refused('是符号链接，不读');
  if (!first.isFile()) throw refused('不是普通文件');
  let handle;
  try {
    handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (e) {
    throw refused(e.code === 'ELOOP' ? '是符号链接，不读' : '读不了这个文件：' + e.code);
  }
  try {
    const opened = await handle.stat();
    if (!opened.isFile()) throw refused('不是普通文件');
    const head = Buffer.alloc(12);
    const { bytesRead: headLength } = await handle.read(head, 0, head.length, 0);
    const format = imageFormat(head.subarray(0, headLength));
    if (!format) throw notImage();
    if (opened.size > maxOriginalImageBytes) throw refused('超过 50 MB');
    if (opened.size > maxImageBytes && (format === 'gif' || format === 'webp'))
      throw refused('GIF 和 WebP 超过 10 MB，无法压缩');
    const body = Buffer.alloc(opened.size);
    const { bytesRead } = await handle.read(body, 0, body.length, 0);
    const content = body.subarray(0, bytesRead);
    if (content.length <= maxImageBytes) return content.toString('base64');
    try {
      return (await compressImage(content, format === 'png', maxImageBytes)).toString('base64');
    } catch (e) {
      if (e instanceof CannotCompress) throw refused(`超过 10 MB，无法压缩：${e.message}`);
      throw e;
    }
  } finally {
    await handle.close();
  }
}
export function readImageMethods(): Pick<Methods<ClientApi>, 'readImage'> {
  return {
    async readImage({ path: file }) {
      if (!path.isAbsolute(string(file, 'path'))) throw invalid('path 必须是绝对路径：' + file);
      return { body: await readImageFile(file) };
    },
  };
}
