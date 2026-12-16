import { failureWords } from '../sessions/handoff.ts';
import { notice } from '../feishu/message-cards.ts';
import { threadSinkName } from './thread-sink.ts';
import { agentNameOf } from './agent-name.ts';
import { adoptedGone } from './lifecycle.ts';
import { messageOfInput, pluginLabel } from './topics.ts';
import { brief } from './notices.ts';
import type { Store } from '../store/core.ts';
import type { Topic } from '../store/state.ts';
import type { Handoff, SessionEvent } from '../sessions/session-types.ts';
import type { Topics } from './topics.ts';

// The prefixes of the ids of the inputs that Bridge gives the agent of a topic besides the messages of the thread (msg:<message id>): what a
// trusted caller hands it (see ApiDigests), the outcome of a draft (see Messages.tell), and what another session hands it, from a background
// ask that failed (event:<ask>:<input>, see Asks) or from a topic that could not start (unstarted:<topic>:<time>, see Lifecycle). What the
// session layer hands on says where it comes from on turn.started (see Handoff).
const digestPrefix = 'digest:';
const draftPrefix = 'draft-';
const handOffPrefixes = ['event:', 'unstarted:'];

// The line in a thread that says what Bridge handed the agent in a turn, which people read: digests, the outcome of drafts.
const digestsLine = (count: number) => `助手转来 ${count} 份相关的新消息摘要，已交给 Agent`;
const draftLine = '已把草稿的处理结果交给 Agent';
// What a thread hears when the agent of its topic waits in its terminal, which Feishu cannot answer.
const stuckLine = (t: Topic) => `Agent ${agentNameOf(t)} 正在终端里等待操作，请到终端里打开它处理`;
// What a thread hears when a message of a person could not reach the agent: that it never started on it, or why.
const failedLine = (t: Topic, reason: keyof typeof failureWords) =>
  reason === 'not_delivered'
    ? `Agent ${agentNameOf(t)} 没有开始处理这条消息，可能没有收到。它一直没有回复的话，请重发这条消息`
    : `消息没有发给 Agent：${failureWords[reason]}`;

// The session that an input of another session comes from, by its id (see handOffPrefixes).
function sourceOf(input: string) {
  const prefix = handOffPrefixes.find((p) => input.startsWith(p));
  return prefix && input.slice(prefix.length).split(':')[0];
}

// What a topic does with the events of its session, in the topic's queue (see Topics.follow): the thread shows the turns, the replies, the
// requests and what goes wrong, and the task log keeps the replies and the end (see docs/topics.md). Events of an earlier session of the
// topic are left as they are. Never rejects: what Feishu refuses is logged, since an event whose handling fails would be read again and
// again (see Sessions.consume).
export class TopicEvents {
  #store: Store;
  #topics: Topics;

  constructor({ store, topics }: { store: Store; topics: Topics }) {
    this.#store = store;
    this.#topics = topics;
  }

  async handle(t: Topic, event: SessionEvent) {
    if (t.going || event.session !== t.session) return;
    try {
      await this.#handle(t, event);
    } catch (e) {
      this.#store.log('话题通知', `${agentNameOf(t)}：${event.type} 没有处理完，${brief(e)}`, 'error');
    }
  }

  async #handle(t: Topic, event: SessionEvent) {
    const topics = this.#topics;
    switch (event.type) {
      case 'turn.started':
        return this.#turnStarted(t, event.inputs, event.handoffs ?? {});
      case 'reply':
        return this.#reply(t, event.text, event.truncated);
      case 'tool':
        return topics.cot.tool(t, event);
      case 'request.opened':
        await topics.requestCards.opened(t, event.request);
        return topics.cot.waiting(t, true);
      case 'request.closed':
        await topics.requestCards.closed(t, event.request);
        return topics.cot.waiting(t, t.cards.length > 0);
      case 'stuck':
        // Only a session opened with startRetryAfter waits on a start that failed, and no topic opens one so far.
        if (event.reason === 'start_failed') return;
        return this.#stuck(t, event.reason);
      case 'turn.ended':
        await topics.cot.done(t);
        await this.#dropReactions(t, event.inputs);
        await this.#finish(t);
        if (t.resident) await topics.residentSessions.turnEnded(t, event.inputs);
        return;
      case 'failed':
        if (event.reason === 'exited') await this.#finish(t);
        return this.#failed(t, event.inputs, event.reason);
      case 'ended':
        return topics.update(t, { endReport: { achieved: event.achieved, summary: event.summary } });
      case 'closed':
        await this.#finish(t);
        return this.#closed(t);
      default:
        return;
    }
  }

  // A turn of the agent of topic t started with inputs. The thread hears what Bridge handed the agent besides its messages, and the COT of
  // the turn opens under the message that the turn answers: the first message of the thread among its inputs, else the first line that the
  // thread heard now. A turn that someone typed in the terminal has none. The resident decides for itself (see ResidentSessions).
  async #turnStarted(t: Topic, inputs: string[], handoffs: Record<string, Handoff>) {
    if (t.resident) return this.#topics.residentSessions.turnStarted(t, inputs);
    const lines = await this.#handOverLines(t, inputs, handoffs);
    const origin = inputs.map(messageOfInput).find((id) => id !== undefined) ?? lines[0];
    if (origin) await this.#topics.cot.open(t, origin);
  }

  // Posts in the thread of topic t a line for what of inputs Bridge handed its agent besides the messages of the thread, and resolves to the
  // ids of the lines posted. handoffs says where those that the session layer handed on come from.
  async #handOverLines(t: Topic, inputs: string[], handoffs: Record<string, Handoff>) {
    const lines: string[] = [];
    const digests = inputs.filter((id) => id.startsWith(digestPrefix)).length;
    if (digests) lines.push(digestsLine(digests));
    if (inputs.some((id) => id.startsWith(draftPrefix))) lines.push(draftLine);
    const handedOn = Object.values(handoffs);
    const forged = inputs.map(sourceOf).filter((s): s is string => Boolean(s));
    const sources = new Set([...handedOn.map((handoff) => handoff.from), ...forged]);
    for (const source of sources) {
      const replied = handedOn.some((handoff) => handoff.from === source && handoff.type === 'reply');
      const line = await this.#handOffLine(t, source, replied);
      if (line) lines.push(line);
    }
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

  // The line that tells the thread of topic t what session source handed its agent: the progress of a topic that its agent opened, which
  // names the topic only when the thread may read it, or what came of a topic that its agent asked, or of a background ask: its reply when
  // a reply was handed (replied), else its progress. A session that is gone gets no line.
  async #handOffLine(t: Topic, source: string, replied: boolean) {
    let state;
    try {
      state = await this.#topics.sessions.get(source);
    } catch {
      return undefined;
    }
    const subscription = state.consumers.find((c) => 'session' in c.consumer && c.consumer.session === t.session);
    const brief = subscription && 'session' in subscription.consumer && subscription.consumer.brief;
    if (brief) return '已把另一个聊天里开的话题的进展交给 Agent';
    const opened = Boolean(subscription && !subscription.types.includes('reply'));
    const what = replied ? '回复' : '进展';
    const labels = state.spec.labels ?? {};
    if (labels.plugin !== pluginLabel) return `已把后台话题「${state.spec.title}」的${what}交给 Agent`;
    const asked = this.#store.data.topics.find((x) => x.id === labels.topic);
    const title = asked?.title ?? state.spec.title;
    if (opened) return `已把话题「${title}」的进展交给 Agent`;
    const chat = this.#store.data.bindings.find((b) => b.id === asked?.bindingId)?.name ?? '';
    return `已把「${chat}」话题「${title}」的${what}交给 Agent`;
  }

  // A reply of the agent of topic t: an output of its task, which the thread sink posts as cards (see threadSink), saying at the end that the
  // runtime cut it when it did. The replies of the handoff of the resident are its own (see ResidentSessions.inHandoff).
  async #reply(t: Topic, text: string, truncated?: true) {
    if (t.resident && this.#topics.residentSessions.inHandoff(t)) return;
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

  // The agent of topic t waits in its terminal, or its machine is offline and what was given to it waits: the thread hears it once.
  async #stuck(t: Topic, reason: 'terminal' | 'machine_offline') {
    if (t.resident) return this.#topics.residentSessions.stuck(t, reason);
    if (reason === 'terminal') {
      await this.#topics.notify(t, stuckLine(t));
      return this.#topics.cot.waiting(t, true);
    }
    const name = t.machineId ? this.#store.data.machines.find((m) => m.id === t.machineId)?.name : undefined;
    await this.#topics.notify(
      t,
      `机器 ${name ?? t.machineId} 暂时不在线，这条消息先留着，机器连上后会自动交给 Agent，不用重发。`,
    );
  }

  // Inputs of topic t that will not be answered: their messages lose their reactions, the COT of a turn that the agent left shows that it
  // failed, and the thread hears why for the messages of people. Inputs that fail because the session closed are the topic's end, which says
  // it.
  async #failed(t: Topic, inputs: string[], reason: keyof typeof failureWords) {
    await this.#dropReactions(t, inputs);
    if (reason === 'exited') await this.#topics.cot.closeError(t, failureWords.exited);
    if (reason === 'closed') return;
    if (t.resident) return this.#topics.residentSessions.failed(t, inputs, reason);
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
    const report = t.endReport;
    if (!report) return;
    delete t.endReport;
    this.#store.save();
    const tasks = this.#topics.tasks;
    const task = this.#topics.task(t);
    if (tasks.get(task).state !== 'open') return;
    try {
      tasks.end(task, report.achieved ? 'achieved' : 'dropped', report.summary);
    } catch (e) {
      this.#store.log('话题任务', `${agentNameOf(t)}：任务没有结束，${brief(e)}`, 'error');
      await this.#topics.notify(t, `任务没有结束：${brief(e)}`);
    }
  }

  // The session of topic t closed, other than by the topic itself: an adopted agent went, and the topic ends with its notice; any other
  // ends quietly, and the next message opens a new session on its conversation. The resident goes on with a new session (see
  // ResidentSessions).
  async #closed(t: Topic) {
    if (t.resident) return this.#topics.residentSessions.closed(t);
    await this.#topics.lifecycle.end(t, t.adopted ? adoptedGone : undefined, 'Agent 会话已结束');
  }
}
