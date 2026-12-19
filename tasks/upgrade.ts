import type { Topic } from '../topics/contracts.ts';
import { moveTopicFields } from '../topics/upgrade.ts';
import type { TopicTask } from './task-topic.ts';

export function importTopicTasks(topics: Topic[], rows: TopicTask[]) {
  const changed = moveTopicFields<TopicTask, Omit<TopicTask, 'topicId'>>(
    topics,
    rows,
    ['taskId', 'endReport'],
    (topicId, fields) => ({ topicId, ...fields }),
    ({ topicId, ...fields }) => fields,
  );
  for (const { topicId, taskId, endReport } of rows) {
    if (
      (taskId === undefined && endReport === undefined) ||
      (taskId !== undefined && (typeof taskId !== 'string' || !taskId)) ||
      (endReport !== undefined && (typeof endReport?.achieved !== 'boolean' || typeof endReport.summary !== 'string'))
    )
      throw Error('话题任务记录无效：' + topicId);
  }
  return changed;
}
