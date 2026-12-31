import type { Platforms } from '../feishu/platform.ts';
import { senderOf } from '../topics/access.ts';
import { isRecord } from '../store/core.ts';
import type { Commands } from '../capabilities/commands.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { holderOf, type TaskRef } from '../tasks/task-refs.ts';
import { repliesPrivately } from '../tasks/upstream.ts';
import type { Person } from '../feishu/contracts.ts';
import type { Definition } from '../settings/definitions.ts';
import type { SessionCaller, FinalReply, TurnError } from '../sessions/session-types.ts';
import type { Schedules } from '../schedules/schedules.ts';
import type { PluginActions, PluginCaller, PluginEvent, PluginManifest } from './api.ts';
import { Plugins } from './plugins.ts';
import { PluginInputs, sessionKind } from './inputs.ts';

// Assignability alone tolerates renaming an optional field such as sender.name. Check the keys as
// well for records passed through intact. The constructed fields are checked where the facts are built.
type MissingFields<Public, Internal extends Public> = Exclude<keyof Public, keyof Internal>;
type NoMissingFields<Keys extends never> = Keys;
type EventOf<K extends PluginEvent['type']> = Extract<PluginEvent, { type: K }>;
type PassedThroughFields = NoMissingFields<
  | MissingFields<NonNullable<EventOf<'message.received'>['sender']>, Person>
  | MissingFields<NonNullable<EventOf<'turn.ended'>['finalReply']>, FinalReply>
  | MissingFields<NonNullable<EventOf<'turn.ended'>['error']>, TurnError>
  | MissingFields<EventOf<'ref.delivered'>['ref'], TaskRef & { deliveredAt: number }>
  | MissingFields<NonNullable<PluginManifest['settings']>[number], Definition>
>;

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
  const received: NonNullable<Platforms['onReceived']> = (db, app, msg, at) => {
    const { chatId, messageId, rootId, replyToMessageId, threadId, content } = msg;
    const event = {
      type: 'message.received' as const,
      at,
      appId: app.id,
      chatId,
      messageId,
      rootId,
      replyToMessageId,
      threadId,
      content,
      sender: senderOf(app, msg),
    };
    if (plugins.journal.receive(db, event))
      return (senderId) => {
        if (senderId) event.sender = senderOf(app, { ...msg, senderId });
        plugins.publishMessage(event);
      };
  };
  topics.onMessageRecorded = (
    db,
    t,
    { messageId, rootId, replyToMessageId, threadId, content, sender, source },
    at,
    role,
  ) => {
    if (role) plugins.journal.append(db, { type: 'message.recorded', at, topicId: t.id, messageId, role });
    // Internally generated inputs have no platform receipt. Human messages must pass the binding check above.
    if (!source || sender) return;
    plugins.journal.receive(db, {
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
      kind: sessionKind(deps, identity),
      ...(topic && { topicId: topic.id }),
      turnSender,
      actingMember,
      inDirectChat,
      privateOutput: topic ? repliesPrivately(deps, identity) : !ask && inDirectChat,
    };
  }
  function register(commands: Commands) {
    commands.register('plugins', 'list', { needs: 'machine', words: 'norn', run: () => plugins.commands() });
    for (const op of ['help', 'run']) {
      commands.register('plugins', op, {
        needs: op === 'help' ? 'machine' : 'session',
        words: 'norn',
        run: (_, { name, argv }) => {
          if (typeof name !== 'string' || !Array.isArray(argv) || argv.some((arg) => typeof arg !== 'string'))
            throw Error('命令参数无效');
          if (op === 'help' && (argv.length !== 1 || !['-h', '--help'].includes(argv[0])))
            throw Error('此操作只能查询帮助');
          return plugins.command({ name, argv, caller: op === 'help' ? null : openedBy.getStore()! });
        },
      });
    }
    commands.around = async (identity, kind, op, body, run) => {
      if (!identity.session || !identity.labels || kind === 'hooks' || (kind !== 'plugins' && !plugins.active()))
        return run();
      let context: PluginCaller;
      try {
        context = await caller({ session: identity.session, labels: identity.labels });
      } catch (e) {
        // An annotation is optional for built-ins. A package command itself must never run with guessed authority.
        store.log('插件', '无法确定命令调用方，' + e.message, 'error');
        if (kind === 'plugins') throw Error('无法确定插件命令的调用方');
        return run();
      }
      const answer = await openedBy.run(context, run);
      const external = kind === 'plugins';
      if (external && (!isRecord(answer) || answer.exitCode !== 0)) return answer;
      const name = external ? String(body.name) : kind.replace(/s$/, '');
      const result = external && isRecord(answer) ? answer.result : answer;
      const note = await plugins.note({ when: 'command', caller: context, name, op, result });
      if (!note) return answer;
      if (isRecord(answer) && (external || (kind === 'tasks' && op === 'end'))) {
        return { ...answer, note: [answer.note, note].filter(Boolean).join('\n') };
      }
      return { nornCommandNote: note, value: answer };
    };
  }
  return { plugins, received, caller, openedBy, register };
}
