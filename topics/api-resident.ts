import { oneOf, publicText } from '../store/core.ts';
import { hasResident } from './resident.ts';
import type { Store } from '../store/core.ts';
import type { ResidentSessions } from './resident-sessions.ts';

// Lets a trusted automation program leave a notice in the inbox of the owner's direct chat resident agent
// (POST /api/resident/notice). Bridge does not interpret the notice; it validates the payload, finds the one
// enabled binding that has a resident agent, which is the owner's own setting, dedupes by key via the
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

async function answered(handle: () => Promise<object>): Promise<Answer> {
  try {
    return { status: 200, body: await handle() };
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
  answer(request: Record<string, unknown>): Promise<Answer> {
    return answered(() => this.notice(request));
  }

  // Validates the notice request, finds the one enabled binding that has a resident agent (see hasResident), whatever other direct chats
  // the apps have, and gives the notice to its resident (see ResidentSessions.notice). None, or several with nothing to tell them apart, is
  // refused.
  async notice(request: Record<string, unknown>): Promise<NoticeResult> {
    const { key, text } = request;
    checkKey(key);
    const trimmed = checkText(text);

    const residents = this.store.data.bindings.filter(hasResident);
    if (!residents.length) throw refused('no_resident', '没有开启常驻 Agent 的私聊绑定');
    if (residents.length > 1)
      throw refused('no_owner_chat', `有 ${residents.length} 个私聊绑定开启了常驻 Agent，不能确定是哪一个`);
    const binding = residents[0];
    const created = await this.residentSessions.notice(binding, { key, text: trimmed });
    return { created, bindingId: binding.id };
  }
}
