import { allowed, askFixture, assert, claudeAgent, promptsOf } from './fixtures.ts';
import { topicConsumer } from '../topics/topics.ts';
import type test from 'node:test';
import type { ListedAgent } from '../runtimes/herdr/terminal.ts';
import type { Topic } from '../topics/contracts.ts';
import type { Click } from '../feishu/request-cards.ts';

// askFixture for the tests in which the owner quits an agent that a topic adopted, opens the same conversation again in a terminal and
// adopts it again. 私聊 is the direct chat of the owner, 评审群 and 个人助手 are groups.
export async function readoptFixture(t: test.TestContext) {
  const f = await askFixture();
  t.after(() => f.close());
  let sent = 0;
  const chat = (name: string) => f.store.data.bindings.find((b) => b.name === name)!;
  const topic = (id: string) => f.store.data.topics.find((x) => x.id === id)!;
  // The owner opens conversation session in a terminal, whose agent goes by ref; other fields are those of the agent as its machine lists it.
  const start = (ref: string, { machine = 'm', ...fields }: Partial<ListedAgent> & { machine?: string } = {}) => {
    const host = f.rt.hosts[machine] ?? f.rt;
    host.agents.push({ ...structuredClone(claudeAgent), ref, ...fields });
  };
  const quit = async (ref: string) => {
    f.rt.stream(ref).exit();
    await f.commit();
  };
  // The owner ends the takeover of the agent ref with /release in the thread of topic t. The agent runs on, and goes by next from then on: a
  // reference names one attachment in the fake.
  const release = async (t: Topic, ref: string, next: string) => {
    await say(f.store.data.bindings.find((b) => b.id === t.bindingId)!.name, '/release', { rootId: t.rootId });
    assert.equal(topic(t.id).state, 'closed');
    f.rt.agents.find((x) => x.ref === ref)!.ref = next;
  };
  const say = async (name: string, content: string, fields: object = {}) => {
    const messageId = 'om_said_' + ++sent;
    const b = chat(name);
    await f.topics.handle(allowed, b, {
      senderType: 'user',
      senderId: 'ou_user',
      rawContentType: 'text',
      messageId,
      content,
      ...fields,
    });
    await f.settle();
    return messageId;
  };
  // The topic whose session holds the agent ref.
  const holding = (ref: string, machine = 'm') => {
    const caller = f.sessions.caller(machine, ref);
    return topic(caller.labels!.topic);
  };
  // The owner submits the picker in the thread of root, the message of an /adopt, with the agent ref chosen, as the picker names it with
  // choice besides.
  const choose = (root: string, ref: string, machine = 'm', choice: { instance?: string } = {}) => {
    const picking = f.store.data.topics.find((x) => x.rootId === root)!;
    const agent = (f.rt.hosts[machine] ?? f.rt).agents.find((a) => a.ref === ref)!;
    f.topics.click(allowed, {
      messageId: picking.adopted!.picker,
      chatId: picking.chatId,
      operator: { openId: 'ou_user' },
      action: {
        tag: 'button',
        name: 'submit',
        value: { adopt: true, render: 1 },
        formValue: {
          agent: JSON.stringify({ machine, agent: ref, kind: agent.kind, session: agent.session, ...choice }),
        },
      },
    } as Click);
  };
  // /adopt in the chat named name, and the owner's choice (see choose); resolves to the root message of the command.
  const adopt = async (name: string, ref: string, machine = 'm', choice: { instance?: string } = {}) => {
    const root = await say(name, '/adopt');
    choose(root, ref, machine, choice);
    await Promise.all(f.topics.adoption.answering.values());
    await f.settle();
    return root;
  };
  // A topic in the chat named name that adopted the agent ref on the conversation of claudeAgent, whose agent then quit.
  const ended = async (name: string, ref = 'w2:p1', fields: Partial<ListedAgent> = {}) => {
    start(ref, fields);
    await adopt(name, ref);
    const adopted = holding(ref);
    await quit(ref);
    return adopted;
  };
  return Object.assign(f, {
    chat,
    topic,
    start,
    quit,
    release,
    say,
    holding,
    choose,
    adopt,
    ended,
    // What another session hands topic id, as every outcome, report and event of another session comes to it.
    async hand(id: string, input: string, text: string) {
      const taken = await f.topics.handOff({ external: topicConsumer(id) }, { id: input, text });
      await f.settle();
      return taken;
    },
    // How many of the prompts that any agent got say text.
    times: (text: string) => promptsOf(f).filter((prompt) => prompt.includes(text)).length,
    // The cards that were posted in the thread of root since the last call that cleared f.replies.
    inThread: (root: string) => f.replies.filter((r) => r[2] === root).map((r) => r[3].card),
    // The tick after more than the ten minutes for which what waits for a conversation waits before the owner hears of it.
    async waitAndTick() {
      await f.tick();
      f.later(11 * 60000);
      await f.tick();
    },
    openTopics: () => f.store.data.topics.filter((x) => x.adopted && x.state === 'open').map((x) => x.id),
  });
}
