import { enqueue, publicText, oneOf } from '../store/core.ts';
import { normalizeBinding, addBinding, chatLabel, groupLabel } from '../feishu/platform.ts';
import { appOf, invalid, optional } from '../topics/api-topics.ts';
import type { Store } from '../feishu/storage.ts';
import type { Platforms } from '../feishu/platform.ts';
import type { Schedules } from '../schedules/schedules.ts';

// What the owner's scripts and agents do through POST /api/bindings/add and POST /api/schedules/add to set a group up without posting
// anything in it: the group gets its binding, and the binding gets a schedule that is active at once. Both reuse what the chat does: the
// binding is made by the same functions as the one of the binding card and of POST /api/topics/open (see addBinding), and the schedule by
// Schedules.add, which the confirm card of norn schedule add ends in, so that the same rules decide what is accepted. What a caller may
// not do through the card, such as a schedule without the owner's click, is why these endpoints take the access key only (see server.ts).

// The codes of a refusal, which the caller reacts to, with the HTTP status of each. A chat that is bound already is not changed here: the
// caller reads its binding in the answer and uses /api/bindings/save.
const statuses = {
  invalid_request: 400,
  unknown_project: 404,
  unknown_binding: 404,
  binding_exists: 409,
  binding_disabled: 409,
};
type Refusal = keyof typeof statuses;
const refusals = Object.keys(statuses) as Refusal[];

// An error that refuses a request with code, as answer reads it, and the fields that the caller gets besides the error and the code.
const refused = (code: Refusal, message: string, fields: object = {}) =>
  Object.assign(Error(message), { code, fields });

type Deps = { schedules: Pick<Schedules, 'add'>; chatName: Platforms['chatName'] };

export class ApiSetup {
  declare store: Store;
  declare schedules: Deps['schedules'];
  declare chatName: Deps['chatName'];
  declare queues: Map<string, Promise<unknown>>;

  // schedules is where schedules are added (see schedules.ts); chatName(app,chatId) resolves to the name of a group in Feishu.
  constructor(store: Store, { schedules, chatName }: Deps) {
    this.store = store;
    this.schedules = schedules;
    this.chatName = chatName;
    this.queues = new Map();
  }

  // The answer of POST /api/bindings/add: 200 with what createBinding resolves to, or the status of a refusal with {error, code}. Any other
  // failure rejects, for the server to answer like every other.
  answerBinding(request: Record<string, unknown>) {
    return this.answer(() => this.createBinding(request));
  }

  // The answer of POST /api/schedules/add, like that of answerBinding.
  answerSchedule(request: Record<string, unknown>) {
    return this.answer(async () => this.createSchedule(request));
  }

  async answer(create: () => Promise<object>) {
    try {
      return { status: 200, body: await create() };
    } catch (e) {
      const code: unknown = e.code;
      if (!oneOf(refusals, code)) throw e;
      return { status: statuses[code], body: { error: publicText(e.message).slice(0, 1200), code, ...e.fields } };
    }
  }

  // Binds the group chat chatId of an app to the project projectId, with the options of the request, and resolves to {bindingId, name}.
  // access (owner, the default, members or replies), requireMention (default true) and agentConfigId (default none) are the options of a binding
  // (see normalizeBinding), whose checks apply. Nothing is posted into the chat, and the name is read from Feishu as for the binding card.
  // Rejects with the code invalid_request, unknown_project or binding_exists. A refused request leaves nothing behind.
  async createBinding(request: Record<string, unknown>) {
    const { chatId, projectId, agentConfigId, access, requireMention } = request;
    if (typeof chatId !== 'string' || !/^oc_[a-zA-Z0-9]+$/.test(chatId))
      throw invalid('chatId 应为聊天的 open chat id（oc_…）');
    if (requireMention != null && typeof requireMention !== 'boolean')
      throw invalid('requireMention 应为 true 或 false');
    const a = appOf(this.store.data.apps, request.appId),
      chat = { appId: a.id, chatId, chatType: 'group' } as const,
      fields = (name: string) => ({ name, defaultProjectId: projectId, agentConfigId, access, requireMention });
    // One request after the other: one for the chat that another is binding finds that binding.
    return enqueue(this.queues, 'binding', async () => {
      this.refuseBound(a.id, chatId);
      this.validated(() => normalizeBinding(fields(chatLabel('group')), chat, this.store.data));
      const name = await groupLabel(this.store, this.chatName, a, chatId);
      this.refuseBound(a.id, chatId);
      const binding = addBinding(this.store, fields(name), chat);
      return { bindingId: binding.id, name: binding.name };
    });
  }

  // Throws binding_exists, with the id of the binding, when chat chatId of app appId has a binding.
  refuseBound(appId: string, chatId: string) {
    const bound = this.store.data.bindings.find((x) => x.appId === appId && x.chatId === chatId);
    if (bound)
      throw refused('binding_exists', '该聊天已有会话绑定，请改用 /api/bindings/save', { bindingId: bound.id });
  }

  // What check returns, or the refusal invalid_request with the message of the error that it throws, which is a check of a field and
  // not a failure of Bridge. An error with a code, such as unknown_project, keeps it.
  validated<T>(check: () => T) {
    try {
      return check();
    } catch (e) {
      if (oneOf(refusals, e.code)) throw e;
      throw invalid(publicText(e.message));
    }
  }

  // Adds an automation task (cron or message-triggered) on a binding that is on, active from now on, and resolves to {scheduleId}.
  // Cron tasks require mode, cron, timeZone and task (and topicId for mode into); message-triggered tasks (trigger: 'message') run in
  // mode run on a group binding with optional senderIds. A name is optional, as for the console (see Schedules.add). The record says that
  // the API made it (see createdBy in schedules/contracts.ts). Nothing is posted and no confirm card is made. Rejects with the code
  // invalid_request, unknown_binding or binding_disabled.
  createSchedule(request: Record<string, unknown>) {
    const { bindingId, name, trigger, cron, timeZone, senderIds, task } = request,
      mode = trigger === 'message' && request.mode == null ? 'run' : request.mode,
      topicId = optional('topicId', request.topicId);
    const binding = this.store.data.bindings.find((b) => b.id === bindingId);
    if (!binding) throw refused('unknown_binding', '会话绑定不存在');
    if (!binding.enabled) throw refused('binding_disabled', '会话绑定已停用');
    const added = this.validated(() =>
      this.schedules.add({
        bindingId,
        mode,
        name,
        topicId,
        trigger,
        cron,
        timeZone,
        senderIds,
        task,
        createdBy: { api: true },
      }),
    );
    return { scheduleId: added.id };
  }
}
