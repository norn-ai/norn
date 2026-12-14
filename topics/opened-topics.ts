import type { Outcome, TaskState } from '../tasks/task-types.ts';
import type { Topic } from '../store/state.ts';
// The topics that an agent opened with norn task open (see Topic.openedBy), from the side of the topic that opened them: what Bridge tells
// that topic when something happens to one of them (see Handovers.tellProgress), and how norn task list names them (see
// Handovers.openedByCaller). The words of what happened serve a topic that an agent asked too (see eventWords). This file holds the words;
// Handovers decides when they are said and to whom.

// A topic that an agent opened, as norn task list shows it: its title, its id, the name of its chat, what its agent is doing (see
// statusWords) and how its task stands (see taskWords).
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
// What it says of a ready topic whose agent has finished its turn and waits for nothing (see Topic.idleSince).
export const idleWord = '空闲';
export const taskWords: Record<TaskState, string> = { open: '进行中', achieved: '已完成', dropped: '已放弃' };

// What happened to an opened topic, which Bridge tells the topic that opened it: its task ended, with how and why and its last reply, when
// it has one; its agent waits for an operation in the terminal; its agent exited before its task ended; its agent could not start, with
// the notice that its thread shows; or its agent ended a turn without a reply (see AwaitedTurns). The first four tell how the topic stands
// now; the last is what came of one input, as a reply is.
export type OpenedEvent =
  | { kind: 'ended'; outcome: Outcome; reason: string; lastReply?: string }
  | { kind: 'blocked' }
  | { kind: 'exited' }
  | { kind: 'unstarted'; reason: string }
  | { kind: 'silent' };

// How much of the last reply of a topic whose task ended the notice carries: enough for the opening agent to tell the owner what came out,
// who reads the rest in the topic.
const replyLeadLimit = 500;

// The beginning of reply, at most replyLeadLimit characters, which says that it goes on when it does.
function replyLead(reply: string) {
  const characters = [...reply.trim()];
  if (characters.length <= replyLeadLimit) return characters.join('');
  return characters.slice(0, replyLeadLimit).join('') + '……';
}

// A topic as the words of what happened to it name it, for the agent that reads them: its id; whether it is in the background (see
// Topic.background), which has no thread where the owner sees its agent wait or sends it the message that starts it again, so that the
// words say how to look up its state and how the asking agent starts it again; and whether the agent that reads them may read the
// conversation of the topic with norn task history (see readingRefusal in tasks/agent-history.ts), which the words of a turn without a
// reply then name.
export type Lookup = { topicId: string; background: boolean; history: boolean };

// The fixed words of what happened to a topic that an agent opened or asked, as lookup names it. They repeat nothing that the chat of the
// topic said.
export function eventWords(event: OpenedEvent, lookup: Lookup) {
  switch (event.kind) {
    case 'ended':
      return event.outcome === 'achieved' ? '任务已完成。' : '任务已放弃。';
    case 'blocked':
      return (
        'Agent 正在终端里等待操作，要所有者到终端里处理。' +
        (lookup.background
          ? `用 norn task agents 和 norn task history ${lookup.topicId} 查看它的情况，管理台「会话」里也能找到这个话题。`
          : '')
      );
    case 'exited':
      return (
        'Agent 意外退出了，任务还没有结束。' +
        (lookup.background
          ? `要接着做，用 norn task ask --topic ${lookup.topicId} 再问一次，Bridge 会重新启动它并恢复之前的会话。`
          : '所有者在那个话题里再发一条消息，Bridge 会重新启动它。')
      );
    case 'unstarted':
      return 'Agent 没能启动。';
    case 'silent':
      return (
        'Agent 结束了一轮，没有回复。' + (lookup.history ? `用 norn task history ${lookup.topicId} 查看它的对话。` : '')
      );
  }
}

// The chat of the topic that opened a topic, as far as the notices care: its id, whether it is a direct chat with the owner, and whether the
// agent of the opener may read the conversations of other agents (see readingRefusal in tasks/agent-history.ts).
export type OpenerChat = { chatId: string; direct: boolean; history: boolean };

// Whether the people who read the chat of the opener may read what the chat of topic opened said. They may when both topics are in the
// same chat, and when the opener is in a direct chat: only the owner reads that, and the owner sees every chat that the bot is in. An
// opener in a group, whose topic is in another chat, may not: the members of the group may not be those of that chat, and the agent
// repeats what it is told in the group, which would pass on, for example, what the owner said in a direct chat.
function mayRead(opened: Pick<Topic, 'chatId'>, opener: OpenerChat) {
  return opened.chatId === opener.chatId || opener.direct;
}

// What happened to topic opened, as the agent of the topic that opened it, in chat opener, reads it. The agent reads it; the owner is told
// what the agent makes of it.
//
// Where the opener may read the chat of opened (see mayRead), the notice names the opened topic by its title and its id, which
// norn task list shows too, and says what happened in full: the reason of an end with the beginning of the last reply, and why a start
// failed. Elsewhere it says only what happened and how the task stands, with the id: the title, the reason, the reply and the start failure
// all come from the chat of opened.
export function openedNotice(opened: Pick<Topic, 'title' | 'id' | 'chatId'>, opener: OpenerChat, event: OpenedEvent) {
  // A topic that norn task open opened is in a chat, never in the background.
  const words = eventWords(event, { topicId: opened.id, background: false, history: opener.history });
  if (!mayRead(opened, opener)) return `[Bridge] 你在另一个聊天里开的话题（话题 ID ${opened.id}）：${words}`;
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

// The line of the thread of the opening topic, in chat opener, when the notice is handed over to its agent. The people of that chat read
// it, so it names the opened topic only where they may read its chat (see mayRead): one that a group's agent opened in the owner's direct
// chat stays unnamed in the group.
export function openedHandoverNotice(opened: Pick<Topic, 'title' | 'chatId'>, opener: OpenerChat) {
  if (mayRead(opened, opener)) return `已把话题「${opened.title}」的进展交给 Agent`;
  return '已把另一个聊天里开的话题的进展交给 Agent';
}
