import { enqueue, publicText, oneOf } from '../store/core.ts';
import { normalizeBinding, addBinding, chatLabel, groupLabel } from '../feishu/platform.ts';
import { appOf, invalid, optional } from '../topics/api-topics.ts';
import type { Store } from '../feishu/storage.ts';
import type { Platforms } from '../feishu/platform.ts';
import type { Schedules } from '../schedules/schedules.ts';
import type { ScheduleEvents } from '../schedules/events.ts';

// What the owner's scripts and agents do through POST /api/bindings/add and POST /api/schedules/add to set a group up without posting
// anything in it: the group gets its binding, and the binding gets a schedule that is active at once. Both reuse what the chat does: the
// binding is made by the same functions as the one of the binding card and of POST /api/topics/open (see addBinding), and the schedule by
// Schedules.add, which the confirm card of norn schedule add ends in, so that the same rules decide what is accepted. What a caller may
// not do through the card, such as a schedule without the owner's click, is why these endpoints take the access key only (see server.ts).
// POST /api/schedules/secret gives an event schedule a new secret, which only the owner may do either: the secret lets a sender in.

// The codes of a refusal, which the caller reacts to, with the HTTP status of each. A chat that is bound already is not changed here: the
// caller reads its binding in the answer and uses /api/bindings/save.
const statuses = {
  invalid_request: 400,
  unknown_project: 404,
  unknown_binding: 404,
  binding_exists: 409,
  binding_disabled: 409,
  unknown_schedule: 404,
};
type Refusal = keyof typeof statuses;
const refusals = Object.keys(statuses) as Refusal[];

// An error that refuses a request with code, as answer reads it, and the fields that the caller gets besides the error and the code.
const refused = (code: Refusal, message: string, fields: object = {}) =>
  Object.assign(Error(message), { code, fields });

type Deps = {
  schedules: Pick<Schedules, 'add' | 'get'>;
  events: Pick<ScheduleEvents, 'issue'>;
  chatName: Platforms['chatName'];
};

export class ApiSetup {
  declare store: Store;
  declare schedules: Deps['schedules'];
  declare events: Deps['events'];
  declare chatName: Deps['chatName'];
  declare queues: Map<string, Promise<unknown>>;

  // schedules is where schedules are added (see schedules.ts); events gives an event schedule its secret (see ScheduleEvents.issue);
  // chatName(app,chatId) resolves to the name of a group in Feishu.
  constructor(store: Store, { schedules, events, chatName }: Deps) {
    this.store = store;
    this.schedules = schedules;
    this.events = events;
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

  // The answer of POST /api/schedules/secret, like that of answerBinding.
  answerSecret(request: Record<string, unknown>) {
    return this.answer(async () => this.renewSecret(request));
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
  // access (owner, members or replies; default what the app sets for new groups, else owner), requireMention (default true) and
  // agentConfigId (default none) are the options of a binding (see normalizeBinding), whose checks apply. Nothing is posted into the chat,
  // and the name is read from Feishu as for the binding card.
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
      const check = (name: string) => this.validated(() => normalizeBinding(fields(name), chat, this.store.data));
      check(chatLabel('group'));
      const name = await groupLabel(this.store, this.chatName, a, chatId);
      this.refuseBound(a.id, chatId);
      // The app's settings for new groups or the configuration may have changed while the name was being read.
      check(name);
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

  // Adds an automation task on a binding that is on, active from now on, and resolves to {scheduleId}. Cron tasks require mode, cron,
  // timeZone and task (and topicId for mode into); message-triggered tasks (trigger: 'message') run in mode run on a group binding with
  // optional senderIds; event-triggered tasks (trigger: 'event') take a name, the mode for an event that no task holds a link of, the task
  // that modes run and into need, and optionally idField and cooldown, on any binding, and resolve also to their address and their secret,
  // which is given only here (see ScheduleEvents.issue). A name is optional for the others, as for the console (see Schedules.add). The
  // record says that the API made it (see createdBy in schedules/contracts.ts). Nothing is posted and no confirm card is made. Rejects with
  // the code invalid_request, unknown_binding or binding_disabled.
  createSchedule(request: Record<string, unknown>) {
    const { bindingId, name, trigger, cron, timeZone, senderIds, task, idField, cooldown } = request,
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
        idField,
        cooldown,
        createdBy: { api: true },
      }),
    );
    if (added.trigger !== 'event') return { scheduleId: added.id };
    return { scheduleId: added.id, ...this.events.issue(added.id) };
  }

  // Gives the event schedule request.id a new secret, which stops the one it had at once, and resolves to {url, secret}. Rejects with the
  // code invalid_request for an id that is missing or of a schedule of another trigger, and unknown_schedule for one that does not exist.
  renewSecret(request: Record<string, unknown>) {
    const { id } = request;
    if (typeof id !== 'string' || !id) throw invalid('id 应为自动化任务的 ID');
    try {
      this.schedules.get(id);
    } catch {
      throw refused('unknown_schedule', '自动化任务不存在');
    }
    return this.validated(() => this.events.issue(id));
  }
}
