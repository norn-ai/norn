import crypto from 'node:crypto';
import { decisions } from '../machines/agent-runtime.ts';
import type { AgentRequest, RequestIdentity, WaitingRequest } from './session-types.ts';

// The rules on the requests of agents (see AgentRequest) that everyone who shows them or answers them goes by, whatever they show them on.

// The decisions that permission r offers, in its order, without those that a runtime names and Bridge does not know: nobody could say what
// they do.
export const offered = (r: AgentRequest) => (r.decisions ?? []).filter((d) => decisions.includes(d));

// Whether request r can be answered anywhere but in the terminal: a permission says what it takes, and a question what it asks. A runtime
// that could not read the whole of a request reports it without that, and an answer would be an empty one.
export const answerable = (r: AgentRequest) =>
  r.kind === 'question' ? Boolean(r.questions?.length) : offered(r).length > 0;

// Whether x and y are the same request of a session (see RequestIdentity).
export const sameRequest = (x: RequestIdentity, y: RequestIdentity) => x.id === y.id && x.openedAt === y.openedAt;

// How whoever showed a request names it when somebody answers it later: by its identity, and by the check of what it asked, so that nobody
// answers what they did not see.
export type RequestRef = RequestIdentity & { check: string | undefined };
export const refTo = (r: WaitingRequest): RequestRef => ({ id: r.id, openedAt: r.openedAt, check: check(r) });
export const isNamedBy = (r: WaitingRequest, ref: RequestRef) => sameRequest(r, ref) && check(r) === ref.check;

// What whoever shows request r says next to it, if anything: it was answered before, without a result.
export const noticeOn = (r: WaitingRequest) =>
  r.unsure ? '之前提交的回答没有结果，不能确定 Agent 有没有收到。可以再提交一次' : undefined;

// What request r asks, in short. The fields go in the order and the places that they had before the runtime interface, so that the
// permissions shown then keep their check.
export function check(r: AgentRequest) {
  const choices = r.kind === 'question' ? [undefined, r.questions] : [r.decisions, undefined];
  const asked = [r.kind, r.toolName, r.description, r.inputPreview, ...choices];
  return crypto.createHash('sha256').update(JSON.stringify(asked)).digest('hex').slice(0, 16);
}
