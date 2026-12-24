import test from 'node:test';
import { assert } from '../testing/fixtures.ts';
import { OwnerWaits, foundIn } from './owner-waits.ts';
import type { Found } from './owner-waits.ts';
import type { DraftWait, OnOwner } from './waiting.ts';

// How the sources of what waits on the owner are read together (see owner-waits.ts), over sources that hold what a test gives them: a source
// is what the module finds or, as a function, how it fails. What the modules themselves find is tested with each of them, and the sources
// of the control plane in server/api-pending-test.ts.

const draft = (draftId: string) => ({ kind: 'draft', draftId }) as DraftWait;
const nothing = { items: [], unread: [] };
type Finds = Found<OnOwner> | (() => never);
const find = (source: Finds) => async () => (typeof source === 'function' ? source() : source) as Found<any>;

function reading(sources: { topics: Finds; asks: Finds; drafts: Finds }) {
  const logged: string[] = [];
  const waits = new OwnerWaits({
    topicViews: {
      waitingAgents: () => find(sources.topics)(),
      openInDirectChats: find(nothing),
      unansweredAsks: find(nothing),
    },
    asks: { waitingAgents: () => find(sources.asks)(), unanswered: find(nothing) },
    messages: { waitingDrafts: () => find(sources.drafts)() },
    agentSchedules: { waitingProposals: find(nothing) },
    log: (line) => logged.push(line),
  });
  return { waits, logged };
}

const broken = () => {
  throw Error('disk I/O error');
};

test('a source that fails or that could not read some of its records takes nothing from the others, and is named once however many sources give its kind of item', async () => {
  const { waits } = reading({ topics: broken, asks: broken, drafts: { items: [draft('a')], unread: ['b：坏的'] } });
  assert.deepEqual(await waits.onOwner(), { items: [draft('a')], missing: ['Agent 的请求', '待发消息'] });
  assert.deepEqual(await waits.ownerOn(), { items: [], missing: [] });
});

test('what cannot be read is logged when it begins, not at every reading, and again when it comes back after it was read', async () => {
  const sources: Parameters<typeof reading>[0] = { topics: nothing, asks: nothing, drafts: broken };
  const { waits, logged } = reading(sources);
  await waits.onOwner();
  await waits.onOwner();
  assert.equal(logged.length, 1);
  assert.match(logged[0], /待发消息.*disk I\/O error/);
  sources.drafts = nothing;
  await waits.onOwner();
  assert.equal(logged.length, 1);
  sources.drafts = broken;
  await waits.onOwner();
  assert.equal(logged.length, 2);
});

test('a record that cannot be read costs no other its items, and is named with the reason', async () => {
  const found = await foundIn(
    [1, 2, 3],
    (n) => `记录 ${n}`,
    (n) => {
      if (n === 2) throw Error('坏的');
      return [n, n * 10];
    },
  );
  assert.deepEqual(found, { items: [1, 10, 3, 30], unread: ['记录 2：坏的'] });
});
