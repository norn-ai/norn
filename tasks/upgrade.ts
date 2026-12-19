import type { Topic } from '../topics/contracts.ts';
import { moveTopicFields } from '../topics/upgrade.ts';
import type { TopicTask } from './task-topic.ts';

export function importTopicTasks(topics: Topic[], rows: TopicTask[]) {
  return moveTopicFields<TopicTask, Omit<TopicTask, 'topicId'>>(
    topics,
    rows,
    ['taskId', 'endReport'],
    (topicId, fields) => ({ topicId, ...fields }),
    ({ topicId, ...fields }) => fields,
  );
}
