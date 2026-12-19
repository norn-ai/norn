import { moveTopicFields } from '../topics/upgrade.ts';
import type { Topic } from '../topics/contracts.ts';
import type { schedulesState } from './storage.ts';
import type { Proposal } from './contracts.ts';

export function importScheduleRoutes(topics: Topic[], data: ReturnType<typeof schedulesState>) {
  const proposals = moveTopicFields(
    topics,
    data.scheduleProposals,
    ['proposal'],
    (topicId, { proposal }: { proposal: Proposal }) => ({ topicId, proposal }),
    ({ proposal }) => ({ proposal }),
  );
  const notices = moveTopicFields(
    topics,
    data.scheduleNotices,
    ['ownerNotices'],
    (topicId, { ownerNotices }: { ownerNotices: string[] }) => ({ topicId, messageIds: ownerNotices }),
    ({ messageIds }) => ({ ownerNotices: messageIds }),
  );
  for (const { topicId, proposal } of data.scheduleProposals)
    if (typeof proposal?.id !== 'string' || !proposal.id) throw Error('定时任务提交 ID 缺失：' + topicId);
  for (const { topicId, messageIds } of data.scheduleNotices)
    if (!Array.isArray(messageIds)) throw Error('定时任务通知记录无效：' + topicId);
  return proposals || notices;
}
