import path from 'node:path';
import { ApiRuns } from '../topics/api-runs.ts';
import { ApiRunRecords } from '../topics/api-run-records.ts';
import { topicFixture } from './fixtures.ts';
import type { ClientApi } from '../machines/link.ts';

// Runs through the interface over a topic fixture, with what the control plane builds for them (see server.ts): the machine event source over the
// fixture's runtime f.rt, the sessions on it and the agent specs, which the fixture has, with their records in tasks.db of the fixture's state
// directory and the fixture's clock. The configuration of the fixture is the one for the interface only. commit() hands the runtime's list to the machine event source,
// as the control plane's commit does, and waits until the runs have taken what follows; restart() stops all of it and builds it again over the
// same records, as a restart of the control plane does. f.transcripts records every read of a conversation, and f.reading.answer is what such
// a read answers.
export function runFixture(options: Parameters<typeof topicFixture>[0] = {}) {
  const clock = { now: Date.parse('2026-12-09T09:00:00+08:00') };
  const f = topicFixture({
    ...options,
    config: { apiOnly: true, permissionMode: 'dontAsk', ...options.config },
    now: () => clock.now,
  });
  const database = path.join(f.dir, 'tasks.db');
  const transcripts: [string, ClientApi['readTranscript']['params']][] = [];
  const reading = {
    answer: { found: true, entries: [{ from: 'owner', text: '你好', truncated: false }], incomplete: false } as Awaited<
      ReturnType<ConstructorParameters<typeof ApiRuns>[1]['readTranscript']>
    >,
    fail: undefined as Error | undefined,
  };
  const now = () => clock.now;
  // The restart of the fixture, which this fixture replaces with one that builds the runs again too.
  const restartFixture = f.restart;
  const build = () => {
    const records = new ApiRunRecords(database);
    const runs = new ApiRuns(f.store.topics, {
      records,
      sessions: f.sessions,
      agentSpecs: f.agentSpecs,
      machine: f.deps.machine,
      online: f.deps.online,
      readTranscript: async (m, params) => {
        transcripts.push([m.id, params]);
        if (reading.fail) throw reading.fail;
        return reading.answer;
      },
      now,
    });
    runs.start();
    return { runs, records };
  };
  let built = build();
  const settle = () => built.runs.settled();
  // runs is a getter, so that it is the one that the latest restart built; Object.assign would copy what it is now.
  Object.defineProperties(f, { runs: { get: () => built.runs } });
  const current = f as typeof f & { runs: ApiRuns };
  return Object.assign(current, {
    clock,
    transcripts,
    reading,
    database,
    records: () => built.records,
    async restart(between?: () => void) {
      built.runs.stop();
      await restartFixture(between);
      built = build();
      await settle();
    },
    settle,
    advance: (ms: number) => {
      clock.now += ms;
    },
    // The agent that the first start made, as the list of the runtime holds it.
    agent: () => f.rt.agents[0],
    // Ends the turn of the agent with a final reply, as the runtime reports it.
    finish: (text: string, ref = 'a1') => {
      f.rt.stream(ref).emit({ type: 'resume', resume: 'sess-' + ref });
      f.rt.stream(ref).finish(text);
    },
    async commit() {
      await f.runtimes.commit(f.m);
      await settle();
    },
    async tick() {
      if (!f.rt.down) f.sessions.reconnect(f.m.id, f.rt.log(f.m.id).head(), () => {});
      await f.sessions.tick();
      await built.runs.tick();
      await settle();
    },
  });
}
export type RunFixture = ReturnType<typeof runFixture>;

// Submits a run of the fixture's configuration and waits until its start is over.
export async function submit(f: RunFixture, body: Record<string, unknown> = {}) {
  const submitted = await f.runs.submit({ config: f.config.name, prompt: '按要求处理这一段', ...body });
  await f.runs.started(submitted.id);
  await f.settle();
  return submitted;
}
