import { createHash } from 'node:crypto';
import type { Topics } from '../topics/topics.ts';
import { hasResident } from '../topics/resident.ts';
import type { Asks } from '../asks/asks.ts';
import type { Sessions } from '../sessions/sessions.ts';
import type { SessionCaller } from '../sessions/session-types.ts';
import { repliesPrivately } from '../tasks/upstream.ts';
import type { PluginCaller, PluginInput, SendResult, Plugin } from './api.ts';
import { inputPrefix, type PluginJournal } from './journal.ts';

type Dependencies = { topics: Topics; asks: Asks; sessions: Sessions };
type Refusal = Extract<SendResult, { code: string }>;
const refused = (code: Refusal['code'], error: string): Refusal => ({ code, error });
const valid = (id: unknown) => typeof id === 'string' && !!id.trim() && !id.includes('\0');

// A holder can disappear before the last input fails. Its session labels still identify the producer.
export function sessionKind({ topics, asks }: Dependencies, caller: SessionCaller): PluginCaller['kind'] {
  if (asks.holds(caller)) return 'ask';
  if (topics.holds(caller)) return 'topic';
  return caller.labels.plugin === 'schedule' ? 'schedule' : 'run';
}

export class PluginInputs {
  #deps: Dependencies;
  #journal: PluginJournal;
  #disabled = new Set<string>();
  note?: Plugin['note'];
  constructor(deps: Dependencies, journal: PluginJournal) {
    this.#deps = deps;
    this.#journal = journal;
    journal.db.exec(`create table if not exists plugin_inputs(
      id text primary key,name text,hash text,session text,receipt text,ownerOnly integer,pending integer);
      create index if not exists plugin_pending on plugin_inputs(name) where pending=1`);
    deps.sessions.allowInput = (caller, id) => {
      if (!id.startsWith('plugin:')) return true;
      const row = journal.db.prepare('select name,ownerOnly from plugin_inputs where id=?').get(id);
      return !!row && !this.#disabled.has(String(row.name)) && (!row.ownerOnly || repliesPrivately(deps, caller));
    };
    deps.sessions.onOutcome = (db, caller, at, event, finalReply) => {
      const { inputs } = event;
      for (const id of inputs)
        if (id.startsWith('plugin:')) db.prepare('update plugin_inputs set pending=0 where id=?').run(id);
      const common = {
        session: caller.session,
        kind: sessionKind(deps, caller),
        topicId: this.#origin(caller),
        inputs,
        at,
      };
      if (event.type === 'failed') journal.append(db, { ...common, type: 'input.failed', reason: event.reason });
      else
        journal.append(db, {
          ...common,
          type: 'turn.ended',
          reason: event.reason,
          interrupted: event.interrupted,
          finalReply,
          error: event.error,
        });
    };
  }

  #origin(caller: SessionCaller) {
    const { topics, asks } = this.#deps;
    const ask = asks.askOf(caller);
    if (ask) return asks.originTopic(ask)?.id;
    const topic = topics.topicOf(caller);
    return topic?.session === caller.session ? topic.id : undefined;
  }

  async send(name: string, input: PluginInput): Promise<SendResult> {
    if (
      !input ||
      !valid(input.id) ||
      !valid(input.text) ||
      [input.session, input.topicId, input.bindingId].filter((x) => x !== undefined).length !== 1 ||
      !valid(input.session ?? input.topicId ?? input.bindingId) ||
      [input.onlyWhenIdle, input.ownerOnly].some((x) => x !== undefined && typeof x !== 'boolean')
    )
      return refused('invalid_params', '需要输入 ID、正文和唯一的目标');
    const { topics, sessions } = this.#deps;
    const id = inputPrefix(name) + input.id;
    const hash = createHash('sha256')
      .update(
        JSON.stringify([
          input.session,
          input.topicId,
          input.bindingId,
          input.text,
          !!input.onlyWhenIdle,
          !!input.ownerOnly,
        ]),
      )
      .digest('hex');
    const replay = (): SendResult | undefined => {
      const row = this.#journal.db.prepare('select hash,receipt from plugin_inputs where id=?').get(id);
      if (row)
        return row.hash === hash
          ? { ...JSON.parse(String(row.receipt)), created: false }
          : refused('id_conflict', '输入 ID 已用于不同内容');
    };
    const seen = replay();
    if (seen) return seen;

    let topic = input.topicId ? topics.find(input.topicId) : undefined;
    if (input.topicId && !topic) return refused('unknown_topic', '话题不存在');
    if (input.bindingId) {
      const binding = topics.store.data.bindings.find((b) => b.id === input.bindingId);
      if (!binding?.enabled || !hasResident(binding)) return refused('unknown_binding', '没有可用的聊天会话');
      topic = topics.residentSessions.ready(binding);
      if (!topic) return refused('starting', '会话尚未就绪');
    }
    const session = input.session ?? topic?.session;
    if (!session) return refused('topic_not_live', '话题没有运行中的会话');
    const state = await sessions.get(session).catch((e) => {
      if (e.code !== 'session_not_found') throw e;
    });
    if (!state) return refused('session_not_found', '没有这个会话');
    const caller = { session, labels: state.spec.labels ?? {} };
    topic ??= topics.topicOf(caller);
    const topicId = this.#origin(caller);
    const starting = !state.turn && !state.queued.length && !state.current.length && state.status !== 'working';
    const extra =
      starting && topicId && this.note
        ? await this.note({ when: 'turn', session, topicId, text: input.text, openedByOwner: false, plugin: name })
        : undefined;
    // Another caller may have committed this ID while the note was being prepared.
    const duplicate = replay();
    if (duplicate) return duplicate;
    if (this.#disabled.has(name)) throw Error('插件已关闭');
    if (
      topic &&
      (topic.session !== session ||
        topic.state !== 'open' ||
        topic.going ||
        topics.store.links.ended(topic.id, topics.tasks))
    )
      return refused('topic_not_live', '话题已结束或正在切换');
    const privateOutput = repliesPrivately(this.#deps, caller);
    if (input.ownerOnly && !privateOutput) return refused('private_output_required', '回复可能到达群聊');
    let receipt: SendResult | undefined;
    try {
      await sessions.send(
        session,
        { id, text: input.text, note: extra?.note },
        {
          accept: (db, current, acceptedAt, renewing) => {
            if (input.onlyWhenIdle) {
              if (
                current.queued.length ||
                current.requests.length ||
                current.answering?.length ||
                topic?.awaitingReply?.length
              )
                throw refused('pending', '已有输入或请求在等候');
              if (renewing || current.current.length || current.turn || !['idle', 'suspended'].includes(current.status))
                throw refused('busy', '会话不空闲');
              const { agent } = current.spec;
              const machine = topics.store.data.machines.find((m) => m.id === agent.machine);
              if (
                !machine?.enabled ||
                sessions.paused(agent.machine) ||
                !topics.deps.online(machine, 'start' in agent ? agent.start.kind : undefined)
              )
                throw refused('machine_offline', '机器不可用');
            }
            receipt = { created: true, session, ...(topicId && { topicId }), acceptedAt, privateOutput };
            db.prepare('insert into plugin_inputs values(?,?,?,?,?,?,1)').run(
              id,
              name,
              hash,
              session,
              JSON.stringify(receipt),
              Number(!!input.ownerOnly),
            );
          },
        },
      );
    } catch (e) {
      if (e.code === 'closed' || e.code === 'session_not_found') return refused(e.code, e.message);
      if (e.error && e.code) return e;
      throw e;
    }
    return receipt ?? refused('id_conflict', '输入 ID 已被使用');
  }

  async withdraw(name: string, request: { inputs: string[] }) {
    if (!Array.isArray(request?.inputs) || !request.inputs.every(valid)) throw Error('输入 ID 列表无效');
    return this.#withdraw(name, new Set(request.inputs));
  }

  async #withdraw(name: string, filter?: Set<string>) {
    const prefix = inputPrefix(name);
    const order: string[] = [];
    const groups = new Map<string, string[]>();
    for (const row of this.#journal.db
      .prepare('select id,session from plugin_inputs where name=? and pending=1 order by rowid')
      .all(name)) {
      const id = String(row.id),
        session = String(row.session);
      if (filter && !filter.has(id.slice(prefix.length))) continue;
      order.push(id);
      if (!groups.has(session)) groups.set(session, []);
      groups.get(session)!.push(id);
    }
    const removed = new Set(
      (await Promise.all([...groups].map(([s, ids]) => this.#deps.sessions.withdraw(s, ids)))).flat(),
    );
    return order.filter((id) => removed.has(id)).map((id) => id.slice(prefix.length));
  }
  enable(name: string) {
    this.#disabled.delete(name);
  }
  async disable(name: string) {
    this.#disabled.add(name);
    await this.#withdraw(name);
  }
}
