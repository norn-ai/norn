// The owner decides what waits on them (see waiting.ts) on a card in Feishu or on the web page (see server/api-pending.ts). The module that
// keeps the record applies the decision, by the same method for both ways, so that one decision takes effect whichever comes first.

// What the web page sends besides the id of what it decides: what to do, and with it the changed text of a draft or the answers to the
// questions of an agent. Everything is as it arrived; the module that applies the decision checks it.
export type WebDecision = { action: unknown; text?: unknown; answers?: unknown };

// Why a decision did not take effect.
// - invalid_request: what was sent cannot be applied as it is. Nothing changed, and it still waits.
// - settled: nothing is left to decide: it was decided before, it expired, or what waited does not wait any more.
// - failed: it was applied, and what it asked for did not happen.
export type Refusal = 'invalid_request' | 'settled' | 'failed';
export const refused = (code: Refusal, message: string) => Object.assign(Error(message), { code });
