import fs from 'node:fs';
import path from 'node:path';
import { invalid, refused, string } from './machine-tools.ts';
import type { ClientApi, Methods } from './link.ts';
// What a client reads of a file for the control plane to show as an image in the reply of an agent (see readImage): nothing but a regular
// file of an image format that Feishu takes, up to the size that Feishu allows, which the client checks here so that a file that cannot be
// shown never crosses the link. Node's built-in modules only, like the rest of the client.

// Feishu refuses an image over 10 MB when it is uploaded.
export const maxImageBytes = 10 * 1024 * 1024;
// Whether the first bytes of a file are those of a PNG, JPEG, GIF or WebP image. The extension is not looked at: an agent may name a file
// as it likes, and a file that only claims to be an image would fail at Feishu.
export function isImage(head: Buffer) {
  const starts = (signature: number[], at = 0) => signature.every((byte, i) => head[at + i] === byte);
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return true;
  if (starts([0xff, 0xd8, 0xff])) return true;
  if (head.subarray(0, 6).toString('latin1') === 'GIF87a' || head.subarray(0, 6).toString('latin1') === 'GIF89a')
    return true;
  return head.subarray(0, 4).toString('latin1') === 'RIFF' && head.subarray(8, 12).toString('latin1') === 'WEBP';
}
const notImage = () => refused('不是 PNG、JPEG、GIF 或 WebP 图片');
// The content of the image file at file, an absolute path, as base64. It rejects with code refused, and a message for the owner and the
// agent, when the path is missing, is a symbolic link or anything but a regular file (a directory, a device, a pipe), is over maxImageBytes
// or does not start like an image. The file is opened without following a link and checked again through the open handle, so that a file
// that is swapped for a link between the first look and the read is not read through it either.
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
    if (opened.size > maxImageBytes) throw refused('超过 10 MB');
    const body = Buffer.alloc(opened.size);
    const { bytesRead } = await handle.read(body, 0, body.length, 0);
    const content = body.subarray(0, bytesRead);
    if (!isImage(content)) throw notImage();
    return content.toString('base64');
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
