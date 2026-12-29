import { isSilentReply } from '../sessions/silent-reply.ts';
import { readInput } from './inbound.ts';
import { feishuLink } from './feishu-links.ts';
import type { FeishuLinks } from './feishu-links.ts';
import { isRecord } from '../store/core.ts';
import { visibleTopics } from './storage.ts';
import { consoleState } from './console-topics.ts';
import { whereItRunsNow } from '../capabilities/agent-configs.ts';
import { requestOf } from './request-cards.ts';
import { sessionRefOf } from './topics.ts';
import { sessionWords, statusWords, taskWords } from './opened-topics.ts';
import { stateOf, waitsOf } from './session-requests.ts';
import { sameRequest } from '../sessions/requests.ts';
import { foundIn } from '../tasks/owner-waits.ts';
import type { Store } from './storage.ts';
import type { Ask } from '../asks/contracts.ts';
import type { Machine } from '../capabilities/contracts.ts';
import type { OpenedBy, SessionRef, Topic } from './contracts.ts';
import type { Consumer, SessionState } from '../sessions/session-types.ts';
import type { Asks } from '../asks/asks.ts';
import type { TopicFacts, TopicLinks } from '../tasks/graph.ts';
import type { TaskState } from '../tasks/task-types.ts';
import type { Found } from '../tasks/owner-waits.ts';
import type { BlockedWait, OpenTopic, RequestWait, UnansweredAsk } from '../tasks/waiting.ts';
import type { OpenedTopic } from './opened-topics.ts';
import type { Topics } from './topics.ts';

function visibleOutput(body: unknown): body is { text: string } {
  return (
    isRecord(body) &&
    !('mentions' in body) &&
    typeof body.text === 'string' &&
    !isSilentReply({ text: body.text, truncated: body.truncated === true })
  );
}

// How long norn task list keeps showing an opened topic whose task ended.
const listedAfterEndMs = 7 * 24 * 60 * 60 * 1000;

// A recent message is shown in at most 2000 characters. Its end is kept with its beginning, because an agent usually
// asks the owner at the end of a long reply.
const messageLimit = 2000;
const messageEnd = 1400;
function shortened(text: string) {
  if (text.length <= messageLimit) return text;
  const start = text.slice(0, 500);
  const end = text.slice(-messageEnd);
  return `${start}\n（中间省略 ${text.length - start.length - end.length} 个字符）\n${end}`;
}

// What the topics tell the views of what waits on the owner and what the owner waits on (see tasks/waiting.ts), and norn task list: read
// from the records of the topics and the state of their sessions.
export class TopicViews {
  #store: Store;
  #topics: Topics;
  #asks: Pick<Asks, 'find'>;
  #connected: (m: Machine) => boolean;

  // asks are the background asks, one of which may be what asked a topic. connected tells whether the client of a machine is connected to the
  // control plane, whatever its runtime does (see whereItRunsNow).
  constructor({
    store,
    topics,
    asks,
    connected,
  }: {
    store: Store;
    topics: Topics;
    asks: Pick<Asks, 'find'>;
    connected: (m: Machine) => boolean;
  }) {
    this.#store = store;
    this.#topics = topics;
    this.#asks = asks;
    this.#connected = connected;
  }

  // The state of the session of open topic t, or nothing.
  async #sessionOf(t: Topic): Promise<SessionState | undefined> {
    if (t.state !== 'open' || !t.session || t.going) return undefined;
    try {
      return await this.#topics.sessions.get(t.session);
    } catch {
      return undefined;
    }
  }

  // What the agent of topic t is doing, as the views say it: what its session does while it is open, else what its record says.
  async statusOf(t: Topic) {
    const state = await this.#sessionOf(t);
    return state ? sessionWords(state) : statusWords[t.state];
  }

  // What the agents of the open topics wait on that only the owner can give, each with since when: the requests that can be answered now, each
  // with whether the thread shows a card for it, which Feishu may have refused, and the waits in a terminal.
  async waitingAgents(): Promise<Found<RequestWait | BlockedWait>> {
    const waiting = await this.#topics.sessions.waiting();
    const open = visibleTopics(this.#store.data).filter(
      (t) => t.state === 'open' && t.session && waiting.has(t.session),
    );
    return foundIn(open, topicText, async (topic) => {
      const { requests, terminal } = await waitsOf(this.#topics.sessions, topic.session!);
      return [
        ...requests.map((wait): RequestWait => {
          const card = topic.cards.some((c) => sameRequest(requestOf(c), wait.request));
          return { kind: 'request', topic, session: topic.session!, ...wait, ...(card && { card }) };
        }),
        ...(terminal ? [{ kind: 'blocked' as const, topic, ...terminal }] : []),
      ];
    });
  }

  // The topics of the owner's direct chats whose task has not ended, whoever opened them, which the owner waits on: what each agent is doing,
  // and when it last did something. The resident is the owner's conversation with it, not work that the owner waits on.
  async openInDirectChats(): Promise<Found<OpenTopic>> {
    const direct = new Set(this.#store.data.bindings.filter((b) => b.chatType === 'p2p').map((b) => b.id));
    const tasks = this.#taskFacts();
    const open = visibleTopics(this.#store.data).filter(
      (t) => direct.has(t.bindingId) && !this.#topics.store.residents.has(t.id) && tasks.stateOf(t) === 'open',
    );
    return foundIn(open, topicText, async (t) => [
      { kind: 'topic', topic: t, status: await this.statusOf(t), activeAt: tasks.activeAt(t) },
    ]);
  }

  // The requests of other agents to topics whose answer has not come back, which the owner waits on: inputs of the sessions of topics that
  // name another topic or a background ask as their consumer and have no outcome yet, and messages of such requests that wait for their
  // topic to start. Each with what the asked agent is doing, and since when: the last time that something was given to it.
  async unansweredAsks(): Promise<Found<UnansweredAsk>> {
    const there = visibleTopics(this.#store.data);
    return foundIn(there, topicText, async (t) => {
      const state = t.state === 'open' && t.session ? await stateOf(this.#topics.sessions, t.session) : undefined;
      const consumers = state ? Object.values(state.replyTo) : (t.pending ?? []).map((msg) => msg.replyTo);
      const askers: (Topic | Ask)[] = [];
      for (const consumer of consumers) {
        const asker = consumer && this.#askerOf(consumer);
        if (asker && !askers.includes(asker)) askers.push(asker);
      }
      if (!askers.length) return [];
      return [{ kind: 'ask', topic: t, askers, status: await this.statusOf(t), since: this.#lastGiven(t) }];
    });
  }

  // The topic or the background ask that consumer is, or nothing.
  #askerOf(consumer: Consumer): Topic | Ask | undefined {
    if ('session' in consumer) return this.#asks.find(consumer.session);
    return this.#topics.topicOfConsumer(consumer);
  }

  // When something was last given to the agent of topic t: the latest input of its task, or its creation when it has none.
  #lastGiven(t: Topic) {
    const task = this.#store.links.idFor(t.id);
    const last = task && this.#topics.tasks.lastInput(task);
    return Math.max(t.createdAt, last ? last.at : 0);
  }

  // What the task log says of any topic now, read once for all topics, since a view asks for many of them:
  // - taskOf: the id of its task, or nothing when it has none.
  // - stateOf: how its task stands; a topic that has no task yet counts as open.
  // - activeAt: when it last did something: the latest record of its task, or its creation when it has none.
  #taskFacts() {
    const taskIds = this.#store.links.taskIds();
    const states = new Map(this.#topics.tasks.list().map((task) => [task.id, task.state]));
    const recorded = this.#topics.tasks.lastRecordTimes();
    const ofTask = <T>(facts: Map<string, T>, t: Topic) => {
      const id = taskIds.get(t.id);
      return id ? facts.get(id) : undefined;
    };
    return {
      taskOf: (t: Topic) => taskIds.get(t.id),
      stateOf: (t: Topic): TaskState => ofTask(states, t) ?? 'open',
      activeAt: (t: Topic) => Math.max(t.createdAt, ofTask(recorded, t) ?? 0),
    };
  }

  // Local activity only. The task index and the last journal times are read once for all topics.
  activity() {
    const { activeAt } = this.#taskFacts();
    return visibleTopics(this.#store.data).map((topic) => ({ topic, lastAt: activeAt(topic) }));
  }

  // A polling view built entirely from local indexes. A shared task's output does not identify
  // which topic received it, so leave the preview out in that case.
  places(ids: Set<string>, links: Pick<FeishuLinks, 'cached'>) {
    const taskIds = this.#store.links.taskIds();
    const shared = new Set<string>();
    const unique = new Set<string>();
    for (const task of taskIds.values()) {
      if (unique.has(task)) shared.add(task);
      unique.add(task);
    }
    const selected = visibleTopics(this.#store.data).filter((t) => ids.has(t.id));
    const requested = selected.flatMap((t) => taskIds.get(t.id) ?? []);
    const entries = this.#topics.tasks.latestEntries(requested);
    const times = this.#topics.tasks.lastRecordTimes();
    const bindings = new Map(this.#store.data.bindings.map((b) => [b.id, b]));
    const apps = new Map(this.#store.data.apps.map((a) => [a.id, a]));
    return new Map(
      selected.map((topic) => {
        const task = taskIds.get(topic.id);
        const binding = bindings.get(topic.bindingId);
        const app = apps.get(topic.appId);
        const root = links.cached(topic);
        const link = feishuLink(app, topic, root);
        const entry = task && !shared.has(task) ? entries.get(task) : undefined;
        let lastMessage: { senderName?: string; text: string } | undefined;
        if (entry) {
          if ((entry.outputAt ?? -1) >= (entry.inputAt ?? 0)) {
            if (visibleOutput(entry.output)) lastMessage = { senderName: 'Agent', text: entry.output.text };
          } else if (entry.ref?.startsWith('feishu:')) {
            const input = readInput(entry.input);
            if (input) lastMessage = { text: input.text, ...(input.senderName && { senderName: input.senderName }) };
          }
        }
        return [
          topic.id,
          {
            topicId: topic.id,
            title: topic.title,
            chatId: topic.chatId,
            chatName: binding?.name ?? '',
            chatType: binding?.chatType,
            requiresMention: binding?.requireMention ?? false,
            ...root,
            ...(app && { appId: app.appId }),
            ...(link && { feishuUrl: link.url, feishuUrlKind: link.kind }),
            ...(this.#store.residents.has(topic.id) && { resident: true }),
            lastAt: Math.max(topic.createdAt, task ? (times.get(task) ?? 0) : 0),
            ...(lastMessage && { lastMessage }),
          },
        ];
      }),
    );
  }

  // Never infer an owner reply from the opener or from absence in memberMessages.
  recentMessages(topic: Topic) {
    const messages: { role: 'owner' | 'agent' | 'unknown' | 'bridge' | 'schedule'; text: string; at: number }[] = [];
    const task = this.#store.links.idFor(topic.id);
    if (!task) return messages;
    const tasks = this.#topics.tasks;
    for (const { type, at, data } of tasks.journalBack(task)) {
      if (type === 'input.added' && typeof data.ref === 'string' && data.ref.startsWith('feishu:')) {
        const input = readInput(tasks.inputByRef(task, data.ref)?.body);
        if (!input || input.role === 'member') continue;
        if (input.role === 'unknown') {
          const id = data.ref.slice('feishu:'.length);
          if (!topic.messageIds.includes(id) || topic.memberMessages?.some((m) => m.messageId === id)) continue;
        } else if (input.topicId !== topic.id) continue;
        messages.push({ role: input.role, text: shortened(input.text), at });
      } else if (type === 'output.added' && typeof data.output === 'string') {
        const body = tasks.output(data.output).body;
        if (visibleOutput(body)) messages.push({ role: 'agent', text: shortened(body.text), at });
      }
      if (messages.length === 6) break;
    }
    return messages.reverse();
  }

  // What the place of topic t in the graph follows from. A topic that took over the session of a run keeps the workspace of that run (see
  // Topics.takeOver).
  #linksOf(t: Topic, taskId: string | undefined): TopicLinks {
    return {
      id: t.id,
      createdAt: t.createdAt,
      resident: this.#topics.store.residents.has(t.id),
      openedBy: t.openedBy,
      tookOverRun: t.workspace !== undefined,
      askers: this.#topics.replyFollowers(t).flatMap((follower) => sessionRefOf(follower) ?? []),
      taskId,
    };
  }

  // What the place of each topic in the graph follows from.
  graphLinks(): TopicLinks[] {
    const taskIds = this.#store.links.taskIds();
    return visibleTopics(this.#store.data).map((t) => this.#linksOf(t, taskIds.get(t.id)));
  }

  // What the graph needs of each topic.
  async graphFacts(): Promise<TopicFacts[]> {
    const tasks = this.#taskFacts();
    const topics = visibleTopics(this.#store.data);
    const statuses = await this.#topics.statusesOf(topics);
    return topics.map((t) => ({
      ...this.#linksOf(t, tasks.taskOf(t)),
      title: t.title,
      bindingId: t.bindingId,
      chat: this.#topics.chats.of(t)?.name,
      ...whereItRunsNow(this.#store.data, { ...t, kind: t.adopted?.kind }, this.#connected),
      state: consoleState(t.state),
      status: statuses.get(t.id),
      taskState: tasks.stateOf(t),
      activeAt: tasks.activeAt(t),
      adopted: t.adopted !== undefined,
      viaApi: t.openKey !== undefined,
    }));
  }

  // The topics that opener, a topic or a background ask, opened with norn task open, as norn task list shows them: those whose task is open,
  // and those whose task ended within listedAfterEndMs; earlier counts the others, which the list leaves out so that it stays short for an
  // agent that has opened topics for months.
  async openedBy(opener: SessionRef): Promise<{ topics: OpenedTopic[]; earlier: number }> {
    const opened = visibleTopics(this.#store.data).filter((t) => t.openedBy && sameOpener(t.openedBy, opener));
    const tasks = this.#taskFacts();
    const listed = opened.filter((t) => tasks.stateOf(t) === 'open' || this.#endedRecently(t));
    const topics: OpenedTopic[] = [];
    for (const t of listed) topics.push(await this.#describe(t, tasks.stateOf(t)));
    return { topics, earlier: opened.length - listed.length };
  }

  // Whether the task of topic t, which ended, ended within listedAfterEndMs.
  #endedRecently(t: Topic) {
    const ended = this.#topics.tasks.journal(this.#topics.task(t)).findLast((r) => r.type === 'task.ended');
    return ended != null && this.#topics.now() - ended.at < listedAfterEndMs;
  }

  // Opened topic t, whose task stands at task, as the agent that opened it reads it: its title, its id and its chat, what its agent is doing
  // and how its task stands.
  async #describe(t: Topic, task: TaskState): Promise<OpenedTopic> {
    const chat = this.#store.data.bindings.find((b) => b.id === t.bindingId)?.name ?? '';
    return {
      title: t.title,
      topicId: t.id,
      chat,
      status: await this.statusOf(t),
      task: taskWords[task],
    };
  }
}

// Topic t in a line of the log.
const topicText = (t: Topic) => `话题「${t.title}」（ID ${t.id}）`;

// Whether opened, who opened a topic, is the topic or the background ask opener; the run of a schedule is neither.
function sameOpener(opened: OpenedBy, opener: SessionRef) {
  if ('topic' in opener) return 'topic' in opened && opened.topic === opener.topic;
  return 'ask' in opened && opened.ask === opener.ask;
}
