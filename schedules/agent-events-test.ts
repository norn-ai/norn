import test from 'node:test';
import path from 'node:path';
import { JsonStore, type Log } from '../store/core.ts';
import { ScheduleEvents } from './events.ts';
import { scheduleSecretsState } from './storage.ts';
import { agentFixture, assert, direct } from '../testing/fixtures.ts';
import { readScheduleCard } from '../testing/schedule-cards.ts';

// The secrets of the event schedules in a state file of their own, as the entry layer will keep them in the state file of the control plane.
class SecretFile extends JsonStore<ReturnType<typeof scheduleSecretsState> & { logs: Log[] }> {
  constructor(dir: string) {
    super(dir, (saved) => ({
      scheduleSecrets: Array.isArray(saved.scheduleSecrets) ? saved.scheduleSecrets : [],
      logs: [],
    }));
  }
  readonly secrets = this.view(['scheduleSecrets'], []);
}

// The agent schedules of a topic fixture with the given binding, as server.ts has them, and the events of its schedules over a secret file
// of the fixture's directory; no task holds a link.
function eventsFixture(binding = direct) {
  const f = agentFixture({ binding });
  f.deps.updateCard = (...args) => f.topics.deps.updateCard(...args);
  const secrets = new SecretFile(path.join(f.dir, 'secrets')).secrets;
  const events = new ScheduleEvents(secrets, {
    schedules: f.schedules,
    holders: { holdersOf: () => [], deliver: async () => false },
    topics: f.topics,
    now: () => f.clock.now,
    every: 24 * 3600000,
  });
  return Object.assign(f, { events });
}

// The texts that the agents of the fixture were prompted with, in order.
const prompts = (f: ReturnType<typeof eventsFixture>) =>
  f.rt.calls.filter((c) => c[0] === 'prompt').map((c) => String((c[1] as { text: string }).text));

test("the agent of the owner's direct chat submits an event schedule through a card that says when it runs, what happens when nothing matches and its cooldown, never a secret; once confirmed, Bridge gives that agent the address and the secret once, and the thread says nothing of it", async () => {
  const f = eventsFixture();
  try {
    const t = await f.open('om_1');
    await f.settle();
    f.at('2026-11-06T10:00:00+08:00');
    f.replies.length = 0;
    const r = await f.call('add', {
      trigger: 'event',
      name: 'CI 通知',
      mode: 'none',
      cooldown: '5',
      idField: 'message.id',
    });
    const proposal = f.store.schedules.routing.proposal(t.id)!;
    assert.equal(r.proposal.trigger, 'event');
    assert.equal(r.proposal.name, 'CI 通知');
    const card = readScheduleCard(f.replies[0][3].card);
    assert.deepEqual(
      { title: card.title, subtitle: card.subtitle, template: card.template },
      { title: '确认自动化任务', subtitle: 'CI 通知 · 收到外部事件时', template: 'blue' },
    );
    assert.deepEqual(card.body.slice(0, 4), [
      '这个话题里的 Agent 提交了一个收到外部事件时触发的自动化任务，核对无误后点「确认」才会生效。',
      { fields: { 名称: 'CI 通知', 聊天: '个人助手' } },
      { fields: { 触发: '收到外部事件时', 冷却: '5 分钟' } },
      { fields: { 模式: '对不上时：不另外处理' } },
    ]);
    assert.ok(
      !card.body.some((e: unknown) => typeof e === 'object' && e !== null && 'panel' in e),
      'a schedule of mode none has no task',
    );

    assert.deepEqual(f.click(proposal.id, 'confirm'), { toast: { type: 'success', content: '自动化任务已生效' } });
    await f.drawn();
    const [s] = f.store.data.schedules;
    assert.deepEqual(
      [s.trigger, s.mode, s.name, s.cooldown, s.idField, s.createdBy],
      ['event', 'none', 'CI 通知', 5, 'message.id', { topicId: t.id, openId: 'ou_user' }],
    );
    const before = { prompts: prompts(f).length, replies: f.replies.length, updated: f.updated.length };
    await f.events.tick();
    await f.settle();
    const given = prompts(f).slice(before.prompts);
    assert.equal(given.length, 1);
    const [, secret] = given[0].match(/密钥 ([0-9a-f]{64})/)!;
    assert.match(given[0], new RegExp(`接收地址 /hooks/${s.id}`));
    assert.match(given[0], /BRIDGE_URL/);
    assert.equal(f.replies.length, before.replies);
    assert.equal(f.updated.length, before.updated);
    // The secret works, and it is given only once.
    const head = f.events.authorize(s.id, 'Bearer ' + secret);
    if ('answer' in head) assert.fail(`the secret was refused: ${head.answer.status}`);
    assert.equal(f.events.receive(head.schedule, Buffer.from('{}')).status, 202);
    await f.events.tick();
    await f.settle();
    assert.equal(prompts(f).length, before.prompts + 1);
    assert.ok(!JSON.stringify(f.store.data.schedules).includes(secret));
    assert.ok(!JSON.stringify(f.store.data.logs).includes(secret));
  } finally {
    f.events.stop();
    f.close();
  }
});

test('an agent of a group cannot submit an event schedule, whose secret its replies would show to the people of the group', async () => {
  const f = eventsFixture({});
  try {
    await f.open('om_1');
    await f.settle();
    await assert.rejects(f.call('add', { trigger: 'event', name: 'CI 通知', mode: 'none' }), /私聊/);
    assert.equal(f.store.schedules.routing.proposal(f.store.data.topics[0].id), undefined);
  } finally {
    f.events.stop();
    f.close();
  }
});

test('a click on the card of an event schedule after it expired says that the automation task did not take effect', async () => {
  const f = eventsFixture();
  try {
    const t = await f.open('om_1');
    await f.settle();
    f.at('2026-11-06T10:00:00+08:00');
    await f.call('add', { trigger: 'event', name: 'CI 通知', mode: 'none' });
    const proposal = f.store.schedules.routing.proposal(t.id)!;
    f.at('2026-11-06T11:00:00+08:00');
    assert.deepEqual(f.click(proposal.id, 'confirm'), {
      toast: { type: 'info', content: '这张卡片已过期，自动化任务没有生效' },
    });
    await f.drawn();
    assert.deepEqual(f.store.data.schedules, []);
  } finally {
    f.events.stop();
    f.close();
  }
});
