// Random sequences of what can happen to one draft, checked after every step against what its owner saw. The other tests pin down single
// cases (see official-send-test.ts); this one looks for the cases between them: an old card that is clicked, a text that is changed back, a
// login that changes, a request without an answer, a restart, another owner channel, in any order and also two at once.
//
// The sequences come from fixed seeds, so a run repeats. SEND_MODEL_SEEDS=1-5000 runs other seeds than the usual ones. A failure names its
// seed and the shortest sequence that still fails.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { coded } from '../testing/fixtures.ts';
import {
  agentPrefix,
  appA,
  attachBeforeLogin,
  fixture,
  files,
  inThread,
  login,
  me,
  someBot,
  sun,
  zhao,
  type ChannelFault,
  type Fixture,
} from '../testing/official-send.ts';
import { FakeMessageApi, type Fault, type Person } from '../testing/fake-message-api.ts';
import type { ButtonValue } from '../feishu/request-cards.ts';
import type { Receipt } from '../feishu/outbound-cards.ts';
import { ownSettings, type OwnKey } from '../settings/own-settings.ts';

// Every sequence has a state directory of its own, less than a megabyte that goes with it. Its files are synced many times, which takes most
// of the time on a disk.
if (!process.env.TMPDIR && fs.existsSync('/dev/shm')) process.env.TMPDIR = '/dev/shm';

const wang: Person = { name: '王芳', id: 'wang' };
const people = [me, wang, zhao, sun];

// ---- the drafts and what can happen to them

const plainTexts = ['@孙七 请看', '改过的正文', '@孙七请看一下', '@赵六 @孙七 再看一下'];
// The same for a draft that opens docs. One of them links none.
const doc = 'https://example.com/docx/a';
const docTexts = plainTexts.map((text, i) => (i === 2 ? text : `${text} ${doc}`));
const texts = [...new Set([...plainTexts, ...docTexts])];
type Drafted = {
  op: 'send' | 'reply';
  thread?: true;
  // Whether the message that it answers is one of a bot instead of 赵六.
  toBot?: true;
  // Whether the topic got that message before the owner logged in, without what tells which one it is on the open platform.
  old?: true;
  mentions: { id: string; name: string }[];
  files: number;
  // Whether its chat gets to view the docs that it links.
  docs?: true;
};
const mentionSun = { id: 'u-sun', name: '孙七' };
const drafts: Drafted[] = [
  { op: 'send', mentions: [mentionSun], files: 2 },
  { op: 'reply', mentions: [mentionSun], files: 1 },
  { op: 'reply', thread: true, mentions: [mentionSun], files: 0 },
  // The id is that of 赵六.
  { op: 'send', mentions: [{ id: 'u-zhao', name: '孙七' }], files: 0 },
  { op: 'reply', thread: true, toBot: true, old: true, mentions: [mentionSun], files: 0 },
  { op: 'send', mentions: [mentionSun], files: 1, docs: true },
  { op: 'reply', thread: true, mentions: [mentionSun], files: 0, docs: true },
];
const logins = {
  me: login(appA),
  renewed: login(appA, { expired: true }),
  invalid: login(appA, { invalid: true }),
  wang: login(appA, { as: wang }),
  none: undefined,
};
type LoginName = keyof typeof logins;
// The channel that the draft is made with, and one for which its ids are of others.
const channels = ['fake-chat', 'other-chat'] as const;

// How the requests of one send end: well, or the one that at names does not. That is a message by its number, what is asked for before the
// first one, or the docs after the last one.
const sendEnds = ['refused', 'refused', 'unanswered', 'unanswered', 'lost', 'stuck', 'stuckAfter'] as const;
type Early = { at: 'list' | 'members' | 'renew' | 'upload'; end: 'refused' | 'stuck' };
type Late = { at: 'docs'; end: 'refused' | 'stuck' };
type Outcome = 'well' | { at: number; end: (typeof sendEnds)[number] } | Early | Late;
// A renewal that is stuck is not among them, since its timer would keep the process waiting.
const early: Early[] = [
  { at: 'renew', end: 'refused' },
  ...(['list', 'members', 'upload'] as const).flatMap((at) =>
    (['refused', 'stuck'] as const).map((end) => ({ at, end })),
  ),
];
// A click of 发送: pick counts back from the newest of all that was ever shown, or from the oldest when it is negative, and text is what the
// owner writes into a form or on the page.
type Click = { on: 'card' | 'page'; pick: number; text?: number; unversioned?: true };
// also is another click in the same moment, login a login that changes at that request to Feishu during the send, switched a setting that does,
// and hangs says that a request without an end is still under way as the next thing happens; without it Bridge restarts then.
type Switched = { key: OwnKey; to: 'on' | 'off' };
type Send = Click & {
  do: 'send';
  outcome: Outcome;
  also?: Click;
  login?: { at: number; as: LoginName };
  switched?: { at: number } & Switched;
  cardsFail?: true;
  hangs?: true;
};
type Op =
  | Send
  | { do: 'edit'; pick: number; unversioned?: true }
  | { do: 'drop' }
  | { do: 'login'; as: LoginName }
  | ({ do: 'switch' } & Switched)
  // away says that the client of the machine with the channel is not back when Bridge is.
  | { do: 'restart'; away?: true }
  // A client comes with that channel. closed says that it only opens the docs of the messages that it sent itself.
  | { do: 'channel'; as: (typeof channels)[number]; closed?: true }
  | { do: 'wait'; minutes: number };
// off are the settings that are off when the draft is made.
type Sequence = { draft: number; first: LoginName; off?: OwnKey[]; ops: Op[] };

// A random number from 0 up to 1 that a seed repeats (mulberry32).
function randomFrom(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function sequenceOf(seed: number): Sequence {
  const random = randomFrom(seed);
  const below = (n: number) => Math.floor(random() * n);
  const one = <T>(list: readonly T[]) => list[below(list.length)];
  const chance = (p: number) => random() < p;
  // Mostly the newest or the oldest.
  const pick = () => one([0, 0, 0, 0, -1, -2, -2, 1 + below(9)]);
  // What goes well ends the draft, so little does.
  const draft = below(drafts.length);
  const outcome = (): Outcome => {
    if (drafts[draft].docs && chance(0.15)) return { at: 'docs', end: one(['refused', 'stuck', 'stuck'] as const) };
    if (chance(0.1)) return 'well';
    return chance(0.15) ? one(early) : { at: one([0, 0, 0, 0, 1, 2]), end: one(sendEnds) };
  };
  const click = (): Click => ({
    on: one(['card', 'card', 'page'] as const),
    pick: pick(),
    ...(chance(0.6) && { text: one([0, 0, 1, 1, 2, 3]) }),
    ...(chance(0.1) && { unversioned: true }),
  });
  const someLogin = () => one(Object.keys(logins) as LoginName[]);
  const switched = (): Switched => ({ key: one(ownSettings).key, to: one(['on', 'off'] as const) });
  // A quarter of the sequences never has a login.
  const never = chance(0.25);
  const op = (): Op => {
    const n = random();
    if (n < 0.62)
      return {
        do: 'send',
        ...click(),
        outcome: outcome(),
        ...(chance(0.15) && { also: click() }),
        ...(chance(0.1) && !never && { login: { at: below(8), as: someLogin() } }),
        ...(chance(0.05) && { switched: { at: below(8), ...switched() } }),
        ...(chance(0.15) && { cardsFail: true }),
        ...(chance(0.3) && { hangs: true }),
      };
    if (n < 0.77) return { do: 'edit', pick: pick(), ...(chance(0.15) && { unversioned: true }) };
    if (n < 0.78) return { do: 'drop' };
    if (n < 0.83) return { do: 'login', as: someLogin() };
    if (n < 0.88) return { do: 'switch', ...switched() };
    if (n < 0.92) return { do: 'restart', ...(chance(0.4) && { away: true }) };
    if (n < 0.95) return { do: 'channel', as: one(channels), ...(chance(0.3) && { closed: true }) };
    return { do: 'wait', minutes: one([10, 50, 61]) };
  };
  const ops = Array.from({ length: 4 + below(9) }, op).filter((x) => !never || x.do !== 'login');
  return {
    draft,
    first: never ? 'none' : one(['me', 'me', 'me', 'wang', 'renewed', 'none']),
    off: ownSettings.map(({ key }) => key).filter(() => chance(0.2)),
    ops,
  };
}

// ---- what the owner sees

// A card, its form, or the page as the owner saw it: the text, whether it answers a message, whether it says that docs are opened, how it goes
// out and as whom, whom it mentions beside or in the text, that and whether sending again can repeat something, and what the buttons send back.
type Surface = {
  kind: 'card' | 'form' | 'page';
  text: string;
  answers: boolean;
  opens: boolean;
  prefixed: boolean;
  way: 'official' | 'channel';
  account?: string;
  mentioned: string[];
  risk: string;
  send?: ButtonValue;
  edit?: ButtonValue;
  version?: string;
};
const partsOf = (value: unknown): object[] =>
  typeof value === 'object' && value !== null ? [value, ...Object.values(value).flatMap(partsOf)] : [];
// What lines say of the way, the people and the risk.
function said(lines: string[]) {
  const about = lines.find((line) => line.includes('飞书会标明由'));
  // 会 @ 的人 stands in the words about a text that was saved and not sent.
  const note = lines.map((line) => /会 @ (?!的人)([^，]+)/.exec(line)?.[1]).find(Boolean);
  return {
    way: about ? ('official' as const) : ('channel' as const),
    ...(about && { account: /以你的身份（(.+?)）发送/.exec(about)![1] }),
    mentioned: note?.split('、') ?? [],
    risk: lines.find((line) => line.includes('可能已经发出')) ?? '',
  };
}
function cardSurface(card: object): Surface | undefined {
  const parts = partsOf(card) as Record<string, unknown>[];
  const button = (draft: string) => parts.find((p) => p.draft === draft) as ButtonValue | undefined;
  const send = button('send');
  if (!send) return undefined;
  const lines = parts.map((p) => p.content).filter((c): c is string => typeof c === 'string');
  const input = parts.find((p) => p.name === 'text' && 'default_value' in p);
  const prefixed = lines.some((line) => texts.some((text) => line === agentPrefix + text));
  const text = input
    ? (input.default_value as string)
    : texts.find((x) => lines.includes((prefixed ? agentPrefix : '') + x));
  assert.ok(text !== undefined, 'the card shows the text');
  const answers = lines.some((line) => /，引用 (赵六|小助手) /.test(line));
  const opens = lines.some((line) => line.startsWith('发出后给这个聊天开放文档的查看权限：'));
  const common = { text, answers, opens, prefixed, ...said(lines) };
  return { kind: input ? 'form' : 'card', ...common, send, edit: button('edit') };
}
type Item = Awaited<ReturnType<Fixture['running']['messages']['waitingDrafts']>>['items'][number];
const pageSurface = ({ text, replyTo, prefix, docAccess, notes = [], failure = '', version }: Item): Surface => ({
  kind: 'page',
  text,
  answers: replyTo !== undefined,
  opens: docAccess === 'view',
  prefixed: prefix !== undefined,
  ...said([...notes, failure]),
  version,
});

// Whether surface says that the message can go out once more when the owner sends text (or the rest) at now.
function mayRepeat({ risk, text }: Surface, what: 'text' | 'attachment', sent: string, now: number): boolean {
  const until = /(\d+)月(\d+)日 (\d+):(\d+) 前重发不会重复/.exec(risk);
  if (what === 'text' && sent !== text) return /再发[^；]*可能会多发一条/.test(risk);
  if (until) {
    const [month, day, hour, minute] = until.slice(1).map(Number);
    // The card names no year. Shortly before New Year a day in January is one of the next year.
    const current = new Date(now);
    const year = current.getFullYear() + (month < current.getMonth() + 1 ? 1 : 0);
    return now >= new Date(year, month - 1, day, hour, minute).getTime();
  }
  return what === 'text' ? /再发可能会多发一条/.test(risk) : /重发可能会多发一个/.test(risk);
}

// ---- what people get

type Received = {
  way: 'official' | 'channel';
  account?: string;
  what: 'text' | 'attachment';
  // The text with every mention as @<name>, or the name of the attachment.
  content: string;
  mentioned: string[];
  // Whom the channel mentions by itself, since the message answers one of theirs.
  answered?: string;
  place: string;
};
const personOf = (openId: string) => people.find((p) => openId === FakeMessageApi.openId(appA, p))!.name;
function received(f: Fixture, from: { official: number; channel: number }): Received[] {
  const official = f.feishu.seen.slice(from.official).map((m): Received => {
    const common = {
      way: 'official' as const,
      account: people.find((p) => p.id === (m.by ?? me.id))!.name,
      place: m.replyTo ? `${m.replyTo}${m.inThread ? ' in its thread' : ''}` : m.chat,
    };
    if (m.type !== 'post')
      return { ...common, what: 'attachment', content: files[m.type === 'image' ? 0 : 1].name, mentioned: [] };
    const nodes = m.content.zh_cn.content[0] as { tag: string; text?: string; user_id?: string }[];
    const at = nodes.filter((n) => n.tag === 'at').map((n) => personOf(n.user_id!));
    return {
      ...common,
      what: 'text',
      content: nodes.map((n) => (n.tag === 'at' ? '@' + personOf(n.user_id!) : n.text)).join(''),
      mentioned: at,
    };
  });
  const channel = f.channel.received.slice(from.channel).map(({ method, params }): Received => {
    const replyTo = params.messageId ?? params.replyTo;
    const sender = f.channel.messages[replyTo]?.sender;
    const inThread = params.thread || params.threadRoot;
    return {
      way: 'channel',
      what: params.text === undefined ? 'attachment' : 'text',
      content: params.text ?? params.name,
      mentioned: (params.mentions ?? []).map((m: { name: string }) => m.name),
      ...(sender &&
        params.text !== undefined &&
        !params.mentions?.some((m: { id: string }) => m.id === sender.id) && { answered: sender.name }),
      place: replyTo ? `om_${replyTo}${inThread ? ' in its thread' : ''}` : 'oc_1',
    };
  });
  return [...official, ...channel];
}

// ---- a run

// What the owner saw as they clicked 发送, and the text that they sent.
type Cause = { surface: Surface; text: string };
class Violation extends Error {}
const violated = (rule: string, detail: object): never => {
  throw new Violation(`${rule}: ${JSON.stringify(detail)}`);
};

async function run(sequence: Sequence): Promise<void> {
  const { first, off = [] } = sequence;
  const after: (() => unknown)[] = [];
  const f = fixture(
    { after: (work: any) => void after.push(work) },
    { logins: logins[first] ? [logins[first]] : [], owners: [me, wang] },
  );
  try {
    for (const key of off) f.switch(key, 'off');
    await runOn(f, sequence);
  } finally {
    for (const work of after) await work();
  }
}

async function runOn(f: Fixture, { draft: which, first, off = [], ops }: Sequence): Promise<void> {
  const drafted = drafts[which];
  const written = drafted.docs ? docTexts : plainTexts;
  const attach = drafted.old ? attachBeforeLogin(f) : f.attach;
  if (drafted.thread) await inThread(f, drafted.toBot && { sender: someBot }, attach);
  else if (drafted.op === 'reply') {
    f.message('m1');
    await attach('m1');
  }
  const place = drafted.op === 'send' ? 'oc_1' : drafted.thread ? 'om_m1 in its thread' : 'om_m1';
  const ofZhao = { kind: 'user', official: FakeMessageApi.openId(appA, zhao), foundBy: 'sender' } as const;
  // Somebody whom the topic answered before.
  if (drafted.op === 'send')
    f.running.ids.record({ app: appA.appId, channel: 'fake-chat' }, [{ ...ofZhao, id: 'u-zhao', name: '赵六' }]);
  f.running.ids.record({ app: appA.appId, channel: 'other-chat' }, [
    { kind: 'message', id: 'm1', official: 'om_other', foundBy: 'time' },
    { ...ofZhao, id: 'u-sun', name: '孙七' },
  ]);
  const id = await f.draft(drafted.op, {
    text: written[0],
    mentions: drafted.mentions,
    ...(drafted.op === 'reply' && { messageId: 'm1' }),
    ...(drafted.files && { attachments: files.slice(0, drafted.files) }),
    ...(drafted.docs && { docAccess: 'view' }),
  });

  // Whether a message was asked for without an answer so far.
  let mayBeOut = false;
  // Everything that was ever shown, the oldest first.
  const cards: Surface[] = [];
  const pages: Surface[] = [];
  let cardsSeen = 0;
  const look = async () => {
    const item = (await f.running.messages.waitingDrafts()).items.find((x) => x.draftId === id);
    const page = item && pageSurface(item);
    for (const card of f.cards.slice(cardsSeen)) {
      const surface = cardSurface(card);
      // A form says nothing of the prefix, which is the one that the owner saw on the card before it.
      if (surface?.kind === 'form') surface.prefixed = Boolean(page?.prefixed);
      if (surface && JSON.stringify(surface) !== JSON.stringify(cards.at(-1))) cards.push(surface);
    }
    cardsSeen = f.cards.length;
    if (page?.risk && !mayBeOut)
      violated('it says that something may have gone out, and nothing was asked for', { page });
    if (page?.way === 'official' && !mayBeOut && !sent.length && !f.running.settings.isOn('official-send'))
      violated('it says that it goes out by Feishu, which is switched off', { page });
    if (page && JSON.stringify(page) !== JSON.stringify(pages.at(-1))) pages.push(page);
    return page;
  };
  const sent: Received[] = [];
  await look();

  let loggedIn = first;
  // Whether nothing keeps the channel from opening docs.
  let docsSurelyOpen = true;
  // Whether the draft was seen to be done.
  let done = false;
  // What is wrong with message when the owner sent text from surface at the time now.
  const wrong = (message: Received, { surface, text }: Cause, now: number): string | undefined => {
    if (message.way !== surface.way) return 'it went another way than the owner saw';
    if (message.account !== surface.account) return 'it went out as another account than the owner saw';
    if (surface.answers !== (drafted.op === 'reply')) return 'the owner did not see which message it answers';
    if (surface.opens !== Boolean(drafted.docs)) return 'the owner did not see that docs are opened';
    if (message.what === 'text' && message.way === 'official') {
      const beside = message.mentioned.filter((name) => !text.includes('@' + name));
      if (message.content !== beside.map((name) => `@${name} `).join('') + text)
        return 'it says something else than the owner saw';
      if (String([...message.mentioned].sort()) !== String([...surface.mentioned].sort()))
        return 'it mentions others than the owner saw';
    } else if (message.what === 'text') {
      if (message.content.replace(agentPrefix, '') !== text) return 'it says something else than the owner saw';
      if (message.content.startsWith(agentPrefix) !== surface.prefixed) return 'the prefix is not as the owner saw it';
      if (message.mentioned.some((name) => !text.includes('@' + name))) return 'it mentions others than the owner saw';
      const { answered = '' } = message;
      if (![...surface.mentioned, surface.text, text].some((x) => x.includes(answered)))
        return 'it mentions others than the owner saw';
    }
    const again = sent.some((x) => x.what === message.what && (x.what === 'text' || x.content === message.content));
    if (again && !mayRepeat(surface, message.what, text, now))
      return 'it went out twice, and the owner did not see that it could';
  };
  // Checks what people got since before, which one of the causes has to account for.
  const count = () => ({
    official: f.feishu.seen.length,
    channel: f.channel.received.length,
    opened: f.channel.opened.length,
  });
  const check = (before: ReturnType<typeof count>, now: number, causes: Cause[] = []) => {
    const opened = f.channel.opened.slice(before.opened);
    if (opened.length && !causes.length) violated('docs were opened though nobody sent anything', { opened });
    for (const message of received(f, before)) {
      if (!causes.length) violated('something went out though nobody sent it', { message });
      if (message.place !== place) violated('it went somewhere else', { message });
      const problems = causes.map((cause) => wrong(message, cause, now));
      if (!problems.includes(undefined)) violated(problems[0]!, { message, causes, sent });
      if (sent.some((x) => x.way !== message.way || x.account !== message.account))
        violated('one draft went out by two ways or as two accounts', { message, causes, sent });
      sent.push(message);
    }
    for (const { role, links } of opened) {
      const text = sent.findLast((x) => x.what === 'text')?.content ?? '';
      const own = links.every((link) => text.includes(link));
      if (!drafted.docs || role !== 'view' || !own) violated('docs were opened that the owner did not see', { opened });
    }
    // Once the draft is done, the docs of the text that went out are open, or the card says that they are not.
    const { state, receipt } = f.deliveryOf(id);
    if (!drafted.docs || done || state !== 'delivered') return;
    done = true;
    const { docs = [], docsError } = receipt as Receipt;
    const { content, way } = sent.findLast((x) => x.what === 'text')!;
    const links = String(content.includes(doc) ? [doc] : []);
    // Another channel can come between the text and its docs, too late for the text to go through it.
    const canOpen = docsSurelyOpen && (way === 'channel' || f.channel.opensDocsAt);
    if (docsError === undefined ? String(docs.map(({ url }) => url)) !== links : canOpen)
      violated('the docs of what went out are not open', { docs, docsError, sent });
    if (docsError === undefined && String(f.channel.opened.at(-1)?.links ?? []) !== links)
      violated('it says that docs are open, and they are not', { docs, opened: f.channel.opened });
  };

  const changeLogin = (as: LoginName) => {
    loggedIn = as;
    const now = logins[as];
    f.running.changeLogins(now ? [now] : []);
  };
  const faultOf = (outcome: Outcome, { login, switched }: Pick<Send, 'login' | 'switched'> = {}) => {
    docsSurelyOpen = outcome === 'well' || outcome.at !== 'docs';
    f.channel.docsFault = docsSurelyOpen
      ? undefined
      : () =>
          outcome !== 'well' && outcome.end === 'refused'
            ? Promise.reject(coded('channel_refused', 'no'))
            : new Promise<never>(() => {});
    let sends = 0;
    let steps = 0;
    f.feishu.fault = (step): Fault | undefined => {
      const at = steps++;
      if (at === login?.at) changeLogin(login.as);
      if (at === switched?.at) f.switch(switched.key, switched.to);
      if (outcome === 'well') return undefined;
      const { at: failing, end } = outcome;
      const fails = typeof failing === 'number' ? step === 'send' && sends++ === failing : step.startsWith(failing);
      if (!fails) return undefined;
      if (end === 'refused') return { status: 400, body: { code: 230020, msg: 'no' } };
      if (step === 'send') mayBeOut = true;
      return end;
    };
    let asked = 0;
    f.channel.fault = (): ChannelFault | undefined => {
      if (outcome === 'well' || typeof outcome.at !== 'number' || asked++ !== outcome.at) return undefined;
      if (outcome.end === 'refused') return { error: coded('channel_refused', 'no'), received: false };
      mayBeOut = true;
      const got = { received: outcome.end === 'unanswered' || outcome.end === 'stuckAfter' };
      return outcome.end.startsWith('stuck') ? got : { ...got, error: coded('channel_unreachable', '') };
    };
  };
  const click = (value: ButtonValue, text?: string) => {
    f.running.messages.click(appA, {
      messageId: 'om_dm_1',
      operator: { openId: appA.allowedUsers[0] },
      action: { value, ...(text !== undefined && { formValue: { text } }) },
    });
  };
  // The owner sends what surface shows, with written in place of its text where it can be changed. Returns what they saw and sent.
  const send = (surface: Surface, written?: string, unversioned = false): Cause => {
    const text = surface.kind === 'card' ? undefined : written;
    if (surface.kind === 'page')
      f.running.messages
        .decide(id, {
          action: 'send',
          ...(!unversioned && { version: surface.version }),
          ...(text !== undefined && { text }),
        })
        .catch(() => {});
    else {
      const { version, ...value } = surface.send!;
      click(
        { ...value, ...(!unversioned && { version }) },
        surface.kind === 'form' ? (text ?? surface.text) : undefined,
      );
    }
    return { surface, text: text ?? surface.text };
  };
  // The account that can send now, if one can.
  const working = () => (loggedIn === 'invalid' ? undefined : logins[loggedIn]?.name);
  // The owner sends what surface shows, and nothing fails.
  const sendAlone = async (surface: Surface) => {
    const before = count();
    const isCurrent = (await look())!.version === (surface.version ?? surface.send!.version);
    const cause = send(surface);
    await f.flush();
    check(before, f.now(), [cause]);
    // Without the machine of the channel the docs could not be opened, which the owner is told instead.
    const possible = !drafted.docs || !f.channel.offline;
    if (isCurrent && possible && surface.way === 'official' && surface.account === working() && (await look()))
      violated('it says that it goes out by Feishu, and does not', { surface });
  };
  // Whether a send is under way that never ends.
  let hanging = false;
  const restart = async () => {
    const before = count();
    await f.restart();
    hanging = false;
    check(before, f.now());
  };

  for (const op of ops) {
    const pickFrom = (list: Surface[], pick: number) =>
      list.at(pick < 0 ? (-1 - pick) % list.length : -1 - (pick % list.length))!;
    if (op.do === 'send') {
      faultOf(op.outcome, op);
      f.updates.fail = Boolean(op.cardsFail);
      const before = count();
      const causes = [op, ...(op.also ? [op.also] : [])].flatMap(({ on, pick, text, unversioned }) => {
        const surface = pickFrom(on === 'card' ? cards : pages, pick);
        const cause = send(surface, text === undefined ? undefined : written[text], unversioned);
        // Nobody knows what somebody saw who names no version, so nothing may go out for it.
        return unversioned ? [] : [cause];
      });
      await f.flush();
      check(before, f.now(), causes);
      hanging ||= f.deliveryOf(id).state === 'sending';
      if (hanging && !op.hangs) await restart();
      faultOf('well');
      await f.flush();
      f.updates.fail = false;
    } else if (op.do === 'edit') {
      const editable = cards.filter((x) => x.edit);
      const { version, ...value } = pickFrom(editable, op.pick).edit!;
      const before = count();
      click({ ...value, ...(!op.unversioned && version !== undefined && { version }) });
      await f.flush();
      check(before, f.now());
    } else if (op.do === 'drop') {
      await f.running.messages.decide(id, { action: 'drop' }).catch(() => {});
      await f.flush();
    } else if (op.do === 'login') {
      changeLogin(op.as);
    } else if (op.do === 'switch') {
      f.switch(op.key, op.to);
    } else if (op.do === 'restart') {
      if (op.away) Object.assign(f.channel, { name: null, offline: true, opensDocsAt: true });
      await restart();
    } else if (op.do === 'channel')
      Object.assign(f.channel, { name: op.as, offline: false, opensDocsAt: op.closed === undefined });
    else f.advance(op.minutes * 60000);
    await look();
  }

  if (hanging) await restart();
  // The owner clicks through everything that was ever shown, the oldest first.
  for (const surface of [...cards, ...pages]) {
    if (!(await look())) break;
    await sendAlone(surface);
  }
  // Nothing fails any more, and the channel is there: whatever happened, the owner can send the draft, or end it when its account is not
  // logged in.
  f.channel.offline = false;
  f.channel.name ??= 'fake-chat';
  let page = await look();
  for (let tries = 0; page && tries < 3; tries++) {
    const newest = tries % 2 ? page : cards.at(-1)!;
    await sendAlone(newest.kind === 'form' ? page : newest);
    page = await look();
  }
  if (page) {
    // When every message is out, and an answer came to each, only the docs are left, which takes no login.
    const out = (what: Received['what']) => sent.filter((x) => x.what === what).length;
    const onlyDocs = !mayBeOut && out('text') > 0 && out('attachment') === drafted.files;
    if (page.way === 'channel' || page.account === working() || onlyDocs)
      violated('it cannot be sent any more', { page });
    await f.running.messages.decide(id, { action: 'drop' });
    await f.flush();
    if (await look()) violated('it cannot be ended', { page });
  }
  const neverLoggedIn = first === 'none' && !ops.some((op) => op.do === 'login' || (op.do === 'send' && op.login));
  const switchedOn = (x?: Switched) => x?.key === 'official-send' && x.to === 'on';
  const neverOn =
    off.includes('official-send') &&
    !ops.some((op) => (op.do === 'switch' && switchedOn(op)) || (op.do === 'send' && switchedOn(op.switched)));
  if (neverLoggedIn || neverOn) {
    if (f.feishu.steps.length) violated('Feishu was asked without a login or while off', { steps: f.feishu.steps });
    const asked = f.channel.asked.filter((x) => 'officialIds' in x.params);
    if (asked.length) violated('the channel was asked for more without a login or while off', { asked });
  }
}

const failureOf = (sequence: Sequence) =>
  run(sequence).then(
    () => undefined,
    (e: Error) => {
      if (e instanceof Violation) return e.message;
      throw e;
    },
  );
// The sequences that leave out one step of sequence, or one thing that happens beside a step.
function* shorterThan({ ops, ...rest }: Sequence): Generator<Sequence> {
  for (const [i, op] of ops.entries()) {
    yield { ...rest, ops: ops.toSpliced(i, 1) };
    for (const beside of ['also', 'login', 'switched', 'cardsFail', 'hangs', 'unversioned', 'text', 'away', 'closed'])
      if (beside in op) yield { ...rest, ops: ops.with(i, { ...op, [beside]: undefined }) };
  }
}
// The shortest sequence that breaks the same rule, by leaving out one thing after the other.
async function shortened(sequence: Sequence, failure: string) {
  const rule = failure.split(':')[0];
  for (let found = true; found;) {
    found = false;
    for (const shorter of shorterThan(JSON.parse(JSON.stringify(sequence)))) {
      const now = await failureOf(shorter);
      if (now?.split(':')[0] !== rule) continue;
      [sequence, failure, found] = [shorter, now, true];
      break;
    }
  }
  return { sequence, failure };
}

// Sequences that broke a rule before it was there. A random run comes upon some of them only after thousands of others.
const well = 'well' as const;
const refused = { at: 0, end: 'refused' } as const;
const unanswered = { at: 0, end: 'unanswered' } as const;
const page = { do: 'send', on: 'page', pick: 0 } as const;
const card = { do: 'send', on: 'card', pick: 0 } as const;
const once: Record<string, Sequence> = {
  'the text is changed and changed back, and the card from before is good again': {
    draft: 0,
    first: 'none',
    ops: [
      { ...page, outcome: unanswered },
      { ...page, text: 3, outcome: refused },
      { ...page, text: 0, outcome: refused },
    ],
  },
  'the form of an old card says nothing of the send without an answer': {
    draft: 0,
    first: 'me',
    ops: [
      { ...page, outcome: unanswered, cardsFail: true },
      { do: 'wait', minutes: 61 },
      { do: 'edit', pick: -1 },
      { ...card, outcome: well },
    ],
  },
  'another account logs in while the form says who sent the text before, without an answer': {
    draft: 0,
    first: 'me',
    ops: [
      { ...page, outcome: unanswered },
      { do: 'edit', pick: 0 },
      { do: 'login', as: 'wang' },
      { ...card, text: 1, outcome: well },
    ],
  },
  'a changed text goes by Feishu again, which refused the one before': {
    draft: 0,
    first: 'me',
    ops: [
      { ...page, outcome: refused },
      { ...page, text: 1, outcome: well },
    ],
  },
  'a page without a version sends as another account': {
    draft: 0,
    first: 'me',
    ops: [
      { do: 'login', as: 'wang' },
      { ...page, pick: -1, unversioned: true, outcome: well },
    ],
  },
  'the prefix is switched on, and a card without a version showed the text without it': {
    draft: 0,
    first: 'none',
    off: ['agent-prefix'],
    ops: [
      { do: 'switch', key: 'agent-prefix', to: 'on' },
      { ...card, pick: -1, unversioned: true, outcome: well },
    ],
  },
  'a card without a version sends another text than it shows': {
    draft: 1,
    first: 'none',
    ops: [
      { ...page, text: 1, outcome: refused },
      { ...page, text: 0, outcome: refused },
      { ...card, pick: 1, unversioned: true, outcome: well },
    ],
  },
  'a changed text goes through the channel, and Feishu may have sent the one before': {
    draft: 0,
    first: 'me',
    ops: [
      { ...page, outcome: unanswered },
      { ...page, text: 1, outcome: { at: 'upload', end: 'refused' } },
      { ...page, outcome: well },
    ],
  },
  'the page does not say what a reply answers until the channel is back after a restart': {
    draft: 1,
    first: 'none',
    ops: [
      { do: 'restart', away: true },
      { ...page, outcome: well },
    ],
  },
  'the ids of a draft are taken for those of the channel that came since': {
    draft: 0,
    first: 'me',
    ops: [
      { do: 'channel', as: 'other-chat' },
      { ...card, outcome: well },
    ],
  },
  'the channel that came since does not open the docs of what Feishu sent': {
    draft: 5,
    first: 'me',
    ops: [{ do: 'channel', as: 'fake-chat', closed: true }],
  },
  'the machine that opens the docs is not back after a restart': {
    draft: 5,
    first: 'me',
    ops: [
      { do: 'restart', away: true },
      { ...card, outcome: well },
    ],
  },
  'Bridge stops while the docs are opened': {
    draft: 6,
    first: 'me',
    ops: [
      { ...card, outcome: { at: 'docs', end: 'stuck' } },
      { do: 'login', as: 'none' },
      { ...card, outcome: well },
    ],
  },
  'sending by Feishu is switched off between the card and the click': {
    draft: 0,
    first: 'me',
    ops: [
      { do: 'switch', key: 'official-send', to: 'off' },
      { ...card, outcome: well },
    ],
  },
  'sending by Feishu is switched off after a text without an answer': {
    draft: 0,
    first: 'me',
    ops: [
      { ...page, outcome: unanswered },
      { do: 'switch', key: 'official-send', to: 'off' },
      { do: 'restart' },
      { ...card, outcome: well },
    ],
  },
  'the prefix is switched off, and the text that is changed then may have gone out behind it': {
    draft: 0,
    first: 'none',
    ops: [
      { ...page, outcome: unanswered },
      { do: 'switch', key: 'agent-prefix', to: 'off' },
      { ...page, text: 1, outcome: well },
    ],
  },
  'the prefix is switched off, and the text that may have gone out behind it is sent again': {
    draft: 0,
    first: 'none',
    ops: [
      { ...page, outcome: { at: 0, end: 'lost' } },
      { do: 'switch', key: 'agent-prefix', to: 'off' },
      { ...card, outcome: well },
    ],
  },
  'the one whom the draft mentions is known by another name': {
    draft: 3,
    first: 'me',
    ops: [{ ...card, outcome: well }],
  },
};
for (const [name, sequence] of Object.entries(once))
  test(`${name}: not any more`, async () => assert.equal(await failureOf(sequence), undefined));

test('whatever happens to a draft in whatever order, people get only what the owner saw as they sent it, and nothing twice unless they saw that it could', async () => {
  const chosen = process.env.SEND_MODEL_SEEDS;
  const [first, last] = (chosen ?? '1-400').split('-').map(Number);
  const found: string[] = [];
  const started = Date.now();
  for (let seed = first; seed <= last; seed++) {
    // Without a directory in memory the usual run can be slow, and it tries fewer.
    if (!chosen && Date.now() - started > 30000) break;
    const failure = await failureOf(sequenceOf(seed));
    if (failure === undefined) continue;
    const shortest = await shortened(sequenceOf(seed), failure);
    found.push(`seed ${seed}: ${shortest.failure}\n  ${JSON.stringify(shortest.sequence)}`);
    if (!chosen) break;
  }
  assert.deepEqual(found, [], found.join('\n'));
});
