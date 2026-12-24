import crypto from 'node:crypto';
import type { AgentRequest, Decision } from './session-types.ts';

// The rules on the requests of agents (see AgentRequest) that everyone who shows them or answers them goes by, whatever they show them on.

const decisions: Decision[] = ['allow', 'allow_always', 'deny'];

// Whether request r can be answered anywhere but in the terminal: a permission says what it takes, and a question what it asks. A runtime
// that could not read the whole of a request reports it without that, and an answer would be an empty one.
export const answerable = (r: AgentRequest) =>
  r.kind === 'question' ? Boolean(r.questions?.length) : Boolean(r.decisions?.some((d) => decisions.includes(d)));

// What request r asks, in short. A runtime may count the ids of its requests from 1 again after a restart, as herdr does, so an id alone can
// name another request by the time that somebody answers. The fields go in the order and the places that they had before the runtime
// interface, so that the permissions shown then keep their check.
export function check(r: AgentRequest) {
  const choices = r.kind === 'question' ? [undefined, r.questions] : [r.decisions, undefined];
  const asked = [r.kind, r.toolName, r.description, r.inputPreview, ...choices];
  return crypto.createHash('sha256').update(JSON.stringify(asked)).digest('hex').slice(0, 16);
}
