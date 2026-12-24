import { isRecord } from '../store/core.ts';
import { check } from '../feishu/request-cards.ts';
import { refused } from '../tasks/decisions.ts';
import type { Sessions } from '../sessions/sessions.ts';
import type { AgentRequest, Answer } from '../sessions/session-types.ts';
import type { WebDecision } from '../tasks/decisions.ts';

// What the agent of a session waits on that only the owner can give, for the plugins whose sessions show it to the owner: the topics, whose
// requests have cards (see RequestCards), and the background asks, whose requests have none (see Asks). A runtime counts its requests, and
// herdr counts from 1 again after a restart, so a request is named by its id and the check of what it asks (see check).
export type RequestRef = { request: string; check: string | undefined };

// - requests: the requests that nobody answered, with when each opened.
// - terminal: the agent waits in its terminal for something that no request stands for, and since when.
export type SessionWaits = { requests: { request: AgentRequest; since?: number }[]; terminal?: { since?: number } };

// How long the state of one session may take to read. The lists of what waits on the owner read many sessions, and one that cannot be read
// must not keep the others from the owner.
const readLimitMs = 3000;
// How many of the latest waits of a session are read to find when those that are still there began.
const waitsRead = 50;

// What the agent of session session waits on. A session that is gone, or that cannot be read in time, waits on nothing that anyone can see.
// The state is the control plane's own record, so a machine that is offline changes nothing here.
export async function waitsOf(sessions: Pick<Sessions, 'get' | 'events'>, session: string): Promise<SessionWaits> {
  try {
    return await within(readLimitMs, readWaits(sessions, session));
  } catch {
    return { requests: [] };
  }
}

async function readWaits(sessions: Pick<Sessions, 'get' | 'events'>, session: string): Promise<SessionWaits> {
  const { status, stuck, requests } = await sessions.get(session);
  const inTerminal = status === 'stuck' && stuck === 'terminal';
  if (!inTerminal && !requests.length) return { requests: [] };
  const { events } = await sessions.events([session], { types: ['request.opened', 'stuck'], limit: waitsRead });
  const openedAt = (id: string) => events.findLast((e) => e.type === 'request.opened' && e.request.id === id)?.at;
  const stuckAt = events.findLast((e) => e.type === 'stuck' && e.reason === 'terminal')?.at;
  return {
    requests: requests.map((request) => ({ request, ...sinceOf(openedAt(request.id)) })),
    ...(inTerminal && { terminal: sinceOf(stuckAt) }),
  };
}

const sinceOf = (at: number | undefined) => (at === undefined ? {} : { since: at });

// What work resolves to, or a rejection once ms went by.
async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Error('timed out')), ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

// Gives the agent of session session the answer that answerOf makes of the request that ref names, and resolves to both; an answer of null
// is one that is not complete, and nothing is given. The request is read first and has to be the one that whoever decided saw: a request
// that the agent no longer waits on, or whose id names another request by now, rejects with request_not_found, as a runtime does that has no
// such request. The other rejections are those of Sessions.answer and of answerOf.
export async function answerRequest(
  sessions: Pick<Sessions, 'get' | 'answer'>,
  session: string,
  ref: RequestRef,
  answerOf: (request: AgentRequest) => Answer | null,
): Promise<{ request: AgentRequest; answer: Answer | null }> {
  const request = (await sessions.get(session)).requests.find((r) => r.id === ref.request);
  if (!request || check(request) !== ref.check)
    throw Object.assign(Error('Agent 不再等待这个请求'), { code: 'request_not_found' });
  const answer = answerOf(request);
  if (answer) await sessions.answer(session, request.id, answer);
  return { request, answer };
}

// The answer that the owner gave request on the web page: one of the decisions that it offers, or for each of its questions the options
// chosen or the text written, one of them unless the question takes several. Throws invalid_request for anything else.
export function webAnswer(request: AgentRequest, { action, answers }: WebDecision): Answer {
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
