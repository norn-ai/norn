import { plain, clip } from './request-cards.ts';
import { hideAddressesInPlainText } from './card-text.ts';
// Feishu cards (JSON 2.0) without a header for what Bridge posts into a thread (see Topics and ChatBindings). Notices are plain text, so
// that text from the runtime, the agent or an error is never read as markdown; the replies of an agent are markdown (see reply-cards.ts).
// Feishu shows the summary of a card in the chat list and in notifications instead of a card placeholder: here the beginning of the text
// with its whitespace collapsed. The chat list shows one line of it and a notification a few lines, which 100 code points fill; a short
// summary also takes little of the room of a reply card (see replyCards).
export const summaryLength = 100;
// The summary of a card that says text, for the config of any card.
export const summaryOf = (text: string) => ({
  content: hideAddressesInPlainText(clip(text.replace(/\s+/g, ' ').trim(), summaryLength)),
});
export const untitled = (text: string, elements: object[], config?: object) => ({
  schema: '2.0',
  config: { ...config, summary: summaryOf(text) },
  body: { elements },
});
// Notices are a line or a few: they keep the default width.
export const notice = (text: string) => untitled(text, [plain(text)]);
// Feishu refuses a card message whose request body exceeds 30 KB. The body carries the card serialized as the string value of its content
// field, beside some 60 bytes of other fields; a card within 28000 bytes there stays under 30 KB whether a KB is 1000 or 1024 bytes.
export const maxBytes = 28000;
// The bytes of x as that content field: serialized, then serialized again as a string inside the body.
export const size = (x: unknown) => Buffer.byteLength(JSON.stringify(JSON.stringify(x)));
// Whether card fits one message.
export const fits = (card: object) => size(card) <= maxBytes;
