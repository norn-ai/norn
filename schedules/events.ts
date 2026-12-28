import crypto from 'node:crypto';
import { enqueue, publicText } from '../store/core.ts';
import { topicConsumer } from '../topics/topics.ts';
import { named, short } from './names.ts';
import { changeText, eventContent, eventText } from './event-text.ts';
import { defaultCooldown, isEventSchedule, waitingEventIds, type Schedules } from './schedules.ts';
import type { ScheduleSecret, SecretStore } from './storage.ts';
import type { EventRecord, EventResult, EventTarget, ExternalEvent, Schedule } from './contracts.ts';
import type { Topics } from '../topics/topics.ts';

// The events of the schedules triggered by external events ("收到外部事件时"). Each such schedule has an address (see Schedules.address) and a
// secret of its own, and a sender posts an event to the address as JSON with the secret in its Authorization header. Bridge answers once
// the event is on disk, without waiting for its delivery: a sender may give up after a few seconds.
//
// An event goes to the tasks whose agents hold one of its links (see LinkHolders, which tasks/ implements and the entry layer passes on):
// each such holder gets it as an input, which the thread of a topic says nothing of. When no task holds one of its links, or none of those
// that it went to took it, the schedule's mode says what happens: run starts an independent run with the event after the task (see
// Schedules.queueEvents), into gives it to the topic of the schedule, which may be the resident agent's, and none only records it. Every
// event is taken once by its id. What comes for a target within the cooldown of the schedule after it got something is held and given as
// one input once the cooldown ends, so that a burst of events does not reach an agent one by one. Each target has a queue of its own, so
// that one that is slow to answer holds back nothing but its own inputs. The holders, the events held, the inputs not given yet, how many
// holders of an event have still to answer and the recent events are on the record of the schedule, so that a restart loses none of them,
// and an input keeps its id across a restart, which the session and the topic take only once.

// The longest body of an event, in bytes. The entry layer answers tooLarge without reading the body when its head says it is longer, and
// otherwise reads at most one byte more, which makes the answer the same.
export const eventBodyLimit = 1024 * 1024;
// How many event ids a schedule remembers to take each event once, and how many recent events it lists.
const seenEventLimit = 500;
const recentEventLimit = 50;
// At most this many events a schedule takes in a rolling hour, and at most this many may wait in it; beyond either a sender is answered 429.
const hourlyLimit = 200;
const waitingLimit = 100;
// A cooldown holds this many events whole; those after it are given by their id and links only.
const heldWhole = 20;
// The links of an event that tasks/ is asked for the holders of, the first ones; those that its record keeps and an input shows, and the
// length at which each is cut there.
const linksAsked = 50;
const linksKept = 10;
const linkLength = 2000;
// An event id longer than this many characters is replaced by its digest.
const idLength = 200;
const hourMs = 3600000;

// The holders of links, which tasks/ answers for (see the entry layer). holdersOf(links) gives the holders that an event with links gets, each
// once with every link of its own that matched, with its label: tasks/ decides how a link matches and which holders count now, and answers
// from memory. deliver(holder, urls, input) gives input to the agent of holder, urls being the links of holder that the events of input
// matched, and resolves to whether it took it: never once the holder stopped counting since holdersOf found it. input has two texts under
// one id: full with what the events say, and text without any of it, for an agent whose replies people read who may not know that. Who
// that is, and which of the two the agent gets when it gets the input, is for tasks/ to say; this only writes both. A holder is an id that
// only tasks/ knows the meaning of: a topic or a background session.
export type HolderMatch = { holder: string; refs: readonly { url: string; label?: string }[] };
export type LinkHolders = {
  holdersOf(links: readonly string[]): readonly HolderMatch[];
  deliver(holder: string, urls: readonly string[], input: { id: string; text: string; full: string }): Promise<boolean>;
};
// The answer to a request to the address of a schedule: the status and the JSON body of the response. What authorize makes of the head of
// such a request: the schedule that it may post an event to, or the answer that refuses it.
export type HookAnswer = { status: number; body: Record<string, unknown> };
export type HookHead = { schedule: Schedule } | { answer: HookAnswer };

const unauthorized: HookAnswer = { status: 401, body: { error: '未授权' } };
export const tooLarge: HookAnswer = { status: 413, body: { error: '请求体超过 1 MB' } };
const badRequest = (error: string): HookAnswer => ({ status: 400, body: { error } });

const digest = (data: string | Buffer) => crypto.createHash('sha256').update(data).digest('hex');
const brief = (e: Error | undefined) => publicText(e?.message).split('\n')[0].slice(0, 200);
const sameTarget = (a: EventTarget, b: EventTarget) =>
  'holder' in a ? 'holder' in b && a.holder === b.holder : 'topic' in b && a.topic === b.topic;
// The key of the delivery queue of target to of schedule s.
const queueKey = (s: Pick<Schedule, 'id'>, to: EventTarget) =>
  `${s.id} ${'holder' in to ? 'holder ' + to.holder : 'topic ' + to.topic}`;
// The id of the input numbered seq of schedule s, the same on every attempt to give it.
const inputIdOf = (s: Pick<Schedule, 'id'>, seq: number) => `event-${s.id}-${seq}`;
// Event e as the fallback gets it, without what it had for one holder.
const forFallback = ({ refs, others, ...e }: ExternalEvent): ExternalEvent => e;
// The links of the holder that events matched, each once, in the order they come: what tasks/ is told the input is about (see deliver).
const urlsOf = (events: ExternalEvent[]) => [...new Set(events.flatMap((e) => e.refs ?? []).map((ref) => ref.url))];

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
// they come, the first limit of them. A link inside a text is not one: a comment that mentions another merge request must not reach the
// task of that one. The walk keeps its own stack, so that a deeply nested body cannot overflow the call stack.
function linksOf(payload: unknown, limit: number) {
  const links = new Set<string>();
  const stack: unknown[] = [payload];
  while (stack.length && links.size < limit) {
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
  // In memory: the delivery queues, one for each target of a schedule (see queueKey), and the round that waits in each behind the one under
  // way; the ids of the inputs whose delivery failed and was logged; when each schedule took its events of the last hour; the failures to authenticate since the last line of the log about them, by
  // schedule ('' for an address of no event schedule); the schedules whose secret is being handed to their agent; and the work under way.
  #delivery = new Map<string, Promise<unknown>>();
  #queued = new Map<string, Promise<unknown>>();
  #failed = new Set<string>();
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
  // Gives again what failed before (see giveAll). Hands the secrets that are still to be handed, drops the plain secrets that were handed
  // and those of schedules that are gone. Resolves once the inputs are given. What it resolves to is not tracked as work under way: each
  // round of a delivery queue is already, and a target that never answers would add one more of these every check until a restart.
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
    this.#dropHandedSecrets();
    this.#dropSecretsOfGone();
    return Promise.all(given);
  }

  // Gives schedule id, which is triggered by events, a new secret, which stops the one it had at once, and returns it with the address.
  // The secret is returned only here: its record keeps its digest. The agent that submitted the schedule is not given a secret any more
  // when it still waited for one, since that would stop this one. Throws for a schedule that does not exist or is not triggered by events.
  issue(id: string) {
    const s = this.#schedules.get(id);
    if (!isEventSchedule(s)) throw Error('这个自动化任务不是收到外部事件时触发的，没有接收地址和密钥');
    if (s.secretFor) {
      delete s.secretFor;
      this.#schedules.store.save();
    }
    const { secret } = this.#newSecret(s, false);
    return { url: this.#schedules.address(s), secret };
  }

  // Gives schedule s a new secret, which stops the one it had at once, and returns it with its row, which keeps its digest, and the secret
  // in plain as well when unhanded is set, until it is handed to the agent that submitted s (see handSecret).
  #newSecret(s: Schedule, unhanded: boolean) {
    const secret = crypto.randomBytes(32).toString('hex');
    const rows = this.#secrets.data.scheduleSecrets;
    let row = rows.find((r) => r.scheduleId === s.id);
    if (!row) {
      row = { scheduleId: s.id, hash: '', issued: 0 };
      rows.push(row);
    }
    row.hash = digest(secret);
    row.issued++;
    if (unhanded) row.unhanded = secret;
    else delete row.unhanded;
    this.#secrets.save();
    this.#schedules.log(s, `自动化任务 ${short(s)} 换了新的密钥，之前的密钥已经失效`);
    return { secret, row };
  }

  // The head of a request to the address of schedule id, whose Authorization header is authorization and which came from the address from:
  // the schedule, when the header holds its secret; else the answer 401, alike for a schedule that does not exist, was deleted or is not
  // triggered by events, and for a secret that is missing or wrong, so that the answer tells nothing of which ids exist, and the failure
  // goes to the log (see refused). The entry layer reads the body of a request only once its head passed, so that a sender without the
  // secret cannot make it read one.
  authorize(id: string, authorization: string | undefined, from?: string): HookHead {
    const s = this.#authorized(id, authorization);
    if (s) return { schedule: s };
    this.#refused(id, from);
    return { answer: unauthorized };
  }

  // The body of a request whose head passed for schedule s (see authorize). Answers 401 when s was deleted while the body was read; 413 for
  // a body over eventBodyLimit; 400 for one that is not a JSON object or array; and then 202 without taking the event while the schedule is
  // paused, 202 for an event it took before, 429 over its limits, and 202 with the number of holders it went to, 0 for the fallback, once
  // it is on disk.
  receive(s: Schedule, body: Buffer): HookAnswer {
    if (!this.#live(s)) return unauthorized;
    if (body.length > eventBodyLimit) return tooLarge;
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
    return this.#take(s, eventId, payload, content);
  }

  // Takes the event eventId of schedule s, whose JSON is payload and whose content is content (see receive). Nothing in it or in receive
  // waits, so that the schedule cannot change between what they check and what this records.
  #take(s: Schedule, eventId: string, payload: unknown, content: ReturnType<typeof eventContent>): HookAnswer {
    // Nothing is recorded while paused: an event that came then is not given later, as a message that comes then is not.
    if (s.paused) return { status: 202, body: { accepted: false, paused: true } };
    const now = this.#now();
    const links = linksOf(payload, linksAsked);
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
    let matched: readonly HolderMatch[];
    try {
      matched = this.#holders.holdersOf(links);
    } catch (e) {
      // Without the holders the event would go to the fallback in place of the tasks that hold its links: the sender sends it again later.
      this.#schedules.log(s, `自动化任务 ${short(s)} 没能查到挂着链接的任务，${brief(e)}`, 'error');
      return { status: 503, body: { error: '暂时不能处理事件，请稍后再发' } };
    }
    const event: ExternalEvent = { id: eventId, at: now, links: kept, ...content };
    s.seenEventIds = [...(s.seenEventIds ?? []), eventId].slice(-seenEventLimit);
    if (matched.length) s.tallies = [...(s.tallies ?? []), { id: eventId, left: matched.length }];
    for (const { holder, refs } of matched) {
      const own = refs.map(({ url, label }) => ({ url, ...(label !== undefined && { label }) }));
      this.#route(s, { holder }, { ...event, refs: own, others: matched.length - 1 }, now);
    }
    if (!matched.length) this.#fallback(s, [event], now);
    const result: EventResult = matched.length ? 'matched' : s.mode === 'none' ? 'recorded' : 'fallback';
    this.#record(s, { at: now, id: eventId, links: kept, result, ...(matched.length && { matched: matched.length }) });
    lastHour.push(now);
    this.#schedules.store.save();
    this.#deliver(s);
    return { status: 202, body: { accepted: true, duplicate: false, matched: matched.length } };
  }

  // Event e of schedule s for target to, at now: held while a cooldown of to holds what comes, as a whole event up to heldWhole of them and
  // without its content after that, which keeps the links of the holder that it matched and how many other holders got it; else given at
  // once, with what an ended cooldown still held, and a cooldown starts.
  #route(s: Schedule, to: EventTarget, e: ExternalEvent, now: number) {
    const hold = s.holds?.find((h) => sameTarget(h.to, to));
    if (hold && hold.until > now) {
      const whole = hold.held.filter((x) => x.content !== undefined).length;
      const { content, cut, ...withoutContent } = e;
      hold.held.push(whole < heldWhole ? e : withoutContent);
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

  // Gives the inputs that wait in schedule s, in a queue for each of its targets. Resolves once they are given.
  #deliver(s: Schedule) {
    const targets: EventTarget[] = [];
    for (const { to } of s.outbox ?? []) if (!targets.some((x) => sameTarget(x, to))) targets.push(to);
    return Promise.all(targets.map((to) => this.#deliverTo(s, to)));
  }

  // Gives the inputs for target to of schedule s in its queue, in their order. A round gives all that wait for to, also what comes while it
  // runs, so that at most one more waits behind it: a target that does not answer for long holds no more than that in memory.
  #deliverTo(s: Schedule, to: EventTarget) {
    const key = queueKey(s, to);
    const queued = this.#queued.get(key);
    if (queued) return queued;
    const round = enqueue(this.#delivery, key, () => {
      this.#queued.delete(key);
      return this.#giveAll(s, to);
    });
    this.#queued.set(key, round);
    return this.#track(round);
  }

  // Gives the inputs that wait in schedule s for target to, each as the text of its events: to a holder through tasks/, with the links of the
  // holder that they matched and with the text without their content besides (see LinkHolders), and to the topic of the fallback through
  // Topics.handOff. Nothing gives up on a target that is slow to answer: one that answers after Bridge gave up may have taken the input,
  // which it would then get twice. An input leaves once it was taken or refused. One that a restart cuts short, or whose delivery failed,
  // which leaves unknown whether the target got it, stays and goes again with its id, which the session and the topic take only once: after a
  // restart, or at the next check (see tick), before what came for the same target after it. A failure is logged once for each input.
  async #giveAll(s: Schedule, to: EventTarget) {
    for (;;) {
      const input = !this.#stopped && this.#live(s) ? s.outbox?.find((x) => sameTarget(x.to, to)) : undefined;
      if (!input) return;
      const id = inputIdOf(s, input.seq);
      let taken: boolean;
      try {
        taken =
          'holder' in to
            ? await this.#holders.deliver(to.holder, urlsOf(input.events), {
                id,
                text: changeText(s, input.events),
                full: eventText(s, input.events, { holder: true }),
              })
            : await this.#topics.handOff(
                { external: topicConsumer(to.topic) },
                { id, text: eventText(s, input.events, { holder: false }) },
              );
      } catch (e) {
        if (!this.#failed.has(id))
          this.#schedules.log(s, `自动化任务 ${short(s)} 的外部事件没有交出去，下一次检查时再交：${brief(e)}`, 'error');
        this.#failed.add(id);
        return;
      }
      this.#failed.delete(id);
      if (this.#stopped || !this.#live(s)) return;
      s.outbox = s.outbox?.filter((x) => x !== input);
      if (!s.outbox?.length) delete s.outbox;
      if ('holder' in to) this.#holderAnswered(s, to, input.events, taken);
      else this.#fallbackAnswered(s, input.events, taken);
      this.#schedules.store.save();
    }
  }

  // Holder to of schedule s took the input of events or did not. One that does not take it is gone, as when the task of its topic ended
  // during the cooldown, and so is what its cooldown still holds for it. An event goes to the fallback, recorded as rerouted, once every
  // holder that it went to answered and none took it: one that another holder took, or that another has still to answer, goes nowhere else.
  #holderAnswered(s: Schedule, to: EventTarget, events: ExternalEvent[], taken: boolean) {
    const answered = [...events];
    if (!taken) {
      answered.push(...(s.holds?.find((h) => sameTarget(h.to, to))?.held ?? []));
      this.#dropHold(s, to);
    }
    const unwanted: ExternalEvent[] = [];
    for (const e of answered) {
      const tally = s.tallies?.find((t) => t.id === e.id);
      if (tally) {
        tally.left--;
        if (taken) tally.taken = true;
        if (tally.left > 0) continue;
        s.tallies = s.tallies?.filter((t) => t !== tally);
        if (!s.tallies?.length) delete s.tallies;
      }
      if (!taken && !tally?.taken) unwanted.push(e);
    }
    if (!unwanted.length) return;
    this.#mark(s, unwanted, 'rerouted');
    this.#fallback(s, unwanted, this.#now());
    // The input for the topic of the fallback goes in a queue of its own.
    this.#deliver(s);
  }

  // The topic of the fallback of schedule s took the input of events or did not. What it did not take is lost, which is recorded and
  // logged, and the owners are told the first time with a card (see Schedules.notifyUndelivered); not again until the topic took
  // an input since, so that a topic that ended does not send them a card for every event.
  #fallbackAnswered(s: Schedule, events: ExternalEvent[], taken: boolean) {
    if (taken) {
      delete s.fallbackRefused;
      return;
    }
    this.#mark(s, events, 'undelivered');
    this.#schedules.log(s, `自动化任务 ${short(s)} 的外部事件没能交给兜底的话题`, 'error');
    if (s.fallbackRefused) return;
    s.fallbackRefused = true;
    const reason = '兜底的话题没有收下，这些事件已丢弃；话题再收下一次事件之前，不再重复通知';
    this.#track(this.#schedules.notifyUndelivered(s, this.#now(), reason));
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

  // Hands the address and the secret of each event schedule that the agent of a topic submitted to that agent (see Schedule.secretFor), once
  // the owner confirmed it.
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

  // Hands the address and the secret of schedule s to the agent of topic topicId. Until the hand-off returns, the row of the secret keeps it
  // in plain (see ScheduleSecret.unhanded): a control plane that went down before then hands the same secret again, as the same input,
  // which the topic takes once. Once it returned, also while the control plane stops, the row keeps only the digest and the schedule no
  // longer waits for its secret, so that the agent is never handed a second secret that stopped the first. The schedule is written first:
  // the records of the schedules and of the secrets are two collections, and a control plane that went down between the two writes left a
  // plain secret that the next check drops (see dropHandedSecrets), where the other order would leave a schedule that waits for a secret
  // whose plain form is gone, which would then be handed a new one.
  async #handSecret(s: Schedule, topicId: string) {
    const kept = this.#secrets.data.scheduleSecrets.find((r) => r.scheduleId === s.id && r.unhanded);
    const row: ScheduleSecret = kept ?? this.#newSecret(s, true).row;
    const issued = row.issued;
    const taken = await this.#topics.handOff(
      { external: topicConsumer(topicId) },
      { id: `schedule-secret-${s.id}-${issued}`, text: secretText(s, this.#schedules.address(s), row.unhanded!) },
    );
    delete s.secretFor;
    this.#schedules.store.save();
    // A secret that the owner reset meanwhile (see issue) is no longer on the row, and the one handed works no more.
    if (row.issued !== issued) return;
    delete row.unhanded;
    this.#secrets.save();
    if (taken) this.#schedules.log(s, `自动化任务 ${short(s)} 的接收地址和密钥已经交给提交它的话题`);
    else
      this.#schedules.log(
        s,
        `自动化任务 ${short(s)} 的接收地址和密钥没能交给提交它的话题，所有者要用 norn schedule secret 重置密钥`,
        'error',
      );
  }

  // Drops the plain secret of each schedule that no longer waits for its secret to be handed: what a control plane left that went down
  // between the two writes after a hand-off (see handSecret), which would otherwise stay in plain for good.
  #dropHandedSecrets() {
    const waiting = new Set(
      this.#eventSchedules()
        .filter((s) => s.secretFor)
        .map((s) => s.id),
    );
    const handed = this.#secrets.data.scheduleSecrets.filter((r) => r.unhanded && !waiting.has(r.scheduleId));
    if (!handed.length) return;
    for (const row of handed) delete row.unhanded;
    this.#secrets.save();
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
