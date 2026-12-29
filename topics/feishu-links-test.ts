// Tests of feishu-links.ts: the links that open a topic in Feishu, and what is read of the root message of a topic for them.
import test from 'node:test';
import { assert } from '../testing/fixtures.ts';
import { FeishuLinks, feishuLink } from './feishu-links.ts';
import type { FeishuMessage } from '../feishu/thread-messages.ts';
import type { App } from '../feishu/contracts.ts';
import type { Topic } from './contracts.ts';

const topicOf = (id: string, fields: Partial<Topic> = {}) =>
  ({ id, appId: 'a', chatId: 'oc_chat', rootId: `om_${id}`, ...fields }) as Topic;
const threadUrl = (thread: string, position?: string) =>
  `https://applink.feishu.cn/client/thread/open?open_chat_id=oc_chat&open_thread_id=${thread}&openchatid=oc_chat&openthreadid=${thread}&thread_position=-1` +
  (position === undefined ? '' : `&root_position=${position}`);

// A FeishuLinks over a store with one Feishu app and the resident topics of residents; read answers the root message by its id, and reads
// records every read.
function linksOf(
  read: (messageId: string) => FeishuMessage | undefined | Promise<FeishuMessage | undefined>,
  { waitMs, residents = [] }: { waitMs?: number; residents?: string[] } = {},
) {
  const reads: string[] = [];
  const store = { data: { apps: [{ id: 'a', domain: 'feishu' } as App] }, residents: new Set(residents) };
  const links = new FeishuLinks(store as unknown as ConstructorParameters<typeof FeishuLinks>[0], {
    getMessage: async (_app, messageId) => {
      reads.push(messageId);
      return read(messageId);
    },
    ...(waitMs !== undefined && { waitMs }),
  });
  return { links, reads };
}

test('the link of a topic opens its thread and says where the root message is in the chat, when Feishu says that', async () => {
  const { links } = linksOf((id) =>
    id === 'om_t1' ? { thread_id: 'omt_1', message_position: '412' } : { thread_id: 'omt_2' },
  );
  assert.deepEqual(
    [...(await links.threadUrls([topicOf('t1'), topicOf('t2')]))],
    [
      ['t1', threadUrl('omt_1', '412')],
      ['t2', threadUrl('omt_2')],
    ],
  );
});

test('a topic without a thread, a resident topic, one whose app is gone and one without a root have no link, not that of the chat', async () => {
  const { links, reads } = linksOf(() => ({ message_position: '3' }), { residents: ['resident'] });
  const urls = await links.threadUrls([
    topicOf('new'),
    topicOf('resident'),
    topicOf('gone', { appId: 'removed' }),
    topicOf('rootless', { rootId: '' }),
  ]);
  assert.equal(urls.size, 0);
  assert.deepEqual(reads, ['om_new']);
});

test('a root message is read once when it says its thread, position and time, and again until it does', async () => {
  let answer: () => FeishuMessage | undefined = () => {
    throw Error('feishu api down');
  };
  const { links, reads } = linksOf(() => answer());
  const topic = topicOf('t1');
  assert.equal((await links.threadUrls([topic])).size, 0);
  answer = () => ({ message_position: '7' });
  assert.equal((await links.threadUrls([topic])).size, 0);
  answer = () => ({ thread_id: 'omt_1', create_time: '1700000000123' });
  assert.equal((await links.threadUrls([topic])).get('t1'), threadUrl('omt_1'));
  answer = () => ({ thread_id: 'omt_1', message_position: '7' });
  assert.equal((await links.threadUrls([topic])).get('t1'), threadUrl('omt_1', '7'));
  answer = () => ({ thread_id: 'omt_1', message_position: '7', create_time: '1700000000123' });
  assert.equal((await links.threadUrls([topic])).get('t1'), threadUrl('omt_1', '7'));
  assert.equal((await links.threadUrls([topic])).get('t1'), threadUrl('omt_1', '7'));
  assert.equal(reads.length, 5);
});

test('an incomplete answer that comes back after a complete one does not take its place', async () => {
  const answers: ((root: FeishuMessage) => void)[] = [];
  const { links, reads } = linksOf(() => new Promise<FeishuMessage>((resolve) => answers.push(resolve)));
  const topic = topicOf('t1');
  const first = links.threadUrls([topic]),
    second = links.threadUrls([topic]);
  answers[1]({ thread_id: 'omt_1', message_position: '7', create_time: '1700000000123' });
  await second;
  answers[0]({ thread_id: 'omt_1' });
  await first;
  assert.equal((await links.threadUrls([topic])).get('t1'), threadUrl('omt_1', '7'));
  assert.equal(reads.length, 2);
});

test('a topic whose binding is removed while the roots are read has no link', async () => {
  const gone = topicOf('gone'),
    kept = topicOf('kept');
  const { links } = linksOf((id) => {
    if (id === 'om_gone') gone.going = true;
    return { thread_id: 'omt_1' };
  });
  assert.deepEqual([...(await links.threadUrls([gone, kept])).keys()], ['kept']);
});

test('a link that cannot be built is left out and the others are given', async () => {
  // A lone surrogate, which encodeURIComponent rejects.
  const { links } = linksOf((id) => ({ thread_id: id === 'om_bad' ? '\ud800' : 'omt_1' }));
  assert.deepEqual([...(await links.threadUrls([topicOf('bad'), topicOf('good')])).keys()], ['good']);
});

test('the roots are read side by side, and those that are not read in time are left out, then kept for the next time', async () => {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  const { links, reads } = linksOf(
    async (id) => {
      if (id === 'om_slow') await held;
      return { thread_id: id.replace('om_', 'omt_'), message_position: '1', create_time: '1700000000123' };
    },
    { waitMs: 20 },
  );
  const topics = [topicOf('slow'), topicOf('fast')];
  assert.deepEqual([...(await links.threadUrls(topics))], [['fast', threadUrl('omt_fast', '1')]]);
  assert.deepEqual(reads, ['om_slow', 'om_fast']);
  release();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await links.threadUrls(topics)).get('slow'), threadUrl('omt_slow', '1'));
  assert.equal(reads.length, 2);
});

test('the console links the chat when the thread of a topic is not known', () => {
  assert.deepEqual(feishuLink({ domain: 'lark' } as App, topicOf('t1'), {}), {
    url: 'https://applink.larksuite.com/client/chat/open?openChatId=oc_chat',
    kind: 'chat',
  });
});
