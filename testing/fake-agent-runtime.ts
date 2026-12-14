import type {
  AgentRuntime,
  Cursor,
  DeliverResult,
  Input,
  ProcessId,
  RuntimeEvent,
  RuntimeEventBody,
  StartSpec,
} from '../machines/agent-runtime.ts';

// An in-memory runtime of one machine for the tests of the session layer, so that they never reach the current Runtime: it records what
// the session layer asks of it, keeps its events in a list, and lets a test say what the agents do (see emit and the helpers below it).
// It outlives the Sessions that a test makes over the same database, as the runtime of a machine outlives a restart of the control plane.
//
// - start gives the processes p1, p2… with the agent references r1, r2…, and reports each started; a start takes the next of startFailures
//   instead while there are any, rejecting with it.
// - deliver delivers an input to a running process, which starts its turn (turn.started); one already delivered answers as the first time
//   did. The next of deliverAnswers, while there are any, is what it does instead: an answer, an error to reject with, or 'hang', a call
//   that never settles after the input reached the agent, as when the control plane stops in the middle of it.
// - close ends the process (exited with reason closed); the next of closeFailures, while there are any, is the error it rejects with.
// - detach lets the process go (exited with reason detached); the next of detachFailures, while there are any, is the error it rejects with.
// - breakStream(error) ends the stream that is being read with error, as when reading it fails; the events stay for the next reader.
export class FakeAgentRuntime implements AgentRuntime {
  log: RuntimeEvent[] = [];
  starts: StartSpec[] = [];
  // Every input that reached an agent, as [process, input].
  typed: [ProcessId, Input][] = [];
  closes: ProcessId[] = [];
  detaches: ProcessId[] = [];
  startFailures: Error[] = [];
  deliverAnswers: (DeliverResult | Error | 'hang')[] = [];
  closeFailures: Error[] = [];
  detachFailures: Error[] = [];
  #delivered = new Set<string>();
  #exited = new Set<ProcessId>();
  #started = 0;
  #waiters = new Set<() => void>();
  #breaks: Error[] = [];

  async start(spec: StartSpec) {
    this.starts.push(spec);
    await null;
    const failure = this.startFailures.shift();
    if (failure) throw failure;
    const process = `p${++this.#started}`;
    this.emit(process, { type: 'started', kind: spec.kind, cwd: spec.cwd });
    return { process };
  }

  async deliver(process: ProcessId, input: Input): Promise<DeliverResult> {
    await null;
    const key = `${process} ${input.id}`;
    if (this.#delivered.has(key)) return { delivered: true };
    const answer = this.deliverAnswers.shift();
    if (answer instanceof Error) throw answer;
    if (answer && answer !== 'hang') return answer;
    if (this.#exited.has(process)) return { delivered: false, reason: 'gone' };
    this.#delivered.add(key);
    this.typed.push([process, input]);
    this.emit(process, { type: 'turn.started', input: input.id });
    if (answer === 'hang') return new Promise(() => {});
    return { delivered: true };
  }

  async close(process: ProcessId) {
    this.closes.push(process);
    await null;
    const failure = this.closeFailures.shift();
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

  processOf(ref: string) {
    const process = 'p' + ref.slice(1);
    return this.#exited.has(process) || Number(ref.slice(1)) > this.#started ? undefined : process;
  }

  async *events(after?: Cursor, options?: { signal?: AbortSignal }): AsyncIterable<RuntimeEvent> {
    let next = after === undefined ? 0 : Number(after);
    const signal = options?.signal;
    while (!signal?.aborted) {
      const broken = this.#breaks.shift();
      if (broken) throw broken;
      if (next >= this.log.length) {
        await this.#changed(signal);
        continue;
      }
      const event = this.log[next];
      yield event;
      next += 1;
    }
  }

  // Appends event to the stream of process: what the agent does, as the runtime reports it.
  emit(process: ProcessId, event: RuntimeEventBody) {
    this.log.push({ process, at: 1000, cursor: String(this.log.length + 1), ...event });
    for (const wake of [...this.#waiters]) wake();
  }

  breakStream(error: Error) {
    this.#breaks.push(error);
    for (const wake of [...this.#waiters]) wake();
  }

  // The agent of process ends its turn of runtime input input, with reply text when it is given.
  endTurn(process: ProcessId, input: string | undefined, text?: string) {
    if (text !== undefined) this.emit(process, { type: 'reply', text });
    this.emit(process, { type: 'turn.ended', ...(input !== undefined && { input }) });
  }

  // The process exits, closed by the runtime or gone.
  exit(process: ProcessId, reason = 'gone') {
    this.#exited.add(process);
    this.emit(process, { type: 'exited', reason });
  }

  // The runtime input of the latest input that reached the agent of process.
  lastInput(process: ProcessId) {
    return this.typed.filter(([p]) => p === process).at(-1)?.[1];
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
