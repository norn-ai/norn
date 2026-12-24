import type { ConsoleTopic } from '../topics/console-topics.ts';
import type { ConsoleTopicDetail, TopicTaskInfo } from '../topics/topic-detail.ts';

// A task can finish while the session stays open. The two shared topics expose the same goal without a task ID.
function example(id: string, title: string, task?: TopicTaskInfo, resident = false) {
  const common = {
    id,
    title,
    createdAt: 1700000000000,
    error: '',
    state: 'ready' as const,
    chatId: 'oc_chat1',
    agentName: 'feishu-' + id.slice(0, 8),
  };
  const topic: ConsoleTopic = {
    ...common,
    bindingId: 'b1',
    appId: 'a1',
    rootId: 'om_' + id,
    session: id,
    status: 'idle',
    ...(resident && { resident: true as const }),
  };
  const detail: ConsoleTopicDetail = {
    ...common,
    agent: '',
    adopted: false,
    chatName: '示例',
    sessions: [],
    transcript: { status: 'no_session' },
    ...(task && { task }),
  };
  return { topic, detail };
}
const shared: TopicTaskInfo = { goal: '排查超时', state: 'open' };
export const topicExamples = [
  example('absent', '未关联任务'),
  example('first', '排查', shared),
  example('second', '继续排查', shared),
  example('ended', '评审', { goal: '评审改动', state: 'achieved' }),
  example('resident', '常驻 Agent', undefined, true),
];
