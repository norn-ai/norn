import type { Topic } from '../store/state.ts';

// The name of the agent of topic t that the log and the console show: feishu- and the beginning of the topic's id.
export const agentNameOf = (t: Pick<Topic, 'id'>) => 'feishu-' + t.id.slice(0, 8);
