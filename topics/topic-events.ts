import { failureWords, handoffText } from '../sessions/handoff.ts';
import { notice } from '../feishu/message-cards.ts';
import { threadSinkName } from './thread-sink.ts';
import { agentNameOf } from './agent-name.ts';
import { adoptedGone } from './lifecycle.ts';
import { messageInput, messageOfInput, pluginLabel, topicConsumer } from './topics.ts';
import { brief } from './notices.ts';
import type { Store } from './storage.ts';
import type { Topic } from './contracts.ts';
import type { SessionEvent, SessionState, StuckReason } from '../sessions/session-types.ts';
import type { Topics } from './topics.ts';

// The lines in a thread that say what was handed to the agent of its topic in a turn, which people read (see Topic.given): digests, counted,
// and what came of another session: the progress of a topic that the agent opened, which names that topic only where the thread may read
// it (title), what came of a topic that it asked, and what came of a session that is no topic, such as a background ask; each says reply
// when a reply was handed (replied), else progress.
const digestsLine = (count: number) => `助手转来 ${count} 份相关的新消息摘要，已交给 Agent`;
export const openedLine = (title: string | undefined) =>
  title === undefined ? '已把另一个聊天里开的话题的进展交给 Agent' : `已把话题「${title}」的进展交给 Agent`;
export const askedLine = (chat: string, title: string, replied: boolean) =>
  `已把「${chat}」话题「${title}」的${replied ? '回复' : '进展'}交给 Agent`;
// What a thread hears when the agent of its topic waits in its terminal, which Feishu cannot answer.
const stuckLine = (t: Topic) => `Agent ${agentNameOf(t)} 正在终端里等待操作，请到终端里打开它处理`;
// What a thread hears when a message of a person could not reach the agent: that it never started on it, or why.
export const failedLine = (t: Topic, reason: keyof typeof failureWords) =>
  reason === 'not_delivered'
    ? `Agent ${agentNameOf(t)} 没有开始处理这条消息，可能没有收到。它一直没有回复的话，请重发这条消息`
    : `消息没有发给 Agent：${failureWords[reason]}`;
// What a thread hears when the agent of its topic could not go on with its conversation and started on a new one.
export const resumeFailedLine = '未能恢复之前的 Agent 会话，已启动新的会话';

// What a topic does with what it reads under its consumer (see Topics.follow), in the topic's queue. The events of its session: the thread
// shows the turns, the replies, the requests and what goes wrong, and the task log keeps the replies and the end (see docs/topics.md). The
// events of other sessions that are addressed to the topic, as the outcomes of what its agent asked or how a topic that it follows goes,
// are handed to its agent (see handOff). Events of an earlier session of the topic are left as they are. Never rejects: what Feishu
// refuses is logged, since an event whose handling fails would be read again and again (see Sessions.consume).
export class TopicEvents {
  #store: Store;
  #topics: Topics;

  constructor({ store, topics }: { store: Store; topics: Topics }) {
    this.#store = store;
    this.#topics = topics;
  }

  async handle(t: Topic, event: SessionEvent) {
    if (t.going) return;
    try {
      if (event.session === t.session) return await this.#handle(t, event);
      const source = await this.#sessionOf(event.session);
      if (source && isOfTopic(source, t)) {
        // A session of t that it has not recorded yet, whose start is under way (its first events, as resume.failed, come as it opens), is
        // its own; one that closed is an earlier session of t.
        if (source.status !== 'closed') return await this.#handle(t, event);
        return;
      }
      await this.#handOff(t, event, source);
    } catch (e) {
      this.#store.log('话题通知', `${agentNameOf(t)}：${event.type} 没有处理完，${brief(e)}`, 'error');
    }
  }

  async #handle(t: Topic, event: SessionEvent) {
    const topics = this.#topics;
    switch (event.type) {
      case 'turn.started':
        return this.#turnStarted(t, event.inputs);
      case 'reply':
        return this.#reply(t, event.text, event.truncated);
      case 'reply.confirmed':
        // The segment is in the thread already; that it was the final reply tells the owner nothing to do.
        return;
      case 'tool':
        return topics.cot.tool(t, event);
      case 'request.opened':
        await topics.requestCards.opened(t, event.request);
        return topics.cot.waiting(t, true);
      case 'request.closed':
        await topics.requestCards.closed(t, event.request);
        return topics.cot.waiting(t, t.cards.length > 0);
      case 'migration.notice':
        return topics.notify(t, event.message);
      case 'stuck':
        if (event.message) return topics.notify(t, event.message);
        if (event.reason === 'journal_paused' && event.journalReason === 'agent_busy')
          return topics.notify(t, '终端暂时无法接收输入，norn 会继续尝试。如果终端里有未发出的草稿，请先发出或清空。');
        if (event.reason === 'journal_paused' && event.journalReason)
          return topics.notify(t, '事件流已暂停（' + event.journalReason + '），输入已保留，恢复后继续处理。');
        return this.#stuck(t, event.reason);
      case 'turn.ended': {
        await topics.cot.done(t);
        await this.#dropReactions(t, event.inputs);
        const message = topics.settleReplies(t, event.inputs);
        const reported = await this.#finish(t);
        if (this.#store.residents.has(t.id))
          await topics.residentSessions.turnEnded(t, event.inputs, event.unconfirmed);
        else if (message && event.unconfirmed) await topics.notify(t, 'Agent 已结束本轮处理，无法确认是否完成。');
        else if (message && event.reason === 'cancelled') {
          if (!event.interrupted) await topics.notify(t, '这一轮已取消。');
        } else if (
          message &&
          event.withoutFinal?.includes(messageInput(message)) &&
          !reported &&
          !event.interrupted &&
          !topics.draftsWaiting(t, message)
        ) {
          // A handoff or another input may already be continuing the work when the thread reads this event.
          const state = await this.#sessionOf(event.session);
          if (state?.status === 'idle' && !state.queued.length)
            await topics.notify(t, '这一轮没有最终回复。你可以在话题里追问处理结果。');
        }
        return;
      }
      case 'failed':
        if (event.reason === 'exited') await this.#finish(t);
        return this.#failed(t, event.inputs, event.reason);
      case 'ended':
        return this.#store.links.reportFor(t.id, { achieved: event.achieved, summary: event.summary });
      case 'journal.rebound':
        return topics.notify(
          t,
          event.reason === 'binding_changed'
            ? '对话在终端里被清空或切换了。已在原终端继续，切换期间的记录可能不完整。'
            : '已在原终端重新连接 Agent。事件记录有缺口，部分回复可能未显示。',
        );
      case 'resume.failed':
        return topics.notify(t, resumeFailedLine);
      case 'renewed':
        if (this.#store.residents.has(t.id)) await topics.residentSessions.renewed(t, event.cursor);
        return;
      case 'closed':
        await this.#finish(t);
        return this.#closed(t);
      default:
        return;
    }
  }

  // The session with id id as the session layer has it, or nothing once it is gone.
  async #sessionOf(id: string): Promise<SessionState | undefined> {
    try {
      return await this.#topics.sessions.get(id);
    } catch {
      return undefined;
    }
  }

  // Event of session source, another session than those of topic t, which the topic reads under its consumer (see Topics.consumerOf): an
  // outcome of an input that named the topic (for), or an event of a topic that it follows. Its agent gets it as the session layer writes
  // what it hands on (see handoffText), under an id of the topics plugin, continuing the inputs that the outcome continues, and the thread
  // shows a line for it once a turn takes it, which is decided now, so that it never depends on the source being there then (see Topic.given).
  // An outcome is written in full, since only what the topic's agent asked comes back as one; so is a reply of a topic that the agent asked
  // in a chat, which it follows for its replies. Any other event is of a topic that the agent opened, and is written briefly when the
  // record of that topic says so for this topic, or when the record is gone. An event of a session that is gone is dropped. Events without
  // a hand-off text are not handed on: among them the confirmation that a progress segment was the final reply, which a topic that followed
  // another before this release still reads, since the session layer hands the segment itself on as the final reply (see handoffText).
  async #handOff(t: Topic, event: SessionEvent, source: SessionState | undefined) {
    if (!source) {
      this.#store.log('话题转交', `${agentNameOf(t)}：${event.type} 来自已经不在的会话，没有转交`);
      return;
    }
    const from = this.#topicOf(source);
    const replied = event.type === 'reply';
    if (
      replied &&
      event.continuesTurnId &&
      (t.state !== 'open' ||
        !t.session ||
        this.#topics.tasks.get(this.#topics.task(t)).state !== 'open' ||
        (await this.#sessionOf(t.session))?.status === 'closed')
    )
      return;
    const opened = event.for === undefined && !replied;
    const isBrief = opened && this.#briefFor(t, source, from);
    const text = handoffText({ title: source.spec.title, id: event.session }, event, { brief: isBrief });
    if (text === undefined) return;
    const title = from?.title ?? source.spec.title;
    let line: string | undefined;
    if (source.spec.labels?.plugin !== pluginLabel) line = this.#topics.deps.handOffLine(source, replied);
    else if (opened) line = openedLine(isBrief ? undefined : title);
    else line = askedLine(this.#chatOf(from), title, replied);
    const input = { id: `relay:${event.cursor}`, text };
    await this.#topics.relay(t, { input, continues: event.continues, line });
  }

  // The topic whose session source is, while its record is there.
  #topicOf(source: SessionState) {
    const labels = source.spec.labels ?? {};
    if (labels.plugin !== pluginLabel) return undefined;
    return this.#store.data.topics.find((x) => x.id === labels.topic);
  }

  // Whether topic t gets what topic from, whose session source is and which it follows, hands it briefly: as from's record of who follows it
  // says (see Subscriber), and always once that record is gone. A session that is no topic's has no such record.
  #briefFor(t: Topic, source: SessionState, from: Topic | undefined) {
    if (source.spec.labels?.plugin !== pluginLabel) return false;
    const follower = from?.subscribers?.find(
      (s) => 'external' in s.consumer && s.consumer.external === topicConsumer(t.id),
    );
    return follower ? Boolean(follower.brief) : true;
  }

  // The name of the chat of topic t, or nothing once its binding is gone.
  #chatOf(t: Topic | undefined) {
    return this.#store.data.bindings.find((b) => b.id === t?.bindingId)?.name ?? '';
  }

  // A turn of the agent of topic t started with inputs. The thread hears what was handed to the agent besides its messages, and the COT of
  // the turn opens under the message that the turn answers: the first message of the thread among its inputs, else the first line that the
  // thread heard now. A turn that someone typed in the terminal has none. The agent runs, so what waits in the topic's carry because it
  // could not start before goes to the session now, and waits there until the agent is free (see Topics.giveCarried). The resident decides
  // for itself (see ResidentSessions).
  async #turnStarted(t: Topic, inputs: string[]) {
    if (this.#store.residents.has(t.id)) return this.#topics.residentSessions.turnStarted(t, inputs);
    this.#topics.inputsTaken(t, inputs);
    const lines = await this.#givenLines(t, inputs);
    const origin = inputs.map(messageOfInput).find((id) => id !== undefined) ?? lines[0];
    if (origin) await this.#topics.cot.open(t, origin);
    await this.#topics.giveCarried(t);
  }

  // Posts in the thread of topic t the lines of what was given to its agent among inputs besides the messages of the thread (see
  // Topic.given): the digests in one line that counts them, then every other line once. The inputs are given now, so what the thread was to
  // show for them goes. Resolves to the ids of the lines posted.
  async #givenLines(t: Topic, inputs: string[]) {
    const given = inputs.flatMap((id) => (t.given?.[id] ? [t.given[id]] : []));
    this.#topics.forgetGiven(t, inputs);
    const digests = given.filter((g) => 'digest' in g).length;
    const lines = [...new Set(given.flatMap((g) => ('line' in g ? [g.line] : [])))];
    if (digests) lines.unshift(digestsLine(digests));
    const posted: string[] = [];
    for (const line of lines) {
      try {
        posted.push(await this.#topics.post(t, { card: notice(line) }));
      } catch (e) {
        this.#store.log('话题通知', `${agentNameOf(t)}：${brief(e)}`, 'error');
      }
    }
    return posted;
  }

  // A reply of the agent of topic t: an output of its task, which the thread sink posts as cards (see threadSink), saying at the end that the
  // runtime cut it when it did. The cards show the text alone: whether it was progress, the final reply or a report of background work tells
  // the owner nothing to do. The replies of the handoff of the resident are its own (see ResidentSessions.inHandoff).
  async #reply(t: Topic, text: string, truncated?: true) {
    if (this.#store.residents.has(t.id) && this.#topics.residentSessions.inHandoff(t)) return;
    const tasks = this.#topics.tasks;
    const task = this.#topics.task(t);
    // What the session hands the agent after its task ended, such as how a topic that it opened went, may have it reply again; the reply
    // goes out all the same, so the task is open again, as a message of the owner opens it (see Topics.record).
    if (tasks.get(task).state !== 'open') tasks.reopen(task, 'the agent replied again');
    const output = tasks.addOutput(task, { text, ...(truncated && { truncated }) });
    const d = await tasks.deliver(output.id, { sink: threadSinkName, to: task });
    const b = this.#store.data.bindings.find((x) => x.id === t.bindingId);
    if (d.state === 'failed') this.#store.log('回复转发', `${b?.name}：${agentNameOf(t)} 的回复${d.error}`, 'error');
    else this.#store.log('回复转发', `${b?.name}：已转发 ${agentNameOf(t)} 的回复`);
  }

  // The agent of topic t waits in its terminal, its machine is offline and what was given to it waits, or it could not start again and what
  // was given to it waits for the next start: the thread hears it once. Only the resident opens a session that waits on a start that failed
  // (see SessionSpec.startRetryAfter), which it tells in its own way.
  async #stuck(t: Topic, reason: StuckReason) {
    if (reason === 'journal_gap' || reason === 'journal_paused' || reason === 'kind_unavailable') {
      const message = {
        journal_gap: '事件流有缺口',
        journal_paused: '事件流已暂停',
        kind_unavailable: 'Agent 集成暂时不可用',
      }[reason];
      return this.#topics.notify(t, message + '，输入已保留，恢复后继续处理。');
    }
    if (this.#store.residents.has(t.id)) return this.#topics.residentSessions.stuck(t, reason);
    if (reason === 'start_failed') return;
    if (reason === 'terminal') {
      await this.#topics.notify(t, stuckLine(t));
      return this.#topics.cot.waiting(t, true);
    }
    const name = t.machineId ? this.#store.data.machines.find((m) => m.id === t.machineId)?.name : undefined;
    await this.#topics.notify(
      t,
      `机器 ${name ?? t.machineId} ${reason === 'machine_offline' ? '暂时无法连接' : '的运行时暂时不可用'}，恢复后会继续跟进，无需重发。`,
    );
  }

  // Inputs of topic t that will not be answered: what the thread was to show for them goes, what the topic handed the session that never
  // reached the agent waits for the next start (see Topics.inputsFailed), their messages lose their reactions, the COT of a turn that the
  // agent left shows that it failed, and the thread hears why for the messages of people. Inputs that fail because the session closed are
  // the topic's end, which says it.
  async #failed(t: Topic, inputs: string[], reason: keyof typeof failureWords) {
    this.#topics.settleReplies(t, inputs);
    this.#topics.inputsFailed(t, inputs, reason);
    await this.#dropReactions(t, inputs);
    if (reason === 'exited') await this.#topics.cot.closeError(t, failureWords.exited);
    if (reason === 'closed') return;
    if (this.#store.residents.has(t.id)) return this.#topics.residentSessions.failed(t, inputs, reason);
    const messages = inputs.filter((id) => messageOfInput(id) !== undefined);
    if (messages.length) await this.#topics.notify(t, failedLine(t, reason));
  }

  async #dropReactions(t: Topic, inputs: string[]) {
    for (const input of inputs) await this.#topics.reactions.dropOf(t, messageOfInput(input));
  }

  // The turn in which the agent of topic t reported its task done or dropped (see AgentTasks.end) is over, its last reply in the task log:
  // the task of the topic ends so, by the latest report of the turn. A task that cannot end, as when a draft became pending meanwhile, stays
  // open, and the thread says why.
  async #finish(t: Topic) {
    const report = this.#store.links.takeReport(t.id);
    if (!report) return false;

    const tasks = this.#topics.tasks;
    const task = this.#topics.task(t);
    if (tasks.get(task).state !== 'open') return true;
    try {
      tasks.end(task, report.achieved ? 'achieved' : 'dropped', report.summary);
    } catch (e) {
      this.#store.log('话题任务', `${agentNameOf(t)}：任务没有结束，${brief(e)}`, 'error');
      await this.#topics.notify(t, `任务没有结束：${brief(e)}`);
    }
    return true;
  }

  // The session of topic t closed, other than by the topic itself: an adopted agent went, and the topic ends with its notice; any other
  // ends quietly, and the next message opens a new session on its conversation. What came for the agent as the session closed waits for the
  // next session, a message of the thread in pending (see Topics.sendMessage) and what was handed to the agent in carry (see Topics.relay
  // and Topics.inputsFailed), and opens the topic again at once when Bridge can start it; a topic that cannot start again drops it. The
  // resident goes on with a new session (see ResidentSessions).
  async #closed(t: Topic) {
    if (this.#store.residents.has(t.id)) return this.#topics.residentSessions.closed(t);
    const lifecycle = this.#topics.lifecycle;
    await lifecycle.end(t, t.adopted ? adoptedGone : undefined, 'Agent 会话已结束');
    if (t.state === 'starting') return;
    if (!lifecycle.restarts(t)) return this.#topics.dropWaiting(t);
    if (t.carry?.length || t.pending?.length) lifecycle.reopen(t);
  }
}

// Whether session is one of topic t, by its labels.
const isOfTopic = (session: SessionState, t: Topic) =>
  session.spec.labels?.plugin === pluginLabel && session.spec.labels.topic === t.id;
