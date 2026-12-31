import test from 'node:test';
import { refTo } from '../sessions/requests.ts';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  agentHistoryOf,
  askFixture,
  assert,
  bash,
  coded,
  cotPath,
  refOf,
  replyOf,
  webapp,
} from '../testing/fixtures.ts';
import { waitingLines } from '../tasks/waiting-lines.ts';
import { saveAgentConfig } from '../capabilities/agent-configs.ts';
import { identify } from '../capabilities/commands.ts';
import { topicConsumer } from '../topics/topics.ts';

// Background asks: norn task ask without a chat, which a session of its own runs (see asks/asks.ts), over the machine event source of the
// fixture's runtime f.rt. The asking topic is f.t, whose agent is a1; the agent of the first ask is a2, the next a3, and so on.

type Fixture = Awaited<ReturnType<typeof askFixture>>;

const hours = (n: number) => n * 3600000;
const days = (n: number) => n * 24 * 3600000;

// What the asker reads of what happened in ask id (see sessions/handoff.ts).
const fact = (id: string, words: string, title = '评审 MR') => `[Bridge] 会话「${title}」（ID ${id}）${words}`;

// The agent of the asking topic is at work on a turn, which what comes back goes into at once.
async function makeBusy(f: Fixture) {
  const agent = f.agentOf('a1');
  f.rt.stream(agent.ref).terminalTurn();
  await f.commit();
}
// The agent of the asking topic ends its turn, which has no reply of its own. The second commit shows that no reply is still to come, so
// that whatever would still be given to the agent has been given.
async function free(f: Fixture) {
  f.endTurn('a1');
  await f.commit();
  await f.commit();
}
// What the agent of the asking topic got from other sessions, one text each: what is handed over together is one prompt, one text to a
// paragraph.
const handedOver = (f: Fixture) => f.prompts('a1').flatMap((prompt) => prompt.split('\n\n'));
// The agent of the asking topic is at work, and asks in the background; resolves to the id of the ask once its agent has the request.
async function askAway(f: Fixture, request: object = {}) {
  await makeBusy(f);
  const answer = await f.ask({ chat: undefined, ...request });
  await f.settle();
  return answer.topicId;
}
const askOf = (f: Fixture, id: string) => f.store.data.asks.find((a) => a.id === id)!;
const removed = (f: Fixture) => f.dropped.map((d) => (d[1] as { topicId: string }).topicId);
// Waits until condition holds, for work that never settles as a whole, such as a start that is held.
async function until(condition: () => boolean) {
  for (let round = 0; round < 1000 && !condition(); round++) await new Promise((resolve) => setImmediate(resolve));
  assert.ok(condition(), 'the condition never came true');
}
// Holds the next start of an agent until the returned function lets it go on, also when that comes before the start.
function holdStart(f: Fixture) {
  let open = false;
  let waiting: (() => void) | undefined;
  f.rt.on.start = (params, run) =>
    new Promise((resolve) => {
      const go = () => resolve(run(params));
      if (open) go();
      else waiting = go;
    });
  return () => {
    open = true;
    waiting?.();
  };
}

test('norn task ask without a chat answers before the agent is ready, with the id of a background ask; its agent gets the request tagged as from the asking agent, in a session of that id and a workspace of its own, under the group 后台调用; nothing goes to Feishu and no topic is made', async () => {
  const f = await askFixture();
  try {
    const release = holdStart(f);
    const answer = await f.ask({ chat: undefined, agentConfig: '评审用' });
    const [ask] = f.store.data.asks;
    assert.deepEqual(answer, { topicId: ask.id, title: '评审 MR', background: true, agentConfig: '评审用' });
    assert.deepEqual(f.prompts('a2'), []);
    release();
    await f.settle();
    const session = await f.sessions.get(ask.id);
    assert.deepEqual(
      [session.spec.title, session.spec.labels, session.spec.agent.start.group],
      ['评审 MR', { plugin: 'ask' }, '后台调用'],
    );
    assert.deepEqual(f.prompts('a2'), ['[发起话题的 Agent] 请评审 MR !12']);
    assert.equal((f.prepared.at(-1)![1] as { topicId: string }).topicId, ask.id);
    assert.deepEqual(f.store.data.topics, [f.t]);
    assert.deepEqual(f.feishu(), []);
    assert.equal(f.asks.askOf(identify(f.sessions, f.m, { process: 'a2' }))?.id, ask.id);
  } finally {
    f.close();
  }
});

test('a background ask whose machine stays cut off from herdr for 30 seconds is told once to the owners of its app, in their direct chat, and its asker hears nothing of it', async () => {
  const f = await askFixture();
  // The apps and chats that the topics posted to outside a thread, as the owners' direct chats.
  const told: string[][] = [];
  const send = f.deps.send;
  f.deps.send = async (...args) => {
    told.push([args[0].id, args[1]]);
    return send(...args);
  };
  try {
    const id = await askAway(f);
    await free(f);
    const before = handedOver(f);
    f.rt.down = coded('runtime_unreachable', 'norn 客户端与 herdr 断开连接');
    f.sessions.unavailable('m', 'runtime_unreachable', 'norn 客户端与 herdr 断开连接');
    f.later(30000);
    await f.tick();
    await f.tick();
    // The fixture binds the direct chat oc_dm of the owner with that app.
    assert.deepEqual(told, [[askOf(f, id).appId, 'oc_dm']]);
    assert.deepEqual(handedOver(f), before);
  } finally {
    f.close();
  }
});

test('every outcome of what the asking topic asked in the background reaches it once, with the line of its thread: a reply, a turn without one (as when a Codex fails on the request at once), an exit, a wait in the terminal, a request; it reaches the asking agent at once, also while that agent works on a turn, and a machine that is offline meanwhile is not one of them', async () => {
  const cases: [string, (f: Fixture, id: string) => Promise<void>, string][] = [
    [
      'a reply',
      async (f) => {
        f.endTurn('a2', '结论：通过');
        await f.commit();
      },
      '最终回复：\n结论：通过',
    ],
    [
      'a turn that ends without a reply',
      async (f) => {
        f.endTurn('a2');
        await f.commit();
        await f.commit();
      },
      '这一轮没有最终回复。',
    ],
    [
      'an agent that exits in the turn',
      async (f) => {
        f.rt.stream('a2').exit();
        await f.commit();
      },
      '没能处理交给它的输入：Agent 在这一轮中途退出了。',
    ],
    [
      'an agent that waits in its terminal',
      async (f) => {
        const agent = f.agentOf('a2');
        f.rt.stream(agent.ref).emit({ type: 'stuck' });
        await f.commit();
        await f.commit();
      },
      '停在终端里的确认上，在等人到终端里处理。',
    ],
    [
      'an agent that waits on a request',
      async (f) => {
        f.rt.requests.a2 = [bash];
        f.rt.stream(f.agentOf('a2').ref).open(1);
        await f.commit();
      },
      '在等一个权限请求的回答：Bash。',
    ],
  ];
  for (const [what, happens, words] of cases) {
    const f = await askFixture();
    try {
      const id = await askAway(f);
      await happens(f, id);
      assert.deepEqual(handedOver(f), [fact(id, words)], `${what}: at once, while the asking agent is busy`);
      await free(f);
      assert.deepEqual(handedOver(f), [fact(id, words)], `${what}: once`);
    } finally {
      f.close();
    }
  }
  const f = await askFixture();
  try {
    f.rt.on.prompt = () => {
      throw coded('client_offline', '机器 machine-b 的客户端不在线');
    };
    const id = await askAway(f);
    await f.waitForNotice();
    f.sessions.reconnect(f.m.id, f.rt.log(f.m.id).head(), () => {});
    await free(f);
    // The owner hears of the machine in person (see OutageNotices); the asking agent only gets what the ask comes to.
    assert.deepEqual(handedOver(f), []);
    await f.tick();
    f.endTurn('a2', '好了');
    await f.commit();
    await free(f);
    assert.deepEqual(handedOver(f), [fact(id, '最终回复：\n好了')]);
  } finally {
    f.close();
  }
});

// That Bridge handed the agent what came of its background ask tells the owner nothing to do: the thread of the asking topic shows only
// what its agent replies to it.
test('the reply of a background ask reaches the asking agent, and the thread of the asking topic says nothing of the hand-over', async () => {
  const f = await askFixture();
  try {
    const id = await askAway(f);
    const posts = threadPosts(f);
    f.endTurn('a2', '结论：通过\n1. 缺测试');
    await f.commit();
    await free(f);
    assert.deepEqual(handedOver(f), [fact(id, '最终回复：\n结论：通过\n1. 缺测试')]);
    assert.deepEqual(posts, []);
  } finally {
    f.close();
  }
});

test('progress of a background ask reaches the asking agent when a turn ended without a reply or its agent exited, and the thread of the asking topic says nothing of the hand-over', async () => {
  const cases: [string, (f: Fixture) => Promise<void>][] = [
    [
      'a turn that ends without a reply',
      async (f) => {
        f.endTurn('a2');
        await f.commit();
        await f.commit();
      },
    ],
    [
      'an agent that exits in the turn',
      async (f) => {
        f.rt.stream('a2').exit();
        await f.commit();
      },
    ],
  ];
  for (const [what, happens] of cases) {
    const f = await askFixture();
    try {
      await askAway(f);
      const posts = threadPosts(f);
      await happens(f);
      await free(f);
      assert.equal(handedOver(f).length, 1, what);
      assert.deepEqual(posts, [], what);
    } finally {
      f.close();
    }
  }
});

// Records what the bots of fixture f post into the threads of topics from now on, as [message id, content], to tell which message a COT
// opened under.
function threadPosts(f: Fixture) {
  const posts: [string, { card: object }][] = [];
  const reply = f.topics.deps.reply;
  f.topics.deps.reply = async (a, chatId, rootId, content) => {
    const id = await reply(a, chatId, rootId, content);
    posts.push([id, content as { card: object }]);
    return id;
  };
  return posts;
}
// The messages that the COTs of the turns in fixture f opened under, in order.
const cotOrigins = (f: Fixture) =>
  f
    .feishu()
    .filter((o): o is { method: string; url: string; data: { origin_message_id: string } } =>
      Boolean(o && typeof o === 'object' && 'url' in o && o.url === cotPath && o.method === 'POST'),
    )
    .map((o) => o.data.origin_message_id);

test('a background ask that cannot start tells the asking agent, and the thread of the asking topic gets neither a line nor a COT for that turn, which answers no message of the thread', async () => {
  const f = await askFixture();
  try {
    f.fake.fail.prepare = Error('磁盘满了');
    const posts = threadPosts(f);
    const origins = cotOrigins(f).length;
    await askAway(f);
    await free(f);
    assert.match(handedOver(f).join('\n'), /没能处理交给它的输入：Agent 没能启动（磁盘满了）/);
    assert.deepEqual(posts, []);
    assert.equal(cotOrigins(f).length, origins);
  } finally {
    f.close();
  }
});

test('the reply of a background ask whose session closed while the asking agent waited on a request still reaches the asking agent once that is answered, without a word that the session ended, a line or a COT in the thread of the asking topic', async () => {
  const f = await askFixture();
  try {
    const id = await askAway(f);
    // Nothing is typed into an agent that waits on a request, so the reply waits while the session of the ask closes.
    const asker = f.agentOf('a1').ref;
    f.rt.requests.a1 = [bash];
    f.rt.stream(asker).open(bash.id);
    await f.commit();
    f.endTurn('a2', '结论：通过');
    await f.commit();
    await f.sessions.close(id);
    await f.settle();
    assert.deepEqual(handedOver(f), []);
    const posts = threadPosts(f);
    const origins = cotOrigins(f).length;
    f.rt.requests.a1 = [];
    f.rt.stream(asker).withdraw(bash.id);
    await f.commit();
    await free(f);
    assert.deepEqual(handedOver(f), [fact(id, '最终回复：\n结论：通过')]);
    assert.deepEqual(posts, []);
    assert.equal(cotOrigins(f).length, origins);
  } finally {
    f.close();
  }
});

test('what keeps a background ask from starting tells the asker once and leaves no session: no configuration online, a project that is gone, a workspace that cannot be prepared, an agent that cannot start or whose machine is offline; a workspace that the machine was asked to prepare is removed, also one whose preparation failed', async () => {
  // What the asker of ask id reads when the agent could not start, for the reason that detail matches.
  const startFailed = (id: string, detail: RegExp) =>
    new RegExp(`^\\[Bridge\\] 会话「评审 MR」（ID ${id}）没能处理交给它的输入：Agent 没能启动（${detail.source}）。$`);
  const cases: [string, (f: Fixture) => Promise<string>, RegExp, boolean][] = [
    [
      'no configuration online',
      async (f) => {
        for (const c of f.store.data.agentConfigs) c.machineId = 'm4';
        return askAway(f);
      },
      /.+/,
      false,
    ],
    [
      'a project that is gone',
      async (f) => {
        const { id } = await f.asks.ask({
          asker: { external: topicConsumer(f.t.id) },
          title: '评审 MR',
          text: '请评审 MR !12',
          binding: f.store.data.bindings.find((b) => b.id === 'dm')!,
          projectId: 'gone',
        });
        await f.settle();
        return id;
      },
      /项目不存在/,
      false,
    ],
    [
      'a workspace that cannot be prepared',
      async (f) => {
        f.fake.fail.prepare = Error('磁盘满了');
        return askAway(f);
      },
      /磁盘满了/,
      true,
    ],
    [
      'an agent that cannot start',
      async (f) => {
        f.rt.on.start = () => {
          throw Error('herdr 没有响应');
        };
        return askAway(f);
      },
      /.*herdr 没有响应.*/,
      true,
    ],
    [
      'a machine that is offline at the start',
      async (f) => {
        f.rt.on.start = () => {
          throw coded('client_offline', '机器 machine-b 的客户端不在线');
        };
        return askAway(f);
      },
      /.*machine-b 的客户端不在线.*/,
      true,
    ],
  ];
  for (const [what, happens, detail, askedForWorkspace] of cases) {
    const f = await askFixture();
    try {
      await makeBusy(f);
      const id = await happens(f);
      const told = handedOver(f);
      assert.equal(told.length, 1, `${what}: at once, while the asking agent is busy`);
      assert.match(told[0], startFailed(id, detail), what);
      const failed = (await f.asks.view()).find((x) => x.id === id)!;
      assert.match(failed.error!, detail, what);
      assert.deepEqual(await f.sessions.list({ labels: { plugin: 'ask' } }), [], what);
      assert.equal(askOf(f, id).state, 'failed', what);
      await f.tick();
      assert.deepEqual(removed(f), askedForWorkspace ? [id] : [], what);
      await free(f);
      await f.tick();
      assert.equal(handedOver(f).length, 1, what);
    } finally {
      f.close();
    }
  }
});

test('an ask that the agent of a background ask makes hands its outcomes to the session of the ask that it works in, as inputs of that session, and what that agent writes on them reaches the topic whose request it was working on, also across a restart', async () => {
  const f = await askFixture();
  try {
    const outer = await askAway(f);
    const release = holdStart(f);
    const inner = await f.api.run(f.m, 'ask', { agent: 'a2', title: '二审', text: '帮我再看一遍' });
    assert.deepEqual(inner, { topicId: f.store.data.asks[1].id, title: '二审', background: true });
    // The asker of the inner ask is the session of the outer ask, which follows the inner one, and whose own asker, the topic, follows it in
    // turn: so what the outer agent writes on the answer reaches the topic, however its turns fall.
    await until(() => f.rt.calls.filter((c) => c[0] === 'start').length === 2);
    assert.deepEqual([askOf(f, inner.topicId).state, askOf(f, inner.topicId).asker], ['starting', { session: outer }]);
    release();
    await f.settle();
    assert.deepEqual(f.prompts('a3'), ['[发起话题的 Agent] 帮我再看一遍']);
    f.endTurn('a2', '已经请人二审');
    await f.commit();
    await f.restartAsks();
    f.endTurn('a3', '二审通过');
    await f.commit();
    assert.deepEqual(f.prompts('a2').at(-1), fact(inner.topicId, '最终回复：\n二审通过', '二审'));
    f.endTurn('a2', '结论：通过');
    await f.commit();
    await free(f);
    assert.deepEqual(handedOver(f), [fact(outer, '最终回复：\n已经请人二审'), fact(outer, '最终回复：\n结论：通过')]);
  } finally {
    f.close();
  }
});

// The asker of a background ask is the default consumer of its session: it gets the final reply of the turn that the agent writes once the
// help that it asked for came back, which answers no input of its own, whichever session the asking topic has by then.
test('the conclusion that a background ask writes once its helper answered reaches the asking topic after the topic changed its session', async () => {
  const f = await askFixture();
  try {
    const outer = await askAway(f);
    const inner = await f.api.run(f.m, 'ask', { agent: 'a2', title: '二审', text: '帮我再看一遍' });
    await f.settle();
    f.endTurn('a2', '已经请人二审');
    await f.commit();
    await free(f);
    assert.deepEqual(handedOver(f), [fact(outer, '最终回复：\n已经请人二审')]);
    // The session of the asking topic ends, and the topic opens again on a new session for what comes back.
    await f.sessions.close(f.t.session!);
    await f.settle();
    f.endTurn('a3', '二审通过');
    await f.commit();
    assert.deepEqual(f.prompts('a2').at(-1), fact(inner.topicId, '最终回复：\n二审通过', '二审'));
    f.endTurn('a2', '结论：通过');
    await f.commit();
    await f.commit();
    assert.equal(f.t.state, 'open');
    assert.deepEqual(f.prompts(refOf(f, f.t)), [fact(outer, '最终回复：\n结论：通过')]);
  } finally {
    f.close();
  }
});

// Whoever starts a turn of a background ask, its final reply is what the ask concluded, and its asker gets it: here someone typed into the
// terminal of its agent.
test('the final reply of a turn that someone typed into the terminal of a background ask reaches its asker', async () => {
  const f = await askFixture();
  try {
    const id = await askAway(f);
    f.endTurn('a2', '结论：通过');
    await f.commit();
    f.rt.stream('a2').terminalTurn();
    f.endTurn('a2', '补充：还要补一个测试');
    await f.commit();
    await f.commit();
    await free(f);
    assert.deepEqual(handedOver(f), [fact(id, '最终回复：\n结论：通过'), fact(id, '最终回复：\n补充：还要补一个测试')]);
  } finally {
    f.close();
  }
});

// A background ask that a release before this one opened has a session without a default consumer, and nothing else that hands its asker
// what the ask concludes on its own. When the asks start, each open ask that is no delegation makes its asker the default consumer of its
// session, which changes nothing for one that is already, so its later turns reach the asker once.
test('when the asks start, the asker of each open background ask gets what its session concludes, once however often they start', async () => {
  const f = await askFixture();
  try {
    const id = await askAway(f);
    f.endTurn('a2', '结论：通过');
    await f.commit();
    await free(f);
    await f.restartAsks(() => {
      const db = new DatabaseSync(path.join(f.dir, 'tasks.db'));
      db.prepare("update sessions set data = json_remove(data, '$.defaultConsumer') where id = ?").run(id);
      db.prepare('delete from session_subscriber_sessions where session = ?').run(id);
      db.prepare("delete from session_subscriptions where session = ? and consumer like 'topic:%'").run(id);
      db.close();
    });
    await f.restartAsks();
    f.rt.stream('a2').terminalTurn();
    f.endTurn('a2', '补充：还要补一个测试');
    await f.commit();
    await f.commit();
    await free(f);
    assert.deepEqual(handedOver(f), [fact(id, '最终回复：\n结论：通过'), fact(id, '最终回复：\n补充：还要补一个测试')]);
  } finally {
    f.close();
  }
});

// The asker of an ask is the default consumer of its session from the start (see Sessions.open). An asker that is a session that ended by
// then gets nothing of it, and the ask goes on all the same, as an outcome that the session layer hands a session that ended goes nowhere.
test('a background ask whose asker is a session that ended before the ask started still starts and takes the request', async () => {
  const f = await askFixture();
  try {
    const outer = await askAway(f);
    const release = holdStart(f);
    const inner = await f.api.run(f.m, 'ask', { agent: 'a2', title: '二审', text: '帮我再看一遍' });
    await until(() => f.rt.calls.filter((c) => c[0] === 'start').length === 2);
    await f.sessions.close(outer);
    release();
    await f.settle();
    assert.equal(askOf(f, inner.topicId).state, 'open');
    assert.deepEqual(f.prompts('a3'), ['[发起话题的 Agent] 帮我再看一遍']);
  } finally {
    f.close();
  }
});

// An ask that closes after 7 days without activity tells nothing to its asker when nothing that the asker gave it waits: a topic that asked
// and closed meanwhile stays closed, and no agent starts for it.
test('a background ask that closes after 7 days without activity, with no input that waits, tells its asker nothing and opens no asking topic that closed', async () => {
  const f = await askFixture();
  try {
    const id = await askAway(f);
    f.endTurn('a2', '结论：通过');
    await f.commit();
    await free(f);
    await f.sessions.close(f.t.session!);
    await f.settle();
    assert.equal(f.t.state, 'closed');
    const started = f.rt.started;
    f.later(days(7));
    await f.tick();
    await f.tick();
    assert.equal(askOf(f, id).state, 'closed');
    assert.equal(f.t.state, 'closed');
    assert.equal(f.rt.started, started);
    assert.deepEqual(handedOver(f), [fact(id, '最终回复：\n结论：通过')]);
  } finally {
    f.close();
  }
});

// What comes back of a helper that the agent of an ask asked names no consumer, and what comes of it is the asker's: here the agent exits
// in the turn on it.
test('the agent of a background ask that exits in the turn on what came back of its helper tells the asker of the ask that this input failed', async () => {
  const f = await askFixture();
  try {
    const outer = await askAway(f);
    const inner = await f.api.run(f.m, 'ask', { agent: 'a2', title: '二审', text: '帮我再看一遍' });
    await f.settle();
    f.endTurn('a2', '已经请人二审');
    await f.commit();
    f.endTurn('a3', '二审通过');
    await f.commit();
    assert.deepEqual(f.prompts('a2').at(-1), fact(inner.topicId, '最终回复：\n二审通过', '二审'));
    f.rt.stream('a2').exit();
    await f.commit();
    await free(f);
    assert.deepEqual(handedOver(f), [
      fact(outer, '最终回复：\n已经请人二审'),
      fact(outer, '没能处理交给它的输入：Agent 在这一轮中途退出了。'),
    ]);
  } finally {
    f.close();
  }
});

test('norn task ask --topic with the id of a background ask gives its agent the text, tagged by who sends it, and that sender alone gets its outcome; it is refused while the ask starts, after it ended, for a caller that may not send and from the ask itself', async () => {
  const f = await askFixture();
  try {
    const release = holdStart(f);
    await makeBusy(f);
    const { topicId: id } = await f.ask({ chat: undefined });
    await assert.rejects(
      f.again({ topic: id, text: '还有一件事' }),
      /后台会话「评审 MR」还在启动，等它回复以后再接着说/,
    );
    release();
    await f.settle();
    f.endTurn('a2', '第一轮');
    await f.commit();
    assert.deepEqual(await f.again({ topic: id, text: '再看看测试' }), {
      topicId: id,
      title: '评审 MR',
      background: true,
    });
    await f.settle();
    assert.equal(f.prompts('a2').at(-1), '[发起话题的 Agent] 再看看测试');
    f.endTurn('a2', '测试也没问题');
    await f.commit();
    await free(f);
    assert.deepEqual(handedOver(f), [fact(id, '最终回复：\n第一轮'), fact(id, '最终回复：\n测试也没问题')]);

    // A topic that did not ask: refused from a group, and from the owner's direct chat its own message goes in with its title and its
    // outcomes come back to it alone, not to the asker of the ask, here the session of the first ask, whose agent is a2.
    const { id: other } = await f.asks.ask({
      asker: { session: id },
      title: '别人的请求',
      text: '看一下日志',
      binding: f.store.data.bindings.find((b) => b.id === 'dm')!,
    });
    await f.settle();
    await assert.rejects(
      f.again({ topic: other, text: '我也想问' }),
      /群聊的话题里的 Agent 不能用 ask --topic 向没问过的话题发消息/,
    );
    f.b.chatType = 'p2p';
    f.endTurn('a3');
    await f.commit();
    await f.commit();
    await f.again({ topic: other, text: '我也想问' });
    await f.settle();
    assert.equal(f.prompts('a3').at(-1), `[来自话题「${f.t.title}」的 Agent] 我也想问`);
    f.endTurn('a3', '日志没问题');
    await f.commit();
    await f.again({ topic: other, text: '再看一处' });
    await f.settle();
    f.rt.stream('a3').exit();
    await f.commit();
    await free(f);
    const toOther = (texts: string[]) => texts.flatMap((p) => p.split('\n\n')).filter((text) => text.includes(other));
    assert.deepEqual(toOther(handedOver(f)), [
      fact(other, '最终回复：\n日志没问题', '别人的请求'),
      fact(other, '没能处理交给它的输入：Agent 在这一轮中途退出了。', '别人的请求'),
    ]);
    assert.deepEqual(toOther(f.prompts('a2')), [fact(other, '这一轮没有最终回复。', '别人的请求')]);

    // From the ask itself, and after the ask ended.
    await assert.rejects(
      f.api.run(f.m, 'continue', { agent: 'a2', topic: id, text: '自言自语' }),
      /不能把消息发给自己所在的话题/,
    );
    await f.sessions.close(id);
    await f.settle();
    assert.equal(askOf(f, id).state, 'closed');
    await assert.rejects(
      f.again({ topic: id, text: '还有' }),
      /后台会话「评审 MR」已经结束，不能接着说；需要的话用 norn task ask 重新提/,
    );
  } finally {
    f.close();
  }
});

test('a background ask goes on across a restart of the control plane: one cut in its start fails as interrupted and tells its asker, one whose session opened before its record said so gives the request once, and a reply that comes after the restart reaches the asker once', async () => {
  const f = await askFixture();
  try {
    holdStart(f);
    await makeBusy(f);
    const { topicId: cut } = await f.ask({ chat: undefined, title: '被打断的' });
    await until(() => f.rt.calls.some((c) => c[0] === 'start'));
    await f.restartAsks();
    await free(f);
    assert.deepEqual(handedOver(f), [
      fact(cut, '没能处理交给它的输入：Agent 没能启动（控制面重启时 Agent 还在启动，请求中断了）。', '被打断的'),
    ]);
    await f.tick();
    assert.deepEqual(removed(f), [cut]);

    const id = await askAway(f);
    // The record of the ask is as a stop right after its session opened and got the request would leave it.
    await f.restartAsks(() => {
      const ask = askOf(f, id);
      Object.assign(ask, { state: 'starting', text: '请评审 MR !12' });
      f.store.save();
    });
    assert.equal(askOf(f, id).state, 'open');
    // The start that was held never made an agent, so this ask's agent is a2.
    assert.deepEqual(f.prompts('a2'), ['[发起话题的 Agent] 请评审 MR !12']);
    await f.restartAsks();
    f.endTurn('a2', '结论：通过');
    await f.commit();
    // The session layer reads for the ask from where it got: when a stop came before it noted how far, what was read before the restart comes
    // again and is kept once.
    await f.restartAsks(() => {
      const db = new DatabaseSync(path.join(f.dir, 'tasks.db'));
      db.prepare('update session_consumer_cursors set seq = 0 where consumer = ?').run(`ask-${id}`);
      db.close();
    });
    await free(f);
    assert.deepEqual(handedOver(f).slice(1), [fact(id, '最终回复：\n结论：通过')]);
  } finally {
    f.close();
  }
});

test('what comes back to an asking topic whose session closed opens the topic again on a new session, whose agent gets it without a line in the thread', async () => {
  const f = await askFixture();
  try {
    const id = await askAway(f);
    await f.sessions.close(f.t.session!);
    await f.settle();
    assert.equal(f.t.state, 'closed');
    f.replies.length = 0;
    f.endTurn('a2', '结论：通过');
    await f.commit();
    assert.equal(f.t.state, 'open');
    assert.deepEqual(f.prompts(refOf(f, f.t)), [fact(id, '最终回复：\n结论：通过')]);
    assert.deepEqual(f.replies, []);
    assert.equal(askOf(f, id).state, 'open');
  } finally {
    f.close();
  }
});

test('what the agent of an asking topic says on what came back after its task ended still reaches the thread', async () => {
  const f = await askFixture();
  try {
    await askAway(f);
    f.tasks.end(f.store.links.idFor(f.t.id)!, 'achieved', '好了');
    f.endTurn('a2', '结论：通过');
    await f.commit();
    await free(f);
    assert.equal(handedOver(f).length, 1);
    f.replies.length = 0;
    f.says('a1', '收到，评审通过');
    f.endTurn('a1');
    await f.commit();
    await f.commit();
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [replyOf('收到，评审通过')],
    );
  } finally {
    f.close();
  }
});

for (const scenario of ['api only', 'member access revoked', 'missing opener'])
  test(`a background restart checks the recorded opener and current access: ${scenario}`, async () => {
    const f = await askFixture();
    try {
      const config = saveAgentConfig(f.store.capabilities, {
        ...f.config,
        model: 'restricted',
        permissionMode: 'dontAsk',
        allowedCommands: ['helper'],
        openToMembers: true,
      });
      // Exercise the stored opener directly. The task command rejects new requests from a member's agent.
      const asker = { external: topicConsumer(f.t.id) };
      const ask = await f.asks.ask({
        asker,
        title: '评审',
        text: '请评审',
        binding: f.store.data.bindings.find((b) => b.id === 'dm')!,
        agentConfigId: config.id,
        ...(scenario === 'member access revoked' && { opener: { id: 'ou_member', owner: false } }),
      });
      await f.settle();
      const original = f.launched.at(-1)!;
      assert.equal(original[1].model, 'restricted');
      f.fake.sessions.push('s-2');
      f.rt.stream('a2').emit({ type: 'resume', resume: 's-2' });
      f.endTurn('a2');
      f.rt.stream('a2').exit();
      await f.commit();
      saveAgentConfig(f.store.capabilities, {
        ...config,
        openToMembers: false,
        apiOnly: scenario === 'api only',
        model: 'new',
        permissionMode: 'bypassPermissions',
        allowedCommands: [],
      });
      await f.asks.continue(ask.id, asker, '[发起话题的 Agent]', '继续');
      await f.settle();
      const { allowedCommands, ...start } = original[1];
      const expected =
        scenario === 'missing opener' ? { ...start, model: 'new', permissionMode: 'bypassPermissions' } : original[1];
      assert.deepEqual(f.launched.at(-1), ['m', { ...expected, resume: 's-2' }]);
    } finally {
      f.close();
    }
  });

test('the agent of a background ask exits after 2 hours idle and starts again on its conversation for the next input; an ask without activity for 7 days closes, telling the asker of an input that waits, and its workspace is removed once its machine is online; its branch stays taken', async () => {
  const f = await askFixture();
  f.store.data.projects.push({ ...webapp, id: 'web', name: 'web' });
  try {
    const id = await askAway(f, { project: 'webapp' });
    assert.equal(askOf(f, id).branch, 'feat/add-login');
    f.rt.stream('a2').emit({ type: 'resume', resume: 'ses-2' });
    f.endTurn('a2', '好了');
    await f.commit();
    f.later(hours(2));
    await f.tick();
    assert.equal((await f.sessions.get(id)).status, 'suspended');
    f.store.data.agentConfigs.find((c) => c.id === askOf(f, id).agentConfigId)!.model = 'new';
    await f.again({ topic: id, text: '再看一遍' });
    await f.settle();
    assert.equal(f.launched.at(-1)![1].resume, 'ses-2');
    assert.equal(f.launched.at(-1)![1].model, 'new');
    assert.equal(f.prompts('a3').at(-1), '[发起话题的 Agent] 再看一遍');
    f.endTurn('a3', '还是好的');
    await f.commit();

    // A second ask in the project does not take the branch of the first.
    const second = await askAway(f, { project: 'webapp', title: '另一个' });
    assert.equal(askOf(f, second).branch, 'feat/add-login-2');

    // The machine goes offline as the last input is given, and stays so.
    f.rt.on.prompt = () => {
      throw coded('client_offline', '机器 machine-b 的客户端不在线');
    };
    await f.again({ topic: id, text: '最后一件事' });
    await f.settle();
    f.rt.down = coded('client_offline', '机器 machine-b 的客户端不在线');
    f.later(days(7));
    await f.tick();
    assert.equal(askOf(f, id).state, 'closed');
    assert.ok(!removed(f).includes(id));
    f.rt.down = undefined;
    f.sessions.reconnect(f.m.id, f.rt.log(f.m.id).head(), () => {});
    await free(f);
    // The old fixture finished the second agent early on a missed list. Without that synthetic exit
    // both asks expire offline and their closures replay in session creation order: the input that waits fails, which its asker hears
    // once, and nothing tells it that the session ended.
    assert.deepEqual(
      handedOver(f).filter((text) => text.endsWith('已经结束。')),
      [
        fact(id, '没能处理交给它的输入：会话已经结束。'),
        fact(second, '没能处理交给它的输入：会话已经结束。', '另一个'),
      ],
    );
    await f.tick();
    await f.tick();
    assert.ok(removed(f).includes(id));
    assert.deepEqual(askOf(f, id).releasing, undefined);
  } finally {
    f.close();
  }
});

test('a background ask that fails after routing named its branch, before its workspace was prepared, frees the name: the next ask that the model names the same gets it, and no machine is asked to remove anything', async () => {
  const f = await askFixture();
  f.store.data.projects.push({ ...webapp, id: 'web', name: 'web' });
  try {
    // The project is deleted while the model names the branch, so the start fails before the capability layer prepares the workspace.
    const model = f.fake.model;
    f.fake.model = (prompt) => {
      f.store.data.projects = f.store.data.projects.filter((p) => p.id !== 'web');
      f.fake.model = model;
      return model(prompt);
    };
    const failed = await askAway(f, { project: 'web' });
    await f.tick();
    assert.equal(askOf(f, failed).state, 'failed');
    const second = await askAway(f, { project: 'webapp', title: '另一个' });
    const workspaces = f.prepared.map((p) => p[1] as { topicId: string; branch?: string });
    assert.deepEqual(
      workspaces.filter((w) => w.topicId === failed || w.topicId === second).map((w) => [w.topicId, w.branch]),
      [[second, 'feat/add-login']],
    );
    assert.deepEqual(removed(f), []);
  } finally {
    f.close();
  }
});

test('the agent of a background ask reports with end on its session and lists targets; open, ask in a chat, list, bind, agents, history and waiting are refused with what to do instead', async () => {
  const f = await askFixture();
  try {
    const id = await askAway(f);
    const as = (op: string, fields: object = {}) => f.api.run(f.m, op, { agent: 'a2', ...fields });
    assert.deepEqual(await as('end', { outcome: 'achieved', reason: '评审完了' }), {
      ask: id,
      outcome: 'achieved',
      reason: '评审完了',
    });
    assert.deepEqual((await f.sessions.get(id)).report, { achieved: true, summary: '评审完了' });
    assert.ok((await as('targets')).configs.length > 0);
    await assert.rejects(
      as('bind', { chat: '评审群', title: '绑定' }),
      /这个 Agent 是另一个 Agent 在后台请来的，会随这个后台会话结束，不能绑定到话题/,
    );
    await assert.rejects(as('agents'), /后台会话里的 Agent 不能用 agents 和 history/);
    await assert.rejects(as('history', { target: f.t.id }), /后台会话里的 Agent 不能用 agents 和 history/);
    await assert.rejects(as('waiting'), /后台会话里的 Agent 不能用 norn task waiting/);
    assert.deepEqual(f.store.data.topics, [f.t]);
  } finally {
    f.close();
  }
});

test('the agent of a background ask may open a topic, list what it opened and ask in a chat, and what comes of them reaches the session of the ask', async () => {
  const f = await askFixture();
  try {
    const id = await askAway(f);
    const as = (op: string, fields: object = {}) => f.api.run(f.m, op, { agent: 'a2', ...fields });
    const opened = await as('open', { chat: '评审群', title: '修登录', prompt: '把登录修好' });
    const listed = await as('list');
    assert.deepEqual(
      listed.topics.map((t: { topicId: string }) => t.topicId),
      [opened.topicId],
    );
    const asked = await as('ask', { chat: '评审群', title: '二审', text: '帮我看一下' });
    await f.settle();
    // What the topic that the ask opened answers goes to the session of the ask, whose agent a2 reads it as a hand-off.
    const answering = f.store.data.topics.find((t) => t.id === asked.topicId)!;
    f.endTurn(refOf(f, answering), '看过了');
    await f.commit();
    f.endTurn('a2');
    await f.commit();
    await f.commit();
    assert.deepEqual(
      f.prompts('a2').filter((p) => p.includes('看过了')),
      [fact(asked.topicId, '最终回复：\n看过了', '二审')],
    );
    assert.equal(askOf(f, id).state, 'open');
  } finally {
    f.close();
  }
});

test('norn task waiting lists a background ask that has not answered, with its asker, until its outcome came; agents lists the agent of an ask under its id, and history reads its conversation, also after its session is gone', async () => {
  const f = await askFixture();
  try {
    const id = await askAway(f);
    const lines = async () => (await f.api.run(f.m, 'waiting', { agent: 'a1' })).ownerOn.items;
    assert.deepEqual(
      (await lines()).map((item) => [item.kind, item.topic, 'askers' in item && item.askers]),
      [['ask', { topicId: id, title: '评审 MR', chat: '' }, [{ topicId: f.t.id, title: f.t.title, chat: '个人助手' }]]],
    );
    f.rt.stream('a2').emit({ type: 'resume', resume: 'ses-2' });
    f.endTurn('a2', '结论：通过');
    await f.commit();
    assert.deepEqual(await lines(), []);

    const read: unknown[] = [];
    const history = agentHistoryOf(f, {
      readTranscript: async (_m, params) => {
        read.push(params);
        return { found: true, entries: [], incomplete: false };
      },
    });
    const { agents } = await history.agents(f.m, {});
    assert.deepEqual(
      agents.find((a) => a.id === id),
      {
        id,
        machine: 'machine-b',
        kind: 'Claude',
        status: '空闲',
        topic: { title: '评审 MR', chat: '后台', topicId: id, task: '进行中' },
      },
    );
    await history.history(f.m, { target: id });
    await f.sessions.close(id);
    await f.settle();
    f.later(days(8));
    await f.tick();
    await assert.rejects(f.sessions.get(id), { code: 'session_not_found' });
    await history.history(f.m, { target: id });
    const cwd = askOf(f, id).cwd;
    assert.deepEqual(read, [
      { kind: 'claude', sessionId: 'ses-2', cwd, limit: 10 },
      { kind: 'claude', sessionId: 'ses-2', cwd, limit: 10 },
    ]);
  } finally {
    f.close();
  }
});

test('the console lists a background ask with the title of its asker, how it stands, the report of its session and its times, also once it closed and its session is gone; its conversation is read where its session ran', async () => {
  const f = await askFixture();
  try {
    const id = await askAway(f);
    const viewOf = async () => (await f.asks.view()).find((a) => a.id === id)!;
    const started = await viewOf();
    assert.deepEqual(
      [started.title, started.askerTitle, started.bindingId, started.state, started.status],
      ['评审 MR', f.t.title, 'dm', 'open', 'working'],
    );
    await f.api.run(f.m, 'end', { agent: 'a2', outcome: 'achieved', reason: '评审完了' });
    f.rt.stream('a2').emit({ type: 'resume', resume: 'ses-2' });
    f.endTurn('a2', '结论：通过');
    await f.commit();
    const report = { achieved: true, summary: '评审完了' };
    assert.deepEqual((await viewOf()).report, report);
    const where = { machineId: askOf(f, id).machineId, kind: 'claude', conversation: 'ses-2', cwd: askOf(f, id).cwd };
    assert.deepEqual(await f.asks.transcriptOf(id), where);

    f.later(days(7));
    await f.tick();
    const closed = await viewOf();
    assert.deepEqual([closed.state, closed.report, closed.closedAt !== undefined], ['closed', report, true]);
    f.later(days(8));
    await f.tick();
    await assert.rejects(f.sessions.get(id), { code: 'session_not_found' });
    assert.deepEqual((await viewOf()).report, report);
    assert.deepEqual(await f.asks.transcriptOf(id), where);
  } finally {
    f.close();
  }
});

test('the console reads who asked each background ask, a topic or another background ask, while that is there, and which of them were delegated', async () => {
  const f = await askFixture();
  try {
    const relationsOf = async (id: string) => {
      const { asker, askerTitle, delegated } = (await f.asks.view()).find((a) => a.id === id)!;
      return { asker, askerTitle, delegated };
    };
    const byTopic = { asker: { topic: f.t.id }, askerTitle: f.t.title };
    const asked = await askAway(f);
    assert.deepEqual(await relationsOf(asked), { ...byTopic, delegated: undefined });
    const { topicId: delegated } = await f.api.run(f.m, 'delegate', {
      agent: 'a1',
      title: '修登录',
      text: '修好登录页',
    });
    await f.settle();
    assert.deepEqual(await relationsOf(delegated), { ...byTopic, delegated: true });
    const { topicId: nested } = await f.ask({ agent: 'a2', chat: undefined, title: '查日志', text: '查一下登录日志' });
    await f.settle();
    const byAsk = { asker: { ask: asked }, askerTitle: '评审 MR', delegated: undefined };
    assert.deepEqual(await relationsOf(nested), byAsk);
    // The topic of a removed binding is not there any more, while the record of an ask stays.
    f.t.going = true;
    assert.deepEqual(await relationsOf(asked), { asker: undefined, askerTitle: undefined, delegated: undefined });
    assert.deepEqual(await relationsOf(nested), byAsk);
  } finally {
    f.close();
  }
});

test('norn task waiting lists the agent of a background ask that waits in its terminal or on a request as waiting on the owner, naming the background session and what it waits on, until it goes on', async () => {
  const onOwner = async (f: Fixture) => {
    const view = await f.api.run(f.m, 'waiting', { agent: 'a1' });
    return waitingLines(view, Date.now())
      .split('\n\n')[0]
      .split('\n')
      .filter((line) => line.includes('后台会话'));
  };
  const f = await askFixture();
  try {
    const id = await askAway(f);
    assert.deepEqual(await onOwner(f), []);
    const agent = f.agentOf('a2');
    f.rt.stream(agent.ref).emit({ type: 'stuck' });
    await f.commit();
    await f.commit();
    assert.deepEqual(await onOwner(f), [
      `- 后台会话「评审 MR」（ID ${id}）的 Agent 正在终端里等待操作，要所有者到终端里处理。`,
    ]);
    f.rt.stream(agent.ref).terminalTurn();
    f.rt.requests.a2 = [bash];
    f.rt.stream(agent.ref).open(1);
    await f.commit();
    assert.deepEqual(await onOwner(f), [
      `- 后台会话「评审 MR」（ID ${id}）的 Agent 在等一个权限请求的回答（Bash），要所有者到终端里处理，或者在列出待处理事项的网页上回答（有这个网页时）。`,
    ]);
    f.rt.requests.a2 = [];
    f.rt.stream(agent.ref).withdraw(1);
    f.endTurn('a2', '结论：通过');
    await f.commit();
    assert.deepEqual(await onOwner(f), []);
  } finally {
    f.close();
  }
});

test('the requests of the agents of background asks and delegations wait for the owner, who answers each once: a second decision while the first is on its way, or after it, answers nobody', async (t) => {
  const f = await askFixture();
  t.after(f.close);
  const asked = await askAway(f);
  const { topicId: delegated } = await f.api.run(f.m, 'delegate', { agent: 'a1', title: '修登录', text: '修好登录页' });
  await f.settle();
  const refs = f.rt.agents.slice(-2).map((a) => a.ref);
  for (const ref of refs) {
    f.rt.requests[ref] = [bash];
    f.rt.stream(ref).open(1);
  }
  await f.commit();
  const listed = async () => (await f.asks.waitingAgents()).items.filter((wait) => wait.kind === 'request');
  const waits = await listed();
  assert.deepEqual(
    waits.map((wait) => [wait.topic.id, wait.session, wait.request.toolName, typeof wait.since]),
    [asked, delegated].map((id) => [id, id, 'Bash', 'number']),
  );
  assert.equal((await f.asks.waitingAgents()).items.length, waits.length);
  const answers = () => f.rt.calls.filter((c) => c[0] === 'answer').map((c) => [c[1].agent, c[1].answer.decision]);
  const [first, second] = waits.map(({ session, request }) => ({
    decide: (action: string) => f.asks.decide(session, refTo(request), { action }),
  }));
  const settled = { code: 'settled' };
  const onItsWay = first.decide('allow');
  await assert.rejects(first.decide('deny'), { code: 'request_answering' });
  await onItsWay;
  await assert.rejects(first.decide('deny'), { code: 'request_not_found' });
  await assert.rejects(second.decide('send'), { code: 'invalid_request' });
  assert.deepEqual(answers(), [[refs[0], 'allow']]);
  assert.deepEqual(
    (await listed()).map((wait) => wait.session),
    [delegated],
  );
  await f.sessions.close(delegated);
  await f.settle();
  await assert.rejects(second.decide('allow'), settled);
  assert.deepEqual(await listed(), []);
  assert.deepEqual(answers(), [[refs[0], 'allow']]);
});

test('a background completion reaches its asker once and never reopens a closed asker', async (t) => {
  const f = await askFixture();
  t.after(f.close);
  const id = await askAway(f);
  const log = f.rt.log(f.m.id);
  const turn = log.log.find((e) => e.process === 'a2' && e.type === 'turn.started')!;
  f.endTurn('a2', 'original');
  await f.commit();
  const complete = async (text: string) => {
    log.emit('a2', { type: 'turn.started', continuesTurnId: turn.turnId, deliveries: [] });
    log.endTurn('a2', undefined, text);
    await f.settle();
  };
  await complete('after');
  await free(f);
  assert.deepEqual(handedOver(f), [
    fact(id, '最终回复：\noriginal'),
    fact(id, '后台工作完成后的汇报 · 最终回复：\nafter'),
  ]);
  await f.sessions.close(f.t.session!);
  await f.settle();
  await complete('late');
  assert.equal(f.t.state, 'closed');
  assert.equal(f.rt.started, 2);
});

test('an ask reports consecutive turn errors once per cause and resumes delivery after recovery', async (t) => {
  const f = await askFixture();
  t.after(() => f.close());
  const id = await askAway(f);
  f.t.bindingId = 'dm';
  const log = f.rt.log(f.m.id);
  const again = async () => {
    await f.again({ topic: id, text: '继续' });
    await f.settle();
  };
  const finish = async (message: string, reply?: string, category = 'service') => {
    log.endTurn('a2', log.turnInput('a2'), reply, { error: { message, category } });
    await f.commit();
  };
  const failure = (error: string) =>
    fact(id, `这一轮没有完成。可以用 norn task ask --topic ${id} --text <内容> 再说一次。错误信息：${error}`);
  await finish('Model unavailable');
  assert.deepEqual(handedOver(f), [failure('Model unavailable')]);
  await again();
  await finish('Model unavailable');
  await again();
  await finish('Network unavailable');
  await again();
  await finish('Network unavailable', undefined, 'network');
  await again();
  await finish('Network unavailable', '已完成');
  await again();
  await finish('Network unavailable');
  assert.deepEqual(handedOver(f), [
    failure('Model unavailable'),
    failure('Network unavailable'),
    failure('Network unavailable'),
    fact(id, '最终回复：\n已完成'),
    failure('Network unavailable'),
  ]);
});

test('a nested ask receives a turn error directly and its own failed continuation reaches the original asker', async (t) => {
  const f = await askFixture();
  t.after(() => f.close());
  const id = await askAway(f);
  const helper = await f.api.run(f.m, 'ask', { agent: 'a2', title: '检查', text: '检查结果' });
  await f.settle();
  f.endTurn('a2');
  await f.commit();
  const log = f.rt.log(f.m.id);
  log.endTurn('a3', log.turnInput('a3'), undefined, { error: { message: 'Unavailable', category: 'service' } });
  await f.commit();
  assert.match(f.prompts('a2').at(-1)!, new RegExp('上游服务报错.*ask --topic ' + helper.topicId));
  log.endTurn('a2', log.turnInput('a2'), undefined, { error: { message: 'Connection lost', category: 'service' } });
  await f.commit();
  assert.match(f.prompts('a1').at(-1)!, new RegExp('上游服务报错.*ask --topic ' + id));
});

test('interrupted caller receives no turn error', async (t) => {
  const f = await askFixture();
  t.after(() => f.close());
  const id = await askAway(f);
  await f.sessions.interrupt(id);
  const log = f.rt.log(f.m.id);
  log.endTurn('a2', log.turnInput('a2'), undefined, { error: { message: 'private', category: 'network' } });
  await f.commit();
  assert.doesNotMatch(handedOver(f).join(' '), /private|网络错误|没有完成|--topic/);
});

test('group diagnostic hides the cause from the initiator', async (t) => {
  const f = await askFixture();
  t.after(() => f.close());
  await askAway(f);
  const log = f.rt.log(f.m.id);
  log.endTurn('a2', log.turnInput('a2'), undefined, { error: { message: 'private', category: 'network' } });
  await f.commit();
  assert.match(handedOver(f).join(' '), /网络错误/);
  assert.doesNotMatch(handedOver(f).join(' '), /private/);
});

test('a queued turn error loses the diagnostic when its private recipient gains a group follower', async (t) => {
  const f = await askFixture();
  t.after(() => f.close());
  await askAway(f);
  f.t.bindingId = 'dm';
  f.rt.requests.a1 = [bash];
  f.rt.stream('a1').open(bash.id);
  await f.commit();
  const log = f.rt.log(f.m.id);
  log.endTurn('a2', log.turnInput('a2'), undefined, { error: { message: 'private error', category: 'network' } });
  await f.commit();
  assert.deepEqual(handedOver(f), []);
  const group = { ...f.t, id: 'group', bindingId: 'b', subscribers: [] };
  f.store.data.topics.push(group);
  f.t.subscribers = [{ consumer: { external: 'topic:group' }, types: ['turn.ended'] }];
  f.rt.requests.a1 = [];
  f.rt.stream('a1').withdraw(bash.id);
  await f.commit();
  await free(f);
  assert.match(handedOver(f).join(' '), /网络错误/);
  assert.doesNotMatch(handedOver(f).join(' '), /private error/);
});

test('a nested turn error can reach a private background asker', async (t) => {
  const f = await askFixture();
  t.after(() => f.close());
  await askAway(f);
  const helper = await f.api.run(f.m, 'ask', { agent: 'a2', title: '检查', text: '检查结果' });
  await f.settle();
  f.t.bindingId = 'dm';
  f.endTurn('a2');
  await f.commit();
  const log = f.rt.log(f.m.id);
  log.endTurn('a3', log.turnInput('a3'), undefined, { error: { message: 'private error', category: 'network' } });
  await f.commit();
  assert.match(f.prompts('a2').at(-1)!, new RegExp('ask --topic ' + helper.topicId + '.*private error'));
});

test('an asker gets the ordinary no-reply notice before interrupt confirmation', async (t) => {
  const f = await askFixture();
  t.after(() => f.close());
  const id = await askAway(f);
  const ack = Promise.withResolvers<void>();
  f.rt.on.interrupt = () => ack.promise;
  const stop = f.sessions.interrupt(id);
  const log = f.rt.log(f.m.id);
  log.endTurn('a2', log.turnInput('a2'), undefined, { error: { message: 'quota', category: 'quota' } });
  await f.commit();
  assert.equal(handedOver(f).length, 1);
  assert.match(handedOver(f)[0], /这一轮没有最终回复。$/);
  ack.resolve();
  await stop;
  await f.commit();
  assert.equal(handedOver(f).length, 1);
  assert.match(handedOver(f)[0], /这一轮没有最终回复。$/);
});
