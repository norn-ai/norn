import crypto from 'node:crypto';
import { enqueue, publicText } from '../store/core.ts';
import { topicConsumer } from '../topics/topics.ts';
import { named, short } from './names.ts';
import { eventContent, eventText } from './event-text.ts';
import { defaultCooldown, isEventSchedule, waitingEventIds, type Schedules } from './schedules.ts';
import type { SecretStore } from './storage.ts';
import type { EventRecord, EventResult, EventTarget, ExternalEvent, Schedule } from './contracts.ts';
import type { Topics } from '../topics/topics.ts';

// The events of the schedules triggered by external events ("收到外部事件时"). Each such schedule has an address (see Schedules.address) and a
// secret of its own, and a sender posts an event to the address as JSON with the secret in its Authorization header. Bridge answers once
// the event is on disk, without waiting for its delivery: a sender may give up after a few seconds.
//
// An event goes to the tasks whose agents hold one of its links (see LinkHolders, which tasks/ implements and the entry layer passes on):
// each such holder gets it as an input, which the thread of a topic says nothing of. When no task holds one of its links, the schedule's
// mode says what happens: run starts an independent run with the event after the task (see Schedules.queueEvents), into gives it to the
// topic of the schedule, which may be the resident agent's, and none only records it. Every event is taken once by its id. What comes for
// a target within the cooldown of the schedule after it got something is held and given as one input once the cooldown ends, so that a
// burst of events does not reach an agent one by one. The holders, the events held, the inputs not given yet and the recent events are on
// the record of the schedule, so that a restart loses none of them, and an input keeps its id across a restart, which the session and the
// topic take only once.

// The longest body of an event, in bytes. The entry layer reads at most one byte more, which makes the answer 413.
export const eventBodyLimit = 1024 * 1024;
// How many event ids a schedule remembers to take each event once, and how many recent events it lists.
const seenEventLimit = 500;
const recentEventLimit = 50;
// At most this many events a schedule takes in a rolling hour, and at most this many may wait in it; beyond either a sender is answered 429.
const hourlyLimit = 200;
const waitingLimit = 100;
// A cooldown holds this many events whole; those after it are given by their id and links only.
const heldWhole = 20;
// The links of an event that its record keeps and an input shows, and the length at which each is cut there.
const linksKept = 10;
const linkLength = 2000;
// An event id longer than this many characters is replaced by its digest.
const idLength = 200;
const hourMs = 3600000;

// The holders of links, which tasks/ answers for (see the entry layer): holders(urls) resolves to the holders that should get an event with
// links urls, each once, with its link that matched; give(holder, input) gives input to the agent of holder, and resolves to whether it took
// it. A holder is an id that only tasks/ knows the meaning of: a topic or a background session.
export type LinkHolder = { holder: string; link: { url: string; label?: string } };
export type LinkHolders = {
  holders(urls: string[]): Promise<LinkHolder[]>;
  give(holder: string, input: { id: string; text: string }): Promise<boolean>;
};
// A request to the address of a schedule as the entry layer passes it on: the id in its path, its Authorization header, its body as it came,
// and the address that it came from, for the log. The answer is the status and the JSON body of the response.
export type HookRequest = { id: string; authorization?: string; body: Buffer; from?: string };
export type HookAnswer = { status: number; body: Record<string, unknown> };

const unauthorized: HookAnswer = { status: 401, body: { error: '未授权' } };
const badRequest = (error: string): HookAnswer => ({ status: 400, body: { error } });

const digest = (data: string | Buffer) => crypto.createHash('sha256').update(data).digest('hex');
const brief = (e: Error | undefined) => publicText(e?.message).split('\n')[0].slice(0, 200);
const sameTarget = (a: EventTarget, b: EventTarget) =>
  'holder' in a ? 'holder' in b && a.holder === b.holder : 'topic' in b && a.topic === b.topic;
// The id of the input numbered seq of schedule s, the same on every attempt to give it.
const inputIdOf = (s: Pick<Schedule, 'id'>, seq: number) => `event-${s.id}-${seq}`;
// Event e as the fallback gets it, without what it had for one holder.
const forFallback = ({ link, others, ...e }: ExternalEvent): ExternalEvent => e;

// The secret in an Authorization header of the Bearer scheme; none for another header or none.
function bearer(header: string | undefined) {
  const match = header?.match(/^Bearer +(\S+) *$/i);
  return match?.[1];
}

// The value at the dotted path of payload as an event id: a string, a number or a boolean that is found there, else nothing. An id too
// long to keep is replaced by its digest.
function idAt(payload: unknown, path: string) {
  let value: unknown = payload;
  for (const segment of path.split('.')) {
    if (value === null || typeof value !== 'object' || !Object.hasOwn(value, segment)) return undefined;
    value = (value as Record<string, unknown>)[segment];
  }
  if (typeof value === 'number' && !Number.isFinite(value)) return undefined;
  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') return undefined;
  const id = String(value);
  if (!id) return undefined;
  return id.length > idLength ? 'sha256:' + digest(id) : id;
}

// The links of payload that take part in matching: every string value, at any depth, that is a whole http(s) link, once each in the order
// they come. A link inside a text is not one: a comment that mentions another merge request must not reach the task of that one. The walk
// keeps its own stack, so that a deeply nested body cannot overflow the call stack.
function linksOf(payload: unknown) {
  const links = new Set<string>();
  const stack: unknown[] = [payload];
  while (stack.length) {
    const value = stack.pop();
    if (typeof value === 'string') {
      if (/^https?:\/\/\S+$/i.test(value) && URL.canParse(value)) links.add(value);
    } else if (value !== null && typeof value === 'object') {
      const children = Array.isArray(value) ? value : Object.values(value);
      for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
    }
  }
  return [...links];
}

type Deps = {
  schedules: Schedules;
  holders: LinkHolders;
  topics: Pick<Topics, 'handOff'>;
  now?: () => number;
  every?: number;
};

export class ScheduleEvents {
  #secrets: SecretStore;
  #schedules: Schedules;
  #holders: LinkHolders;
  #topics: Deps['topics'];
  #now: () => number;
  #every: number;
  #timer: NodeJS.Timeout | null = null;
  #stopped = false;
  // In memory: the queue in which each schedule takes its events one after the other, and the one in which it gives its inputs; when each
  // schedule took its events of the last hour; the failures to authenticate since the last line of the log about them, by schedule (''
  // for an address of no event schedule); the schedules whose secret is being handed to their agent; and the work under way.
  #intake = new Map<string, Promise<unknown>>();
  #delivery = new Map<string, Promise<unknown>>();
  #taken = new Map<string, number[]>();
  #refusals = new Map<string, { count: number; from: Set<string>; loggedAt: number }>();
  #handing = new Set<string>();
  #pending = new Set<Promise<unknown>>();

  // secrets is the collection of the secrets (see scheduleSecretsState); schedules keeps the records; holders answers for the links that
  // tasks hold; topics.handOff gives an input to a topic; now is the clock; every is the milliseconds between two checks of the cooldowns.
  constructor(secrets: SecretStore, { schedules, holders, topics, now = Date.now, every = 10000 }: Deps) {
    this.#secrets = secrets;
    this.#schedules = schedules;
    this.#holders = holders;
    this.#topics = topics;
    this.#now = now;
    this.#every = every;
  }

  // Goes on from the records: gives the inputs that were decided before a restart and hands the secrets that are still to be handed. Then
  // checks the cooldowns every interval.
  start() {
    for (const s of this.#eventSchedules()) if (s.outbox?.length) this.#deliver(s);
    this.#handSecrets();
    this.#timer ??= setInterval(() => this.tick(), this.#every);
  }

  stop() {
    this.#stopped = true;
    clearInterval(this.#timer ?? undefined);
    this.#timer = null;
  }

  // Resolves once the work under way is done. For tests.
  async settled() {
    while (this.#pending.size) await Promise.allSettled([...this.#pending]);
  }

  // Ends the cooldowns that are over: what one held goes as one input, which starts the next cooldown, and one that held nothing ends.
  // Hands the secrets that are still to be handed, and drops those of schedules that are gone. Resolves once the inputs are given.
  tick() {
    const now = this.#now();
    const given: Promise<unknown>[] = [];
    for (const s of this.#eventSchedules()) {
      const over = (s.holds ?? []).filter((hold) => hold.until <= now);
      for (const hold of over) {
        this.#dropHold(s, hold.to);
        if (hold.held.length) this.#queueInput(s, hold.to, hold.held, now);
      }
      if (over.length) this.#schedules.store.save();
      if (s.outbox?.length) given.push(this.#deliver(s));
    }
    this.#handSecrets();
    this.#dropSecretsOfGone();
    return this.#track(Promise.all(given));
  }

  // Gives schedule id, which is triggered by events, a new secret, which stops the one it had at once, and returns it with the address.
  // The secret is returned only here: its record keeps its digest. Throws for a schedule that does not exist or is not triggered by events.
  issue(id: string) {
    const s = this.#schedules.get(id);
    if (!isEventSchedule(s)) throw Error('这个自动化任务不是收到外部事件时触发的，没有接收地址和密钥');
    const secret = crypto.randomBytes(32).toString('hex');
    const rows = this.#secrets.data.scheduleSecrets;
    const row = rows.find((r) => r.scheduleId === s.id);
    if (row) Object.assign(row, { hash: digest(secret), issued: row.issued + 1 });
    else rows.push({ scheduleId: s.id, hash: digest(secret), issued: 1 });
    this.#secrets.save();
    this.#schedules.log(s, `自动化任务 ${short(s)} 换了新的密钥，之前的密钥已经失效`);
    return { url: this.#schedules.address(s), secret };
  }

  // A request to the address of schedule request.id (see HookRequest). Answers 401 alike for a schedule that does not exist, was deleted or
  // is not triggered by events, and for a secret that is missing or wrong, so that the answer tells nothing of which ids exist; 413 for a
  // body over eventBodyLimit; 400 for one that is not a JSON object or array; and then, in the schedule's queue, 202 without taking the
  // event while the schedule is paused, 202 for an event it took before, 429 over its limits, and 202 with the number of holders it went
  // to, 0 for the fallback, once it is on disk.
  async receive({ id, authorization, body, from }: HookRequest): Promise<HookAnswer> {
    const s = this.#authorized(id, authorization);
    if (!s) {
      this.#refused(id, from);
      return unauthorized;
    }
    if (body.length > eventBodyLimit) return { status: 413, body: { error: '请求体超过 1 MB' } };
    let payload: unknown;
    try {
      payload = JSON.parse(body.toString('utf8'));
    } catch {
      return badRequest('请求体应为 JSON 对象或数组');
    }
    if (payload === null || typeof payload !== 'object') return badRequest('请求体应为 JSON 对象或数组');
    let content: ReturnType<typeof eventContent>;
    try {
      content = eventContent(payload);
    } catch {
      return badRequest('JSON 嵌套太深');
    }
    const eventId = (s.idField && idAt(payload, s.idField)) || digest(body);
    return this.#track(enqueue(this.#intake, s.id, () => this.#take(s, eventId, payload, content)));
  }

  // In the intake queue of schedule s: takes the event eventId, whose JSON is payload and whose content is content (see receive).
  async #take(s: Schedule, eventId: string, payload: unknown, content: ReturnType<typeof eventContent>) {
    if (!this.#live(s)) return unauthorized;
    // Nothing is recorded while paused: an event that came then is not given later, as a message that comes then is not.
    if (s.paused) return { status: 202, body: { accepted: false, paused: true } };
    const now = this.#now();
    const links = linksOf(payload);
    const kept = links.slice(0, linksKept).map((link) => link.slice(0, linkLength));
    if (s.seenEventIds?.includes(eventId)) {
      this.#record(s, { at: now, id: eventId, links: kept, result: 'duplicate' });
      this.#schedules.store.save();
      return { status: 202, body: { accepted: true, duplicate: true } };
    }
    const lastHour = (this.#taken.get(s.id) ?? []).filter((at) => now - at < hourMs);
    this.#taken.set(s.id, lastHour);
    if (lastHour.length >= hourlyLimit || waitingEventIds(s).size >= waitingLimit)
      return { status: 429, body: { error: '事件太多，请稍后再发' } };
    let found: LinkHolder[];
    try {
      found = await this.#holders.holders(links);
    } catch (e) {
      // Without the holders the event would go to the fallback in place of the tasks that hold its links: the sender sends it again later.
      this.#schedules.log(s, `自动化任务 ${short(s)} 没能查到挂着链接的任务，${brief(e)}`, 'error');
      return { status: 503, body: { error: '暂时不能处理事件，请稍后再发' } };
    }
    if (!this.#live(s)) return unauthorized;
    const matched = this.#oncePerHolder(found);
    const event: ExternalEvent = { id: eventId, at: now, links: kept, ...content };
    s.seenEventIds = [...(s.seenEventIds ?? []), eventId].slice(-seenEventLimit);
    for (const { holder, link } of matched)
      this.#route(s, { holder }, { ...event, link, others: matched.length - 1 }, now);
    if (!matched.length) this.#fallback(s, [event], now);
    const result: EventResult = matched.length ? 'matched' : s.mode === 'none' ? 'recorded' : 'fallback';
    this.#record(s, { at: now, id: eventId, links: kept, result, ...(matched.length && { matched: matched.length }) });
    lastHour.push(now);
    this.#schedules.store.save();
    this.#deliver(s);
    return { status: 202, body: { accepted: true, duplicate: false, matched: matched.length } };
  }

  // The holders as tasks/ named them, each holder once, with the first of its links.
  #oncePerHolder(found: LinkHolder[]) {
    const seen = new Set<string>();
    return found.filter(({ holder }) => !seen.has(holder) && seen.add(holder));
  }

  // Event e of schedule s for target to, at now: held while a cooldown of to holds what comes, as a whole event up to heldWhole of them and
  // by its id and links after that; else given at once, with what an ended cooldown still held, and a cooldown starts.
  #route(s: Schedule, to: EventTarget, e: ExternalEvent, now: number) {
    const hold = s.holds?.find((h) => sameTarget(h.to, to));
    if (hold && hold.until > now) {
      const whole = hold.held.filter((x) => x.content !== undefined).length;
      hold.held.push(whole < heldWhole ? e : { id: e.id, at: e.at, links: e.links });
      return;
    }
    this.#dropHold(s, to);
    this.#queueInput(s, to, [...(hold?.held ?? []), e], now);
  }

  // Decides the input of events for target to of schedule s, numbered by the schedule, to be given in its order (see deliver), and starts
  // the cooldown of to at now, when the schedule has one.
  #queueInput(s: Schedule, to: EventTarget, events: ExternalEvent[], now: number) {
    const cooldown = (s.cooldown ?? defaultCooldown) * 60000;
    if (cooldown > 0) s.holds = [...(s.holds ?? []), { to, until: now + cooldown, held: [] }];
    s.eventSeq = (s.eventSeq ?? 0) + 1;
    s.outbox = [...(s.outbox ?? []), { seq: s.eventSeq, to, events }];
  }

  #dropHold(s: Schedule, to: EventTarget) {
    s.holds = s.holds?.filter((h) => !sameTarget(h.to, to));
    if (!s.holds?.length) delete s.holds;
  }

  // The fallback of schedule s for events that no holder took: a run of mode run, the topic of mode into, and nothing for mode none.
  #fallback(s: Schedule, events: ExternalEvent[], now: number) {
    const plain = events.map(forFallback);
    if (s.mode === 'run') this.#schedules.queueEvents(s, plain);
    else if (s.mode === 'into' && s.topicId) for (const e of plain) this.#route(s, { topic: s.topicId }, e, now);
  }

  // Gives the inputs of schedule s in its delivery queue, in their order. Resolves once they are given.
  #deliver(s: Schedule) {
    return this.#track(enqueue(this.#delivery, s.id, () => this.#giveAll(s)));
  }

  // Gives the inputs that wait in schedule s, each as the text of its events, to a holder through tasks/ and to the topic of the fallback
  // through Topics.handOff. An input leaves once it was given or refused; one that a restart cuts short stays and goes again with its id.
  async #giveAll(s: Schedule) {
    while (!this.#stopped && this.#live(s) && s.outbox?.length) {
      const input = s.outbox[0];
      const message = {
        id: inputIdOf(s, input.seq),
        text: eventText(s, input.events, { holder: 'holder' in input.to }),
      };
      let taken = false;
      try {
        taken =
          'holder' in input.to
            ? await this.#holders.give(input.to.holder, message)
            : await this.#topics.handOff({ external: topicConsumer(input.to.topic) }, message);
      } catch (e) {
        this.#schedules.log(s, `自动化任务 ${short(s)} 的外部事件没有交出去，${brief(e)}`, 'error');
      }
      if (this.#stopped) return;
      s.outbox = s.outbox?.filter((x) => x !== input);
      if (!s.outbox?.length) delete s.outbox;
      if (!taken) this.#notTaken(s, input.to, input.events);
      this.#schedules.store.save();
    }
  }

  // The input of events for target to of schedule s was not taken. A holder that takes nothing any more is gone, as when the task of its
  // topic ended during the cooldown: its events and those its cooldown still holds go to the fallback, and are recorded as rerouted. For the
  // topic of the fallback itself they are lost, which is recorded and logged.
  #notTaken(s: Schedule, to: EventTarget, events: ExternalEvent[]) {
    if ('topic' in to) {
      this.#mark(s, events, 'undelivered');
      this.#schedules.log(s, `自动化任务 ${short(s)} 的外部事件没能交给兜底的话题`, 'error');
      return;
    }
    const held = s.holds?.find((h) => sameTarget(h.to, to))?.held ?? [];
    this.#dropHold(s, to);
    const all = [...events, ...held];
    this.#mark(s, all, 'rerouted');
    this.#fallback(s, all, this.#now());
  }

  // Records what became of events among the recent events of schedule s.
  #mark(s: Schedule, events: ExternalEvent[], result: EventResult) {
    const ids = new Set(events.map((e) => e.id));
    for (const record of s.recentEvents ?? [])
      if (ids.has(record.id) && record.result !== 'duplicate') record.result = result;
  }

  #record(s: Schedule, record: EventRecord) {
    s.recentEvents = [...(s.recentEvents ?? []), record].slice(-recentEventLimit);
  }

  // The event schedule that request id names, when secret header authorization holds its secret, compared in constant time; nothing else.
  #authorized(id: string, authorization: string | undefined) {
    const s = this.#eventSchedules().find((x) => x.id === id);
    const row = s && this.#secrets.data.scheduleSecrets.find((r) => r.scheduleId === s.id);
    const given = Buffer.from(digest(bearer(authorization) ?? ''), 'hex');
    // A digest is compared also when there is nothing to compare it with, so that the time of the answer does not tell that either.
    const kept = Buffer.from(row?.hash ?? digest(crypto.randomBytes(32)), 'hex');
    const equal = crypto.timingSafeEqual(given, kept);
    return row && bearer(authorization) && equal ? s : undefined;
  }

  // A request to the address of id that failed to authenticate, from the address from: logged at most once an hour for each schedule, with
  // how many failed and where they came from, never with a header. All the addresses that name no event schedule share one count.
  #refused(id: string, from: string | undefined) {
    const s = this.#eventSchedules().find((x) => x.id === id);
    const key = s?.id ?? '';
    const now = this.#now();
    const count = this.#refusals.get(key) ?? { count: 0, from: new Set<string>(), loggedAt: -Infinity };
    count.count++;
    if (from && count.from.size < 5) count.from.add(from);
    this.#refusals.set(key, count);
    if (now - count.loggedAt < hourMs) return;
    const where = count.from.size ? `，来源 ${[...count.from].join('、')}` : '';
    const what = s ? `自动化任务 ${short(s)} 的接收地址` : '不存在的自动化任务的接收地址';
    this.#schedules.store.log('定时任务', `${what}有 ${count.count} 次请求鉴权失败${where}`, 'error');
    this.#refusals.set(key, { count: 0, from: new Set(), loggedAt: now });
  }

  // Hands the address and a new secret of each event schedule that the agent of a topic submitted to that agent (see Schedule.secretFor),
  // once the owner confirmed it. A new secret each time, since a secret is kept only as its digest: a restart between the new secret and the
  // hand-off makes another, and the one before never left Bridge.
  #handSecrets() {
    for (const s of this.#eventSchedules()) {
      if (!s.secretFor || this.#handing.has(s.id)) continue;
      this.#handing.add(s.id);
      const handed = this.#handSecret(s, s.secretFor).catch((e) =>
        this.#schedules.log(s, `自动化任务 ${short(s)} 的接收地址和密钥没能交出去，${brief(e)}`, 'error'),
      );
      this.#track(handed.finally(() => this.#handing.delete(s.id)));
    }
  }

  async #handSecret(s: Schedule, topicId: string) {
    const { url, secret } = this.issue(s.id);
    const issued = this.#secrets.data.scheduleSecrets.find((r) => r.scheduleId === s.id)!.issued;
    const taken = await this.#topics.handOff(
      { external: topicConsumer(topicId) },
      { id: `schedule-secret-${s.id}-${issued}`, text: secretText(s, url, secret) },
    );
    if (this.#stopped || !this.#live(s)) return;
    delete s.secretFor;
    this.#schedules.store.save();
    if (taken) this.#schedules.log(s, `自动化任务 ${short(s)} 的接收地址和密钥已经交给提交它的话题`);
    else
      this.#schedules.log(
        s,
        `自动化任务 ${short(s)} 的接收地址和密钥没能交给提交它的话题，所有者要用 norn schedule secret 重置密钥`,
        'error',
      );
  }

  // Drops the secrets of the schedules that are gone, which nothing may post with any more.
  #dropSecretsOfGone() {
    const live = new Set(this.#eventSchedules().map((s) => s.id));
    const rows = this.#secrets.data.scheduleSecrets;
    if (rows.every((r) => live.has(r.scheduleId))) return;
    this.#secrets.data.scheduleSecrets = rows.filter((r) => live.has(r.scheduleId));
    this.#secrets.save();
  }

  #eventSchedules() {
    return this.#schedules.store.data.schedules.filter((s) => isEventSchedule(s) && !s.going);
  }

  #live(s: Schedule) {
    return this.#schedules.store.data.schedules.includes(s) && !s.going;
  }

  #track<T>(work: Promise<T>) {
    this.#pending.add(work);
    work.finally(() => this.#pending.delete(work)).catch(() => {});
    return work;
  }
}

// What the agent that submitted event schedule s reads once the owner confirmed it: its address url and its secret, given only here, and
// how a sender posts. A url without the origin of the control plane says so. How the agent keeps the secret is the norn skill's to say.
function secretText(s: Schedule, url: string, secret: string) {
  return [
    `[Bridge] 自动化任务${named(s)}已生效。接收地址 ${url}，密钥 ${secret}，这是唯一一次给出密钥。`,
    '发送方用 HTTP POST 交一个 JSON 对象或数组，请求头 Authorization: Bearer <密钥>。',
    ...(url.startsWith('/')
      ? ['控制面没有设置 BRIDGE_URL，这里只有地址的路径：发送方用控制面的地址加上这个路径。']
      : []),
  ].join('\n');
}
