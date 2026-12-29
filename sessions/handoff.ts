import { isSilentReply, noSupplement } from './silent-reply.ts';
import type { AgentRequest, FailureReason, FinalReply, SessionEventBody } from './session-types.ts';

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

// What a session that is stuck says of what its inputs wait on of its own agent (see AgentWaitReason). What they wait on of the machine is
// handed to no session (see MachineWaitReason).
const stuckWords = {
  terminal: '停在终端里的确认上，在等人到终端里处理。',
  start_failed: '的 Agent 没能启动，交给它的输入在等它下一次启动。',
};
// herdr refuses to type into a terminal whose composer holds a draft (journal_paused with journalReason agent_busy).
const draftWords = '的终端拒绝输入，输入框里可能有一段没发出的草稿，在等人到终端里发出或清空。';

// How a hand-off is written. detail says why the agent could not start, when the caller knows it. final is the final reply of a turn.ended
// that has one (see Sessions.finalReply), which the event names by its seq only. brief leaves out everything that the source
// session's content is: its title, the reply, what a request asks, the summary of a report and the detail of a failure.
export type HandoffOptions = {
  requested?: boolean;
  diagnostic?: boolean;
  detail?: string;
  final?: FinalReply;
  brief?: boolean;
  retryHint?: string;
};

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

// What happened, for each event that is handed on; nothing for the others. A reply is not handed on: what the agent says on the way of a
// turn is for the readers of the session's own events, and its consumers get the final reply with the end of the turn.
function happened(
  event: SessionEventBody,
  { detail, final, brief = false, retryHint, diagnostic, requested }: HandoffOptions,
): string | undefined {
  switch (event.type) {
    case 'turn.ended': {
      if (event.error) {
        if (brief) return '这一轮没有完成。';
        if (!diagnostic) return `这一轮因${errorCategory(event.error.category)}结束，没有回复。${retryHint ?? ''}`;
        return `这一轮没有完成。${retryHint ?? ''}错误信息：${event.error.message}`;
      }
      if (event.unconfirmed) return '结束了这一轮，无法确认是否完成。';
      if (event.reason === 'cancelled') return '这一轮已取消。';
      if (!event.replied) return '这一轮没有最终回复。';
      // Only a consumer named by an input of this turn expects an answer.
      // Subscribers and default consumers must not start another turn for it.
      if (final && isSilentReply(final)) {
        if (!requested) return;
        final = { text: noSupplement };
      }
      const label = (event.continuesTurnId ? '后台工作完成后的汇报 · ' : '') + '最终回复';
      if (brief || final === undefined) return label + '。';
      return label + '：\n' + replyText(final.text) + (final.truncated ? '\n（回复已截断）' : '');
    }
    case 'failed': {
      const told = event.reason === 'start_failed' && detail && !brief;
      const why = told ? `${failureWords.start_failed}（${detail}）` : failureWords[event.reason];
      return `没能处理交给它的输入：${why}。`;
    }
    case 'stuck':
      // herdr refuses to type into a terminal whose composer holds a draft, such as a prompt whose Enter never took effect. Only
      // someone at the terminal can send or clear it, so the consumer reads that rather than a paused stream. A pause for another reason
      // is the machine's, which a session that waited before the owner decided so may still have among its events: it is handed to nobody.
      if (event.reason === 'journal_paused') return event.journalReason === 'agent_busy' ? draftWords : undefined;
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

// Only these fixed phrases can reach a group. Never interpolate the category itself.
export function errorCategory(category: string) {
  switch (category) {
    case 'quota':
    case 'rate_limit':
    case 'usage_limit_exceeded':
      return '额度用完';
    case 'model_unavailable':
      return '模型不可用';
    case 'cyber_policy':
    case 'request_rejected':
      return '请求被服务方拒绝';
    case 'network':
    case 'http_connection_failed':
    case 'stream_connection_failed':
      return '网络错误';
    default:
      return '上游服务报错';
  }
}

// Keep both texts while the input waits. The recipient's audience can change before delivery.
export function handoffInput(
  source: { title: string; id: string },
  event: SessionEventBody,
  options: HandoffOptions = {},
) {
  const text = handoffText(source, event, options);
  if (text === undefined) return;
  if (event.type === 'turn.ended' && event.error && !options.brief)
    return { text, full: handoffText(source, event, { ...options, diagnostic: true })! };
  return { text };
}
