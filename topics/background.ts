import type { Topic } from '../store/state.ts';

// A topic in the background (see Topic.background) has no thread in Feishu. What would show in a thread is left out where it happens:
// the replies (see Topics.relay), the notices (see Topics.notify), the COT (see Topics.turnOrigin), the request cards (see
// RequestCards.hasChanges), the line of a handover (see Handovers.give), the notices of the task (see Messages.show) and the message of a
// continue (see AgentTasks.continueAsked). Topics.post refuses such a topic with noThread, so that anything else that would post where it
// talks fails instead of reaching Feishu.
export const noThread = '这个话题在后台运行，飞书里没有它的线程';

// Throws, naming command, when topic t runs in the background: bridge-message and bridge-schedule show cards in the thread of the caller's
// topic for the owner to decide on (drafts and schedules), and such a topic has none. Its agent is told to put what it has into its reply,
// which goes to the topic that asked it.
export function refuseInBackground(t: Topic, command: string) {
  if (!t.background) return;
  throw Error(
    `${command} 不能在后台的话题里用：这个话题是另一个 Agent 用 bridge-task ask 在后台开的，飞书里没有它的线程，所有者看不到要确认的卡片。` +
      '把要说的写进回复，提请求的 Agent 会收到',
  );
}
