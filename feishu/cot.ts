import { clip } from './request-cards.ts';
import { hideAddressesInPlainText } from './card-text.ts';
import { withoutImages } from './markdown-images.ts';
import type { OpenApi } from './platform.ts';
import type { ToolEvent } from '../sessions/session-types.ts';
// Feishu COT messages, which show an agent's turn under the message that started it in a topic thread: its status, a step per tool call and
// what the agent said on its way (see Cot.open). The three calls are not in the SDK: request(options) calls an OpenAPI and resolves to its
// data (see openApi in platform.ts). A COT is {cotId, messageId}; what it shows is a list of AG-UI events, each sent with the event's JSON as
// content.
const path = '/open-apis/im/v1/message_cot';
export type Cot = { cotId: string; messageId: string };
// A new COT in chat chatId that answers message origin in its thread, or in the main flow of the chat when inThread is false.
export async function createCot(
  request: OpenApi,
  chatId: string,
  origin: string,
  { inThread }: { inThread: boolean },
): Promise<Cot> {
  const d = await request({
    method: 'POST',
    url: path,
    params: { receive_id_type: 'chat_id' },
    data: { receive_id: chatId, origin_message_id: origin, reply_in_thread: inThread },
  });
  if (!d?.cot_id || !d.message_id) throw Error('飞书未返回 COT');
  return { cotId: String(d.cot_id), messageId: d.message_id };
}
// Feishu takes at most 50 events per call; the batches go out in order.
export async function updateCot(request: OpenApi, cot: Cot, events: Event[]) {
  for (let i = 0; i < events.length; i += 50)
    await request({
      method: 'PUT',
      url: path,
      data: { message_id: cot.messageId, cot_id: cot.cotId, events: events.slice(i, i + 50) },
    });
}
// Ends the COT with reason done or error; timeout is Feishu's own.
export async function completeCot(request: OpenApi, cot: Cot, reason: 'done' | 'error') {
  await request({
    method: 'POST',
    url: `${path}/complete/${encodeURIComponent(cot.cotId)}`,
    params: { message_id: cot.messageId, reason },
  });
}
// Timestamps in ms that grow with every event, so that events made in the same ms keep their order.
let last = 0;
const stamp = () => (last = Math.max(Date.now(), last + 1));
const event = (event_type: string, content: object) => ({
  event_type,
  content: JSON.stringify(content),
  timestamp: stamp(),
});
export type Event = ReturnType<typeof event>;
// A run is {threadId, runId}: the root message of the topic and the message that started the turn.
type Run = { threadId: string; runId: string };
export const runStarted = (run: Run) => event('RUN_STARTED', run);
// status done, or interrupted by /stop.
export const runFinished = (run: Run, status: 'done' | 'interrupted') => event('RUN_FINISHED', { ...run, status });
export const runError = (message: string) => event('RUN_ERROR', { message });
// A text of the COT, the one kind of node besides the steps that the COT shows: a line that says that the agent waits or goes on, which the
// COT also shows as its status while it runs, and what the agent said on its way through the turn (see said). messageId tells it from the
// other texts of the COT.
export const text = (messageId: string, content: string) => [
  event('TEXT_MESSAGE_START', { messageId, role: 'assistant' }),
  event('TEXT_MESSAGE_CONTENT', { messageId, delta: content }),
  event('TEXT_MESSAGE_END', { messageId }),
];
// How many characters of what the agent said the COT shows: the COT shows how the turn goes, and the task log keeps the whole text.
export const saidLength = 500;
// What the agent said on its way through a turn, as a text of the COT: clipped to saidLength characters, with its images as text, since
// none of them is uploaded (see withoutImages), and with the email-like text that Feishu's review refuses in a message of a bot masked, as
// in a card (see hideAddressesInPlainText). It is clipped first, because a cut inside a code span can turn what was code into an image.
export const said = (messageId: string, words: string) =>
  text(messageId, hideAddressesInPlainText(withoutImages(clip(words.trim(), saidLength))));
// The icon Feishu draws for a step, by what the tool name of any agent says the tool does; other tools get the default icon.
const icons: [string, RegExp][] = [
  ['bash', /bash|shell|command/],
  ['search', /grep|glob|search|find/],
  ['read', /read|view/],
  ['write', /edit|write|patch|replace/],
];
const icon = (name: string) => icons.find(([, pattern]) => pattern.test(name.toLowerCase()))?.[0] || 'default';
// The labels of the tool names that say nothing to a reader, for calls that come without a title: Codex calls its commands CommandExecution.
const labels: Record<string, string> = { CommandExecution: '执行命令' };
// The step of a tool event of an agent (see ToolEvent in agent-runtime.ts): a start opens the step of its call, labelled by its title or
// else its tool name (see labels), and an end closes it as done or failed. No output of a tool is shown.
export function step(e: ToolEvent) {
  if (e.phase === 'start') {
    return [
      event('TOOL_CALL_START', {
        toolCallId: e.call,
        toolCallName: e.name,
        title: clip(e.title || labels[e.name] || e.name, 200),
        icon: icon(e.name),
      }),
      event('TOOL_CALL_END', { toolCallId: e.call }),
    ];
  }
  return [
    event('TOOL_CALL_RESULT', {
      messageId: 'result-' + e.call,
      toolCallId: e.call,
      role: 'tool',
      content: e.failed ? '失败' : '完成',
      isError: Boolean(e.failed),
    }),
  ];
}
