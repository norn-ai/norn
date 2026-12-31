import test from 'node:test';
import assert from 'node:assert/strict';
import { changeBinding } from '../feishu/platform.ts';
import { residentSetting } from '../testing/fixtures.ts';
import { colleague, residentGoals } from '../testing/resident-goals.ts';

// Changes, turns, days, failures, restarts and changes of who is responsible, in an order that a seed picks. Whatever the order, the resident
// is told every change of its goals once in a turn that got through, never one of its own, at most one daytime overview a day, and
// nothing while it works. While it is free and the owner answers, no change waits longer than the five minutes between two wakes and the ten
// minutes that a wake waits for the quiet, even when the changes never stop.

// Mulberry32: a run repeats with its seed.
function randomOf(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Mark = { goal: string; own: boolean; told: boolean; at: number };

for (const seed of [1, 2, 3, 4, 5, 6]) {
  test('every change is told once and only daytime wakes give overviews, seed ' + seed, async (t) => {
    const g = await residentGoals(t);
    const { f } = g;
    const random = randomOf(seed);
    const pick = <T>(from: T[]) => from[Math.floor(random() * from.length)];
    const steps: string[] = [];
    const marks = new Map<string, Mark>();
    const topics = new Map<string, string>();
    const goals: string[] = [];
    const overviews = new Set<string>();
    // The wake whose turn is under way, as the marks that it tells, and how many wakes were seen before it.
    let current: { marks: string[]; overview: boolean; day: string; agent: string } | undefined;
    let seen = 0;
    let seenByLeads = 0;
    let online = true;
    let made = 0;
    let waiting = 0;
    f.deps.online = () => online;

    const log = () => f.rt.log(f.m.id);
    const working = () => {
      const agent = g.running();
      return agent !== undefined && log().inTurn(agent);
    };
    const mark = (goal: string, own = false) => {
      const text = `<${++made}>`;
      marks.set(text, { goal, own, told: false, at: f.clock.now });
      waiting++;
      return text;
    };
    const addGoal = () => {
      const topic = g.workTopic('话题' + goals.length + made);
      const goal = g.goal('任务' + made, topic);
      topics.set(goal, topic);
      goals.push(goal);
    };
    // The marks that the wake text tells: the todos that are left and the question of an answer name marks that were told before.
    const marksOf = (text: string) =>
      text
        .replace(/^- .*$/gm, '')
        .replace(/完成待办 <\d+>/g, '')
        .match(/<\d+>/g) ?? [];
    const tell = (told: string[]) => {
      for (const text of told) {
        const x = marks.get(text)!;
        assert.ok(!x.told, text + ' was told twice');
        x.told = true;
      }
    };
    const over = (through: boolean) => {
      if (!current) return;
      if (through) {
        tell(current.marks);
        if (current.overview) {
          assert.ok(!overviews.has(current.day), 'one overview a day');
          overviews.add(current.day);
        }
      } else waiting += current.marks.length;
      current = undefined;
    };
    const look = (busy: boolean) => {
      // The turn of a lead does not fail here.
      const byLeads = g.leadWakes();
      for (const text of byLeads.slice(seenByLeads)) tell(marksOf(text));
      seenByLeads = byLeads.length;
      const wakes = g.wakes();
      if (wakes.length === seen) return;
      assert.equal(wakes.length, seen + 1);
      assert.ok(!busy && !current, 'the resident was free');
      const hour = new Date(f.clock.now).getHours();
      const text = wakes[seen++];
      const overview = text.startsWith('[Bridge] 每天的任务总览');
      if (overview) assert.ok(hour >= 10 && hour < 22, 'overview at ' + hour);
      assert.equal(text.includes('夜里'), hour < 9 || hour >= 22);
      assert.ok(!text.includes('条变化没有列出'), 'the model makes few enough changes for one input');
      current = {
        marks: marksOf(text),
        overview,
        day: new Date(f.clock.now).toDateString(),
        agent: g.agent(),
      };
      assert.equal(new Set(current.marks).size, current.marks.length);
      for (const x of current.marks) assert.ok(!marks.get(x)!.own, x + ' was made by the resident');
      waiting = 0;
    };
    const pass = async (minutes: number) => {
      const busy = working();
      await g.tick(minutes);
      // An agent that did not hand over its context in time is replaced in the middle of its turn.
      if (current && !log().inTurn(current.agent)) over(false);
      look(busy);
    };
    const endTurn = async () => {
      if (!working()) return;
      const wake = current !== undefined;
      await g.endTurn(wake && random() < 0.7 ? undefined : '好');
      over(true);
    };
    const own = () => ({ session: g.topic().session!, topicId: g.topic().id });

    const change = () => {
      const goal = pick(goals);
      g.change(goal, mark(goal));
    };
    const ask = () => {
      const goal = pick(goals);
      g.ask(goal, mark(goal), topics.get(goal));
    };
    const actions: [number, string, () => unknown][] = [
      [8, 'change', change],
      [5, 'ask', ask],
      [
        3,
        'own change',
        () => {
          const goal = pick(goals);
          g.db.edit(own(), goal, { head: mark(goal, true) });
        },
      ],
      [
        3,
        'a turn elsewhere',
        () => {
          const goal = pick(goals);
          const text = mark(goal);
          g.db.activity(topics.get(goal)!, { kind: 'turn', key: text, at: f.clock.now, text });
        },
      ],
      [
        3,
        'answer',
        () => {
          const goal = pick(goals);
          const todo = g.db.read(goal).todos.find((x) => !x.done);
          if (todo) g.db.finish(random() < 0.5 ? { owner: true } : colleague, goal, todo.id, mark(goal));
        },
      ],
      [
        1,
        'lead',
        () => {
          const goal = pick(goals);
          if (g.db.read(goal).leadTopicId) return;
          g.db.assign({ session: 'lead', topicId: topics.get(goal)! }, goal, topics.get(goal)!);
          // The lead reads the goal itself, so what nobody was told of until now is no news for it.
          for (const [text, x] of marks)
            if (x.goal === goal && !x.told && !current?.marks.includes(text)) marks.delete(text);
        },
      ],
      [2, 'no lead', () => g.db.assign({ owner: true }, pick(goals), null)],
      [
        1,
        'merge',
        () => {
          const [from, into] = [pick(goals), pick(goals)];
          if (from === into) return;
          g.db.merge({ owner: true }, from, into);
          goals.splice(goals.indexOf(from), 1);
          for (const x of marks.values()) if (x.goal === from) x.goal = into;
          addGoal();
        },
      ],
    ];
    const events: [number, string, () => unknown][] = [
      [12, 'end turn', endTurn],
      [
        2,
        'fail',
        async () => {
          if (!working()) return;
          await g.failTurn();
          over(false);
        },
      ],
      [
        1,
        'exit',
        async () => {
          const agent = g.running();
          if (agent === undefined) return;
          f.rt.stream(agent).exit();
          await f.commit();
          over(false);
        },
      ],
      [
        2,
        'message',
        async () => {
          if (!f.b.resident) return;
          await f.send({ messageId: 'om_' + steps.length, content: '进展如何' });
          await f.settle();
        },
      ],
      [2, 'online', () => (online = !online || random() < 0.6)],
      [
        2,
        'restart',
        async () => {
          await g.restart();
          loseReceipts();
        },
      ],
      [
        1,
        'resident',
        async () => {
          const on = Boolean(f.b.resident);
          if (on && random() < 0.6) return;
          changeBinding(f.b, { resident: on ? null : residentSetting }, f.store.data);
          await f.topics.residentSessions.bindingChanged(f.b);
          await f.commit();
          if (on) over(false);
        },
      ],
      [6, 'a few minutes', () => pass(pick([1, 2, 5, 12]))],
      [6, 'an hour', () => pass(pick([31, 70, 130]))],
      [2, 'long', () => pass(pick([300, 700]))],
    ];
    const weighted = (from: typeof actions) =>
      from.flatMap((action) => Array(action[0]).fill(action) as typeof actions);

    // The control plane may stop after a session took a wake and before that is recorded.
    const loseReceipts = () => {
      const acknowledge = g.db.ackWake.bind(g.db);
      g.db.ackWake = (input) => {
        if (random() < 0.7) acknowledge(input);
      };
    };
    loseReceipts();
    for (let i = 0; i < 4; i++) addGoal();
    try {
      for (let i = 0; i < 400; i++) {
        // Few enough changes wait that one input can list them all.
        const [, name, act] = pick(weighted(waiting < 8 ? [...actions, ...events] : events));
        steps.push(name);
        await act();
        if (name.endsWith('lead')) waiting++;
        if (name === 'merge') waiting += 5;
        await pass(0);
      }
      steps.push('drain');
      online = true;
      if (!f.b.resident) changeBinding(f.b, { resident: residentSetting }, f.store.data);
      for (const goal of goals) g.db.assign({ owner: true }, goal, null);
      for (let i = 0; i < 60; i++) {
        await endTurn();
        await pass(60);
      }
      await endTurn();
      const missing = [...marks].filter(([, x]) => !x.told && !x.own).map(([text]) => text);
      assert.deepEqual(missing, []);
      assert.ok(seen >= 8, 'the run woke the resident often enough to say something: ' + seen);

      steps.push('never quiet');
      const later = new Date(f.clock.now);
      later.setDate(later.getDate() + 1);
      // Exercise the same bound in the daytime and at night, away from the daily context handoff.
      later.setHours(seed % 2 ? 10 : 22, 30, 0, 0);
      await pass((later.getTime() - f.clock.now) / 60000);
      await endTurn();
      // Every question here is answered before it is due for long, and another one is open by then.
      const open: { goal: string; id: string; at: number }[] = [];
      const put = () => {
        const goal = pick(goals);
        const text = mark(goal);
        g.ask(goal, text, topics.get(goal));
        open.push({ goal, id: g.db.read(goal).todos.find((x) => x.text === text)!.id, at: f.clock.now });
      };
      const settle = () => {
        const { goal, id } = open.shift()!;
        g.db.finish({ owner: true }, goal, id, mark(goal));
      };
      put();
      for (let i = 0; i < 160; i++) {
        await pass(1.5);
        await endTurn();
        const late = [...marks].filter(([, x]) => !x.told && !x.own && f.clock.now - x.at > 17 * 60000);
        assert.deepEqual(late, [], 'told in time');
        if (open.length > 1 && f.clock.now - open[0].at > 5 * 60000) settle();
        else if (open.length < 2) put();
        else change();
      }
    } catch (e) {
      e.message += '\nsteps: ' + steps.join(', ');
      throw e;
    }
  });
}
