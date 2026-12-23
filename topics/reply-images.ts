import { posix } from 'node:path';
import { captionMarkdown, imageAsText, isWebAddress, joinPieces, splitImages } from '../feishu/markdown-images.ts';
import { brief } from './notices.ts';
import type { MarkdownImage } from '../feishu/markdown-images.ts';
// The images in the reply of an agent: an agent writes ![caption](path), and Bridge uploads the file to Feishu and shows it in the card in
// the place where the agent wrote it (see threadSink).

// How many images of one reply are sent. Each one is read through the link of the machine, up to 10 MB, and uploaded one after the other
// before the first card goes out, so the count bounds both the wait and what crosses the link for one reply (about 60 MB at most). Six
// covers a reply that walks through a few screenshots or charts; a reply that needs more is better split over several replies.
export const maxReplyImages = 6;
// Where an image comes from and goes to: read(path) resolves to the content of the file on the machine of the agent and rejects, with a
// message that says why, for a file that cannot be shown; upload(content) resolves to the image_key that Feishu gave it. directory()
// resolves to the directory that the agent works in, below which it writes relative paths, or to nothing when it is not known.
export type ImageSource = {
  read: (path: string) => Promise<Buffer>;
  upload: (content: Buffer) => Promise<string>;
  directory: () => Promise<string | undefined>;
};
const note = (reason: string) => `[图片未能发送：${reason}]`;

// The path that the address of an image names on the machine of the agent, absolute when directory() is: a path, or a file: address.
// Rejects with what to tell for an address that names no file there. A path of the home directory is refused, since only the machine knows
// where that is.
async function pathOf(address: string, directory: ImageSource['directory']) {
  const path = address.replace(/^file:(\/\/(localhost)?(?=\/))?/i, '');
  if (!path) throw Error('没有写路径');
  if (path.startsWith('~/')) throw Error('不支持 ~/ 开头的路径');
  // A scheme has two letters at least here, so that a drive letter or a file named a:b is a path.
  const scheme = path.match(/^[a-z][a-z0-9+.-]+:/i);
  if (scheme) throw Error(`不支持 ${scheme[0]} 开头的地址`);
  if (posix.isAbsolute(path)) return path;
  const base = await directory();
  if (!base) throw Error('Agent 的工作目录未知，相对路径找不到文件');
  return posix.join(base, path);
}

// path with its percent escapes decoded, or as it is when it holds a percent sign that starts none.
function decoded(path: string) {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

// The content of the file at path. An agent that writes an address escapes a space as %20, and one that writes a path does not escape a
// percent sign in the name of a file, so the path is tried as written first and decoded after that.
async function contentOf(path: string, read: ImageSource['read']) {
  try {
    return await read(path);
  } catch (e) {
    if (decoded(path) === path) throw e;
    return read(decoded(path));
  }
}

// The text of an agent's reply with each image of it uploaded to Feishu and written as ![caption](image_key), the form that the markdown of
// a card shows as the image, and the keys of those images, which replyCards needs to tell them from any other. An image on the web is a link
// instead, and one that cannot be sent, because it is beyond maxReplyImages, names no file, or is missing, is of another format, is too
// large or fails to upload, is a note that says why; everything else is as it was. Code blocks and code spans are left as they are, since an
// agent that shows the Markdown it wrote does not mean the image to be sent. The images are handled one at a time, in the order they are
// written, so that the count and the notes follow the text.
export async function withUploadedImages(text: string, source: ImageSource) {
  const imageKeys = new Set<string>();
  let handled = 0;
  let found: Promise<string | undefined> | undefined;
  const directory = () => (found ??= source.directory());
  const show = async (image: MarkdownImage) => {
    if (isWebAddress(image.address)) return imageAsText(image);
    try {
      const path = await pathOf(image.address, directory);
      if (handled++ >= maxReplyImages) throw Error(`一条回复最多发 ${maxReplyImages} 张图片`);
      const key = await source.upload(await contentOf(path, source.read));
      imageKeys.add(key);
      return `![${captionMarkdown(image.caption) || 'image'}](${key})`;
    } catch (e) {
      return note(brief(e));
    }
  };
  const pieces: string[] = [];
  for (const piece of splitImages(text)) pieces.push(typeof piece === 'string' ? piece : await show(piece));
  return { text: joinPieces(pieces), imageKeys };
}
