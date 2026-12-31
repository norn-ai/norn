import test from 'node:test';
import { assert, promptsOf, replyOf } from '../testing/fixtures.ts';
import { readoptFixture } from '../testing/readopt.ts';
import type { Topic } from './contracts.ts';

// A takeover of an agent that something cuts short (see Takeover in contracts.ts): the chat or the thread goes while the agent is taken
// over, a call to Feishu or to the session layer fails, the agent or the owner gives up in the middle, or the control plane stops. The
// agent is taken over whole or not at all, and the picker says which. In one variant the conversation goes on in its earlier topic, for
// which a result waits; in the other the agent gets a new topic, which shows its latest reply.

type Fixture = Awaited<ReturnType<typeof readoptFixture>>;

const restores = [true, false];
const what = (restored: boolean) => (restored ? 'a conversation that goes on in its topic' : 'a new topic');
const waiting = '等着的结果';
const latest = '之前的回复';

// 私聊 with the agent w2:p7, whose conversation goes on in an ended topic there, for which a result waits, when restored says so, and root,
// the message of an /adopt whose picker shows the agent.
async function offered(f: Fixture, restored: boolean) {
  let old: Topic | undefined;
  if (restored) {
    old = await f.ended('私聊');
    await f.hand(old.id, 'r1', waiting);
  }
  f.rt.replies['w2:p7'] = [{ seq: 1, text: latest }];
  f.start('w2:p7', { replySeq: 1 });
  const root = await f.say('私聊', '/adopt');
  f.replies.length = 0;
  f.updated.length = 0;
  return { old, root };
}

const pickerOf = (f: Fixture, root: string) => f.store.data.topics.find((x) => x.rootId === root)!.adopted!.picker;
// What the picker in the thread of root shows now, once it was drawn again.
const shown = (f: Fixture, root: string) => JSON.stringify(f.updated.findLast(([, id]) => id === pickerOf(f, root)));
const count = (f: Fixture, root: string, text: string) =>
  f.inThread(root).filter((card) => JSON.stringify(card).includes(text)).length;
const isHeld = (f: Fixture, ref: string) => f.rt.agents.find((x) => x.ref === ref)!.claimed;

async function chosen(f: Fixture, root: string, ref = 'w2:p7') {
  f.choose(root, ref);
  await Promise.all(f.topics.adoption.answering.values());
  await f.settle();
}

// The takeover of agent ref from the picker of root is whole: the topic is open with the agent, the picker says so, the thread heard it once, and
// what waited for the topic, or what the agent said last, came once.
async function assertWhole(f: Fixture, { old, root, ref = 'w2:p7' }: { old?: Topic; root: string; ref?: string }) {
  const t = f.holding(ref);
  assert.deepEqual([t.state, t.id === old?.id, t.rootId === root], ['open', Boolean(old), !old]);
  assert.deepEqual(f.openTopics(), [t.id]);
  assert.ok(shown(f, root).includes(old ? '已接回原来的话题' : '已接管'), shown(f, root));
  assert.equal(count(f, t.rootId, '已接管 machine-b 上的'), 1);
  assert.deepEqual([f.times(waiting), count(f, t.rootId, latest)], old ? [1, 0] : [0, 1]);
  const before = f.prompts(ref).length;
  await f.say('私聊', '继续', { rootId: t.rootId });
  assert.deepEqual(f.prompts(ref).slice(before), ['继续']);
  f.replies.length = 0;
  f.endTurn(ref, '好的');
  await f.commit();
  assert.deepEqual(f.inThread(t.rootId), [replyOf('好的').card]);
  // Nothing of it is done again later.
  f.updated.length = 0;
  await f.tick();
  await f.restartAsks();
  assert.deepEqual(
    [f.inThread(t.rootId).length, f.updated.filter(([, id]) => id === pickerOf(f, root)).length, f.times(waiting)],
    [1, 0, old ? 1 : 0],
  );
}

// No topic has w2:p7, which runs on in its terminal and got nothing.
function assertNotTaken(f: Fixture, old?: Topic) {
  assert.deepEqual([f.openTopics(), isHeld(f, 'w2:p7'), promptsOf(f).includes(waiting)], [[], false, false]);
  if (old) assert.equal(f.topic(old.id).state, 'closed');
}

const disable = (f: Fixture) => {
  f.chat('私聊').enabled = false;
  f.store.save();
};
const remove = (f: Fixture) => {
  const { id } = f.chat('私聊');
  f.store.data.bindings = f.store.data.bindings.filter((b) => b.id !== id);
  void f.topics.lifecycle.unbind(id);
};

for (const restored of restores) {
  test(`a chat that the owner disables while an agent is taken over for ${what(restored)} does not get it, and the picker says why; once the chat is enabled again the agent can be taken over`, async (t) => {
    const f = await readoptFixture(t);
    const { old, root } = await offered(f, restored);
    f.rt.on.claim = (params, own) => {
      disable(f);
      return own(params);
    };
    await chosen(f, root);
    assertNotTaken(f, old);
    assert.ok(shown(f, root).includes('这个聊天的绑定已停用或删除，没有接管 Agent'), shown(f, root));
    await f.tick();
    assertNotTaken(f, old);

    f.chat('私聊').enabled = true;
    // The agent runs on in its terminal. In the fake a reference names one attachment, so it goes by another from then on.
    f.rt.agents.find((x) => x.ref === 'w2:p7')!.ref = 'w2:p8';
    f.rt.replies['w2:p8'] = f.rt.replies['w2:p7'];
    await chosen(f, root, 'w2:p8');
    await assertWhole(f, { old, root, ref: 'w2:p8' });
  });

  test(`a chat that the owner unbinds while an agent is taken over for ${what(restored)} leaves the agent in its terminal and no topic behind`, async (t) => {
    const f = await readoptFixture(t);
    const { root } = await offered(f, restored);
    const topics = () => f.store.data.topics.filter((x) => x.adopted).length;
    f.rt.on.claim = (params, own) => {
      remove(f);
      return own(params);
    };
    await chosen(f, root);
    assert.deepEqual([isHeld(f, 'w2:p7'), promptsOf(f).includes(waiting)], [false, false]);
    await f.tick();
    await f.settle();
    assert.equal(topics(), 0);
  });

  // The control plane stops for good in the middle of a step: what the step called never answers. Then it starts again.
  const steps = {
    'before the agent is taken over': (f: Fixture, hang: Hang) => (f.sessions.open = hang()),
    'once the agent is taken over, before the topic has it': (f: Fixture, hang: Hang) =>
      (f.sessions.open = hang(f.sessions.open.bind(f.sessions))),
    'before the picker says it': (f: Fixture, hang: Hang) => (f.deps.updateCard = hang()),
    'once the picker says it': (f: Fixture, hang: Hang) => (f.deps.updateCard = hang(f.deps.updateCard)),
    'before the thread hears it': (f: Fixture, hang: Hang) => (f.deps.reply = hang()),
    'once the thread heard it': (f: Fixture, hang: Hang) => (f.deps.reply = hang(f.deps.reply)),
    'before the topic follows the session': (f: Fixture, hang: Hang) => (f.sessions.subscribe = hang()),
    ...(restored && {
      'before what waited goes to the session': (f: Fixture, hang: Hang) => (f.sessions.send = hang()),
      'once the session has what waited': (f: Fixture, hang: Hang) =>
        (f.sessions.send = hang(f.sessions.send.bind(f.sessions))),
    }),
  };
  for (const [when, stopAt] of Object.entries(steps)) {
    test(`a control plane that stops ${when} goes on with the takeover for ${what(restored)} when it is back`, async (t) => {
      const f = await readoptFixture(t);
      const { old, root } = await offered(f, restored);
      const { reply, updateCard } = f.deps;
      await new Promise<void>((stopped) => {
        const hang: Hang =
          (done?: (...args: any[]) => Promise<unknown>) =>
          async (...args: any[]) => {
            await done?.(...args);
            stopped();
            return new Promise<never>(() => {});
          };
        stopAt(f, hang);
        f.choose(root, 'w2:p7');
      });
      Object.assign(f.deps, { reply, updateCard });
      // The selection belongs to the session that already opened, even if its picker would have expired during the stop.
      if (when === 'once the agent is taken over, before the topic has it') f.later(60 * 60 * 1000);
      await f.restartAsks();
      assert.doesNotMatch(JSON.stringify(f.updated), /过期/);
      // Nothing was taken over yet, so the owner chooses again.
      if (when === 'before the agent is taken over') {
        assertNotTaken(f, old);
        await chosen(f, root);
      }
      await assertWhole(f, { old, root });
    });
  }

  for (const [how, gone] of Object.entries({ disabled: disable, unbound: remove })) {
    test(`a chat that is ${how} before the control plane is back does not get the agent that was being taken over for ${what(restored)}`, async (t) => {
      const f = await readoptFixture(t);
      const { old, root } = await offered(f, restored);
      const open = f.sessions.open.bind(f.sessions);
      await new Promise<void>((stopped) => {
        f.sessions.open = async (...args) => {
          await open(...args);
          stopped();
          return new Promise(() => {});
        };
        f.choose(root, 'w2:p7');
      });
      await f.restartAsks(() => gone(f));
      await f.tick();
      assert.deepEqual([isHeld(f, 'w2:p7'), promptsOf(f).includes(waiting), f.openTopics()], [false, false, []]);
      if (how === 'unbound') return assert.equal(f.store.data.topics.filter((x) => x.adopted).length, 0);
      if (old) assert.equal(f.topic(old.id).state, 'closed');
      assert.ok(shown(f, root).includes('这个聊天的绑定已停用或删除，没有接管 Agent'), shown(f, root));
    });
  }

  const failures = {
    'the session layer does not let the topic follow the session': (f: Fixture) => {
      const subscribe = f.sessions.subscribe.bind(f.sessions);
      f.sessions.subscribe = async () => {
        f.sessions.subscribe = subscribe;
        throw Error('database is locked');
      };
    },
    'Feishu is not connected as the picker is to say it': (f: Fixture) => {
      const { updateCard } = f.deps;
      f.deps.updateCard = async () => {
        f.deps.updateCard = updateCard;
        throw notConnected();
      };
    },
    'Feishu is not connected as the thread is to hear it': (f: Fixture) => {
      const { reply } = f.deps;
      f.deps.reply = async () => {
        f.deps.reply = reply;
        throw notConnected();
      };
    },
    ...(restored && {
      'the session does not take what waited': (f: Fixture) => {
        const send = f.sessions.send.bind(f.sessions);
        f.sessions.send = async () => {
          f.sessions.send = send;
          throw Error('database is locked');
        };
      },
    }),
  };
  for (const [when, fail] of Object.entries(failures)) {
    test(`an agent stays taken over for ${what(restored)} when ${when}, and the next tick does the rest`, async (t) => {
      const f = await readoptFixture(t);
      const { old, root } = await offered(f, restored);
      fail(f);
      await chosen(f, root);
      assert.equal(f.holding('w2:p7').state, 'open');
      assert.ok(!shown(f, root)?.includes('接管失败'), shown(f, root));
      await f.tick();
      await f.settle();
      await assertWhole(f, { old, root });
    });
  }
}

type Hang = (done?: (...args: any[]) => Promise<any>) => (...args: any[]) => Promise<never>;
const notConnected = () => Object.assign(Error('飞书未连接'), { code: 'app_not_connected' });

test('norn task bind that the control plane cuts off once the agent is taken over goes on when it is back', async (t) => {
  const f = await readoptFixture(t);
  f.start('w2:p7');
  const open = f.sessions.open.bind(f.sessions);
  await new Promise<void>((stopped) => {
    f.sessions.open = async (...args) => {
      await open(...args);
      stopped();
      return new Promise(() => {});
    };
    void f.api.run(f.m, 'bind', { agent: 'w2:p7', chat: '私聊', title: '接着做' });
  });
  await f.restartAsks();
  const bound = f.holding('w2:p7');
  assert.deepEqual([bound.state, bound.title, count(f, bound.rootId, '已接管 machine-b 上的')], ['open', '接着做', 1]);
  await f.say('私聊', '继续', { rootId: bound.rootId });
  assert.equal(f.prompts('w2:p7').at(-1), '继续');
});

test('norn task bind into a chat that is disabled meanwhile says why, and leaves the agent in its terminal', async (t) => {
  for (const restored of restores) {
    const f = await readoptFixture(t);
    const { old } = await offered(f, restored);
    f.rt.on.claim = (params, own) => {
      disable(f);
      return own(params);
    };
    await assert.rejects(
      f.api.run(f.m, 'bind', { agent: 'w2:p7', chat: '私聊', title: '接着做' }),
      /这个聊天的绑定已停用或删除，没有接管 Agent/,
    );
    assertNotTaken(f, old);
  }
});

test('a topic whose root message is withdrawn while its conversation is taken over again does not go on, and the next choice opens a new topic', async (t) => {
  const f = await readoptFixture(t);
  const { old, root } = await offered(f, true);
  f.rt.on.claim = (params, own) => {
    f.thread.withdrawn.push(old!.rootId);
    return own(params);
  };
  await chosen(f, root);
  assertNotTaken(f, old);
  assert.ok(
    shown(f, root).includes('原来的话题的第一条消息已撤回，没有接管 Agent。再试一次会新建话题'),
    shown(f, root),
  );
  await chosen(f, root);
  assert.deepEqual([f.holding('w2:p7').rootId, f.times(waiting), f.topic(old!.id).carry?.length], [root, 0, 1]);
});

test('an /adopt whose root message is withdrawn while the agent is taken over leaves the agent in its terminal', async (t) => {
  const f = await readoptFixture(t);
  const { root } = await offered(f, false);
  f.rt.on.claim = (params, own) => {
    f.thread.withdrawn.push(root);
    return own(params);
  };
  await chosen(f, root);
  assertNotTaken(f);
  assert.ok(shown(f, root).includes('这个话题的第一条消息已撤回，没有接管 Agent'), shown(f, root));
});

test('a picker that Feishu refuses to draw again says where the conversation goes on with a card in its thread', async (t) => {
  const f = await readoptFixture(t);
  const { old, root } = await offered(f, true);
  f.deps.updateCard = async () => {
    throw Object.assign(Error('飞书接口错误 230031：The card has expired.'), { code: 230031 });
  };
  await chosen(f, root);
  await f.tick();
  await f.settle();
  assert.deepEqual([f.holding('w2:p7').id, count(f, root, '已接回原来的话题'), f.times(waiting)], [old!.id, 1, 1]);
});

test('an agent that goes while it is taken over again leaves what waited in the topic for the next adoption', async (t) => {
  for (const when of ['as it is taken over', 'before the topic has it']) {
    const f = await readoptFixture(t);
    const { old, root } = await offered(f, true);
    if (when === 'as it is taken over')
      f.rt.on.claim = async (params, own) => {
        await own(params);
        f.rt.agents = f.rt.agents.filter((x) => x.ref !== 'w2:p7');
        throw Object.assign(Error('no agent w2:p7'), { code: 'agent_not_found' });
      };
    else {
      const open = f.sessions.open.bind(f.sessions);
      f.sessions.open = async (...args) => {
        f.sessions.open = open;
        const opened = await open(...args);
        f.rt.stream('w2:p7').exit();
        await f.runtimes.commit(f.m);
        return opened;
      };
    }
    await chosen(f, root);
    await f.commit();
    assert.deepEqual([f.topic(old!.id).state, f.openTopics(), f.times(waiting)], ['closed', [], 0], when);
    f.start('w2:p8');
    await f.adopt('私聊', 'w2:p8');
    assert.deepEqual([f.holding('w2:p8').id, f.times(waiting)], [old!.id, 1], when);
  }
});

test('a topic that ended before Feishu took what its thread was to hear of the takeover does not say it any more, and its picker still says who took the agent over', async (t) => {
  const f = await readoptFixture(t);
  const { old, root } = await offered(f, true);
  const { reply, updateCard } = f.deps;
  f.deps.reply = f.deps.updateCard = async () => {
    throw notConnected();
  };
  await chosen(f, root);
  assert.equal(f.holding('w2:p7').id, old!.id);
  Object.assign(f.deps, { reply, updateCard });
  await f.quit('w2:p7');
  await f.tick();
  await f.settle();
  assert.equal(f.topic(old!.id).state, 'closed');
  assert.deepEqual([count(f, old!.rootId, '被接管的 Agent 已退出'), count(f, old!.rootId, '已接管')], [1, 0]);
  assert.ok(shown(f, root).includes('已接回原来的话题'), shown(f, root));
});

test('/release in the thread of a topic while its conversation is taken over again comes too early to end it: the topic has the agent then, and the next /release ends it', async (t) => {
  const f = await readoptFixture(t);
  const { old, root } = await offered(f, true);
  f.rt.on.claim = async (params, own) => {
    await own(params);
    await f.topics.handle(f.deps.app('a'), f.chat('私聊'), {
      ...{ senderType: 'user', senderId: 'ou_user', rawContentType: 'text', messageId: 'om_early' },
      ...{ content: '/release', rootId: old!.rootId },
    } as Parameters<typeof f.topics.handle>[2]);
  };
  await chosen(f, root);
  assert.deepEqual([f.holding('w2:p7').id, f.topic(old!.id).state, f.times(waiting)], [old!.id, 'open', 1]);
  await f.say('私聊', '/release', { rootId: old!.rootId });
  assert.deepEqual([f.topic(old!.id).state, isHeld(f, 'w2:p7')], ['closed', false]);
});

test('of two pickers that are submitted at once for one agent, one takes it over and the other says that it is taken', async (t) => {
  const f = await readoptFixture(t);
  const { old, root } = await offered(f, true);
  const second = await f.say('私聊', '/adopt');
  f.choose(root, 'w2:p7');
  f.choose(second, 'w2:p7');
  await Promise.all(f.topics.adoption.answering.values());
  await f.settle();
  assert.deepEqual([f.openTopics(), f.times(waiting)], [[old!.id], 1]);
  const said = [root, second].map((x) => shown(f, x));
  assert.equal(said.filter((x) => x.includes('已接回原来的话题')).length, 1);
  assert.equal(said.filter((x) => x.includes('所选的 Agent 已被其他话题接管，请重新选择')).length, 1);
});

test('of two processes of one conversation that two pickers take over at once, one goes on in the topic and gets what waited, and the other gets a topic of its own', async (t) => {
  const f = await readoptFixture(t);
  const { old, root } = await offered(f, true);
  f.start('w2:p8');
  const second = await f.say('私聊', '/adopt');
  f.choose(root, 'w2:p7');
  f.choose(second, 'w2:p8');
  await Promise.all(f.topics.adoption.answering.values());
  await f.settle();
  const [one, other] = [f.holding('w2:p7'), f.holding('w2:p8')];
  assert.deepEqual(new Set([one.id, other.id]).size, 2);
  assert.ok([one.id, other.id].includes(old!.id));
  assert.equal(f.times(waiting), 1);
  assert.notEqual(f.topics.task(one), f.topics.task(other));
});
