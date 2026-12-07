import type { Outcome, TaskState } from './task-types.ts';
import type { Topic } from './state.ts';
// The topics that an agent opened with bridge-task open (see Topic.openedBy), from the side of the topic that opened them: what Bridge tells
// that topic when something happens to one of them (see Topics.tellOpener), and how bridge-task list and the first prompt of a resident
// session name them (see Topics.openedByCaller). This file holds the words; Topics decides when they are said.

// A topic that an agent opened, as bridge-task list shows it and the first prompt of a resident session lists it: its title, its id, the
// name of its chat, what its agent is doing (see statusWords) and how its task stands (see taskWords).
export type OpenedTopic = { title: string; topicId: string; chat: string; status: string; task: string };

// What the record of an opened topic says its agent is doing. A ready topic whose agent waits for the owner, in the terminal or on a card,
// says so instead (see waitingWord).
export const statusWords: Record<Topic['state'], string> = {
  starting: '启动中',
  ready: '运行中',
  closed: 'Agent 已退出',
  failed: '启动失败',
  choosing: '等待接管',
};
export const waitingWord = '等待操作';
export const taskWords: Record<TaskState, string> = { open: '进行中', achieved: '已完成', dropped: '已放弃' };

// What happened to an opened topic, which Bridge tells the topic that opened it: its task ended, with how and why and its last reply, when
// it has one; its agent waits for an operation in the terminal; its agent exited before its task ended; or its agent could not start, with
// the notice that its thread shows.
export type OpenedEvent =
  | { kind: 'ended'; outcome: Outcome; reason: string; lastReply?: string }
  | { kind: 'blocked' }
  | { kind: 'exited' }
  | { kind: 'unstarted'; reason: string };

// How much of the last reply of a topic whose task ended the notice carries: enough for the opening agent to tell the owner what came out,
// who reads the rest in the topic.
const replyLeadLimit = 500;

// The beginning of reply, at most replyLeadLimit characters, which says that it goes on when it does.
function replyLead(reply: string) {
  const characters = [...reply.trim()];
  if (characters.length <= replyLeadLimit) return characters.join('');
  return characters.slice(0, replyLeadLimit).join('') + '……';
}

// The fixed words of what happened to an opened topic. They repeat nothing that the chat of the opened topic said.
function eventWords(event: OpenedEvent) {
  switch (event.kind) {
    case 'ended':
      return event.outcome === 'achieved' ? '任务已完成。' : '任务已放弃。';
    case 'blocked':
      return 'Agent 正在终端里等待操作，要所有者到终端里处理。';
    case 'exited':
      return 'Agent 意外退出了，任务还没有结束。所有者在那个话题里再发一条消息，Bridge 会重新启动它。';
    case 'unstarted':
      return 'Agent 没能启动。';
  }
}

// What happened to topic opened, as the agent of topic opener, which opened it, reads it. The agent reads it; the owner is told what the
// agent makes of it.
//
// When both topics are in the same chat, the notice names the opened topic by its title and its id, which bridge-task list shows too, and
// says what happened in full: the reason of an end with the beginning of the last reply, and why a start failed.
//
// When the opened topic is in another chat, the notice says only what happened and how the task stands, with the id. The title, the
// reason, the reply and the start failure all come from that chat, whose members may not be those of the opener's chat, and an agent
// repeats what it is told where it talks: a group's agent that opened a topic in the owner's direct chat would pass the owner's words on to
// the group.
export function openedNotice(
  opened: Pick<Topic, 'title' | 'id' | 'chatId'>,
  opener: Pick<Topic, 'chatId'>,
  event: OpenedEvent,
) {
  const words = eventWords(event);
  if (opened.chatId !== opener.chatId) return `[Bridge] 你在另一个聊天里开的话题（话题 ID ${opened.id}）：${words}`;
  const heading = `[Bridge] 你开的话题「${opened.title}」（话题 ID ${opened.id}）`;
  switch (event.kind) {
    case 'ended': {
      const lines = [`${heading}：${words}${event.reason}`];
      if (event.lastReply?.trim()) lines.push(`最后一条回复的开头：\n${replyLead(event.lastReply)}`);
      return lines.join('\n\n');
    }
    case 'unstarted':
      return `${heading}：${words}${event.reason}`;
    default:
      return `${heading}：${words}`;
  }
}

// The line of the thread of the opening topic when the notice is handed over to its agent. The members of its chat read it, so it names the
// opened topic only when that topic is in the same chat: one that the agent opened in the owner's direct chat stays unnamed in a group.
export function openedHandoverNotice(opened: Pick<Topic, 'title' | 'chatId'>, opener: Pick<Topic, 'chatId'>) {
  if (opened.chatId === opener.chatId) return `已把话题「${opened.title}」的进展交给 Agent`;
  return '已把另一个聊天里开的话题的进展交给 Agent';
}
