import test from 'node:test';
import { Store } from '../server/storage.ts';
import {
  assert,
  bash,
  cotLog,
  cotPath,
  notice,
  readyTopic,
  refOf,
  replyOf,
  requestTopic,
  residentFixture,
  taskView,
  type ApiRequest,
} from '../testing/fixtures.ts';
import type { SourceId } from '../machines/agent-runtime.ts';

type ReadyTopic = Awaited<ReturnType<typeof readyTopic>>;
// What the helpers below need of a fixture: its runtimes and its machine.
type Agents = Pick<ReadyTopic, 'rt' | 'm'>;

// Agent ref, a1 unless named, says text in the turn under way the way Claude and Antigravity report it: as progress, which only the end
// of the turn names the final reply. Returns the source id that the end of the turn names it by.
function progress(f: Agents, text: string, ref = 'a1'): SourceId {
  const sourceId = ['file', 'claude', ref, 'reply', null, text, null];
  f.rt.stream(ref).emit({ type: 'reply', text, phase: 'progress', sourceId });
  return sourceId;
}

// The turn under way of agent ref, a1 unless named, ends for reason, naming final its final reply, or none.
function endTurn(
  f: Agents,
  {
    reason = 'completed',
    final = null,
    ref = 'a1',
  }: { reason?: 'completed' | 'cancelled' | 'unconfirmed'; final?: SourceId | null; ref?: string } = {},
) {
  const input = f.rt.log(f.m.id).turnInput(ref);
  f.rt.stream(ref).emit({ type: 'turn.ended', reason, final, ...(input !== undefined && { input }) });
}

// The agent a1 starts a tool call, which the COT shows as a step.
function tool(f: Agents, call: string, name: string) {
  f.rt.stream('a1').emit({ type: 'tool', call, name, phase: 'start' });
}

// What the thread got from the agent: the markdown of each untitled card that is not a notice.
const threadTexts = (f: ReadyTopic) =>
  f.replies
    .map((r) => r[3].card)
    .filter((card) => !card.header && card.body.elements[0].tag === 'markdown')
    .map((card) => card.body.elements[0].content);

// What the COTs of the fixture showed, in order: a text the agent said as ['said', text], a step as ['step', tool name], and the end of a
// run as ['end', its event type].
const cotShows = (f: { api: ApiRequest[] }) =>
  cotLog(f).flatMap((entry) => {
    if (entry[0] !== 'update') return [];
    return (entry.slice(2) as [string, Record<string, any>][]).flatMap(([type, event]) => {
      if (type === 'TEXT_MESSAGE_CONTENT') return [['said', event.delta]];
      if (type === 'TOOL_CALL_START') return [['step', event.toolCallName]];
      if (type === 'RUN_FINISHED' || type === 'RUN_ERROR') return [['end', type]];
      return [];
    });
  });
const saidInCot = (f: { api: ApiRequest[] }) => cotShows(f).flatMap(([kind, text]) => (kind === 'said' ? [text] : []));

test('the progress of a turn goes into its COT as text in the order it came among the steps, not into the thread; the segment that the end of the turn names the final reply goes into the thread once, and the task log keeps every segment', async (t) => {
  const f = await readyTopic();
  t.after(f.close);
  progress(f, '先看看登录页的代码');
  tool(f, 't1', 'Read');
  progress(f, '找到原因了，是会话过期没有处理');
  const last = progress(f, '改好了，测试都通过了');
  await f.commit();
  assert.deepEqual(threadTexts(f), []);
  // A segment goes into the COT once the agent goes on: with a step or with the next segment. The newest waits.
  assert.deepEqual(cotShows(f), [
    ['said', '先看看登录页的代码'],
    ['step', 'Read'],
    ['said', '找到原因了，是会话过期没有处理'],
  ]);
  endTurn(f, { final: last });
  await f.commit();
  assert.deepEqual(threadTexts(f), ['改好了，测试都通过了']);
  assert.deepEqual(cotShows(f).slice(3), [['end', 'RUN_FINISHED']]);
  assert.deepEqual(
    taskView(f).outputs.map((o) => (o.body as { text: string }).text),
    ['先看看登录页的代码', '找到原因了，是会话过期没有处理', '改好了，测试都通过了'],
  );
  // Nothing waits any more: another commit posts nothing.
  await f.commit();
  assert.equal(threadTexts(f).length, 1);
});

test('a long segment is clipped in the COT, with its email-like text masked, while the task log keeps it whole', async (t) => {
  const f = await readyTopic();
  t.after(f.close);
  const long = '长'.repeat(600) + ' a@b.com';
  progress(f, 'dev@example.com 的提交');
  progress(f, long);
  progress(f, '结论');
  await f.commit();
  const [first, second] = saidInCot(f);
  assert.equal(first, 'dev＠example.com 的提交');
  assert.equal([...second].length, 500);
  assert.ok(second.startsWith('长'.repeat(499)) && second.endsWith('…'));
  assert.ok(taskView(f).outputs.some((o) => (o.body as { text: string }).text === long));
});

test('an image in the progress of a turn is not uploaded: the COT shows its caption and path, or a link to the web', async (t) => {
  const f = await readyTopic();
  t.after(f.close);
  progress(f, '画好了 ![图](/work/a.png)，参考 ![示意](https://example.com/b.png)，写法是 `![图](a.png)`');
  progress(f, '长'.repeat(480) + '`![图](a.png) 没有写完的代码在这里`');
  progress(f, '结论');
  await f.commit();
  assert.deepEqual(saidInCot(f), [
    '画好了 [图片：图，`/work/a.png`]，参考 [示意](https://example.com/b.png)，写法是 `![图](a.png)`',
    '长'.repeat(480) + '`[图片：图，`a.png`] 没有写完的代…',
  ]);
  assert.deepEqual(f.imageReads, []);
});

test('a reply that the agent marks final as it comes, as Codex does, goes into the thread at once, and the progress before it into the COT', async (t) => {
  const f = await readyTopic();
  t.after(f.close);
  progress(f, '先跑一遍测试');
  f.says('a1', '结论：测试通过');
  await f.commit();
  assert.deepEqual(threadTexts(f), ['结论：测试通过']);
  assert.deepEqual(saidInCot(f), ['先跑一遍测试']);
  f.endTurn('a1');
  await f.commit();
  assert.deepEqual(threadTexts(f), ['结论：测试通过']);
});

test('when the end of the turn names an earlier segment, which the COT shows already, that segment goes into the thread as the final reply, and the newest one into the COT', async (t) => {
  const f = await readyTopic();
  t.after(f.close);
  const conclusion = progress(f, '结论：可以合并');
  progress(f, '顺便清理了临时文件');
  await f.commit();
  assert.deepEqual(saidInCot(f), ['结论：可以合并']);
  endTurn(f, { final: conclusion });
  await f.commit();
  assert.deepEqual(threadTexts(f), ['结论：可以合并']);
  assert.deepEqual(saidInCot(f), ['结论：可以合并', '顺便清理了临时文件']);
});

// A turn that stops without saying which segment is its final reply: the newest segment may be the agent's last words, so the thread shows
// it as a reply, before what the thread says about the stop.
for (const [name, stop, after] of [
  ['is cancelled', (f: ReadyTopic) => endTurn(f, { reason: 'cancelled' }), notice('这一轮已取消。')],
  [
    'ends unconfirmed',
    (f: ReadyTopic) => endTurn(f, { reason: 'unconfirmed' }),
    notice('Agent 已结束本轮处理，无法确认是否完成。'),
  ],
  [
    'ends without a final reply',
    (f: ReadyTopic) => endTurn(f),
    notice('这一轮没有最终回复。你可以在话题里追问处理结果。'),
  ],
  [
    'ends as the agent exits',
    (f: ReadyTopic) => f.rt.stream('a1').exit(),
    notice('消息没有发给 Agent：Agent 在这一轮中途退出了'),
  ],
] as const) {
  test(`a turn that ${name} posts its held segment into the thread as a reply, before what the thread hears of it`, async (t) => {
    const f = await readyTopic();
    t.after(f.close);
    progress(f, '我先查了配置');
    progress(f, '还差最后一步，需要你确认要不要删旧表');
    await f.commit();
    f.replies.length = 0;
    stop(f);
    await f.commit();
    await f.commit();
    assert.deepEqual(f.replies[0][3], replyOf('还差最后一步，需要你确认要不要删旧表'));
    assert.deepEqual(f.replies[1][3], after);
    assert.deepEqual(saidInCot(f), ['我先查了配置']);
  });
}

test('a held segment goes into the thread when the session of the topic closes', async (t) => {
  const f = await readyTopic();
  t.after(f.close);
  progress(f, '我最后说的话');
  await f.commit();
  await f.sessions.close(f.t.session!);
  await f.commit();
  await f.settle();
  assert.deepEqual(threadTexts(f), ['我最后说的话']);
});

test('a held segment goes into the thread before the card of a request that the agent waits on, and before the notice that it waits in its terminal; the end of the turn that names it the final reply does not post it again', async (t) => {
  const f = await requestTopic(bash);
  t.after(f.close);
  const question = progress(f, '要我直接运行迁移脚本吗？');
  await f.commit();
  await f.openRequests(1);
  assert.deepEqual(threadTexts(f), ['要我直接运行迁移脚本吗？']);
  assert.equal(f.cards().length, 1);
  assert.ok(threadTexts(f).length < f.replies.length);
  assert.equal(f.replies[0][3].card.body.elements[0].content, '要我直接运行迁移脚本吗？');
  await f.withdrawRequest(1);
  progress(f, '需要你在终端里确认一下');
  f.rt.stream('a1').emit({ type: 'stuck' });
  await f.commit();
  await f.commit();
  const texts = f.replies.map((r) => r[3].card.body.elements[0].content ?? r[3].card.body.elements[0].text?.content);
  const asked = texts.indexOf('需要你在终端里确认一下');
  assert.ok(asked > 0);
  assert.match(texts[asked + 1], /正在终端里等待操作/);
  endTurn(f, { final: question });
  await f.commit();
  assert.deepEqual(threadTexts(f), ['要我直接运行迁移脚本吗？', '需要你在终端里确认一下']);
});

test('a segment held when the control plane restarts is still posted once when the turn names it the final reply', async (t) => {
  const f = await readyTopic();
  t.after(f.close);
  progress(f, '查了一下');
  const last = progress(f, '修好了');
  await f.commit();
  assert.deepEqual(new Store(f.dir).data.topics[0].segments?.length, 2);
  await f.restart();
  await f.commit();
  assert.deepEqual(threadTexts(f), []);
  endTurn(f, { final: last });
  await f.commit();
  await f.restart();
  await f.commit();
  assert.deepEqual(threadTexts(f), ['修好了']);
  assert.deepEqual(saidInCot(f), ['查了一下']);
  assert.equal(new Store(f.dir).data.topics[0].segments, undefined);
});

test('a held segment of a turn that never ended goes into the thread when the next turn starts', async (t) => {
  const f = await readyTopic();
  t.after(f.close);
  progress(f, '上一轮最后说的话');
  await f.commit();
  f.rt.stream('a1').emit({ type: 'turn.started' });
  await f.commit();
  assert.deepEqual(threadTexts(f), ['上一轮最后说的话']);
});

test('the resident shows its progress in the COT of the main flow of the direct chat and quotes the owner message with its final reply only', async (t) => {
  const f = residentFixture();
  t.after(f.close);
  await f.send({ messageId: 'om_1', content: '早' });
  await f.settle();
  const resident = f.store.data.topics[0];
  const ref = refOf(f, resident);
  f.endTurn(ref, '早上好');
  await f.commit();
  await f.commit();
  f.quotes.length = 0;
  f.posted.length = 0;
  f.api.length = 0;
  await f.send({ messageId: 'om_2', content: '帮我看看今天的日程' });
  await f.settle();
  progress(f, '先读一下日历', ref);
  const last = progress(f, '今天下午三点有评审会', ref);
  await f.commit();
  assert.deepEqual(
    f.api.filter((o) => o.method === 'POST' && o.url === cotPath).map((o) => o.data.reply_in_thread),
    [false],
  );
  assert.deepEqual(saidInCot(f), ['先读一下日历']);
  assert.deepEqual(f.quotes, []);
  endTurn(f, { final: last, ref });
  await f.commit();
  assert.deepEqual(f.quotes, [['a', 'oc_1', 'om_2', replyOf('今天下午三点有评审会')]]);
  assert.deepEqual(f.posted, []);
});

for (const silent of [true, false]) {
  test('progress after task end waits for a visible reply before reopening, silent=' + silent, async (t) => {
    const f = await readyTopic({ config: { kind: 'claude' } });
    t.after(f.close);
    f.endTurn('a1', '完成');
    await f.commit();
    f.replies.length = 0;
    const task = f.topics.task(f.t);
    f.tasks.end(task, 'achieved', '已交付');
    await f.topics.relay(f.t, { id: 'wake', text: '检查' });
    await f.settle();
    progress(f, '核对中');
    tool(f, 'read', 'Read');
    await f.commit();
    assert.equal(f.tasks.state(task), 'achieved');
    const final = progress(f, silent ? '[[NORN_SILENT]]' : '需要处理');
    endTurn(f, { final });
    await f.commit();
    assert.equal(f.tasks.state(task), silent ? 'achieved' : 'open');
    assert.deepEqual(threadTexts(f), silent ? [] : ['需要处理']);
  });
}
