import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { KnowledgeStore } from './knowledge.ts';
import type { KnowledgeActor } from './knowledge.ts';
import { AgentKnowledge } from './agent-knowledge.ts';
import { BeforeCommand } from './before-command.ts';
import { CommandStops } from './command-stops.ts';
import { Commands } from '../capabilities/commands.ts';
import { saveProject } from '../capabilities/projects.ts';
import { Store } from '../server/storage.ts';
import type { Machine } from '../machines/contracts.ts';

// What Bridge answers when the client of a machine says that an agent is about to run a command that matches entries (see
// machines/command-watch.ts for the matching, which happens there).

const owner: KnowledgeActor = { kind: 'owner' };
const machine: Machine = { id: 'm1', name: 'worker-a', enabled: true };
const hour = 3600_000;
type Agent = { process?: string; context?: string };

// The agents p1 and p2 of two topics in a project that mounts 发布 and 排障 but not 别的团队; clock.now is the time.
function fixture(t: test.TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'norn-before-command-'));
  const file = path.join(dir, 'tasks.db');
  const store = new Store(dir);
  const clock = { now: 1_800_000_000_000 };
  const ks = new KnowledgeStore(file, () => clock.now);
  for (const name of ['发布', '排障', '别的团队']) ks.saveBase({ name });
  const project = saveProject(
    store.capabilities,
    { name: '研发项目', repos: [], knowledgeBases: ['发布', '排障'] },
    ks.baseNames(),
  );
  const titles: Record<string, string> = { t1: '发布新版本', t2: '查告警' };
  const agents = new AgentKnowledge(store.knowledge, ks, {
    topics: {
      placeOf: ({ labels }) =>
        labels && {
          topic: labels.topic,
          title: titles[labels.topic],
          project: project.id,
          chatId: 'oc_1',
          chatName: '研发群',
          messageTime: () => undefined,
        },
    },
    runs: { runPlaceOf: () => undefined },
    asks: { placeOf: () => undefined },
  });
  let stops = new CommandStops(file);
  const setting = { on: true };
  const wired = () => {
    const before = new BeforeCommand({
      knowledge: ks,
      agents,
      stops,
      isOn: () => setting.on,
      now: () => clock.now,
    });
    const commands = new Commands({
      sessions: {
        caller: (_, process) => {
          const session = process === 'p1' ? 't1' : 't2';
          return { session, labels: { topic: session } };
        },
      },
    });
    before.register(commands);
    return { before, commands };
  };
  let now = wired();
  const request = (op: string, entries: string[], { process = 'p1', context = 'conversation-1' }: Agent = {}) =>
    now.commands.run(machine, 'hooks', op, { entries, context }, { process }) as Promise<any>;
  const check = async (entries: string[], agent?: Agent): Promise<boolean> =>
    (await request('check', entries, agent)).stops;
  const stop = async (entries: string[], agent?: Agent): Promise<string | null> =>
    (await request('stop', entries, agent)).reason;
  t.after(() => {
    stops.close();
    ks.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return {
    ks,
    clock,
    setting,
    watched: () => now.before.watched(),
    check,
    stop,
    // What the agent in process reads instead of running a command that matches entries, null when the command runs: the two requests of
    // the client in a row (see CommandWatch.answer).
    ask: async (entries: string[], agent?: Agent) => ((await check(entries, agent)) ? stop(entries, agent) : null),
    // Bridge starts anew on the same database.
    restart: () => {
      stops.close();
      stops = new CommandStops(file);
      now = wired();
    },
    recorded: (query = '') => now.before.listStops(new URLSearchParams(query)).stops,
    add: (title: string, { base = '发布', body = title + '的正文', commands = ['deployctl release'] } = {}) =>
      ks.addEntry({ base, title, summary: '摘要', body, kind: 'convention', confidence: 'confirmed', commands }, owner),
  };
}

test('machines watch the commands of every active entry, and nothing while the setting is off', (t) => {
  const f = fixture(t);
  const release = f.add('合并发布', { commands: ['deployctl release', 'deployctl ship'] });
  const outdated = f.add('逐个机房发布', { commands: ['deployctl zone'] });
  f.add('没有命令', { commands: [] });
  f.ks.supersedeEntry(outdated.id, { reason: '改成合并发布' }, owner);
  assert.deepEqual(f.watched(), [
    { id: release.id, words: ['deployctl', 'release'] },
    { id: release.id, words: ['deployctl', 'ship'] },
  ]);
  f.setting.on = false;
  assert.equal(f.watched(), null);
});

test('a matching command is stopped with the title, the ID and the body of the entry and what to do next; run again, it goes through', async (t) => {
  const f = fixture(t);
  const { id } = f.add('合并发布', { body: '带上 --all-zones，\n不要逐个机房发。' });
  const stop = await f.ask([id]);
  assert.match(stop!, /合并发布/);
  assert.ok(stop!.includes(id));
  assert.match(stop!, /带上 --all-zones，\n不要逐个机房发。/);
  assert.match(stop!, /还没有运行/);
  assert.match(stop!, /改好再运行/);
  assert.match(stop!, /原样再运行一次/);
  assert.equal(await f.ask([id]), null);
});

test('an entry counts as read only once a command was stopped for it: checking alone records nothing', async (t) => {
  const f = fixture(t);
  const { id } = f.add('合并发布');
  assert.equal(await f.check([id]), true);
  assert.equal(await f.check([id]), true);
  assert.deepEqual(f.recorded(), []);
  assert.ok(await f.stop([id]));
  assert.equal(await f.check([id]), false);
});

test('what the agent reads is what counts as read: an entry changed between the two requests of its machine is shown as it is now', async (t) => {
  const f = fixture(t);
  const [changed, gone] = [f.add('合并发布', { body: '逐个机房发。' }), f.add('发布前看告警')];
  assert.equal(await f.check([changed.id, gone.id]), true);
  f.clock.now += 1;
  f.ks.updateEntry(changed.id, { body: '一次发完。' }, owner);
  f.ks.supersedeEntry(gone.id, { reason: '不对了' }, owner);
  const reason = await f.stop([changed.id, gone.id]);
  assert.match(reason!, /一次发完。/);
  assert.ok(!reason!.includes('逐个机房发。') && !reason!.includes('发布前看告警'));
  assert.deepEqual(
    f.recorded().map((x) => x.entryId),
    [changed.id],
  );
  assert.equal(await f.check([changed.id, gone.id]), false);
});

test('of two commands that an agent runs at once, each entry is shown for one only, and a command that has none left runs', async (t) => {
  const f = fixture(t);
  const [first, both, second] = [f.add('合并发布'), f.add('发布前看告警'), f.add('发布后通知')];
  const commands = [
    [first.id, both.id],
    [both.id, second.id],
    [first.id, both.id],
  ];
  assert.deepEqual(await Promise.all(commands.map((x) => f.check(x))), [true, true, true]);
  const reasons = await Promise.all(commands.map((x) => f.stop(x)));
  for (const { id, title } of [first, both, second])
    assert.equal(reasons.filter((x) => x?.includes(id) || x?.includes(title)).length, 1, title);
  assert.equal(reasons.filter((x) => x === null).length, 1);
  assert.equal(f.recorded().length, 3);
});

test('an agent is not given an entry any more that went, or once the setting is off, between the two requests of its machine', async (t) => {
  const f = fixture(t);
  const { id } = f.add('合并发布');
  assert.equal(await f.check([id]), true);
  f.setting.on = false;
  assert.equal(await f.stop([id]), null);
  f.setting.on = true;
  f.ks.supersedeEntry(id, { reason: '不对了' }, owner);
  assert.equal(await f.stop([id]), null);
  const theirs = f.add('别人的约定', { base: '别的团队' });
  assert.equal(await f.stop([theirs.id]), null);
  assert.deepEqual(f.recorded(), []);
});

test('a command that matches several entries shows all of them at once, and later only one that the agent has not seen', async (t) => {
  const f = fixture(t);
  const [first, second] = [f.add('合并发布'), f.add('发布前看告警', { base: '排障' })];
  const stop = await f.ask([first.id, second.id]);
  for (const { id, title } of [first, second]) assert.ok(stop!.includes(id) && stop!.includes(title));
  assert.equal(await f.ask([first.id, second.id]), null);

  const third = f.add('发布后通知');
  const later = await f.ask([first.id, second.id, third.id]);
  assert.ok(later!.includes(third.id));
  assert.ok(!later!.includes(first.id) && !later!.includes(second.id));
});

test('an entry stops one session once in 4 hours, also after Bridge starts anew; another session, a new context of the agent and a change of the entry each count anew', async (t) => {
  const f = fixture(t);
  const { id } = f.add('合并发布');
  assert.ok(await f.ask([id]));
  f.clock.now += 4 * hour - 1;
  assert.equal(await f.ask([id]), null);
  f.restart();
  assert.equal(await f.ask([id]), null);
  f.clock.now += 1;
  assert.ok(await f.ask([id]), '4 小时后');
  assert.equal(await f.ask([id]), null);

  assert.ok(await f.ask([id], { process: 'p2' }), '另一个会话');
  assert.ok(await f.ask([id], { context: 'conversation-2' }), '新的上下文');
  assert.equal(await f.ask([id], { context: 'conversation-2' }), null);

  f.clock.now += 1;
  f.ks.updateEntry(id, { body: '改成先灰度。' }, owner);
  assert.match((await f.ask([id]))!, /改成先灰度/);
  assert.equal(await f.ask([id]), null);
});

test('an agent only ever meets entries that norn knowledge read gives it: one of a base that its project does not mount neither stops it nor is named, and an entry superseded or removed since the machine asked stops nobody', async (t) => {
  const f = fixture(t);
  const mine = f.add('合并发布');
  const theirs = f.add('别人的约定', { base: '别的团队' });
  assert.equal(await f.ask([theirs.id]), null);
  const stop = await f.ask([theirs.id, mine.id]);
  assert.ok(stop!.includes(mine.id));
  assert.ok(!stop!.includes(theirs.id) && !stop!.includes('别人的约定'));

  const [outdated, removed] = [f.add('失效的'), f.add('删掉的')];
  f.ks.supersedeEntry(outdated.id, { reason: '不对了' }, owner);
  f.ks.removeEntry(removed.id, owner);
  assert.equal(await f.ask([outdated.id, removed.id]), null);
  assert.deepEqual(
    f.recorded().map((x) => x.entryId),
    [mine.id],
  );
});

test('each stop is recorded with its entry, its session and its time, newest first, for the console to read; a command that went through is not, and nothing holds the command', async (t) => {
  const f = fixture(t);
  const [first, second] = [f.add('合并发布'), f.add('发布后通知')];
  await f.ask([first.id]);
  await f.ask([first.id]);
  f.clock.now += 1000;
  await f.ask([second.id], { process: 'p2' });
  const topic = (session: string, title: string) => ({ kind: 'topic', topicId: session, title, chatName: '研发群' });
  assert.deepEqual(f.recorded(), [
    { entryId: second.id, title: '发布后通知', session: 't2', actor: topic('t2', '查告警'), at: f.clock.now },
    { entryId: first.id, title: '合并发布', session: 't1', actor: topic('t1', '发布新版本'), at: f.clock.now - 1000 },
  ]);
  assert.deepEqual(
    f.recorded(`entryId=${first.id}`).map((x) => x.session),
    ['t1'],
  );
  assert.equal(f.recorded('limit=1').length, 1);
  // What was recorded stays when the entry goes.
  f.ks.removeEntry(second.id, owner);
  assert.equal(f.recorded()[0].title, '发布后通知');
});

test('turned off, nothing is stopped or recorded, also for an agent that started while it was on', async (t) => {
  const f = fixture(t);
  const { id } = f.add('合并发布');
  f.setting.on = false;
  assert.equal(await f.ask([id]), null);
  assert.deepEqual(f.recorded(), []);
});

test('long entries are cut to what an agent takes in one answer, and say how to read the rest', async (t) => {
  const f = fixture(t);
  const long = [f.add('很长的约定', { body: '长'.repeat(30000) }), f.add('也很长', { body: '文'.repeat(30000) })];
  const stop = await f.ask(long.map((x) => x.id));
  assert.ok(stop!.length < 10000, String(stop!.length));
  for (const { id } of long) assert.ok(stop!.includes(`norn knowledge read ${id}`));
});
