import type { Sessions } from '../sessions/sessions.ts';

// Reading the event streams of the runtime and the session layer in tests. A stream waits for the next event when it has none, so a test
// reads what it holds so far: available collects every event that the stream gives before it would wait, and stops it there.

// The events that stream(signal) gives before it waits. The stream answers from its records in microtasks, so the abort that setImmediate
// schedules comes once it has given all it holds and waits for more.
export async function available<E>(stream: (signal: AbortSignal) => AsyncIterable<E>): Promise<E[]> {
  const controller = new AbortController();
  const events: E[] = [];
  setImmediate(() => controller.abort());
  for await (const event of stream(controller.signal)) events.push(event);
  return events;
}

// Has the next reading of the events of a consumer of sessions fail right after it gave one event, as when reading the records fails; the
// readings after it read as before.
export function breakNextReading(sessions: Pick<Sessions, 'events'>) {
  const read = sessions.events.bind(sessions);
  sessions.events = async function* (consumer, after, options) {
    sessions.events = read;
    for await (const event of read(consumer, after, options)) {
      yield event;
      throw Error('读事件出错');
    }
  };
}

// An event without what changes from run to run (when it happened, its place in the stream, the process or session it belongs to), as
// a test compares it.
export function body<E extends { at: number; cursor: string }>(event: E) {
  const { at, cursor, ...rest } = event;
  if ('process' in rest) delete rest.process;
  if ('session' in rest) delete rest.session;
  return rest;
}
