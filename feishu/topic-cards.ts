import { plain, clip } from './request-cards.ts';
import { fieldRows, headed, isShort, shownTextLength, textPanel } from './card-layout.ts';
// Feishu cards (JSON 2.0) that the bot posts for what an agent does with topics through norn task (see AgentTasks): the root message of a
// topic that it opened, bound itself to or asked for, and what it says into the thread of another topic. Each has a header that says which
// of these it is, and a summary that adds the name of the topic, or for a message its beginning, for the chat list and notifications.

const topicCard = (title: string, about: string, elements: object[]) =>
  headed({ title, template: 'wathet', summary: `${title}：${about}` }, elements);

// What the card of an opened topic tells besides its name, for the owner alone: where it comes from, when the opening agent works
// somewhere that has a name, the project and the agent configuration that the request named, and the prompt of the new agent.
export type Handover = { from?: string; project?: string; agentConfig?: string; prompt: string };
// The root card of a topic named name that an agent opened. handover is given in the owner's direct chat only: the members of a group read
// the root message, and the prompt and where it comes from may hold what the owner said in private.
export function openedCard(name: string, handover?: Handover) {
  const facts = [
    { label: '名称', value: name },
    { label: '来自', value: handover?.from },
    { label: '项目', value: handover?.project },
    { label: 'Agent 配置', value: handover?.agentConfig },
  ];
  return topicCard('Agent 新开的话题', name, [
    ...fieldRows(facts.flatMap(({ label, value }) => (value ? [{ label, value }] : []))),
    ...(handover ? [textPanel('交接内容', clip(handover.prompt, shownTextLength), { open: false })] : []),
  ]);
}

// The root card of a topic named name that an agent bound itself to.
export const boundCard = (name: string) =>
  topicCard('Agent 绑定的话题', name, fieldRows([{ label: '名称', value: name }]));

// The root card of a topic named name that an agent opened to ask for request, which everybody in the chat reads whole.
export const askCard = (name: string, request: string) =>
  topicCard('Agent 的请求', name, [
    ...fieldRows([{ label: '名称', value: name }]),
    textPanel('请求', request, { open: isShort(request) }),
  ]);

// What an agent says into the thread of a topic.
export const messageCard = (text: string) => topicCard('Agent 的消息', text, [plain(text)]);
