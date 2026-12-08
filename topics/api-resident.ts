import { oneOf, publicText } from '../store/core.ts';
import { findOwnerChat, hasResident } from './resident.ts';
import type { Store } from '../store/core.ts';
import type { ResidentSessions } from './resident-sessions.ts';

// Lets a trusted automation program leave a notice in the inbox of the owner's direct chat resident agent
// (POST /api/resident/notice). Bridge does not interpret the notice; it validates the payload, resolves the
// owner's unique enabled direct chat, verifies that a resident agent is enabled there, dedupes by key via the
// existing resident inbox, and prepends a fixed lead line stating that the text did not come from the owner.

const statuses = {
  invalid_request: 400,
  no_owner_chat: 409,
  no_resident: 409,
} as const;

type Refusal = keyof typeof statuses;
const refusals = Object.keys(statuses) as Refusal[];
type Answer = { status: number; body: object };

const keyLimit = 200;
const textLimit = 2000;

function refused(code: Refusal, message: string): Error & { code: Refusal } {
  return Object.assign(Error(message), { code });
}

function checkKey(key: unknown): asserts key is string {
  if (typeof key !== 'string' || !key || key.length > keyLimit) {
    throw refused('invalid_request', `key 应为 1 到 ${keyLimit} 个字符`);
  }
}

function checkText(text: unknown): string {
  const trimmed = typeof text === 'string' ? text.trim() : '';
  if (!trimmed || trimmed.length > textLimit) {
    throw refused('invalid_request', `text 为空或超过 ${textLimit} 个字符`);
  }
  return trimmed;
}

function answered(handle: () => object): Answer {
  try {
    return { status: 200, body: handle() };
  } catch (error) {
    const code: unknown = (error as { code?: unknown }).code;
    if (!oneOf(refusals, code)) {
      throw error;
    }
    const message = error instanceof Error ? error.message : String(error);
    return {
      status: statuses[code],
      body: { error: publicText(message).slice(0, 1200), code },
    };
  }
}

type Deps = {
  residentSessions: Pick<ResidentSessions, 'notice'>;
};

export type NoticeResult = {
  created: boolean;
  bindingId: string;
};

export class ApiResident {
  store: Store;
  residentSessions: Deps['residentSessions'];

  constructor(store: Store, { residentSessions }: Deps) {
    this.store = store;
    this.residentSessions = residentSessions;
  }

  // POST /api/resident/notice: returns 200 with { created, bindingId } or a structured refusal.
  answer(request: Record<string, unknown>): Answer {
    return answered(() => this.notice(request));
  }

  // Validates the notice request, resolves the owner's direct chat with an enabled resident agent,
  // and enqueues the notice into its inbox.
  notice(request: Record<string, unknown>): NoticeResult {
    const { key, text } = request;
    checkKey(key);
    const trimmed = checkText(text);

    const found = findOwnerChat(this.store.data.bindings);
    if (!found.ok) {
      const message =
        found.reason === 'multiple'
          ? `有 ${found.bindings.length} 个启用的私聊绑定，不能确定是哪一个`
          : '没有启用的私聊绑定';
      throw refused('no_owner_chat', message);
    }

    const binding = found.binding;
    if (!hasResident(binding)) {
      throw refused('no_resident', '私聊绑定还没有开启常驻 Agent');
    }

    const created = this.residentSessions.notice(binding, { key, text: trimmed });
    return { created, bindingId: binding.id };
  }
}
