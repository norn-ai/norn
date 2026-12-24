import type { ResourceDescriptor } from '@larksuite/channel';
// A message of a Feishu thread as Bridge reads it back from the message API (see Platforms.threadMessages): when it was created, who
// sent it, its text and the images and files in it. The content marks an image as ![image](<key>) and a file as <file key="<key>"
// name="<name>"/>, the same markup that the SDK leaves in the content of a message it delivers, so that attachments.ts handles both alike.
export type ThreadMessage = {
  messageId: string;
  // The root of the chain of quoted replies that the message is in, as Feishu gives it: the root itself and a message that quotes nothing
  // have none.
  rootId?: string;
  createdAt: number;
  senderId: string;
  senderType: 'user' | 'app' | 'other';
  content: string;
  resources: ResourceDescriptor[];
};
// A message as the message API lists it, with the fields that Bridge reads.
export type FeishuMessage = {
  message_id?: string;
  create_time?: string;
  // Where the message stands in the main flow of its chat, a whole number in digits.
  message_position?: string;
  msg_type?: string;
  deleted?: boolean;
  thread_id?: string;
  root_id?: string;
  sender?: { id?: string; sender_type?: string };
  mentions?: { key?: string; name?: string }[];
  body?: { content?: string };
};
// What the prompt says for a message whose kind has no text of its own.
const placeholders: { [type: string]: string } = {
  interactive: '[卡片]',
  audio: '[语音]',
  sticker: '[表情包]',
  merge_forward: '[合并转发]',
  share_chat: '[群名片]',
  share_user: '[个人名片]',
  system: '[系统消息]',
};
const unsupported = '[暂不支持的消息]';
type Parts = { content: string; resources: ResourceDescriptor[] };
type PostElement = {
  tag?: string;
  text?: string;
  user_id?: string;
  user_name?: string;
  image_key?: string;
  file_key?: string;
  file_name?: string;
  emoji_type?: string;
};
// A name goes between double quotes in the markup, so quotes and line breaks are taken out of it.
const markupName = (name: string) => name.replace(/["\r\n]+/g, ' ').trim();
const imageMarkup = (key: string) => `![image](${key})`;
function fileMarkup(key: string, name?: string) {
  return name ? `<file key="${key}" name="${markupName(name)}"/>` : `<file key="${key}"/>`;
}
// The name that the mention with key in message item stands for: the text of a message holds @_user_1 where a person was mentioned.
const mentionedName = (item: FeishuMessage, key?: string) => item.mentions?.find((m) => m.key === key)?.name;
function parseJson(content: string | undefined): Record<string, any> | undefined {
  try {
    const value = JSON.parse(content ?? '');
    return value && typeof value === 'object' ? value : undefined;
  } catch {
    return undefined;
  }
}
function textParts(item: FeishuMessage, body: Record<string, any>): Parts {
  const content = String(body.text ?? '').replace(/@_user_\d+|@_all/g, (key) => {
    const name = mentionedName(item, key);
    return name ? '@' + name : key;
  });
  return { content, resources: [] };
}
// A rich-text post: its title and its paragraphs one per line. Rich text in a message that the API returns is {title, content}, or the same
// under a key for the language.
function postParts(item: FeishuMessage, body: Record<string, any>): Parts {
  const post = Array.isArray(body.content) ? body : (Object.values(body).find((v) => Array.isArray(v?.content)) ?? {});
  const resources: ResourceDescriptor[] = [];
  const element = (e: PostElement) => {
    if (e.tag === 'img' && e.image_key) {
      resources.push({ type: 'image', fileKey: e.image_key });
      return imageMarkup(e.image_key);
    }
    if (e.tag === 'media' && e.file_key) {
      resources.push({ type: 'file', fileKey: e.file_key });
      return fileMarkup(e.file_key);
    }
    if (e.tag === 'at') return '@' + (e.user_name ?? mentionedName(item, e.user_id) ?? '');
    if (e.tag === 'emotion') return e.emoji_type ? `[${e.emoji_type}]` : '';
    return e.text ?? '';
  };
  const paragraphs: PostElement[][] = post.content ?? [];
  const lines = paragraphs.map((paragraph) => paragraph.map(element).join(''));
  return { content: [post.title, ...lines].filter(Boolean).join('\n'), resources };
}
function partsOf(item: FeishuMessage): Parts {
  const type = item.msg_type ?? '';
  const body = parseJson(item.body?.content);
  if (type === 'text' && body) return textParts(item, body);
  if (type === 'post' && body) return postParts(item, body);
  if (type === 'image' && body?.image_key)
    return { content: imageMarkup(body.image_key), resources: [{ type: 'image', fileKey: body.image_key }] };
  if ((type === 'file' || type === 'media') && body?.file_key) {
    const name = body.file_name ? String(body.file_name) : undefined;
    const resource: ResourceDescriptor = { type: 'file', fileKey: body.file_key, ...(name && { fileName: name }) };
    return { content: fileMarkup(body.file_key, name), resources: [resource] };
  }
  return { content: placeholders[type] ?? unsupported, resources: [] };
}
const senderKinds: { [type: string]: ThreadMessage['senderType'] } = { user: 'user', app: 'app' };
// The thread message that item is, or nothing for one that was deleted or has no id or time.
export function threadMessageOf(item: FeishuMessage): ThreadMessage | undefined {
  const createdAt = Number(item.create_time);
  if (item.deleted || !item.message_id || !Number.isFinite(createdAt)) return undefined;
  return {
    messageId: item.message_id,
    ...(item.root_id && { rootId: item.root_id }),
    createdAt,
    senderId: item.sender?.id ?? '',
    senderType: senderKinds[item.sender?.sender_type ?? ''] ?? 'other',
    ...partsOf(item),
  };
}
