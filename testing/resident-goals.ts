import path from 'node:path';
import type { TestContext } from 'node:test';
import { GoalMonitor } from '../goals/monitor.ts';
import { GoalStore } from '../goals/store.ts';
import { ownSettings } from '../settings/own-settings.ts';
import { Settings } from '../settings/settings.ts';
import type { Binding } from '../feishu/contracts.ts';
import type { UpstreamError } from '../machines/agent-runtime.ts';
import { silentReply } from '../sessions/silent-reply.ts';
import { allowed, assert, localTime, promptsTo, refOf, residentFixture } from './fixtures.ts';

const minute = 60000;
const isWake = (text: unknown) => String(text).includes(silentReply);
export const colleague = { session: 'other' };

// The direct chat of the owner with its resident, which takes over the goals without a lead: residentFixture with the goals, their monitor and
// the settings on the same state directory. It is 10:00 of day 7; the owner said good morning, and the resident is free.
export async function residentGoals(t: TestContext, { on = true, talked = true, binding }: Options = {}) {
  const f = residentFixture(binding);
  t.after(() => f.close());
  const file = path.join(f.dir, 'tasks.db');
  const settings = new Settings(file, { own: ownSettings, log: () => {} });
  if (on) settings.set('resident-goals', 'on', '所有者');
  const build = () => {
    const db = new GoalStore(
      file,
      () => f.clock.now,
      (message) => assert.fail(message),
      (session, input) => f.sessions.inputAcceptedAt(session, input),
    );
    const monitor = new GoalMonitor(db, {
      topics: f.topics,
      asks: { find: () => undefined, askOf: () => undefined, originTopic: () => undefined },
      refs: f.store.taskRefs,
      residents: () => settings.isOn('resident-goals'),
      log: (message) => assert.fail(message),
    });
    return { db, monitor };
  };
  const current = build();
  // Every agent that the resident ran as, in order.
  const agents: string[] = [];
  const topic = () => f.store.data.topics.filter((x) => f.store.residents.has(x.id)).at(-1)!;
  const agent = () => {
    const ref = refOf(f, topic());
    if (!agents.includes(ref)) agents.push(ref);
    return ref;
  };
  // The agent of the resident, or nothing while none runs, as after it exited.
  const running = () => {
    try {
      return topic()?.state === 'open' ? agent() : undefined;
    } catch {
      return undefined;
    }
  };
  const g = {
    f,
    settings,
    topic,
    agent,
    running,
    // The ten second tick of the control plane, after minutes.
    async tick(minutes = 0) {
      f.clock.now += minutes * minute;
      await f.tick();
      await current.monitor.tick();
      await f.commit();
      running();
    },
    // The same at hour:at of day.
    async tickAt(day: number, hour: number, at = 0) {
      f.clock.now = localTime(day, hour, at);
      await g.tick();
    },
    // 04:00 of day: the resident writes its handoff, and the agent of its new context has read the opening of the day.
    async newDay(day: number) {
      await g.tickAt(day, 4);
      await g.endTurn('没有未收尾的事');
      await g.endTurn('好');
    },
    // What the resident got about the goals, in order.
    wakes: () => agents.flatMap((ref) => promptsTo(f, ref)).filter(isWake),
    // The same of the leads of goals.
    leadWakes: () =>
      f.rt.calls
        .filter(([call, { agent: ref, text }]) => call === 'prompt' && !agents.includes(String(ref)) && isWake(text))
        .map((call) => String(call[1].text)),
    async endTurn(reply = silentReply) {
      f.endTurn(agent(), reply);
      await f.commit();
      await f.commit();
    },
    async failTurn(error: UpstreamError = { message: 'Quota exhausted', category: 'quota' }) {
      const log = f.rt.log(f.m.id);
      log.endTurn(agent(), log.turnInput(agent()), undefined, { error });
      await f.commit();
    },
    async restart() {
      // The binding that tests change is the one that the fixture sends messages of.
      await f.restart(() => f.store.save());
      f.store.data.bindings.splice(0, 1, f.b);
      Object.assign(current, build());
    },
    // A work topic of the owner in binding b, whose agent others stand for.
    workTopic(title: string, b: Binding = f.b, app = allowed) {
      return f.topics.newTopic(app, b, 'om_root_' + title, { title }).id;
    },
    goal(name: string, topicId?: string) {
      return current.db.create(colleague, { name, goal: name + '完成' }, topicId);
    },
    change: (goal: string, head: string) => current.db.edit(colleague, goal, { head }),
    ask: (goal: string, text: string, topicId?: string) =>
      current.db.add({ ...colleague, topicId }, goal, { who: { kind: 'owner' }, text, topicId }),
  };
  Object.defineProperties(g, {
    db: { get: () => current.db, enumerable: true },
    monitor: { get: () => current.monitor, enumerable: true },
  });
  if (talked) {
    await f.send({ messageId: 'om_morning', content: '早' });
    await f.settle();
    await g.endTurn('早上好');
  }
  await current.monitor.tick();
  return g as typeof g & { db: GoalStore; monitor: GoalMonitor };
}
type Options = { on?: boolean; talked?: boolean; binding?: Partial<Binding> };
