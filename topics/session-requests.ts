import { isRecord } from '../store/core.ts';
import { answerable, check } from '../feishu/request-cards.ts';
import { refused } from '../tasks/decisions.ts';
import type { Sessions } from '../sessions/sessions.ts';
import type { AgentRequest, Answer, SessionState } from '../sessions/session-types.ts';
import type { WebDecision } from '../tasks/decisions.ts';

// What the agent of a session waits on that only the owner can give, for the plugins whose sessions show it to the owner: the topics, whose
// requests have cards (see RequestCards), and the background asks, whose requests have none (see Asks). A runtime counts its requests, and
// herdr counts from 1 again after a restart, so a request is named by its id and the check of what it asks (see check).
export type RequestRef = { request: string; check: string | undefined };

// - requests: the requests that can be answered now, with when each opened.
// - terminal: the agent waits in its terminal for something that no request stands for, and since when.
export type SessionWaits = { requests: { request: AgentRequest; since?: number }[]; terminal?: { since?: number } };

// The state of session session, or nothing once the session is gone; one that cannot be read rejects.
export async function stateOf(sessions: Pick<Sessions, 'get'>, session: string): Promise<SessionState | undefined> {
  try {
    return await sessions.get(session);
  } catch (e) {
    if (e.code === 'session_not_found') return undefined;
    throw e;
  }
}

// What the agent of session session waits on, as the control plane recorded it, so that a machine that is offline changes nothing here. A
// session that is gone waits on nothing; one that cannot be read rejects.
export async function waitsOf(sessions: Pick<Sessions, 'get'>, session: string): Promise<SessionWaits> {
  const state = await stateOf(sessions, session);
  if (!state) return { requests: [] };
  const { status, stuck, terminalSince, requests } = state;
  return {
    requests: requests.map(({ openedAt, ...request }) => ({ request, ...sinceOf(openedAt) })),
    ...(status === 'stuck' && stuck === 'terminal' && { terminal: sinceOf(terminalSince) }),
  };
}

const sinceOf = (at: number | undefined) => (at === undefined ? {} : { since: at });

// The request of session session that ref names, for whoever answers it: it has to be the one that whoever decided saw. A request that the
// agent no longer waits on, or whose id names another request by now, rejects with request_not_found, as Sessions.answer does, and one that
// another answer is on its way to, or that the runtime took an answer for, with request_answering.
export async function waitingRequest(
  sessions: Pick<Sessions, 'get'>,
  session: string,
  ref: RequestRef,
): Promise<AgentRequest> {
  const { requests, answering } = await sessions.get(session);
  if (answering?.includes(ref.request)) throw Object.assign(Error('这个请求正在处理'), { code: 'request_answering' });
  const request = requests.find((r) => r.id === ref.request);
  if (!request || check(request) !== ref.check)
    throw Object.assign(Error('Agent 不再等待这个请求'), { code: 'request_not_found' });
  return request;
}

// The answer that the owner gave request on the web page: one of the decisions that it offers, or for each of its questions the options
// chosen or the text written, one of them unless the question takes several. Throws invalid_request for anything else.
export function webAnswer(request: AgentRequest, { action, answers }: WebDecision): Answer {
  if (!answerable(request)) throw refused('invalid_request', '这个请求没有可以在这里提交的内容，只能到终端里处理');
  if (request.kind === 'permission') {
    const decision = request.decisions?.find((offered) => offered === action);
    if (!decision) throw refused('invalid_request', '这个权限请求不接受这个操作');
    return decision === 'deny' ? { decision, message: '用户在网页上拒绝了这次操作' } : { decision };
  }
  if (action !== 'answer') throw refused('invalid_request', '这是 Agent 的提问，只能回答');
  if (!isRecord(answers)) throw refused('invalid_request', '缺少对问题的回答');
  const questions = request.questions ?? [];
  const unknown = Object.keys(answers).find((text) => !questions.some((q) => q.question === text));
  if (unknown !== undefined) throw refused('invalid_request', `Agent 没有问过「${unknown}」`);
  const given: Record<string, string[]> = {};
  for (const { question, options, multiple } of questions) {
    const texts = answers[question];
    if (!Array.isArray(texts) || !texts.length || !texts.every((text) => typeof text === 'string' && text.trim()))
      throw refused('invalid_request', `还没有回答「${question}」`);
    if (!multiple && texts.length > 1) throw refused('invalid_request', `「${question}」只能有一个回答`);
    given[question] = texts.map((text) => (options.some((o) => o.label === text) ? text : text.trim()));
  }
  return { answers: given };
}
