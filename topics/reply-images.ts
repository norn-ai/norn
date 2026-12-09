import { block } from '../feishu/card-text.ts';
import type { Block } from '../feishu/card-text.ts';
import { brief } from './notices.ts';
// The images in the reply of an agent: an agent writes ![caption](/absolute/path.png), and Bridge uploads the file to Feishu and shows it in
// the card in the place where the agent wrote it (see threadSink).

// How many images of one reply are sent. Each one is read through the link of the machine, up to 10 MB, and uploaded one after the other
// before the first card goes out, so the count bounds both the wait and what crosses the link for one reply (about 60 MB at most). Six
// covers a reply that walks through a few screenshots or charts; a reply that needs more is better split over several replies.
export const maxReplyImages = 6;
// Where an image comes from and goes to: read(path) resolves to the content of the file on the machine of the agent and rejects, with a
// message that says why, for a file that cannot be shown; upload(content) resolves to the image_key that Feishu gave it.
export type ImageSource = {
  read: (path: string) => Promise<Buffer>;
  upload: (content: Buffer) => Promise<string>;
};
// A code span, which shows its text as written, or an image whose path is absolute. The path has no space, parenthesis or quotation mark,
// so an image with a title ("...") and a link that is no image never match, and neither does a relative path or an http(s) address.
const codeOrImage = /(`+)(?!`)[\s\S]*?[^`]\1(?!`)|!\[([^\]\n]*)\]\((\/[^()\s"']*)\)/g;
const note = (reason: string) => `[图片未能发送：${reason}]`;
// The text of an agent's reply with each explicit image of it uploaded to Feishu and written as ![caption](image_key), the form that the
// markdown of a card shows as the image. An image that cannot be sent, because it is beyond maxReplyImages, or is missing, is of another
// format, is too large or fails to upload, is replaced by a note that says why, and everything else is as it was. Code blocks and code
// spans are left as they are, since an agent that shows the Markdown it wrote does not mean the image to be sent. The images are handled
// one at a time, in the order they are written, so that the count and the notes follow the text.
export async function withUploadedImages(text: string, source: ImageSource) {
  let handled = 0;
  const send = async (caption: string, path: string) => {
    if (handled++ >= maxReplyImages) return note(`一条回复最多发 ${maxReplyImages} 张图片`);
    try {
      return `![${caption || 'image'}](${await source.upload(await source.read(path))})`;
    } catch (e) {
      return note(brief(e));
    }
  };
  let open: Block = null;
  const lines: string[] = [];
  for (const line of text.split('\n')) {
    const after = block(open, line),
      inFence = open !== null || after !== null;
    open = after;
    lines.push(inFence ? line : await withUploadedImagesInLine(line, send));
  }
  return lines.join('\n');
}
async function withUploadedImagesInLine(line: string, send: (caption: string, path: string) => Promise<string>) {
  let result = '',
    end = 0;
  for (const found of line.matchAll(codeOrImage)) {
    const [whole, , caption, path] = found;
    if (path === undefined) continue;
    result += line.slice(end, found.index) + (await send(caption, path));
    end = found.index + whole.length;
  }
  return result + line.slice(end);
}
