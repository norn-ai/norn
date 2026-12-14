import type { AgentRequest, SessionEventBody } from './session-types.ts';

// The text that a session reads when an outcome of an input that it named as its consumer comes (see Sessions.send): which session it comes
// from and what happened, and nothing else. What the agent of the consumer does with it is for the layers above to tell it.

// How long a reply that is handed on may be; the rest is cut, so that one reply never fills the turn of the consumer.
export const maxReplyChars = 16000;

const failures = {
  exited: 'Agent 在这一轮中途退出了',
  closed: '会话已经结束',
  start_failed: 'Agent 没能启动',
  not_delivered: '不确定 Agent 有没有收到，没有再交一遍',
};

function replyText(text: string) {
  if (text.length <= maxReplyChars) return text;
  return `${text.slice(0, maxReplyChars)}\n（回复超过 ${maxReplyChars} 个字，后面的部分没有交给你）`;
}

function requestText(request: AgentRequest) {
  if (request.kind === 'question') return `在等一个提问的回答：${request.questions?.[0]?.question ?? ''}。`;
  return `在等一个权限请求的回答：${request.toolName}。`;
}

// What happened, for each event that is an outcome of an input; nothing for the others, and nothing for the end of a turn that had a reply,
// whose replies went on already.
function happened(event: SessionEventBody, detail: string | undefined): string | undefined {
  switch (event.type) {
    case 'reply':
      return `回复了：\n${replyText(event.text)}`;
    case 'turn.ended':
      return event.replied ? undefined : '结束了这一轮，没有回复。';
    case 'failed': {
      const why =
        event.reason === 'start_failed' && detail ? `${failures.start_failed}（${detail}）` : failures[event.reason];
      return `没能处理交给它的输入：${why}。`;
    }
    case 'stuck':
      if (event.reason === 'terminal') return '停在终端里的确认上，在等人到终端里处理。';
      return '所在的机器不在线，交给它的输入在等机器连回来。';
    case 'request.opened':
      return requestText(event.request);
    default:
      return undefined;
  }
}

// The text that the consumer of an input of session source reads for event, or nothing when the event is not handed on. detail says why the
// agent could not start, when the caller knows it.
export function handoffText(source: { title: string; id: string }, event: SessionEventBody, detail?: string) {
  const words = happened(event, detail);
  if (words === undefined) return undefined;
  return `[Bridge] 会话「${source.title}」（ID ${source.id}）${words}`;
}
