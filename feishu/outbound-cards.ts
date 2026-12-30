import { plain, grey, submitForm, clip } from './request-cards.ts';
import { untitled } from './message-cards.ts';
import type { ButtonValue } from './request-cards.ts';
import type { Mention, OwnerChat } from '../capabilities/owner-channel.ts';
import type { OwnerMessage, Sent, DocGrant } from '../capabilities/owner-channel.ts';
import type { Delivery } from '../tasks/task-types.ts';
import type { Judgment } from '../messages/draft-judgments.ts';
// Feishu cards (JSON 2.0) of the owner's channel in the thread of a topic (see Messages), which the bot posts without a header like the other
// status cards of Bridge (see message-cards.ts): the card of a message that the agent brought in, and the card of a message that it drafted
// to send as the owner. They name people and chats by their names only, never 他 or 她. A time shows as HH:mm on the day of now, else as
// M月D日 HH:mm, in the time zone of the process. Message bodies from Feishu or the agent are shown as plain text, never as markdown; a draft
// title uses the card's markdown only for bold, with its chat name escaped. norn message imports this module too (see sourceLine and
// oversized), so it loads only Node's built-in modules and the modules above.

// Markdown punctuation in a chat name stays literal inside the fixed bold markers of a title.
const escapeMarkdown = (content: string) => content.replace(/[\\`*_{}\[\]()#+\-.!|<>~]/g, '\\$&');
// A draft's destination is a bold title line, not the card's header.
const heading = (content: string) => ({ tag: 'markdown', content: `**${escapeMarkdown(content)}**` });
// A draft body keeps its exact text in a grey block, a column_set of one column, because JSON 2.0 has no quote container.
const quote = (content: string) => ({
  tag: 'column_set',
  background_style: 'grey',
  columns: [{ tag: 'column', width: 'weighted', weight: 1, elements: [plain(content)] }],
});
// A button that reports its action and this drawing's render number.
const click = (content: string, type: string, value: ButtonValue) => ({
  tag: 'button',
  text: { tag: 'plain_text', content },
  type,
  behaviors: [{ type: 'callback', value }],
});
// An action in the row under a pending draft.
const column = (content: string, type: string, value: ButtonValue) => ({
  tag: 'column',
  width: 'auto',
  elements: [click(content, type, value)],
});
// Where a message that the owner sends goes: a chat, the message it replies to when it quotes one (the id the owner channel gave it), and thread, true
// when that message is inside a thread, where the reply goes too. channel is the name of the owner channel whose ids these are, and those of the
// people whom the message mentions, and addition is what the topic did not have of the message that it replies to; both stay in Bridge.
export type Address = OwnerChat & { replyTo?: string; thread?: boolean; channel?: string; addition?: Addition };
// What the channel said of the message that a draft replies to only as it was drafted, because the topic got the message without it: before the
// owner logged in, or from an older channel (see Messages.addition). bot is that of its sender.
export type Addition = Pick<OwnerMessage, 'topicGroup' | 'root' | 'own'> & Pick<OwnerMessage['sender'], 'bot'>;
// The name of the owner channel whose ids address and its message hold: another one can have come since they were drafted, or none after Bridge
// started. A draft of a release that did not keep it takes the one that is there, current, which is null when none is.
export const channelOf = ({ channel }: Pick<Address, 'channel'>, current: string | null) => channel ?? current;
// An image or a file that goes out after the text of a message, as the draft keeps it: kind, its name in the chat, its size in bytes, and id,
// under which the outbox keeps its bytes (see outbox.ts) and with which the owner channel sends it.
export type Attachment = { kind: 'image' | 'file'; name: string; size: number; id: string };
// The role on a doc that a chat gets: view or edit.
export type DocRole = 'view' | 'edit';
// What a message that the owner sends says: its text, which holds @<name> for each of the mentions, the images and files that go out after
// it in their order, and docAccess, the role on the docs that it links which its chat gets once it is sent. unansweredBefore says that the
// owner changed the text after a send of an earlier one that got no answer, which may have gone out (see Unanswered in messages/outbox.ts).
export type Body = {
  text: string;
  mentions: Mention[];
  attachments?: Attachment[];
  docAccess?: DocRole;
  unansweredBefore?: true;
};
// The sender of the message that a draft answers, if the reply mentions them besides the people of the draft: in a group a reply mentions
// whom it answers, or they would not be notified, except the owner in one to their own message (see reply in machines/owner-channel.ts).
export function senderToMention({
  to,
  body,
  quoted,
}: {
  to: Address;
  body: Body;
  quoted?: OwnerMessage;
}): OwnerMessage['sender'] | undefined {
  if (!quoted?.sender.name || quoted.own || !to.replyTo || to.chatType === 'p2p') return undefined;
  return body.mentions.some(({ id }) => id === quoted.sender.id) ? undefined : quoted.sender;
}
// The same for a draft that goes out by Feishu's own API, which gives no id by which the bot of an app can be mentioned.
export function personToMention(draft: Parameters<typeof senderToMention>[0]): OwnerMessage['sender'] | undefined {
  const sender = senderToMention(draft);
  return sender?.bot ? undefined : sender;
}
// The names of everybody whom a text mentions that goes out by Feishu's own API: answered, the sender whom a reply mentions besides (see
// personToMention), and the people of the draft.
export const mentionedNames = (answered: { name: string } | undefined, people: { name: string }[]) => [
  ...new Set([...(answered ? [answered] : []), ...people].map(({ name }) => name)),
];
// What went out for a body (the receipt of its delivery): the text, prefixed when it went out behind the agent prefix, the message id of each attachment in its order (null when
// the owner channel did not name it), and for docAccess, what became of each doc, or docsError when they could not be opened at all.
// messageId, threadRoot and attachments are ids of the owner channel. What went out by Feishu's own API has none of them: official has the
// name of the app that sent it, the ids that Feishu gave, which the owner channel does not know, and mentioned, the names of everybody whom
// the text mentions (see mentionedNames). notOfficial is why a draft went through the owner channel instead, when the owner has to know.
export type Receipt = Omit<Sent, 'messageId'> & {
  messageId?: string;
  official?: { app: string; messageId: string; attachments?: (string | null)[]; mentioned?: string[] };
  notOfficial?: string;
  attachments?: (string | null)[];
  docs?: DocGrant[];
  docsError?: string;
  prefixed?: boolean;
};
// What every message that an agent drafted starts with when it goes out as the owner, so that colleagues can tell. It is added where the
// draft is sent and shown on its card, never kept in the draft: the owner edits only the body.
export const agentPrefix = '【Agent 消息】';
// The text of a draft as it goes out: behind the agent prefix when prefix is on.
export const outgoingText = (text: string, prefix: boolean) => (prefix ? agentPrefix + text : text);
// The most a draft may carry, in bytes: each image or file, all of them together, and an image, which the owner channel takes as base64 of at most
// 10 MiB characters.
export const draftLimits = { each: 20 * 1024 * 1024, draft: 50 * 1024 * 1024, image: 7.5 * 1024 * 1024 };
// Why images and files of these kinds, names and sizes cannot go with one draft, or undefined when they can. norn message asks this before it
// reads the files, and Bridge again for what it received.
export function oversized(list: { kind: string; name: string; size: number }[]): string | undefined {
  for (const a of list) {
    if (a.size > draftLimits.each) return `${a.name} 超过每个附件 20 MB 的上限`;
    if (a.kind === 'image' && a.size > draftLimits.image)
      return `图片 ${a.name} 超过 7.5 MB：所有者通道发不了这么大的图片，改用 --file 发送`;
  }
  if (list.reduce((n, a) => n + a.size, 0) > draftLimits.draft) return '附件加起来超过每份草稿 50 MB 的上限';
}
// The links in text, whose docs a doc access opens, each from at to end, without the punctuation that ends a sentence after it.
export const linksIn = (text: string) =>
  [...text.matchAll(/https?:\/\/[^\s<>"'（）()「」【】，。；！？、]+/g)].map(({ index: at, 0: found }) => {
    const url = found.replace(/[.,;:!?]+$/, '');
    return { at, end: at + url.length, url };
  });
// The addresses whose docs a sent body opens to its chat: those in its text, when it asks for a doc access.
export const docLinks = ({ text, docAccess }: Body) => (docAccess ? linksIn(text).map(({ url }) => url) : []);
// A size in bytes as the owner reads it: 900 B, 120 KB, 3.2 MB.
const bytes = (n: number) =>
  n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;
const roleNames = { view: '查看', edit: '编辑' };
const kindNames = { image: '图片', file: '文件' };
// What a draft carries besides its text, as plain blocks: its attachments with their sizes, and the docs whose access opens once it is sent.
function carried({ text, attachments = [], docAccess }: Body): object[] {
  const found = linksIn(text).map(({ url }) => url);
  return [
    ...(attachments.length
      ? [
          plain(
            ['正文之后发送：', ...attachments.map((a) => `${kindNames[a.kind]} ${a.name} · ${bytes(a.size)}`)].join(
              '\n',
            ),
          ),
        ]
      : []),
    ...(docAccess
      ? [
          plain(
            [
              `发出后给这个聊天开放文档的${roleNames[docAccess]}权限：`,
              ...(found.length ? found : ['正文里没有链接']),
            ].join('\n'),
          ),
        ]
      : []),
  ];
}
// What became of the doc access of a sent body: how many docs got the role and which did not and why, or why none could.
function opened(role: DocRole, { docs = [], docsError }: Receipt): string {
  if (docsError) return '文档权限没有开放：' + docsError;
  if (!docs.length) return '没有找到可以开放权限的文档';
  const granted = docs.filter((d) => d.granted).length;
  return [
    ...(granted ? [`已给这个聊天开放 ${granted} 个文档的${roleNames[role]}权限`] : []),
    ...docs.filter((d) => !d.granted).map((d) => `没有开放：${d.title || d.url}：${d.reason}`),
  ].join('\n');
}
// The local wall time of at, with its month and day when now falls on another local day. The cards here show it, and so does what an agent
// is told of what waits on the owner (see waitingLines).
export function wallTime(at: number, now: number) {
  const date = new Date(at),
    current = new Date(now),
    clock = String(date.getHours()).padStart(2, '0') + ':' + String(date.getMinutes()).padStart(2, '0');
  const same =
    date.getFullYear() === current.getFullYear() &&
    date.getMonth() === current.getMonth() &&
    date.getDate() === current.getDate();
  return same ? clock : `${date.getMonth() + 1}月${date.getDate()}日 ${clock}`;
}
// Where source s came from, in one line: <sender> · <the chat's name, or 私聊 for a direct chat> · <time>, such as 孙七 · 私聊 · 12:45 or
// 赵六 · 示例小组 · 10:49. The source card shows it, and norn message prints it.
export function sourceLine(s: Pick<OwnerMessage, 'sender' | 'chatName' | 'chatType' | 'at'>, now: number): string {
  return `${s.sender.name} · ${s.chatType === 'p2p' ? '私聊' : s.chatName} · ${wallTime(s.at, now)}`;
}
// The card of message m that an agent brought into its topic: sourceLine in grey, what m says, and 查看原消息 linking to m.link when there is one.
export function sourceCard(m: OwnerMessage, now: number): object {
  const line = sourceLine(m, now);
  return untitled(
    line,
    [
      grey(line),
      plain(m.text),
      ...(m.link
        ? [
            {
              tag: 'button',
              text: { tag: 'plain_text', content: '查看原消息' },
              type: 'default',
              behaviors: [{ type: 'open_url', default_url: m.link }],
            },
          ]
        : []),
    ],
    m.link ? { update_multi: true } : undefined,
  );
}
// How the card of a draft shows it: as its delivery's state has it (pending while awaiting or failed, sent, dropped when the owner did not send
// it, withdrawn when the agent took it back), or editing while the owner changes its text, or moved when the card was posted again in the owner's direct chat, which leaves this one with nothing but where the draft went.
// direct and corrected are the record of a draft that the judgment sent (see Judgment): what went out, to whom, and the judge's reason, with the button 这条该先问我 on direct, which corrected replaces with a note that the click was recorded.
// Every view names the topic of the draft (topic, its title) under the heading, since a card in the direct chat is not in the topic's thread.
export type DraftView = 'pending' | 'sent' | 'dropped' | 'withdrawn' | 'editing' | 'moved' | 'direct' | 'corrected';
// How many characters of the reason of a judgment a card shows; the card that Messages measures before it takes a draft has the longest.
export const reasonLimit = 200;
// The line that a confirm card has for the judgment of its draft, if any, and the web page too: the judge's reason when it said to ask, and
// both the verdict and the reason of a dry run, which the owner is shown to decide whether to switch the judgment on. A judgment that sent
// the draft, and a draft that nobody judged in time, have none.
export function judgmentLine(j?: Judgment) {
  if (!j) return;
  const reason = clip(j.reason, reasonLimit);
  if (j.dryRun) return `助手判断（试运行）：${j.send ? '可以直接发' : '要问你'} · ${reason}`;
  if (!j.send) return `助手：${reason}`;
}
// How a draft will go out, as far as that shows before it does: by Feishu's own API as account, when Feishu will name app as the sender beside
// it, or for the reason notOfficial by the owner channel, when the owner has to know (see Routes.expected).
export type Outlook = { sentBy?: { app: string; account: string }; notOfficial?: string };
const asAccount = ({ app, account }: { app: string; account: string }) =>
  `以你的身份（${account}）发送，飞书会标明由 ${app} 发送`;
// What the owner has to know of how draft d will go out and does not see in its text: the way, and until its text went out (textOut) whom it
// mentions. By Feishu's own API these are all who get a notice, since an @<name> of the text can be one or not; the owner channel, which reads
// the text itself, only adds the sender of quoted in a reply. The confirm card says these among its other lines, and the web page gets them
// as they are.
export function draftNotes(
  d: Pick<Delivery, 'target' | 'body' | 'error'>,
  { sentBy, notOfficial, quoted, textOut }: Outlook & { quoted?: OwnerMessage; textOut: boolean },
): { official?: string; channel?: string; mention?: string } {
  const { to } = d.target as { to: Address };
  const body = d.body as Body;
  const names = sentBy
    ? mentionedNames(personToMention({ to, body, quoted }), body.mentions)
    : mentionedNames(senderToMention({ to, body, quoted }), []);
  return {
    ...(sentBy && { official: asAccount(sentBy) }),
    ...(notOfficial && { channel: `${d.error === null ? '' : '再次'}发送走所有者通道：${notOfficial}` }),
    ...(names.length && !textOut && { mention: `${sentBy ? '' : '回复'}会 @ ${names.join('、')}` }),
  };
}
// The card of delivery d, a message for the owner's channel, as view, where quoted is the message that a reply quotes. pending: where it
// goes and as whom (with 发在话题里 for a reply into a thread), the text, what it carries besides (see carried), and 发送, 修改 and 不发. textOut
// says that the text went out, and editable whether it can still change, without which there is no 修改. editing: a form whose input, named
// text, holds the text, with 发送, which submits it, and 取消; it holds the body without the agent prefix, which prefix shows on the other views
// while it is on. Both views say how the draft goes out (sentBy and notOfficial, see Outlook), whom it mentions while its text did not go out
// (see draftNotes), and with failure why the last attempt did not succeed; what became of one that was sent says the first two by its receipt.
// sent, dropped and withdrawn keep the text but have no buttons; sent says what became of the doc access, and dropped what the owner's
// decision not to send it left (ended). Both failure and ended are complete lines (see send-words.ts). onWeb says that the owner sent it on the web page, which sent then tells. Every button carries
// {draft:<its action>,deliveryId:d.id,render}: every drawing of a card that can be clicked needs its own render number (see pending in
// request-cards.ts). 发送 and 修改 also carry version, by which Bridge sends only what this card shows, and changes only the text that it shows
// (see versionOf in messages.ts).
export function draftCard(
  d: Delivery,
  view: DraftView,
  {
    topic,
    render,
    version,
    now,
    quoted,
    failure,
    textOut = false,
    editable = true,
    ended,
    prefix = false,
    sentBy,
    notOfficial,
    judgment,
    onWeb = false,
  }: {
    topic: string;
    render: number;
    version?: string;
    now: number;
    quoted?: OwnerMessage;
    failure?: string;
    textOut?: boolean;
    editable?: boolean;
    ended?: string;
    prefix?: boolean;
    judgment?: Judgment;
    onWeb?: boolean;
  } & Outlook,
): object {
  const to = (d.target as { to: Address }).to,
    body = d.body as Body,
    { text } = body,
    deliveryId = d.id;
  const title = to.chatType === 'p2p' ? `回复 ${to.chatName}` : `发到 ${to.chatName}`;
  const receipt = d.receipt as Receipt | null;
  const waits = view === 'pending' || view === 'editing';
  const notes = waits ? draftNotes(d, { sentBy, notOfficial, quoted, textOut }) : {};
  const official = receipt?.official && { app: receipt.official.app, account: receipt.owner };
  const went = receipt?.official
    ? receipt.official.mentioned
    : receipt && mentionedNames(senderToMention({ to, body, quoted }), []);
  const mention = went?.length ? `${receipt?.official ? '' : '回复 '}@ 了 ${went.join('、')}` : notes.mention;
  const about = [
    ...(to.chatType === 'p2p' ? [`发到你和 ${to.chatName} 的私聊`] : []),
    notes.official ?? (official ? asAccount(official) : '以你的身份发送'),
    ...(quoted ? [`引用 ${quoted.sender.name} ${wallTime(quoted.at, now)} 的消息`] : []),
    ...(mention ? [mention] : []),
    ...(to.thread ? ['发在话题里'] : []),
  ].join('，');
  const channel = receipt?.notOfficial ? `没有走飞书官方接口：${receipt.notOfficial}` : notes.channel;
  const other = channel ? [grey(channel)] : [];
  const failed = waits && failure ? [plain(failure)] : [];
  const topicLine = grey(`话题：${topic}`);
  const send: ButtonValue = { draft: 'send', deliveryId, render, ...(version && { version }) };
  if (view === 'editing') {
    const form = submitForm(
      'draft',
      [{ tag: 'input', name: 'text', input_type: 'multiline_text', width: 'fill', default_value: text }],
      '发送',
      send,
    );
    form.elements.push(click('取消', 'default', { draft: 'cancel', deliveryId, render }));
    return untitled(title, [heading(title), topicLine, grey(about), ...other, ...failed, ...carried(body), form], {
      update_multi: true,
    });
  }
  if (view === 'direct' || view === 'corrected') {
    const receipt = d.receipt as Receipt;
    const record: object[] = [
      heading(title),
      topicLine,
      ...other,
      ...(mention ? [grey(mention)] : []),
      quote(outgoingText(text, Boolean(receipt.prefixed))),
      ...carried(body),
      plain(`已直接发给 ${to.chatName} · ${wallTime(receipt.at, now)}`),
      plain(`助手：${clip(judgment?.reason ?? '', reasonLimit)}`),
    ];
    if (body.docAccess) record.push(plain(opened(body.docAccess, receipt)));
    if (view === 'direct')
      record.push({
        tag: 'column_set',
        horizontal_spacing: '8px',
        columns: [column('这条该先问我', 'default', { draft: 'correct', deliveryId, render })],
      });
    else record.push(plain('已记下：这条该先问你'));
    return untitled(title, record, { update_multi: true });
  }
  // The card left in a thread once the draft moved to the owner's direct chat says only that: the people of the chat of the thread must not
  // read what the owner is asked to send, so it has neither the text nor what it carries, the judgment or the failure.
  if (view === 'moved')
    return untitled(title, [heading(title), topicLine, plain('已移到私聊')], { update_multi: true });
  const verdict = judgmentLine(judgment);
  const elements: object[] = [
    heading(title),
    topicLine,
    grey(about),
    ...other,
    ...(verdict ? [plain(verdict)] : []),
    ...failed,
    quote(outgoingText(text, view === 'sent' ? Boolean((d.receipt as Receipt).prefixed) : prefix)),
    ...carried(body),
  ];
  if (view === 'pending')
    elements.push({
      tag: 'column_set',
      horizontal_spacing: '8px',
      columns: [
        column('发送', 'primary', send),
        ...(editable ? [column('修改', 'default', { ...send, draft: 'edit' })] : []),
        column('不发', 'default', { draft: 'drop', deliveryId, render }),
      ],
    });
  if (view === 'sent') {
    const receipt = d.receipt as Receipt;
    elements.push(plain(`${onWeb ? '已在网页上' : '已'}发送给 ${to.chatName} · ${wallTime(receipt.at, now)}`));
    if (body.docAccess) elements.push(plain(opened(body.docAccess, receipt)));
  }
  if (view === 'dropped' && ended) elements.push(plain(ended));
  if (view === 'withdrawn') elements.push(plain('Agent 已撤回'));
  return untitled(title, elements, { update_multi: true });
}
