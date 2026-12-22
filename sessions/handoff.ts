import type { AgentRequest, FailureReason, SessionEventBody, StuckReason } from './session-types.ts';

// The text that a session reads when something of another session is handed to it: an outcome of an input that it named as its consumer
// (see Sessions.send), or an event of a session that it subscribed to (see Sessions.subscribe). It says which session it comes from and what
// happened, and nothing else. What the agent of the consumer does with it is for the layers above to tell it.

// How long a reply that is handed on may be; the rest is cut, so that one reply never fills the turn of the consumer.
export const maxReplyChars = 16000;

// What a failed input says of why, by its reason (see FailureReason); the topics plugin tells a thread the same.
export const failureWords: Record<FailureReason, string> = {
  exited: 'Agent 在这一轮中途退出了',
  closed: '会话已经结束',
  kind_unsupported: '当前 Herdr 版本或平台不支持该 Agent 所需的能力',
  start_failed: 'Agent 没能启动',
  not_delivered: '不确定 Agent 有没有收到，没有再交一遍',
  withdrawn: '还没交给 Agent 就被收回了',
};

// What a session that is stuck says of what its inputs wait on, by the reason (see StuckReason).
const stuckWords: Record<StuckReason, string> = {
  journal_gap: '的事件流有缺口，输入等待恢复。',
  journal_paused: '的事件流已暂停，输入等待恢复。',
  kind_unavailable: '的 Agent 集成暂时不可用，输入等待恢复。',
  terminal: '停在终端里的确认上，在等人到终端里处理。',
  runtime_unreachable: '所在机器的运行时暂时不可用，恢复后会继续跟进，无需重发。',
  machine_offline: '所在的机器暂时无法连接，恢复后会继续跟进，无需重发。',
  start_failed: '的 Agent 没能启动，交给它的输入在等它下一次启动。',
};
const draftWords = '的终端暂时不接收输入，可能留着没有发出的草稿，在等人到终端里发出或清空。';

// How a hand-off is written. detail says why the agent could not start, when the caller knows it. brief leaves out everything that the
// source session's content is: its title, the reply, what a request asks, the summary of a report and the detail of a failure.
export type HandoffOptions = { detail?: string; brief?: boolean };

// A reply as a hand-off carries it: cut at maxReplyChars, with a note that says so. The layers above cut a reply that they hand on themselves
// the same way.
export function replyText(text: string) {
  if (text.length <= maxReplyChars) return text;
  return `${text.slice(0, maxReplyChars)}\n（回复超过 ${maxReplyChars} 个字，后面的部分没有交给你）`;
}

function requestText(request: AgentRequest, brief: boolean) {
  if (request.kind === 'question') {
    if (brief) return '在等一个提问的回答。';
    return `在等一个提问的回答：${request.questions?.[0]?.question ?? ''}。`;
  }
  if (brief) return '在等一个权限请求的回答。';
  return `在等一个权限请求的回答：${request.toolName}。`;
}

// What happened, for each event that is handed on; nothing for the others, nothing for the end of a turn that had a reply, whose replies
// went on already, and nothing for the confirmation that a progress segment was the final reply: the consumers got that segment as the
// final reply (see Sessions.releaseHeld), and a confirmation alone carries nothing to act on.
function happened(event: SessionEventBody, { detail, brief = false }: HandoffOptions): string | undefined {
  switch (event.type) {
    case 'reply': {
      if (event.terminal) return;
      const label = replyLabel(event);
      return brief
        ? label + '。'
        : label + '：\n' + replyText(event.text) + (event.truncated ? '\n（回复已截断）' : '');
    }
    case 'turn.ended':
      if (event.unconfirmed) return '结束了这一轮，无法确认是否完成。';
      if (event.reason === 'cancelled') return '这一轮已取消。';
      return event.replied ? undefined : '这一轮没有最终回复。';
    case 'failed': {
      const told = event.reason === 'start_failed' && detail && !brief;
      const why = told ? `${failureWords.start_failed}（${detail}）` : failureWords[event.reason];
      return `没能处理交给它的输入：${why}。` + (event.repliesUnattributed ? '部分回复可能只显示在话题里。' : '');
    }
    case 'stuck':
      // herdr refuses to type into a terminal whose composer holds a draft, such as a prompt whose Enter never took effect. Only
      // someone at the terminal can send or clear it, so the consumer reads that rather than a paused stream.
      if (event.reason === 'journal_paused' && event.journalReason === 'agent_busy') return draftWords;
      return stuckWords[event.reason];
    case 'request.opened':
      return requestText(event.request, brief);
    case 'ended': {
      const outcome = event.achieved ? '已完成' : '已放弃';
      return brief ? `报告了结果：${outcome}。` : `报告了结果：${outcome}。${event.summary}`;
    }
    case 'closed':
      return '已经结束。';
    default:
      return undefined;
  }
}

// What the agent of session source reads first on its new conversation after a renew with a handoff (see Sessions.renew): what it replied
// to the handoff on the conversation before, cut like a reply.
export function renewedText(source: { title: string; id: string }, replies: string[]) {
  const handoff = replyText(replies.join('\n\n'));
  return `[Bridge] 会话「${source.title}」（ID ${source.id}）换了一个新的上下文。上一个上下文交接时说：\n${handoff}`;
}

// The text that a consumer of session source reads for event, or nothing when the event is not handed on (see HandoffOptions).
export function handoffText(
  source: { title: string; id: string },
  event: SessionEventBody,
  options: HandoffOptions = {},
) {
  const words = happened(event, options);
  if (words === undefined) return undefined;
  const named = options.brief ? `会话（ID ${source.id}）` : `会话「${source.title}」（ID ${source.id}）`;
  return `[Bridge] ${named}${words}`;
}

export function replyLabel(event: Extract<SessionEventBody, { type: 'reply' | 'reply.confirmed' }>) {
  const prefix = event.continuesTurnId ? '后台工作完成后的汇报 · ' : '';
  if (event.type === 'reply.confirmed') return prefix + '进展 ' + event.progress + ' 是最终回复。';
  return prefix + (event.phase === 'final' ? '最终回复' : '进展 ' + event.progress);
}
