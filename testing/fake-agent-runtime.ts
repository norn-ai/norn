import type {
  AgentRef,
  AgentRuntime,
  Answer,
  Cursor,
  DeliverResult,
  Input,
  ProcessId,
  RuntimeEvent,
  RuntimeEventBody,
  SourceId,
  StartSpec,
  UpstreamError,
} from '../machines/agent-runtime.ts';

// An in-memory runtime of one machine for the tests of the session layer, so that they never reach the current Runtime: it records what
// the session layer asks of it, keeps its events in a list, and lets a test say what the agents do (see emit and the helpers below it).
// It outlives the Sessions that a test makes over the same database, as the runtime of a machine outlives a restart of the control plane.
//
// - start gives the processes p1, p2… (with the prefix that the constructor names, p by default) with the agent references r1, r2…, and
//   reports each started; a start that asks to resume a conversation resumes it, which started says, unless the conversation is among
//   unresumable, when it starts a new one. A start takes the next of startFailures instead while there are any, rejecting with it. attach takes over an agent under the reference that it is given, as the next process,
//   and reports it started; the next of attachFailures, while there are any, is the error it rejects with, and the next of lostAttaches the
//   error it rejects with after it took the agent over, as when its answer is lost.
// - deliver delivers an input to a running process, which starts its turn (turn.started); one already delivered answers as the first time
//   did. While a turn of the process is under way (from its turn.started to its turn.ended) the input is typed too and joins the turn, which
//   endTurn reports in joined; only a command (text that starts with /) is refused as busy then. The next of deliverAnswers, while there
//   are any, is what it does instead: an answer, an error to reject with, or 'hang', a call that never settles after the input reached the
//   agent, as when the control plane stops in the middle of it. An input answered uncertain answers so again, as the machine does.
// - answer answers a request that the process reported open and closes it as answered; any other rejects with request_not_found. interrupt
//   records the process, which must be running.
// - close ends the process (exited with reason closed); the next of closeFailures, while there are any, is the error it rejects with, or
//   'hang', a call that never settles and closes nothing, as when the control plane stops in the middle of it.
// - detach lets the process go (exited with reason detached); the next of detachFailures, while there are any, is the error it rejects with.
// - breakStream(error) ends the stream that is being read with error, as when reading it fails; the events stay for the next reader.
// - failReads(error) makes every read of the stream fail with error from now on, also the one under way, as when the control plane cannot
//   read the events of the machine for a while; failReads() lets them come back, with the events that came meanwhile.
export class FakeAgentRuntime implements AgentRuntime {
  log: RuntimeEvent[] = [];
  starts: StartSpec[] = [];
  attaches: AgentRef[] = [];
  // Every input that reached an agent, as [process, input].
  typed: [ProcessId, Input][] = [];
  answers: [ProcessId, string, Answer][] = [];
  interrupts: ProcessId[] = [];
  closes: ProcessId[] = [];
  detaches: ProcessId[] = [];
  startFailures: Error[] = [];
  attachFailures: Error[] = [];
  lostAttaches: Error[] = [];
  deliverAnswers: (DeliverResult | Error | 'hang')[] = [];
  closeFailures: (Error | 'hang')[] = [];
  detachFailures: Error[] = [];
  unresumable: string[] = [];
  #prefix: string;
  #delivered = new Set<string>();
  #uncertain = new Set<string>();
  #exited = new Set<ProcessId>();
  #refs = new Map<ProcessId, AgentRef>();
  // The turn under way of each process: its input, and the inputs that joined it.
  #turns = new Map<ProcessId, { id: string; parent?: string; input?: string; joined: string[]; final?: SourceId }>();
  // The requests that each process reported open.
  #requests = new Map<ProcessId, Set<string>>();
  #started = 0;
  #waiters = new Set<() => void>();
  #breaks: Error[] = [];

  constructor(prefix = 'p') {
    this.#prefix = prefix;
  }

  #operations = new Map<string, { process: string; attached: boolean }>();
  async start(spec: StartSpec, operationId: string) {
    const prior = this.#operations.get(operationId);
    if (prior) return { process: prior.process };
    this.starts.push(spec);
    await null;
    const failure = this.startFailures.shift();
    if (failure) throw failure;
    const n = ++this.#started;
    const process = `${this.#prefix}${n}`;
    this.#refs.set(process, `r${n}`);
    const resumed = spec.resume !== undefined && !this.unresumable.includes(spec.resume);
    this.#operations.set(operationId, { process, attached: false });
    this.emit(process, {
      type: 'started',
      operationId,
      kind: spec.kind,
      cwd: spec.cwd,
      ...(resumed && { resume: spec.resume }),
    });
    return { process };
  }

  async attach(ref: AgentRef, operationId: string) {
    const prior = this.#operations.get(operationId);
    if (prior) return { process: prior.process };
    this.attaches.push(ref);
    await null;
    const failure = this.attachFailures.shift();
    if (failure) throw failure;
    const process = `${this.#prefix}${++this.#started}`;
    this.#refs.set(process, ref);
    this.#operations.set(operationId, { process, attached: true });
    this.emit(process, { type: 'started', operationId, kind: 'claude', cwd: '' });
    const lost = this.lostAttaches.shift();
    if (lost) throw lost;
    return { process };
  }

  retries: string[] = [];
  retryFailures: Error[] = [];
  async retry(process: string) {
    this.retries.push(process);
    const failure = this.retryFailures.shift();
    if (failure) throw failure;
    this.emit(process, { type: 'journal', status: 'resumed', reason: 'retry' });
  }
  async cancel(operation: string) {
    const result = this.#operations.get(operation);
    if (result) await (result.attached ? this.detach(result.process) : this.close(result.process));
  }
  async deliver(process: ProcessId, input: Input): Promise<DeliverResult> {
    await null;
    const key = `${process} ${input.id}`;
    if (this.#delivered.has(key)) return { delivered: true };
    if (this.#uncertain.has(key)) return { delivered: false, reason: 'uncertain' };
    const answer = this.deliverAnswers.shift();
    if (answer instanceof Error) throw answer;
    if (answer && answer !== 'hang') {
      if (!answer.delivered && answer.reason === 'uncertain') this.#uncertain.add(key);
      return answer;
    }
    if (this.#exited.has(process)) return { delivered: false, reason: 'gone' };
    const turn = this.#turns.get(process);
    if (turn && input.text.startsWith('/')) return { delivered: false, reason: 'busy' };
    this.#delivered.add(key);
    this.typed.push([process, input]);
    // An input typed into a free agent starts a turn, which takes it as it starts; one typed into a working agent joins its turn.
    if (turn) turn.joined.push(input.id);
    else this.emit(process, { type: 'turn.started', input: input.id, deliveries: [input.id] });
    if (answer === 'hang') return new Promise(() => {});
    return { delivered: true };
  }

  async answer(process: ProcessId, request: string, answer: Answer) {
    await null;
    if (!this.#requests.get(process)?.has(request)) throw coded('request_not_found', `no request ${request}`);
    this.answers.push([process, request, answer]);
    this.emit(process, { type: 'request.closed', request, how: 'answered' });
  }

  async interrupt(process: ProcessId) {
    await null;
    if (this.#exited.has(process) || !this.#refs.has(process))
      throw coded('process_not_found', `no process ${process}`);
    this.interrupts.push(process);
  }

  async close(process: ProcessId) {
    this.closes.push(process);
    await null;
    const failure = this.closeFailures.shift();
    if (failure === 'hang') return new Promise<void>(() => {});
    if (failure) throw failure;
    if (this.#exited.has(process)) return;
    this.exit(process, 'closed');
  }

  async detach(process: ProcessId) {
    this.detaches.push(process);
    await null;
    const failure = this.detachFailures.shift();
    if (failure) throw failure;
    if (this.#exited.has(process)) return;
    this.exit(process, 'detached');
  }

  head() {
    return this.#prefix + ':' + this.log.length;
  }
  acknowledged?: string;
  acknowledge(cursor: string) {
    this.acknowledged = cursor;
  }
  disconnected = false;
  #readFailure?: Error;
  failReads(error?: Error) {
    this.#readFailure = error;
    for (const wake of [...this.#waiters]) wake();
  }
  now = () => 1000;
  async *events(
    after?: Cursor,
    options?: { signal?: AbortSignal; checkpoint?: (previous: Cursor) => void },
  ): AsyncIterable<RuntimeEvent> {
    let next = after === undefined ? 0 : Number(after.split(':')[1]);
    const signal = options?.signal;
    while (!signal?.aborted) {
      if (this.disconnected) {
        await this.#changed(signal);
        continue;
      }
      if (this.#readFailure) throw this.#readFailure;
      const broken = this.#breaks.shift();
      if (broken) throw broken;
      if (next >= this.log.length) {
        // A read that found nothing new came back, as an empty batch of the machine does. A reader that starts from no cursor, as the
        // session layer's does before any client reconnected, has nothing to check it against.
        if (after !== undefined) options?.checkpoint?.(this.#prefix + ':' + next);
        await this.#changed(signal);
        continue;
      }
      const event = this.log[next];
      yield event;
      next += 1;
    }
  }

  // Appends event to the stream of process: what the agent does, as the runtime reports it. The turns and the requests of the process follow
  // what it reports.
  emit(process: ProcessId, event: RuntimeEventBody) {
    const turn = this.#turns.get(process);
    const deliveries = this.turnInputs(process);
    if (event.type === 'turn.started') event = { turnId: 'turn-' + this.log.length, ...event };
    if (event.type === 'reply') {
      const sourceId: SourceId = [
        'file',
        'codex',
        process,
        'reply',
        turn?.id ?? null,
        'reply-' + this.log.length,
        null,
      ];
      event = { phase: 'final', sourceId, turnId: turn?.id, deliveries, ...event };
      if (turn && event.phase === 'final') turn.final = event.sourceId;
    }
    if (event.type === 'tool' || event.type === 'exited') event = { turnId: turn?.id, deliveries, ...event };
    if (event.type === 'turn.ended')
      event = {
        turnId: turn?.id,
        deliveries,
        reason: 'completed',
        final: !event.reason || event.reason === 'completed' ? (turn?.final ?? null) : null,
        ...(turn?.parent && { continuesTurnId: turn.parent }),
        ...event,
      };
    this.#follow(process, event);
    this.log.push({ process, at: this.now(), cursor: this.#prefix + ':' + (this.log.length + 1), ...event });
    for (const wake of [...this.#waiters]) wake();
  }

  breakStream(error: Error) {
    this.#breaks.push(error);
    for (const wake of [...this.#waiters]) wake();
  }

  // The agent of process ends its turn of runtime input input, with reply text when it is given. The inputs that joined the turn end with it.
  // more has what else the runtime says of the end.
  endTurn(
    process: ProcessId,
    input: string | undefined,
    text?: string,
    more: { reason?: 'cancelled' | 'unconfirmed'; backgroundPending?: boolean; error?: UpstreamError } = {},
  ) {
    if (text !== undefined) this.emit(process, { type: 'reply', text });
    const joined = this.#turns.get(process)?.joined ?? [];
    this.emit(process, {
      type: 'turn.ended',
      ...(input !== undefined && { input }),
      ...(joined.length > 0 && { joined }),
      ...more,
    });
  }

  // The process exits, closed by the runtime or gone.
  exit(process: ProcessId, reason = 'gone') {
    this.#exited.add(process);
    this.emit(process, { type: 'exited', reason });
  }

  // The runtime under the agents restarts, which ends process, a takeover. Attaching the reference that this returns takes over the agent
  // that the runtime brings back on its conversation.
  restart(process: ProcessId): AgentRef {
    const restored = `restored ${process}`;
    this.#exited.add(process);
    this.emit(process, { type: 'exited', reason: 'restarted', restored });
    return restored;
  }

  // The runtime input of the latest input that reached the agent of process.
  lastInput(process: ProcessId) {
    return this.typed.filter(([p]) => p === process).at(-1)?.[1];
  }

  // The runtime input of the turn under way of process, none for a turn typed in the terminal, which endTurn ends.
  inTurn(process: string) {
    return this.#turns.has(process);
  }
  turnInput(process: ProcessId) {
    return this.#turns.get(process)?.input;
  }
  // Every runtime input of the turn under way of process, also those that joined it.
  turnInputs(process: ProcessId) {
    const turn = this.#turns.get(process);
    return turn ? [...(turn.input ? [turn.input] : []), ...turn.joined] : [];
  }

  #follow(process: ProcessId, event: RuntimeEventBody) {
    const requests = this.#requests.get(process) ?? new Set<string>();
    this.#requests.set(process, requests);
    switch (event.type) {
      case 'turn.started':
        this.#turns.set(process, {
          id: event.turnId!,
          parent: event.continuesTurnId,
          input: event.input,
          joined: (event.deliveries ?? []).filter((delivery) => delivery !== event.input),
        });
        break;
      case 'turn.ended':
        this.#turns.delete(process);
        break;
      case 'request.opened':
        requests.add(event.request.id);
        break;
      case 'request.closed':
        requests.delete(event.request);
        break;
      case 'exited':
        this.#turns.delete(process);
        requests.clear();
        break;
    }
  }

  #changed(signal: AbortSignal | undefined) {
    return new Promise<void>((resolve) => {
      if (signal?.aborted) return resolve();
      const wake = () => {
        this.#waiters.delete(wake);
        signal?.removeEventListener('abort', wake);
        resolve();
      };
      this.#waiters.add(wake);
      signal?.addEventListener('abort', wake);
    });
  }
}

const coded = (code: string, message: string) => Object.assign(Error(message), { code });
