import { isSilentReply } from '../sessions/silent-reply.ts';
import { threadSinkName } from './thread-sink.ts';
import { agentNameOf } from './agent-name.ts';
import type { Store } from './storage.ts';
import type { Segment, Topic } from './contracts.ts';
import type { SessionEvent } from '../sessions/session-types.ts';
import { messageOfInput, type Topics } from './topics.ts';

type Reply = Extract<SessionEvent, { type: 'reply' }>;
type TurnEnded = Extract<SessionEvent, { type: 'turn.ended' }>;
// What a task output of a reply holds, as the thread sink takes it (see threadSink).
type ReplyBody = { text: string; truncated?: true };

// What a topic shows of what its agent says in a turn (see docs/topics.md, 「回复转发」). An open task records every reply and
// keeps its whole text. The thread gets a card only for the final reply of a turn, since the owner and the colleagues who read the thread
// want the answer, not every step on the way to it; how the turn goes shows in its COT.
//
// Claude and Antigravity report each segment that they write as progress, and only the end of the turn names the one that is the final
// reply. So the newest segment is held until the topic knows what it is: once the agent goes on, with a tool call or the next segment, it
// goes into the COT; when the end of the turn names it the final reply, into the thread. A turn that waits or stops without naming its
// final reply (a request, the terminal, the machine, a cancel, an exit, the end of the session) posts the held segment into the thread,
// since it may be the agent's last words or its question, which the owner must see. A reply that the agent marks final as it comes, as
// Codex does, goes into the thread at once unless delivery needs the exact inputs known only at turn end.
//
// The segments of the turn under way are on the topic record (see Topic.segments), so that a restart in the middle of a turn still shows
// each segment once, where it belongs.
export class TurnReplies {
  #store: Store;
  #topics: Topics;

  constructor({ store, topics }: { store: Store; topics: Topics }) {
    this.#store = store;
    this.#topics = topics;
  }

  // A reply of the agent of topic t (event). The replies of the handoff of the resident are its own (see ResidentSessions.inHandoff).
  async said(t: Topic, event: Reply) {
    if (this.#store.residents.has(t.id) && this.#topics.residentSessions.inHandoff(t)) return;
    // The same event read again after a restart (see Sessions.consume) was taken already.
    if (t.segments?.some((s) => s.cursor === event.cursor)) return;
    await this.goesOn(t);
    const immediate = event.phase === 'final' && !isSilentReply(event);
    if (immediate) return this.#post(t, this.#record(t, event));
    // Progress can precede a silent final. Leave it in the session until
    // the thread needs it, since adding an output would reopen a closed task.
    const segment: Segment =
      this.#topics.tasks.state(this.#topics.task(t)) === 'open'
        ? { cursor: event.cursor, output: this.#record(t, event) }
        : { cursor: event.cursor, session: event.session };
    this.#topics.update(t, { segments: [...(t.segments ?? []), segment] });
  }

  // The agent of topic t goes on in its turn, as with a tool call, so the segment that it held was said on the way: it goes into the COT.
  // A turn without a COT, such as one typed in the terminal, does not show it anywhere but in the task log.
  async goesOn(t: Topic) {
    const held = this.#held(t);
    if (!held) return;
    // Marked before the COT is called, as the COT shows anything at most once (see Cot).
    this.#mark(t, held, 'cot');
    if (!('output' in held)) return;
    const { body } = this.#topics.tasks.output(held.output);
    if (!isSilentReply(body as ReplyBody)) await this.#topics.cot.said(t, held.output, (body as ReplyBody).text);
  }

  // The turn of the agent of topic t waits, on a request, its terminal or its machine, or stopped without naming its final reply: the held
  // segment goes into the thread, as the agent's last words or its question.
  async stopped(t: Topic) {
    const held = this.#held(t);
    if (!held) return;
    await this.#show(t, held);
  }

  // The turn of the agent of topic t ended (event). The segment that it names the final reply goes into the thread, unless the thread has
  // it already, also when the COT showed it, since the agent went on after it. The held segment goes into the COT when the turn named a
  // final reply, and into the thread when it named none (see stopped). The segments of the turn are forgotten.
  async ended(t: Topic, event: TurnEnded) {
    const final = event.final === undefined ? undefined : t.segments?.find((s) => s.cursor === event.final);
    if (final && final.shown !== 'thread') await this.#show(t, final, event.inputs);
    if (event.final === undefined) {
      const held = this.#held(t);
      // An upstream error supplies the answer itself. A progress marker
      // must not add a second, contradictory answer to the thread.
      if (held) await this.#show(t, held, event.error ? undefined : event.inputs);
    } else await this.goesOn(t);
    this.#forget(t);
  }

  // A turn of the agent of topic t starts. A segment held from a turn that never ended goes into the thread (see stopped), and the segments
  // of that turn are forgotten.
  async started(t: Topic) {
    await this.stopped(t);
    this.#forget(t);
  }

  // The segment of the turn of topic t that waits to be shown, the newest, if it has not gone anywhere yet.
  #held(t: Topic) {
    const newest = t.segments?.at(-1);
    return newest && !newest.shown ? newest : undefined;
  }

  #record(t: Topic, { text, truncated }: ReplyBody) {
    const tasks = this.#topics.tasks;
    const task = this.#topics.task(t);
    if (tasks.state(task) !== 'open') tasks.reopen(task, 'the agent replied again');
    return tasks.addOutput(task, { text, ...(truncated && { truncated }) }).id;
  }

  // The turn may have started while the task was closed. Both a deferred
  // segment and a recorded output answer the people this turn actually took.
  #waiting(t: Topic, inputs?: string[]) {
    if (!inputs) return false;
    if (t.awaitingReply?.some((id) => inputs.includes(id))) return true;
    return (
      this.#store.residents.has(t.id) &&
      inputs.some((id) => messageOfInput(id) !== undefined && !t.residentCommands?.includes(id))
    );
  }

  async #show(t: Topic, s: Segment, inputs?: string[]) {
    const reply =
      'output' in s
        ? (this.#topics.tasks.output(s.output).body as ReplyBody)
        : this.#topics.sessions.replyAt(s.session, s.cursor);
    if (!reply || (isSilentReply(reply) && !this.#waiting(t, inputs))) return;
    const output = 'output' in s ? s.output : this.#record(t, reply);
    await this.#post(t, output);
    this.#mark(t, s, 'thread');
  }

  // Posts the task output output, a reply of the agent of topic t, into the thread as cards (see threadSink), which say at the end that the
  // runtime cut it when it did. The cards show the text alone: whether it was a segment held until the end of the turn, the final reply or
  // a report of background work tells the owner nothing to do. An output posted before is not posted again (see Tasks.deliver), and a task
  // that ended since the output was recorded is open again for it (see record).
  async #post(t: Topic, output: string) {
    const tasks = this.#topics.tasks;
    const { task } = tasks.output(output);
    if (tasks.state(task) !== 'open') tasks.reopen(task, 'the agent replied again');
    const d = await tasks.deliver(output, { sink: threadSinkName, to: task });
    const b = this.#store.data.bindings.find((x) => x.id === t.bindingId);
    if (d.state === 'failed') this.#store.log('回复转发', `${b?.name}：${agentNameOf(t)} 的回复${d.error}`, 'error');
    else this.#store.log('回复转发', `${b?.name}：已转发 ${agentNameOf(t)} 的回复`);
  }

  #mark(t: Topic, s: Segment, shown: Segment['shown']) {
    const segments = (t.segments ?? []).map((x) => (x.cursor === s.cursor ? { ...x, shown } : x));
    this.#topics.update(t, { segments });
  }

  #forget(t: Topic) {
    if (!t.segments) return;
    delete t.segments;
    this.#store.save();
  }
}
