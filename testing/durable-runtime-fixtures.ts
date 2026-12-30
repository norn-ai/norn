// What the tests of the durable runtime (durable-runtime-*-test.ts) share: a runtime against a fake herdr in a temporary directory, and
// the steps that more than one of these files takes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import timers, { setTimeout as delay } from 'node:timers/promises';
import { syncBuiltinESMExports } from 'node:module';
import { readerlessExit, statusFact, agent, journalServer, fact } from '../runtimes/herdr/fake-herdr-events.ts';
import { DurableRuntime } from '../runtimes/herdr/durable-runtime.ts';
import { databasePath } from '../runtimes/herdr/runtime-store.ts';
import { Sessions } from '../sessions/sessions.ts';

export async function setup(
  t: test.TestContext,
  automatic = false,
  changed?: (error?: string, unavailableMs?: number) => void,
  session = 'default',
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'events-'));
  const env = { HOME: root, XDG_CONFIG_HOME: root, CLAUDE_CONFIG_DIR: root };
  const { state, api } = await journalServer(env, session);
  const logs: string[] = [];
  const options = {
    root,
    env,
    address: 'https://example.org',
    machine: 'm',
    session,
    automatic,
    changed,
    log: (line: string) => logs.push(line),
  };
  const file = databasePath(options);
  let runtime = await DurableRuntime.open(options, true);
  const spec = { cwd: root, kind: 'codex' as const, title: 'example' };
  t.after(async () => {
    await runtime.stop();
    await api.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return {
    state,
    api,
    logs,
    spec,
    file,
    options,
    get runtime() {
      return runtime;
    },
    async restart() {
      await runtime.stop();
      runtime = await DurableRuntime.open(options);
    },
    async rows() {
      await runtime.stop();
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        return db
          .prepare('select body from events order by seq')
          .all()
          .map((row) => JSON.parse(String(row.body)));
      } finally {
        db.close();
      }
    },
  };
}
export async function select(runtime: DurableRuntime, pane: string) {
  const row = (await runtime.processes()).find((x) => x.displayRef === pane);
  assert.ok(row && !row.attached);
  return row.ref;
}
// The runtime waits 5 seconds (backoff in durable-runtime.ts) before it tries again what failed. A test that only waits for that next try
// shortens this one wait to a second, which is still much longer than anything that the test does before the try. Every other wait stays as
// it is.
export function shortenBackoff(t: test.TestContext) {
  const real = timers.setTimeout;
  timers.setTimeout = ((ms, value, options) => real(ms === 5000 ? 1000 : ms, value, options)) as typeof real;
  // The named import of the runtime follows the property only once this has run.
  syncBuiltinESMExports();
  t.after(() => {
    timers.setTimeout = real;
    syncBuiltinESMExports();
  });
}
export const input = { id: 'one', text: 'example' };
export const log = 'log-term1';
export const hook = (seq: number, action: string) => ({
  seq,
  source_id: ['hook', 'session-1', 'turn', 'call', action],
  event: {
    type: 'integration',
    session_id: 'session-1',
    turn_id: 'turn',
    id: 'call',
    action,
    request_id: 4,
    text: 'private',
  },
});
export function statusEnd(
  kind: 'claude' | 'agy',
  seq: number,
  turn: string,
  reason: string,
  evidence: string,
  background = false,
) {
  return statusFact(kind, seq, turn, {
    type: 'turn.ended',
    reason,
    evidence,
    inputs: [turn],
    background_pending: background,
    final: null,
  });
}
export const eventLimit = 1024 * 1024;
export async function eventually(condition: () => boolean) {
  for (let i = 0; i < 300; i++) {
    if (condition()) return;
    await delay(5);
  }
  assert.ok(condition());
}
// herdr lists per agent kind the journal events a reader can ask for when it opens a journal (agent.events.info).
export function advertise(f: Awaited<ReturnType<typeof setup>>, kind: 'claude' | 'agy', features: string[]) {
  Object.assign(f.state.info.integrations[kind], { features });
}
export function opens(f: Awaited<ReturnType<typeof setup>>) {
  return f.api.requests.filter((r) => r.method === 'agent.events.open').map((r) => r.params);
}
export function turnEnds(f: Awaited<ReturnType<typeof setup>>) {
  return f.runtime.store.read().flatMap((e) => (e.type === 'turn.ended' ? [[e.reason, e.evidence, e.deliveries]] : []));
}
// Lets the sessions take what the runtime committed and act on it.
export async function taken(sessions: Sessions) {
  for (let i = 0; i < 10; i++) {
    await delay(5);
    await sessions.settled();
  }
}
// Since 2026-12-22 herdr can publish the root turn.started of a Claude or agy turn as soon as the transcript shows its prompt,
// and the tool calls of the turn, when the open asks for them (features turn_started and tool_calls). Before, the first
// journal record of such a turn was its first text: a turn that began with tool calls looked unstarted for minutes, and
// each reply waited for the end of the turn to learn its input.
export function rootStart(kind: 'claude' | 'agy', seq: number, turn: string, native: string) {
  return statusFact(kind, seq, turn, { type: 'turn.started', inputs: [native] });
}
export function statusReply(kind: 'claude' | 'agy', seq: number, turn: string, native: string) {
  return statusFact(kind, seq, turn, {
    type: 'reply',
    phase: 'progress',
    id: 'message-' + seq,
    text: 'step ' + seq,
    inputs: [native],
  });
}
export type Setup = Awaited<ReturnType<typeof setup>>;
// An adopted agent whose records become unreadable for good: a new stream over them meets the same fault.
export async function unreadable(t: test.TestContext) {
  const f = await setup(t);
  const a = agent(1);
  f.state.agents.push(a);
  const { process } = await f.runtime.attach(await select(f.runtime, a.pane_id), 'op');
  f.state.pause(log, null);
  await f.runtime.collect();
  const look = async () => {
    await f.runtime.collect().catch(() => {});
    await f.runtime.retry(process).catch(() => {});
  };
  const record = () => f.runtime.store.get('process', process)!;
  const breakStreams = async () => {
    f.state.pause(record().log!, 'unverified_thread');
    f.state.after = (m, result) => {
      if (m === 'agent.events.open') f.state.pause(result.result.stream.log_id, 'unverified_thread');
    };
    for (let i = 0; i < 4; i++) await look();
  };
  const told = () => f.runtime.store.read().filter((e) => e.type === 'journal' && e.recovery === 'unreadable').length;
  return { f, a, process, look, record, breakStreams, told };
}
// An agent that works on a turn while norn takes it over. write puts the final reply of the turn into the transcript, stop runs the Stop
// hook, which reports that reply to agent.replies, and end ends the turn. The stream of a takeover publishes what the transcript gets after
// it opened, and the end of the turn names the final reply only when the stream has it. A herdr that does not follow the turn that runs
// at a takeover (follows is false) publishes nothing of it.
export async function runningTurn(t: test.TestContext, { follows = true, text = 'the answer' } = {}) {
  const f = await setup(t);
  const a = { ...agent(1), agent_status: 'working' };
  f.state.agents.push(a);
  const turn = { written: false, over: false };
  const opened = new Map<string, typeof turn>();
  const answer = (seq: number) => fact(seq, { type: 'reply', id: 'answer', phase: 'final', text });
  const publish = () => {
    for (const [log, before] of opened) {
      if (f.state.pages.get(log)?.some((e) => e.event.type === 'exited')) continue;
      const page = [];
      if (follows && turn.written && !before.written) page.push(answer(1));
      if (follows && turn.over && !before.over)
        page.push(
          fact(page.length + 1, {
            type: 'turn.ended',
            reason: 'completed',
            evidence: 'task_complete',
            final: page.length ? answer(1).source_id : null,
          }),
        );
      f.state.pages.set(log, page);
      if (turn.over) f.state.pause(log, null);
    }
  };
  const steps = {
    write() {
      turn.written = true;
      publish();
    },
    stop() {
      f.state.replied(a.terminal_id, text);
    },
    end() {
      turn.over = true;
      a.agent_status = 'idle';
      publish();
    },
  };
  const onOpen = (method: string, result: any) => {
    if (method !== 'agent.events.open' || !result.result) return;
    const { log_id: id } = result.result.stream;
    if (!opened.has(id)) opened.set(id, { ...turn });
    publish();
  };
  f.state.after = onOpen;
  const ref = await select(f.runtime, a.pane_id);
  // The replies that the control plane got, and the ends of the turns with the text of the final reply that they name.
  const told = () => {
    const events = f.runtime.store.read();
    const texts = new Map(events.flatMap((e) => (e.type === 'reply' ? [[JSON.stringify(e.sourceId), e.text]] : [])));
    return events.flatMap((e) =>
      e.type === 'reply'
        ? [[e.phase, e.text]]
        : e.type === 'turn.ended'
          ? [['end', e.final ? texts.get(JSON.stringify(e.final)) : null]]
          : [],
    );
  };
  return { f, a, ref, steps, told, onOpen };
}
export const kept = '00000000-0000-4000-8000-00000000000a';
export type Fixture = Awaited<ReturnType<typeof setup>>;
// This machine has the conversation kept, which is when a launch resumes it.
export function haveTranscript(f: Fixture) {
  const dir = path.join(f.spec.cwd, '.codex', 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  const meta = { payload: { cwd: f.spec.cwd } };
  fs.writeFileSync(path.join(dir, `rollout-${kept}.jsonl`), JSON.stringify(meta) + '\n');
}
// Starts an agent on the conversation kept, as the session layer does for the next input of a session.
export function resume(f: Fixture, operation: string) {
  haveTranscript(f);
  return f.runtime.start({ ...f.spec, resume: kept }, operation);
}
// What each launch request that reached herdr asked for: the conversation to resume, or new. held is what the other agents of the machine
// were on at that moment, by terminal: a launch on one of these conversations makes a second process on it.
export function watchLaunches(f: Fixture) {
  const launches: { on: string; held: string[] }[] = [];
  const before = f.state.before;
  f.state.before = (m, params) => {
    const forced = before(m, params);
    if (forced === undefined && m === 'agent.start_in_new_workspace')
      launches.push({
        on: params.args[0] === 'resume' ? params.args.at(-1) : 'new',
        held: f.state.agents.map((a) => a.terminal_id),
      });
    return forced;
  };
  return launches;
}
// The conversation that the process of operation went on with, as its started event tells the session layer.
export const wentOnWith = (f: Fixture, process: string) =>
  f.runtime.store.read().flatMap((e) => (e.type === 'started' && e.process === process ? [e.resume] : []));
// herdr's server started anew after it had saved its layout, and the runtime has read the records of the processes that ended with it.
export async function restartHerdr(f: Fixture) {
  f.state.saveLayout();
  f.state.restart();
  await f.runtime.collect();
}
// What the runtime must leave alone: an agent on terminal. When it is on the conversation that the next start asks for, the start goes on a
// new conversation, as it does with any agent that is not the runtime's to close.
//
// The runtime also closes restored panes on its own. Each test has one that it must close, from the process marker, the first one started.
// It is put behind the agent in question, so that once it is closed, that agent was passed over.
export async function leftAlone(f: Fixture, terminal: string) {
  const launches = watchLaunches(f);
  const held = f.state.agents.some((a) => a.agent_session.value === kept);
  const { process } = await resume(f, 'next');
  assert.deepEqual(
    launches.map((launch) => launch.on),
    [held ? 'new' : kept],
  );
  assert.deepEqual(wentOnWith(f, process), [held ? undefined : kept]);
  assert.deepEqual(f.state.closed, []);
  const marker = f.state.agents.findIndex((a) => a.terminal_id.startsWith('term1-restored'));
  f.state.agents.push(...f.state.agents.splice(marker, 1));
  const { terminal_id } = f.state.agents.at(-1)!;
  f.options.automatic = true;
  await f.restart();
  await f.runtime.processes();
  await eventually(() => f.state.closed.includes(terminal_id));
  assert.deepEqual(f.state.closed, [terminal_id]);
  assert.ok(f.state.agents.some((a) => a.terminal_id === terminal));
}
export async function takenOver(t: test.TestContext, automatic = false) {
  const f = await setup(t, automatic);
  f.state.agents.push(agent(1));
  const { process } = await f.runtime.attach(await select(f.runtime, 'w1:p1'), 'adopt');
  return { f, process };
}
export const exitsOf = (f: Fixture, process: string) =>
  f.runtime.store.read().flatMap((e) => (e.type === 'exited' && e.process === process ? [e] : []));
// Whether herdr says that the agent on terminal is held, and the processes that the runtime holds.
export const claimed = (f: Fixture, terminal: string) =>
  f.state.agents.find((a) => a.terminal_id === terminal)?.remote_answers;
export const held = async (f: Fixture) =>
  (await f.runtime.processes()).flatMap((row) => (row.attached ? [[row.displayRef, row.process]] : []));
// The takeover process takes the input once herdr says that its agent is free.
export async function takesInput(f: Fixture, process: string) {
  f.state.pause(f.runtime.store.get('process', process)!.log!, null);
  assert.deepEqual(await f.runtime.deliver(process, input), { delivered: true });
}
// Someone clears the conversation of the agent, which goes on in another one. herdr keeps its remote answers, which belong to the agent
// (see remote_answers_survive_session_changes_of_the_same_agent in src/app/actions.rs of herdr), and ends its stream.
export function clearConversation(f: Fixture) {
  const [a] = f.state.agents;
  a.agent_session = { value: 'cleared' };
  const stream = [...f.state.bindings.values()].find((b) => b.process === a);
  if (!stream) return;
  const exit = readerlessExit(stream.binding.session);
  f.state.pages.set(stream.id, [{ ...exit, event: { ...exit.event, reason: 'binding_changed' } }]);
}
export const attachFirst = async (f: Fixture) => f.runtime.attach(await select(f.runtime, 'w1:p1'), 'first');
// Between the input that asks for an agent and the agent that is registered, the client, herdr or the connection can go away at any point.
// Each point is a request of the start: one that herdr does not get any more (before), or whose answer the client does not get (after).
export const points: Record<string, ['before' | 'after', method: string, now?: (f: Fixture) => boolean]> = {
  'the launch reaches herdr': ['before', 'agent.start_in_new_workspace'],
  'the launch is answered': ['after', 'agent.start_in_new_workspace'],
  'the launched agent is looked up': ['before', 'session.snapshot', (f) => launchCount(f) > 0],
  'the agent is claimed': ['before', 'agent.control'],
  'the claim is answered': ['after', 'pane.set_remote_answers'],
  'the journal is opened': ['before', 'agent.events.open'],
  'the opened journal is answered': ['after', 'agent.events.open'],
  'the first records are read': ['before', 'agent.events'],
  'the agent is looked up for the last time': [
    'before',
    'session.snapshot',
    (f) => f.api.requests.some((r) => r.method === 'agent.events.open'),
  ],
};
export const launchCount = (f: Fixture) =>
  f.api.requests.filter((r) => r.method === 'agent.start_in_new_workspace').length;
// Loses the connection at point, for good. The function that it returns brings it back.
export function loseConnection(f: Fixture, point: string) {
  const [side, method, now = () => true] = points[point];
  let gone = false;
  const at = (here: string) => (m: string) => {
    gone ||= side === here && m === method && now(f);
    return gone ? null : undefined;
  };
  [f.state.before, f.state.after] = [at('before'), at('after')];
  return () => {
    f.state.before = f.state.after = () => undefined;
  };
}
export const herdrs: Record<string, (f: Fixture) => void> = {
  'herdr goes on': () => {},
  'herdr restarts with the pane': (f) => {
    f.state.saveLayout();
    f.state.restart();
  },
  'herdr restarts without the pane': (f) => f.state.restart(),
  'herdr hands over to another server': (f) => f.state.handoff(),
  'herdr restarts and then hands over': (f) => {
    f.state.saveLayout();
    f.state.restart();
    f.state.handoff();
  },
};
// A session whose agent left when it was idle gets an input. arrange interferes with the start of the next agent; what it returns runs once
// the first try of that start is over. The input must reach the conversation of the session, in one agent.
export async function inputArrives(t: test.TestContext, arrange: (f: Fixture) => void | (() => Promise<void> | void)) {
  const f = await setup(t);
  const sessions = new Sessions({ database: ':memory:', runtime: () => f.runtime });
  sessions.start();
  t.after(() => sessions.stop());
  haveTranscript(f);
  const start = { ...f.spec, resume: kept };
  const { session } = await sessions.open({ title: 'topic', agent: { machine: 'm', start } });
  await taken(sessions);
  await f.runtime.close(f.runtime.store.records()[0].process);
  f.state.endLogs();
  await f.runtime.collect();
  await taken(sessions);
  assert.deepEqual(f.state.agents, []);
  f.api.requests.length = 0;
  const failed: string[] = [];
  await sessions.subscribe(session, { external: 'thread' }, ['resume.failed']);
  sessions.consume('thread', (e) => {
    failed.push(e.type);
  });
  const next = arrange(f);
  await sessions.send(session, { id: 'a', text: 'the input' });
  await taken(sessions);
  await next?.();
  for (let i = 0; i < 10 && !f.state.inputs.length; i++) {
    await f.runtime.collect().catch(() => {});
    await sessions.tick();
    await taken(sessions);
  }
  assert.deepEqual(f.state.inputs, ['the input']);
  assert.deepEqual(failed, []);
  assert.equal((await sessions.get(session)).conversation, kept);
  // The agent that has the input is one that the runtime launched, with its own options, and the only one.
  assert.deepEqual(
    (f.state.agents as ReturnType<typeof agent>[]).map((a) => [
      a.agent_session.value,
      a.terminal_id.includes('restored'),
      a.remote_answers,
    ]),
    [[kept, false, true]],
  );
}
