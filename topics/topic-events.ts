import { createHash } from 'node:crypto';
import { failureWords, handoffInput, errorCategory } from '../sessions/handoff.ts';
import { TurnReplies } from './turn-replies.ts';
import { agentNameOf } from './agent-name.ts';
import { adoptedGone } from './lifecycle.ts';
import { askRetryHint, messageOfInput, pluginLabel, topicConsumer } from './topics.ts';
import { brief } from './notices.ts';
import type { Store } from './storage.ts';
import type { Topic } from './contracts.ts';
import type { SessionEvent, SessionState } from '../sessions/session-types.ts';
import type { Topics } from './topics.ts';

// What a thread hears when the agent of its topic waits in its terminal, which Feishu cannot answer.
const stuckLine = (t: Topic) => `Agent ${agentNameOf(t)} 正在终端里等待操作，请到终端里打开它处理`;
// What the thread hears when herdr refuses to type into the terminal of its agent, whose composer may hold a draft.
const draftLine = '终端拒绝输入：输入框里可能有一段没发出的草稿。请到终端里发出或清空它，消息在排队，之后投递。';
// What a thread hears when a message of a person could not reach the agent: that it never started on it, or why.
export const failedLine = (t: Topic, reason: keyof typeof failureWords) =>
  reason === 'not_delivered'
    ? `Agent ${agentNameOf(t)} 没有开始处理这条消息，可能没有收到。它一直没有回复的话，请重发这条消息`
    : `消息没有发给 Agent：${failureWords[reason]}`;
// What a thread hears when the agent of its topic could not go on with its conversation and started on a new one.
export const resumeFailedLine = '未能恢复之前的 Agent 会话，已启动新的会话';

// What a topic does with what it reads under its consumer (see Topics.follow), in the topic's queue. The events of its session: the thread
// shows the final replies, the requests and what goes wrong, the COT of each turn shows how it goes (see TurnReplies), and the task log
// keeps the replies and the end (see docs/topics.md). The events of other sessions that are addressed to the topic, as the outcomes of what
// its agent asked or how a topic that it follows goes, are handed to its agent (see handOff). Events of an earlier session of the topic are
// left as they are. Never rejects: what Feishu refuses is logged, since an event whose handling fails would be read again and again (see
// Sessions.consume).
export class TopicEvents {
  #store: Store;
  #topics: Topics;
  #replies: TurnReplies;

  constructor({ store, topics }: { store: Store; topics: Topics }) {
    this.#store = store;
    this.#topics = topics;
    this.#replies = new TurnReplies({ store, topics });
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
        await this.#replies.started(t);
        return this.#turnStarted(t, event.inputs);
      case 'reply':
        return this.#replies.said(t, event);
      case 'reply.confirmed':
        // The end of the turn, which comes next, names the same segment the final reply (see TurnReplies.ended).
        return;
      case 'tool':
        await this.#replies.goesOn(t);
        return topics.cot.tool(t, event);
      case 'request.opened':
        await this.#replies.stopped(t);
        await topics.requestCards.opened(t, event.request);
        return topics.cot.waiting(t, true);
      case 'request.closed':
        await topics.requestCards.closed(t, { id: event.request, openedAt: event.openedAt }, event.how);
        await topics.cot.waiting(t, t.cards.length > 0);
        // A message that came while the agent waited has no COT yet, and the turn that goes on after the answer may be the one that takes
        // it. A request that was withdrawn, as by /stop, says nothing of the turn going on.
        if (event.how === 'answered') await topics.openWaitingCot(t);
        return;
      case 'stuck':
        return this.#stuck(t, event);
      case 'turn.ended': {
        topics.inputsTaken(t, event.inputs);
        const outcome = topics.turnEnded(t, event);
        await this.#replies.ended(t, event);
        // A COT whose message this turn did not take stays open for the turn that takes it, so that the message gets no second one.
        const waiting = topics.cotInput(t);
        if (!waiting || event.inputs.includes(waiting)) await topics.cot.done(t);
        await this.#dropReactions(t, event.inputs);
        const message = topics.settleReplies(t, event.inputs);
        const reported = await this.#finish(t);
        const automatic = event.inputs.length > 0 && event.inputs.every((id) => id.startsWith('plugin:'));
        if (!event.error && event.reason === 'completed' && !event.interrupted && t.pluginErrorNotices) {
          topics.update(t, { pluginErrorNotices: undefined });
        }
        if (automatic && event.error) {
          const { category, message } = event.error;
          const key = createHash('sha256')
            .update(JSON.stringify([category, message]))
            .digest('hex');
          const earlier = t.pluginErrorNotices ?? [];
          if (!earlier.includes(key)) {
            const reason = topics.chats.of(t)?.chatType === 'p2p' ? message : errorCategory(category);
            if (await topics.notify(t, `这一轮未完成，原因是${reason}。`)) {
              topics.update(t, { pluginErrorNotices: [...earlier, key] });
            }
          }
        }
        // A person who joined this turn still needs an answer. Count it as
        // the retry notice too, so the next automatic attempt stays quiet.
        if (outcome?.retrying && event.error && (message || t.lastRetryError !== event.error.id)) {
          const reason =
            topics.chats.of(t)?.chatType === 'p2p' ? event.error.message : errorCategory(event.error.category);
          const sent = await topics.notify(t, `自动跟进未完成，稍后会重试。原因是${reason}。`);
          if (sent) topics.update(t, { lastRetryError: event.error.id });
        }
        if (this.#store.residents.has(t.id))
          await topics.residentSessions.turnEnded(t, event.inputs, event.unconfirmed);
        else if (outcome?.retrying) return;
        else if (message && event.unconfirmed) await topics.notify(t, 'Agent 已结束本轮处理，无法确认是否完成。');
        else if (message && event.reason === 'cancelled') {
          if (!event.interrupted) await topics.notify(t, '这一轮已取消。');
        } else if (message && !event.replied && !reported && !event.interrupted && !topics.draftsWaiting(t, message)) {
          // A handoff or another input may already be continuing the work when the thread reads this event.
          const state = await this.#sessionOf(event.session);
          if (state?.status === 'idle' && !state.queued.length)
            await topics.notify(
              t,
              event.error
                ? topics.chats.of(t)?.chatType === 'p2p'
                  ? `这一轮因上游服务报错结束，没有回复：${event.error.message}。可以在话题里重发。`
                  : `这一轮因${errorCategory(event.error.category)}结束，没有回复。可以在话题里重发。`
                : '这一轮没有最终回复。你可以在话题里追问处理结果。',
            );
        }
        return;
      }
      case 'failed':
        if (event.reason === 'exited') {
          await this.#replies.stopped(t);
          await this.#finish(t);
        }
        return this.#failed(t, event.inputs, event.reason);
      case 'ended':
        return this.#store.links.reportFor(t.id, { achieved: event.achieved, summary: event.summary });
      case 'journal.rebound':
        if (event.unreadable) return this.#unreadable(t);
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
      case 'suspended':
        return this.#replies.stopped(t);
      case 'closed':
        await this.#replies.stopped(t);
        await this.#finish(t);
        return this.#closed(t);
      default:
        return;
    }
  }

  // The machine cannot read what the agent of topic t says any more. The thread of an adopted topic hears it, since the agent goes on in its
  // terminal and the owner would wait for replies that do not come. The agent of any other topic works only on what the topic gave it, and
  // the owner hears in person of the inputs that wait on the machine (see Sessions.machineWaits), not in the thread.
  async #unreadable(t: Topic) {
    if (!t.adopted) return;
    await this.#topics.notify(
      t,
      '读取 Agent 的会话记录失败，之后的回复不会转发到话题。Agent 仍在终端里运行。会话记录恢复可读后，转发自动恢复。',
    );
  }

  // The session with id id as the session layer has it, or nothing once it is gone.
  async #sessionOf(id: string): Promise<SessionState | undefined> {
    try {
      return await this.#topics.sessions.get(id);
    } catch {
      return undefined;
    }
  }

  // Event of session source, another session than those of topic t, which the topic reads under its consumer (see topicConsumer): an
  // outcome of an input that named the topic (for), or an event without for: what a background ask that the topic asked hands it as the
  // default consumer of its session (see Sessions.open), or an event of a topic that it opened or asked in a chat, which it follows. Its
  // agent gets it as the session layer writes what it hands on (see handoffText), under an id of the topics plugin. The thread says nothing
  // of the hand-over, which tells the owner nothing to do: what the agent replies to it shows there. An outcome is written in full, since
  // only what the topic's agent asked comes back as one. An event of a topic that the agent follows is written briefly when the record of
  // that topic says so for this topic, or when the record is gone. A subscription to another topic brings only
  // final replies. A background ask also hands terminal errors to its default consumer.
  // The end of a continuation, the report of background work, goes only to a topic whose task is open, and which is open with a session: it
  // opens no topic again. A topic that adopted an agent is never opened by what comes for it, so there it waits like the rest (see
  // Topics.relay). An event of a session that is gone is dropped. Events without a hand-off text are not handed on, among them a reply
  // or the confirmation that a progress segment was the final reply, which a topic that followed another before this release still reads.
  async #handOff(t: Topic, event: SessionEvent, source: SessionState | undefined) {
    if (!source) {
      this.#store.log('话题转交', `${agentNameOf(t)}：${event.type} 来自已经不在的会话，没有转交`);
      return;
    }
    const from = this.#topicOf(source);
    const opened = event.for === undefined;
    const error = event.type === 'turn.ended' ? event.error : undefined;
    const defaultError = error && source.spec.labels?.plugin !== pluginLabel;
    if (event.type === 'turn.ended' && opened && !event.replied && !defaultError) return;
    if (event.type === 'turn.ended' && event.continuesTurnId && !(await this.#takesContinuation(t))) return;
    const isBrief = opened && this.#briefFor(t, source, from);
    const final = event.type === 'turn.ended' ? this.#topics.sessions.finalReply(event) : undefined;
    const retryHint = error && askRetryHint(event.session);
    const content = handoffInput({ title: source.spec.title, id: event.session }, event, {
      brief: isBrief,
      final,
      requested: !opened,
      retryHint,
    });
    if (!content) return;
    const input = { id: error?.id ?? `relay:${event.cursor}`, ...content };
    await this.#topics.relay(t, input);
  }

  // Whether topic t gets the end of a continuation in another session (see handOff).
  async #takesContinuation(t: Topic) {
    if (this.#topics.tasks.state(this.#topics.task(t)) !== 'open') return false;
    if (t.adopted) return true;
    return t.state === 'open' && Boolean(t.session) && (await this.#sessionOf(t.session!))?.status !== 'closed';
  }

  // The topic whose session source is, while its record is there.
  #topicOf(source: SessionState) {
    const labels = source.spec.labels ?? {};
    if (labels.plugin !== pluginLabel) return undefined;
    return this.#topics.find(labels.topic);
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

  // A turn of the agent of topic t started with inputs, which the topic keeps no more (see Topics.inputsTaken and Topic.given). The COT of
  // the turn opens under the message of the thread that the turn answers, the first among its inputs. A turn without one, such as one that
  // the agent started by itself or that only a digest started, opens it under a message of a person that waits for a reply, which the turn
  // may have taken in before its start was read (see Topics.openWaitingCot); while none waits it has no COT, since it has no message to
  // answer. The agent runs, so what waits in the topic's carry because it could not start before goes to the session now, which gives it
  // to the agent at once (see Topics.giveCarried). The resident decides for itself (see ResidentSessions).
  async #turnStarted(t: Topic, inputs: string[]) {
    if (this.#store.residents.has(t.id)) return this.#topics.residentSessions.turnStarted(t, inputs);
    this.#topics.inputsTaken(t, inputs);
    this.#topics.forgetGiven(t, inputs);
    const origin = inputs.map(messageOfInput).find((id) => id !== undefined);
    if (origin) await this.#topics.cot.open(t, origin);
    else await this.#topics.openWaitingCot(t);
    await this.#topics.giveCarried(t);
  }

  // The agent of topic t waits in its terminal, its terminal refuses what is typed into it, or it could not start again and what was given
  // to it waits for the next start: the thread hears it once. Only the resident opens a session that waits on a start that failed (see
  // SessionSpec.startRetryAfter), which it tells in its own way. What the agent waits on of its machine is no event of the session: the
  // owner hears of it in person, by the machine (see OutageNotices), and the thread hears nothing. A pause of the journal for another reason
  // than a refused input is the machine's too, which a session from before may still have among its events.
  async #stuck(t: Topic, event: Extract<SessionEvent, { type: 'stuck' }>) {
    if (event.reason === 'journal_paused') {
      if (event.journalReason !== 'agent_busy') return;
      await this.#replies.stopped(t);
      return this.#topics.notify(t, draftLine);
    }
    await this.#replies.stopped(t);
    if (this.#store.residents.has(t.id)) return this.#topics.residentSessions.stuck(t, event.reason);
    if (event.reason === 'start_failed') return;
    await this.#topics.notify(t, stuckLine(t));
    return this.#topics.cot.waiting(t, true);
  }

  // Inputs of topic t that will not be answered: their digest marks go, what the topic handed the session that never
  // reached the agent waits for the next start (see Topics.inputsFailed), their messages lose their reactions, and the thread hears why for
  // the messages of people. A COT whose message waits shows that it failed when that message is among the inputs, and stays open
  // otherwise; any other COT shows that the agent left its turn. Inputs that fail because the session closed are the topic's end, which
  // says it.
  async #failed(t: Topic, inputs: string[], reason: keyof typeof failureWords) {
    const waiting = this.#topics.cotInput(t);
    this.#topics.settleReplies(t, inputs);
    this.#topics.inputsFailed(t, inputs, reason);
    await this.#dropReactions(t, inputs);
    if (reason === 'closed') return;
    if (waiting ? inputs.includes(waiting) : reason === 'exited') {
      await this.#topics.cot.closeError(t, failureWords[reason]);
      // Another message that waits may have joined the turn that goes on.
      if (waiting) await this.#topics.openWaitingCot(t);
    }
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
    if (tasks.state(task) !== 'open') return true;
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
  // and Topics.inputsFailed), and opens the topic again at once when Bridge can start it. In an adopted topic it waits until the owner adopts
  // the conversation of the agent again (see AdoptedConversations); any other topic that cannot start again drops it. The resident goes on
  // with a new session (see ResidentSessions).
  async #closed(t: Topic) {
    if (this.#store.residents.has(t.id)) return this.#topics.residentSessions.closed(t);
    const lifecycle = this.#topics.lifecycle;
    await lifecycle.end(t, t.adopted ? adoptedGone : undefined, 'Agent 会话已结束');
    if (t.state === 'starting') return;
    if (this.#topics.conversations.waits(t)) return;
    if (!lifecycle.restarts(t)) return this.#topics.dropWaiting(t);
    if (t.carry?.length || t.pending?.length) lifecycle.reopen(t);
  }
}

// Whether session is one of topic t, by its labels.
const isOfTopic = (session: SessionState, t: Topic) =>
  session.spec.labels?.plugin === pluginLabel && session.spec.labels.topic === t.id;
