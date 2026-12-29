import type { TaskState } from '../tasks/task-types.ts';
import type { Topic } from './contracts.ts';
import { waitsOnAgent } from '../sessions/sessions.ts';
import type { SessionEventType, SessionState } from '../sessions/session-types.ts';

// The topics that an agent opened with norn task open (see Topic.openedBy), as norn task list names them, and the words for what their
// agents are doing that the views of topics and background asks share.

// A topic that an agent opened, as norn task list shows it: its title, its id, the name of its chat, what its agent is doing (see
// statusWords) and how its task stands (see taskWords).
export type OpenedTopic = {
  title: string;
  topicId: string;
  chat: string;
  status: string;
  task: string;
  // The link that opens the topic in Feishu (see FeishuLinks), absent while its thread is not known.
  url?: string;
};

// The events of an opened topic that the session of the agent that opened it gets (see Topic.subscribers): how its work ended, and what keeps
// it from going on.
export const openerTypes: SessionEventType[] = ['ended', 'stuck', 'failed', 'closed'];

// What the record of a topic says its agent is doing. An open topic says what its session does instead (see sessionWords).
export const statusWords: Record<Topic['state'], string> = {
  starting: '启动中',
  open: '运行中',
  closed: 'Agent 已退出',
  failed: '启动失败',
  choosing: '等待接管',
};
// What it says of an agent that waits for the owner, in the terminal or on a card.
export const waitingWord = '等待操作';
// What it says of an agent that has finished its turn and waits for nothing.
export const idleWord = '空闲';
export const taskWords: Record<TaskState, string> = { open: '进行中', achieved: '已完成', dropped: '已放弃' };

// What an agent whose session is in state is doing, in the words above: waiting for the owner (see waitsOnAgent), working, starting again,
// or idle; a session that closed says that its agent exited. One that is stuck on its machine is working as far as the agents hear.
export function sessionWords(state: Pick<SessionState, 'status' | 'stuck' | 'journalReason'>) {
  if (waitsOnAgent(state)) return waitingWord;
  switch (state.status) {
    case 'starting':
      return statusWords.starting;
    case 'working':
    case 'stuck':
      return statusWords.open;
    case 'closed':
      return statusWords.closed;
    default:
      return idleWord;
  }
}

// Whether the people who read chat readerChat, a direct chat with the owner when direct, may read what the chat of topic opened said: when
// both are the same chat, and when the reader is in a direct chat, which only the owner reads, who sees every chat that the bot is in. A
// group whose members may not be those of the other chat may not.
export function mayRead(opened: Pick<Topic, 'chatId'>, reader: { chatId: string; direct: boolean }) {
  return opened.chatId === reader.chatId || reader.direct;
}
