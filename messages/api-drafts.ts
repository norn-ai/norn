import { publicText } from '../store/core.ts';
import { sinkName } from './messages.ts';
import { latestForTask } from '../topics/task-routing.ts';
import type { Store } from './storage.ts';
import type { Messages } from './messages.ts';
import type { Tasks } from '../tasks/task-core.ts';
import type { Judgments, Judgment } from './draft-judgments.ts';
import type { Address, Body, Receipt } from '../feishu/outbound-cards.ts';
import type { Delivery, JournalRecord } from '../tasks/task-types.ts';

// What a judge (a trusted caller) reads and does to decide whether a draft that an agent made as the owner is sent as it is, or is left to the owner (see
// Messages.judge): the drafts that Bridge holds for a judgment (GET /api/drafts/judging), what happened to the drafts before
// (GET /api/drafts/history) and the judgment itself (POST /api/drafts/judge). Bridge decides nothing here; it holds the draft, applies the
// judgment and keeps the record.

type Answer = { status: number; body: object };
// The refusals of the judgment and their statuses.
const statuses: Record<string, number> = { invalid_request: 400, unknown_draft: 404, not_judging: 409 };

const historyDefault = 50;
const historyMost = 200;

type Chat = { id: string; name: string; type: 'group' | 'p2p' };
type Topic = { id: string; title: string };
type Held = {
  id: string;
  createdAt: number;
  topic: Topic;
  chat: Chat;
  replyTo?: { messageId: string; text?: string };
  thread: boolean;
  text: string;
  mentions: { id: string; name: string }[];
  attachments: { name: string }[];
};
// How a draft ended: sent as it was, sent after the owner changed it, not sent by the owner, taken back by the agent, left when its task was
// dropped, failed to send, or still waiting.
type Outcome = 'sent' | 'edited' | 'rejected' | 'withdrawn' | 'dropped' | 'failed' | 'awaiting';
type Past = {
  id: string;
  createdAt: number;
  decidedAt: number | null;
  topic: Topic;
  chat: Chat;
  text: string;
  sentText?: string;
  outcome: Outcome;
  decidedBy: 'owner' | 'judge' | null;
  judgment: Judgment | null;
  correction: { at: number } | null;
};

type Deps = {
  tasks: Pick<Tasks, 'list' | 'get' | 'journal'>;
  judgments: Pick<Judgments, 'get'>;
  messages: Pick<Messages, 'holding' | 'judge' | 'quoted'>;
  now?: () => number;
};

const chatOf = (to: Address): Chat => ({ id: to.chatId, name: to.chatName, type: to.chatType });
const isDraft = (d: Delivery) => 'sink' in d.target && d.target.sink === sinkName;

export class ApiDrafts {
  declare store: Store;
  declare deps: Deps;
  constructor(store: Store, deps: Deps) {
    this.store = store;
    this.deps = deps;
  }

  topicOf(task: string): Topic {
    const topic = latestForTask(this.store.data.topics, this.store.links, task);
    return { id: topic?.id ?? '', title: topic?.title ?? '' };
  }

  // GET /api/drafts/judging: the drafts that wait for a judgment, the oldest first.
  judging(): { drafts: Held[] } {
    const drafts: Held[] = [];
    for (const row of this.deps.messages.holding()) {
      const task = this.deps.tasks.get(row.task),
        d = task.deliveries.find((x) => x.id === row.delivery);
      if (!d) continue;
      const to = (d.target as { to: Address }).to,
        body = d.body as Body,
        quoted = to.replyTo ? this.deps.messages.quoted(row.task, to.replyTo) : undefined;
      drafts.push({
        id: d.id,
        createdAt: d.createdAt,
        topic: this.topicOf(row.task),
        chat: chatOf(to),
        ...(to.replyTo && { replyTo: { messageId: to.replyTo, ...(quoted && { text: quoted.text }) } }),
        thread: Boolean(to.thread),
        text: body.text,
        mentions: body.mentions.map((m) => ({ id: m.id, name: m.name })),
        attachments: (body.attachments ?? []).map((a) => ({ name: a.name })),
      });
    }
    return { drafts };
  }

  // GET /api/drafts/history: what became of the drafts, the newest first, of the chat when given, at most limit of them.
  history(chat?: string | null, limit?: string | null): { drafts: Past[] } {
    const asked = Number(limit);
    const most = Math.min(Number.isInteger(asked) && asked > 0 ? asked : historyDefault, historyMost);
    const found: { d: Delivery; outputText: string }[] = [];
    for (const task of this.deps.tasks.list().reverse()) {
      const view = this.deps.tasks.get(task.id);
      for (const d of view.deliveries.filter(isDraft).reverse()) {
        if (chat && (d.target as { to: Address }).to.chatId !== chat) continue;
        const output = view.outputs.find((o) => o.id === d.output);
        found.push({ d, outputText: (output?.body as Body).text });
      }
    }
    found.sort((a, b) => b.d.createdAt - a.d.createdAt);
    return { drafts: found.slice(0, most).map(({ d, outputText }) => this.pastOf(d, outputText)) };
  }

  pastOf(d: Delivery, outputText: string): Past {
    const row = this.deps.judgments.get(d.id),
      journal = this.deps.tasks.journal(d.task).filter((r) => r.data.delivery === d.id),
      decided = d.state !== 'awaiting' && d.state !== 'sending';
    const past: Past = {
      id: d.id,
      createdAt: d.createdAt,
      decidedAt: decided ? this.decidedAt(d, journal) : null,
      topic: this.topicOf(d.task),
      chat: chatOf((d.target as { to: Address }).to),
      text: outputText,
      outcome: this.outcomeOf(d, outputText, journal),
      decidedBy: !decided ? null : row?.state === 'sent' ? 'judge' : 'owner',
      judgment: row?.judgment ?? null,
      correction: row?.correctedAt == null ? null : { at: row.correctedAt },
    };
    if (past.outcome === 'edited') past.sentText = (d.body as Body).text;
    return past;
  }

  outcomeOf(d: Delivery, outputText: string, journal: JournalRecord[]): Outcome {
    if (d.state === 'delivered') return (d.body as Body).text === outputText ? 'sent' : 'edited';
    if (d.state === 'failed') return 'failed';
    if (d.state !== 'rejected') return 'awaiting';
    const rejected = journal.findLast((r) => r.type === 'delivery.rejected');
    if (rejected?.data.decision === 'withdrawn') return 'withdrawn';
    return rejected?.data.reason === 'dropped' ? 'dropped' : 'rejected';
  }

  // When the draft was decided: for a draft that went out, when it did; otherwise the last record of its state.
  decidedAt(d: Delivery, journal: JournalRecord[]): number {
    if (d.state === 'delivered') return (d.receipt as Receipt).at;
    return journal.findLast((r) => r.type === 'delivery.' + d.state)?.at ?? d.createdAt;
  }

  // POST /api/drafts/judge {id, send, reason, dryRun}: 200 with the state of the draft, or a refusal.
  async judge(request: Record<string, unknown>): Promise<Answer> {
    const { id, send, reason, dryRun } = request;
    try {
      if (typeof id !== 'string' || !id) throw refused('invalid_request', 'id 应为草稿的 ID');
      if (typeof send !== 'boolean') throw refused('invalid_request', 'send 应为 true 或 false');
      if (typeof reason !== 'string' || !reason.trim()) throw refused('invalid_request', 'reason 应为判断的理由');
      if (typeof dryRun !== 'boolean') throw refused('invalid_request', 'dryRun 应为 true 或 false');
      const state = await this.deps.messages.judge(id, { send, reason: reason.trim().slice(0, 1000), dryRun });
      return { status: 200, body: { state } };
    } catch (error) {
      const code: string = error.code;
      if (!statuses[code]) throw error;
      return { status: statuses[code], body: { error: code === 'invalid_request' ? publicText(error.message) : code } };
    }
  }
}

const refused = (code: string, message: string) => Object.assign(Error(message), { code });
