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
  return proposals || notices;
}
