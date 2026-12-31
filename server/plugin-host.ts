import { AsyncLocalStorage } from 'node:async_hooks';
import { holderOf } from '../tasks/task-refs.ts';
import { repliesPrivately } from '../tasks/upstream.ts';
import type { SessionCaller } from '../sessions/session-types.ts';
import type { Schedules } from '../schedules/schedules.ts';
import type { PluginActions, PluginCaller } from './plugin-api.ts';
import { Plugins } from './plugins.ts';
import { PluginInputs } from './plugin-inputs.ts';

type Dependencies = ConstructorParameters<typeof PluginInputs>[0] &
  Pick<ConstructorParameters<typeof Plugins>[0], 'settings' | 'store' | 'alert'> & {
    schedules: Pick<Schedules, 'inDirectChat'>;
    api: PluginActions['api'];
  };

// Only the composition root sees both the internal records and the public contract. Build every fact here
// so a change of representation in a producing module fails type checking before a package sees it.
export function pluginHost(deps: Dependencies) {
  const { store, topics, asks, schedules } = deps;
  const openedBy = new AsyncLocalStorage<PluginCaller>();
  let inputs: PluginInputs;
  const plugins = new Plugins({
    store,
    settings: deps.settings,
    alert: deps.alert,
    actions: (name) => {
      inputs.enable(name);
      return {
        api: deps.api,
        send: (input) => inputs.send(name, input),
        withdraw: (request) => inputs.withdraw(name, request),
      };
    },
    disable: (name) => inputs.disable(name),
  });
  inputs = new PluginInputs(deps, plugins.journal);
  inputs.note = async (input) => {
    const note = await plugins.note(input);
    if (note) return { note };
  };
  topics.inputNote = (topic, session, text, sender) =>
    plugins.note({
      when: 'turn',
      session,
      text,
      sender,
      topicId: topic.id,
      openedByOwner: topics.openedByOwner(topic),
    });
  topics.onOpening = (t, source) =>
    store.stage({
      type: 'topic.opened',
      at: t.createdAt,
      topicId: t.id,
      caller: source === 'agent' ? openedBy.getStore() : undefined,
    });
  topics.onClosing = (t) => store.stage({ type: 'topic.closed', at: t.endedAt ?? topics.now(), topicId: t.id });
  topics.onMessageRecorded = (
    db,
    t,
    { messageId, rootId, replyToMessageId, threadId, content, sender, source },
    at,
  ) => {
    plugins.journal.append(db, {
      type: 'message.received',
      at,
      topicId: t.id,
      appId: t.appId,
      chatId: t.chatId,
      messageId,
      rootId,
      replyToMessageId,
      threadId,
      content,
      sender,
      source,
    });
  };
  store.taskRefs.onDelivering = (ref) => {
    const holder = holderOf(ref.holder);
    const ask = holder && 'ask' in holder ? asks.find(holder.ask) : undefined;
    const topicId = holder && 'topic' in holder ? holder.topic : ask ? asks.originTopic(ask)?.id : undefined;
    store.stage({ type: 'ref.delivered', topicId, at: ref.deliveredAt, ref });
  };
  async function caller(identity: SessionCaller): Promise<PluginCaller> {
    const ask = asks.askOf(identity);
    const topic = ask ? asks.originTopic(ask) : topics.topicOf(identity);
    const turnSender = (topic && (await topics.turnSender(topic))) || 'unknown';
    const actingMember =
      turnSender === 'member' || (turnSender !== 'owner' && !!topic && !!(await topics.actingMember(topic)));
    const inDirectChat = topic ? topics.chats.of(topic)?.chatType === 'p2p' : schedules.inDirectChat(identity);
    return {
      session: identity.session,
      kind: ask ? 'ask' : topic ? 'topic' : identity.labels.plugin === 'schedule' ? 'schedule' : 'run',
      ...(topic && { topicId: topic.id }),
      turnSender,
      actingMember,
      inDirectChat,
      privateOutput: topic ? repliesPrivately(deps, identity) : !ask && inDirectChat,
    };
  }
  return { plugins, caller, openedBy };
}
