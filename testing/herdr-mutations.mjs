// Run with Node 24 from the repository root. Each row identifies the implementation,
// the removed or replaced code and the test name pattern that must fail. Mutations
// run in a private copy so even an interrupted run cannot edit the working tree.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
const runtime = 'durable-runtime.ts',
  store = 'runtime-store.ts',
  journal = 'journal.ts',
  fake = 'fake-herdr-events.ts';
const checks = [
  // 1. A prompt with an uncertain outcome must never be repeated.
  [
    runtime,
    `db.prepare("insert into deliveries values(?,?,'sending')").run(process, input.id);`,
    '',
    'SIGKILL after typing',
  ],
  [store, `db.exec("update deliveries set status='unknown' where status='sending'");`, '', 'SIGKILL before typing'],
  [runtime, "if (earlier) throw failure('timed_out', 'uncertain delivery');", '', 'lost prompt after'],
  // 2. Only committed, contiguous positions may be acknowledged.
  [runtime, 'through: p.position', 'through: p.position + 1', 'ordered replay and final acknowledgement: baseline'],
  [journal, 'item.seq === p.position + 1', 'true', 'on sequence'],
  [store, " or json_extract(record,'$.ack') < json_extract(record,'$.position')", '', 'exit with lost acknowledgement'],
  [runtime, 'ack.log_id !== p.log ||', '', 'invalid agent.ack log_id'],
  [runtime, 'ack.ack !== p.position ||', '', 'invalid agent.ack ack'],
  [runtime, 'ack.floor < 0 ||', '', 'invalid agent.ack floor -1'],
  [runtime, '!Number.isSafeInteger(ack.floor) ||', '', 'invalid agent.ack floor 0.5'],
  [runtime, 'ack.floor > p.position', 'false', 'invalid agent.ack floor'],
  [journal, 'floor <= ack &&', '', 'invalid agent.events floor 1'],
  [journal, 'seq(floor) &&', '', 'invalid agent.events floor -1'],
  [journal, 'ack <= p.position &&', '', 'invalid agent.events ack 2'],
  [journal, 'ack >= p.ack &&', '', 'ack cannot move back'],
  [journal, 'after_seq === p.position &&', '', 'invalid agent.events after_seq'],
  [journal, 'through <= last_seq &&', '', 'invalid agent.events last_seq'],
  [journal, 'through === p.position + events.length &&', '', 'invalid agent.events through'],
  [journal, 'log_id === p.log &&', '', 'on identity'],
  // 3. A page, its derived events and deduplication records share a transaction.
  [store, ["this.db.exec('begin immediate');", "this.db.exec('commit');"], '', 'failed page rolls back'],
  [store, 'pragma synchronous=extra', 'pragma synchronous=full', 'production registration survives SIGKILL'],
  [store, 'JSON.stringify(content)', 'JSON.stringify(event)', 'timestamps are nullable'],
  [
    journal,
    'store.remember(log_id, p.position, item.source_id, item.event)',
    'true',
    'ordered replay and final acknowledgement: baseline',
  ],
  // Limit the committed event, including the envelope added at read time.
  [store, 'json = fitEvent(body, budget);', 'json = JSON.stringify(body);', 'oversized reply'],
  [store, 'eventLimit - overhead(seq)', 'eventLimit', 'event limit includes'],
  [store, 'bytes > budget', 'bytes >= budget', 'event limit includes'],
  [store, 'Buffer.byteLength(candidate)', 'candidate.length', 'oversized tool keeps'],
  [store, 'truncated: true,', '', 'event limit includes'],
  [store, 'displayTruncated: true,', '', 'event limit includes'],
  [store, "'inputPreview',", '', 'oversized request'],
  [store, "key === 'options' ||", '', 'oversized option lists'],
  [store, 'marked.metadataTruncated = true;', '', 'oversized tool call'],
  // 4. Persist and recover the exact operation.
  [
    runtime,
    'p.launchUntil = Date.now() + launchTimeout;\n          this.#save(p);',
    'p.launchUntil = Date.now() + launchTimeout;',
    'each side effect',
  ],
  [
    runtime,
    'a.terminal_id === p.terminal : a.name === p.name',
    'a.terminal_id === p.terminal : a.name.startsWith(p.name)',
    'start and attach recover',
  ],
  [
    runtime,
    "if (manual && !manual.agent_session?.value) throw failure('start_failed', 'session_required');",
    '',
    'takeover requires',
  ],
  [runtime, 'p.session = p.session ?? p.resume', 'p.session = undefined', 'resumed process opens'],
  [
    runtime,
    'if (p.name) p.session = p.session ?? p.resume;',
    "if (p.name) p.session = 'session-1';",
    'claude commits a fresh',
  ],
  [
    runtime,
    'for (const r of pending) opened(this.store, p, r);\n        this.store.save(p);',
    '',
    'claude commits a fresh',
  ],
  [
    runtime,
    "if (failed || a.remote_answers) await this.#control(p, 'pane.close', { pane_id: p.ref });",
    '',
    'cancel closes',
  ],
  [
    runtime,
    "await this.#control(p, 'pane.set_remote_answers', { pane_id: p.ref, enabled: false });",
    'void 0;',
    'cancel closes',
  ],
  [
    runtime,
    'cwd: p.cwd,\n            hidden: true',
    'cwd: target.cwd,\n            hidden: true',
    'start working directory project',
  ],
  [runtime, 'manual?.foreground_cwd ?? manual?.cwd', 'manual?.cwd', 'attach working directory project'],
  [
    runtime,
    "if (!(await stat(cwd)).isDirectory()) throw Error('not a directory');",
    '',
    'attach working directory missing',
  ],
  [
    runtime,
    "if (!(await stat(cwd)).isDirectory()) throw Error('not a directory');",
    'await stat(cwd);',
    'start working directory file',
  ],
  // 5. Keep the tail of an exiting process and report gaps.
  [
    runtime,
    'try {\n          await this.#retire(p);',
    'try { return {};',
    'instance mismatch never retries agent.prompt',
  ],
  [runtime, 'if (!p.ending) {\n      p.ending = Date.now();', 'if (!p.ending) { p.ending = 1;', 'missing agent waits'],
  [runtime, 'Date.now() - p.ending >= exitWait', 'false', 'exit timeout reports'],
  [
    journal,
    'if (!e.drain_complete || offset != null || e.tail_excluded === true)',
    'if (false)',
    'verified replies precede',
  ],
  [journal, 'gapFromByte: offset', 'gapFromByte: 0', 'verified replies precede'],
  [journal, 'exit(\n      store,\n      p,', 'if(false)exit(store,p,', 'long waits renew'],
  [runtime, "if (p.state === 'claimed' && p.log)", 'if(false)', 'registration that loses'],
  [
    runtime,
    '(await this.#snapshot()).agents.some((a) => same(p, a) && a.remote_answers)',
    'true',
    'exit page with a request',
  ],
  [journal, "e.phase === 'progress'", 'true', 'on private'],
  [runtime, "e.refusal === 'agent_not_found' ||", '', 'vanished request during replay'],
  [journal, 'deliveries: turnId || deliveries.length ? deliveries : undefined,', '', 'claude pending exit'],
  [journal, 'named(e.turn_id) ? e.turn_id : undefined', 'p.turn?.id', 'pending exit without a reply'],
  [
    journal,
    '(p.pending ?? []).map((item) => item.input)',
    '(p.pending ?? []).slice(0,1).map((item) => item.input)',
    'agy pending exit',
  ],
  [
    journal,
    'const deliveries = outstanding(p);',
    'const deliveries = p.continuation ? [] : outstanding(p);',
    'continuation exit',
  ],
  [
    journal,
    'if (continuation) delete p.continuation;\n    else delete p.turn;',
    'if(continuation)delete p.continuation;',
    'same page exit',
  ],
  // A system continuation only settles deliveries identified by native evidence.
  [journal, " || e.reason === 'unconfirmed'", '', 'claude unconfirmed isolated'],
  [journal, 'e.continues_turn_id === continuation?.parent &&', '', 'invalid continuation or settlement parent'],
  [journal, 'inputs.every(named) &&', '', 'invalid continuation or settlement inputs'],
  [journal, "e.reason === 'completed' &&", '', 'invalid continuation or settlement final'],
  [
    journal,
    "requireFact(evidence === 'next_input' || evidence === 'isolated');",
    '',
    'invalid continuation or settlement evidence',
  ],
  [
    journal,
    "(e.background_pending === undefined || typeof e.background_pending === 'boolean') &&",
    '',
    'invalid continuation or settlement background',
  ],
  [journal, 'continuesTurnId: parent,', '', 'agy continuation keeps'],
  [journal, '...(continuation && { continuesTurnId: continuation.parent }),', '', 'claude continuation keeps'],
  [journal, 'backgroundPending: e.background_pending', 'backgroundPending: true', 'agy unconfirmed next_input'],
  [journal, '...(continuation?.joined ?? turn?.joined ?? []),', '...outstanding(p),', 'continuation racing'],
  [
    journal,
    'if (continuation) delete p.continuation;',
    'if (continuation) { delete p.continuation; delete p.pending; }',
    'isolating a continuation',
  ],
  [runtime, 'p.turn || p.continuation ||', 'p.turn ||', 'isolating a continuation'],
  // 6. Retry temporary failures and explicitly report persistent ones.
  [runtime, "if (category === 'retry') return true;", '', 'retryable new_code'],
  [runtime, "code === 'journal_failed' ||", '', 'retryable journal_failed'],
  [runtime, "code === 'writer_lock_stalled' ||", '', 'retryable writer_lock_stalled'],
  [runtime, "    'server_unavailable',\n    'retry_storage',", "    'retry_storage',", 'retryable server_unavailable'],
  [runtime, "'writer_conflict',", '', 'retryable writer_conflict'],
  [runtime, "this.store.append(p, { type: 'journal', status: 'paused', reason });", '', 'paused stream can close'],
  [runtime, 'delete p.paused;', '', 'paused stream can retry'],
  [
    runtime,
    'if (!p.paused && !p.ending) {',
    'if(p.paused)throw unreachable(p.paused);if (!p.ending) {',
    'paused stream can detach',
  ],
  [journal, "e.evidence === 'isolated' && e.final === undefined", 'false', 'isolation allows'],
  [journal, "p.recovery !== 'next_turn'", 'true', 'isolation allows'],
  [runtime, "if (first.paused === 'history_conflict')", 'if(false)', 'startup history conflict'],
  [runtime, "category === 'review' ||", '', 'page refusal must obey'],
  [
    runtime,
    "if (p.state === 'live') this.store.append(p, { type: 'journal', status: 'resumed', reason });",
    '',
    'paused sessions are notified',
  ],
  [runtime, 'if (!failed && !p.paused) return;', 'if (!failed) return;', 'during cleanup'],
  [runtime, 'if (!p.failure || this.store.failed) throw cleanupError;', 'throw cleanupError;', 'definitive if cleanup'],
  // 7. An unrelated stream cannot block admission or recovery.
  [runtime, 'if (error && !recovering)', 'if(error)', 'recovery isolates lost launch'],
  [runtime, "p.failure = 'gone_before_registration';", '', 'recovery isolates lost launch'],
  [
    runtime,
    'if (manual && !manual.agent_session?.value)',
    "if(!health.report.kinds[kind].length && health.report.missing.includes('ready'))throw Error('blocked'); if(manual&&!manual.agent_session?.value)",
    'unverified and awaiting',
  ],
  [runtime, "info.journal.error === 'journal_not_open'", 'false', 'first journal bootstrap agy'],
  [
    runtime,
    '(!health.bootstrap && report.progressOnly.includes(kind))',
    'report.progressOnly.includes(kind)',
    'first journal bootstrap claude',
  ],
  [runtime, "key !== 'retiring' &&", '', 'global publication failures'],
  [
    runtime,
    'await this.#drain(p, response, true);',
    'await this.#info();await this.#drain(p, response, true);',
    'empty long wait and a commit',
  ],
  [runtime, 'p.position !== previous.position ||', '', 'foreground drain invalidates'],
  [runtime, 'wait_ms: journalWaitMs', 'wait_ms: 24999', 'long waits renew'],
  // 8. Retain the local reader and check the remote owner independently.
  [store, 'JSON.stringify([local, session])', 'JSON.stringify([local])', 'private exclusive'],
  [store, 'scope.address !== owner?.address', 'false', 'offline reopen'],
  [store, 'scope.machine !== owner?.machine', 'false', 'offline reopen'],
  [
    store,
    'this.failed || !stat || stat.ino !== this.identity.ino || stat.dev !== this.identity.dev',
    'this.failed',
    'private exclusive',
  ],
  [store, '[local, session]', '[local, session, arguments[0].address]', 'offline reopen'],
  [store, 'if (result.changes !== 1)', 'if(false)', 'offline reopen'],
  // 9. An instance mismatch must never fall back to an unconditional operation.
  ...['agent.prompt', 'agent.send_keys', 'agent.answer', 'pane.close', 'pane.set_remote_answers'].map((op) => [
    runtime,
    "if (e.refusal !== 'instance_mismatch') throw e;",
    `if (e.refusal !== 'instance_mismatch') throw e; if(operation==='${op}')return this.#call(operation,params);`,
    'instance mismatch never retries ' + op,
  ]),
  [
    runtime,
    "this.#control(p, 'pane.set_remote_answers', { pane_id: p.ref, enabled: true })",
    "this.#call('pane.set_remote_answers', { pane_id: p.ref, enabled: true })",
    'replacement during initial claim',
  ],
  [
    runtime,
    'a.terminal_id === p.terminal &&',
    'a.pane_id === p.ref && a.terminal_id === p.terminal &&',
    'moved terminal',
  ],
  // Review the journal boundaries and recovery cases against Herdr's actual responses.
  [journal, 'continuation.joined.push(input);', 'void input;', 'claude joined continuation'],
  [journal, 'item.digest === digest', 'false', 'agy joined continuation'],
  [
    journal,
    'deliveries: [...p.continuation.joined]',
    'deliveries: outstanding(p)',
    'continuation start binds only observed inputs false',
  ],
  [
    journal,
    'deliveries: [...p.continuation.joined]',
    'deliveries: []',
    'continuation start binds only observed inputs true',
  ],
  [
    journal,
    ' || readerless(item.source_id, item.event, p)',
    '',
    'readerless close commits gap and exit before ack fresh',
  ],
  [journal, 'readerless(id, e, p) ||', '', 'readerless close commits gap and exit before ack known'],
  [journal, '(!p.session || id[1] === p.session)', 'true', 'readerless exit rejects'],
  [journal, ' || e.tail_excluded === true', '', 'close reads the codex tail'],
  [journal, 'turnId || deliveries.length ?', 'turnId ?', 'exit timeout reports'],
  [runtime, 'const exitWait = 25000;', 'const exitWait = 24000;', 'exit timeout reports'],
  [runtime, "if (!failed && !p.paused && (!a || p.cleanup === 'closed'))", 'if(false)', 'close reads the codex tail'],
  [
    runtime,
    "if (category === 'unavailable')",
    "if (category === 'unavailable')return true; if(false)",
    'permanent unavailable',
  ],
  [
    runtime,
    "if (p.state === 'creating' && p.launchUntil) throw unreachable('launch pending');",
    '',
    'uncertain launch arrives',
  ],
  [runtime, 'Date.now() >= p.launchUntil)', 'false)', 'uncertain launch timeout'],
  [runtime, 'if (!created && p.launchUntil) return;', '', 'uncertain launch cancel'],
  [runtime, 'p.launchUntil = Date.now() + launchTimeout;', '', 'uncertain launch timeout'],
  [
    runtime,
    "p.failure = 'gone_before_registration';\n      p.state = 'failed';",
    "p.failure = 'gone_before_registration';p.state = 'exited';",
    'vanished registration fails',
  ],
  [
    runtime,
    "['journal_not_open', 'journal_missing', 'journal_changed', 'journal_invalid'].includes(String(info.journal.error))",
    'info.journal.error',
    'single request journal error',
  ],
  [runtime, "'journal_missing', ", '', 'lost journal identity journal_missing'],
  [runtime, 'handoff_error != null ||', '', 'transient handoff handoff_error'],
  [runtime, 'transfer != null &&', 'false &&', 'transient handoff transfer'],
  [runtime, 'pending.length >= 64 ||', '', 'delivery count and byte budgets'],
  [runtime, ' > 256 * 1024', ' > 1024 * 1024', 'delivery count and byte budgets'],
  [runtime, 'report.kinds[kind].length ||', '', 'unverified and awaiting'],
  [runtime, '(!health.bootstrap && report.progressOnly.includes(kind))', 'false', 'missing completion blocks'],
  [runtime, 'wait_while_paused: previous.streamPause,', '', 'paused wait backs off'],
  [
    runtime,
    '(previous.cleanup && !previous.ending)\n      ) {\n        await delay(backoff, undefined, { signal, ref: false });',
    '(previous.cleanup && !previous.ending)) { await delay(1);',
    'missing log backs off',
  ],
  [store, "if (previous && previous.digest !== digest) throw Error('source_conflict');", '', 'source_conflict'],
  [runtime, 'health ??= await this.#info(true);', '', 'handoff blocks repeated registration'],
  [
    runtime,
    'this.store.save(p);\n        db.prepare("insert into deliveries',
    "this.store.save(p);this.store.append(p,{type:'turn.started'}); db.prepare(\"insert into deliveries",
    'queued pair splits',
  ],
  [journal, '!deliveries.includes(item.input)', 'false', 'queued pair splits'],
  [
    journal,
    'const deliveries = outstanding(p);',
    'const deliveries = p.continuation ? outstanding(p).slice(1) : outstanding(p);',
    'exiting after a continuation join',
  ],
  [journal, "? evidence === 'isolated'", '? false', 'isolation allows'],
  [store, 'this === marked.deliveries ||', '', 'metadata truncation cannot'],
  [fake, "used ? base + '-' + p.instance : base", 'base', 'readerless close commits gap and exit before ack fresh'],
  // Stream samples and takeover prompts are ordered independently of the event cursor.
  [journal, 'requireFact(page.paused === null || named(page.paused));', '', 'missing sampled status'],
  [journal, 'p.streamPause = pause;', '', 'paused wait backs off'],
  [
    journal,
    "if (after) store.append(p, { type: 'journal', status: 'paused', reason: after });",
    'if(after){}',
    'sampled fault invalid_record',
  ],
  [
    journal,
    "else if (before) store.append(p, { type: 'journal', status: 'resumed', reason: before });",
    '',
    'sampled fault session_mismatch',
  ],
  [journal, 'pause !== p.streamPause ||', '', 'fault on the first page'],
  [
    journal,
    'else if (!pause) delete p.awaitingIdle;',
    'else delete p.awaitingIdle;',
    'takeover requires an actual null',
  ],
  [
    journal,
    'p.streamPause = pause;',
    "p.streamPause = pause; if(pause==='waiting_for_clean_turn') delete p.pending;",
    'sampled pause cannot clear',
  ],
  [
    runtime,
    ['p.streamPause !== previous.streamPause ||', 'p.recovery !== previous.recovery ||'],
    '',
    'empty foreground sample',
  ],
  [runtime, 'if (!more) break;', 'if (!more) return;', 'transient page status'],
  [
    runtime,
    "if (p.awaitingIdle || streamFault(p)) return { delivered: false, reason: 'busy' };",
    '',
    'working takeover waits',
  ],
  [
    runtime,
    'if (!p.name) p.awaitingIdle = true;',
    "if(!p.name){p.awaitingIdle=true;this.store.append(p,{type:'turn.started'});}",
    'working takeover waits',
  ],
  [runtime, "['agent_busy', 'busy'],", '', 'takeover requires an actual null'],
  [runtime, "if (!p.name && e.refusal === 'agent_busy')", 'if(false)', 'takeover requires an actual null'],
  [runtime, 'if (fault && !observing &&', 'if (fault &&', 'sampled fault invalid_record'],
  [runtime, 'await this.#drain(p, first, true);', 'await this.#drain(p, first);', 'fault on the first page'],
  [fake, 'wait_while_paused: true,', '', 'sampled wait shares'],
  [fake, '(pauses.get(log) ?? null) === (params.wait_while_paused ?? null) &&', '', 'wait request arriving'],
  [fake, "if (!existing && p.start === 'takeover') state.pause(id, 'waiting_for_idle');", '', 'working takeover waits'],
  [fake, "pauses.get(current.id) === 'waiting_for_idle'", 'false', 'takeover requires an actual null'],
  [
    fake,
    'pauses.set(log, reason);\n      waits.get(log)?.();',
    'pauses.set(log, reason);',
    'sample changes while paused',
  ],
  [fake, 'gaps.set(log, offset);\n      waits.get(log)?.();', 'gaps.set(log, offset);', 'sample changes while paused'],
  [fake, 'state.readers.delete(readerKey(log, reader));', '', 'sampled wait shares'],
  [fake, 'paused: pauses.get(log) ?? null,', 'paused: null,', 'sampled wait shares'],
  // Late session binding, bounded reconciliation and registration.
  [journal, 'bindSession(store, p, item.source_id[1]);', 'void 0;', 'readerless close learns'],
  [runtime, 'Date.now() >= p.launchUntil + launchTimeout', 'false', 'cleanup expires'],
  [runtime, 'p.cleanupAbandonedAt = Date.now();', '', 'cleanup expires'],
  [runtime, 'if (this.store.failed || !transient(e)) throw e;', 'throw e;', 'cleanup transport loss'],
  [runtime, 'info.journal.loading === true', 'false', 'loading waits on first open'],
  [runtime, 'if (!e.loading) throw e;', 'throw e;', 'loading waits on first open'],
  [
    runtime,
    'if (pending.operation === operation) pending.controller.abort();',
    'void pending;',
    'cancellation during admission',
  ],
  [runtime, 'info.journal.error != null)', 'false)', 'transient journal checking'],
  [runtime, 'socketFeatures.includes(key)', 'false', 'admission wait_while_paused'],
  [runtime, 'journalFeatures.includes(key)', 'false', 'admission ack'],
  ['preflight.ts', "if (data.control !== 'agent.control') missing.push('control');", '', 'admission control'],
  ['preflight.ts', 'Number(data.max_wait_ms) < journalWaitMs', 'false', 'admission max_wait_ms'],
  [
    'preflight.ts',
    "if (data.wait_while_paused !== true) missing.push('wait_while_paused');",
    '',
    'admission wait_while_paused',
  ],
  [
    journal,
    'if (continuation) delete p.continuation;',
    'if(continuation){delete p.continuation; delete p.pending;}',
    'observed external continuation',
  ],
  [
    runtime,
    'const pending = outstanding(p);',
    'const pending = p.continuation ? [] : outstanding(p);',
    'continuation counts toward',
  ],
  [
    runtime,
    'Buffer.byteLength(JSON.stringify([...pending, input.id]))',
    'JSON.stringify([...pending, input.id]).length',
    'multibyte delivery limit',
  ],
  [journal, 'if (before !== after)', 'if (before !== after || after)', 'fault pages with replies'],
  [
    runtime,
    'if (previous.unverified) {\n        await delay(backoff, undefined, { signal, ref: false });',
    'if(previous.unverified){await delay(1);',
    'handoff background reader',
  ],
  ['preflight.ts', 'if (!perStream) missing.push(failure.reason);', '', 'per log failures in preflight'],
  [
    'preflight.ts',
    'if (!perStream) missing.push(failure.reason);',
    'missing.push(failure.reason);',
    'per log failures in preflight',
  ],
  [fake, 'row.cli === kind &&', 'false &&', 'per log failures in preflight'],
  [fake, "!['awaiting_records', 'awaiting_metadata'].includes(row.paused)", 'true', 'per log failures in preflight'],
  [
    fake,
    'paused: pauses.get(log) ?? null,',
    "paused: pauses.get(log) === 'missing_block' ? null : pauses.get(log) ?? null,",
    'per log failures in preflight',
  ],
  [fake, "if (waits.has(log)) return { error: { code: 'journal_busy' } };", '', 'unique waiter per log'],
  [fake, ' || staleIdle.has(current.id)', '', 'idle sequence changes'],
  [fake, 'staleIdle.delete(log);', 'void 0;', 'idle sequence changes'],
  [runtime, "if (e.refusal === 'instance_conflict')", 'if(false)', 'takeover conflict after runtime.db loss'],
  [runtime, "old.failure ?? 'operation failed'", "'operation failed'", 'takeover conflict after runtime.db loss'],
  [
    runtime,
    'if (!p.failure || this.store.failed) throw cleanupError;',
    'throw cleanupError;',
    'takeover conflict survives lost release',
  ],
  [fake, 'instance !== p.instance &&', '', 'Herdr instance conflict only guards'],
  [fake, 'other.process === a &&', '', 'Herdr instance conflict only guards'],
  [
    fake,
    '(!session || !other.binding.session || other.binding.session === session) &&',
    '',
    'Herdr instance conflict only guards',
  ],
  [
    fake,
    "!state.pages.get(other.id)?.some((row) => row.event.type === 'exited')",
    'true',
    'Herdr instance conflict only guards',
  ],
  [fake, 'other.binding.cli === a.agent &&', 'false &&', 'takeover conflict after runtime.db loss'],
  // Per-stream verification, binding exits and exact prompt attribution.
  [runtime, "transfer !== 'handoff_interrupted' &&", 'true &&', 'continuity guard'],
  [runtime, "transfer !== 'release_unconfirmed'", 'true', 'handoff verification resumes'],
  [runtime, 'if (previous.unverified)', 'if(false)', 'handoff background reader'],
  [runtime, 'await this.#drain(p, undefined, true);', '', 'handoff verification resumes'],
  [journal, 'page.continuity_verified !== true', 'false', 'continuity guard'],
  [
    journal,
    ' && page.gap_from_byte == null) {\n    if (!p.unverified)',
    ' ) {\n    if (!p.unverified)',
    'binding change exit',
  ],
  [journal, "e.reason === 'binding_changed' ? e.reason : p.cleanup", 'p.cleanup', 'binding change exit'],
  [journal, " || evidence === 'exit'", '', 'exit evidence settles'],
  [journal, "p.recovery !== 'next_turn'", 'false', 'unknown recovery waits'],
  [journal, 'recovery !== p.recovery ||', '', 'unknown recovery waits'],
  [journal, 'prompt_ids.length === inputs.length &&', '', 'native prompt mismatched lengths'],
  [journal, '/^[0-9a-f]{64}$/.test(digest)', 'true', 'native prompt rejects malformed'],
  [journal, '!insert.run(p.process, native).changes ||', '', 'native prompt attribution splits'],
  [journal, 'i === 0 && !e.continues_turn_id', '!e.continues_turn_id', 'native prompt direct input'],
  [journal, 'if (match?.turn !== turn) continue;', 'if(!match)continue;', 'native prompt attribution splits'],
  [journal, 'new Set(inputs)', 'inputs', 'native prompt direct input'],
  [runtime, 'text: input.text }, request', 'text: input.text }', 'native prompt attribution splits'],
  [runtime, 'if (requestId) this.#rejectPrompt(p, requestId);', '', 'instance mismatch never retries agent.prompt'],
  [runtime, '(p.pending ??= []).push({ input: input.id, request, digest });', '', 'native prompt recovery attributes'],
  [runtime, 'info.journal.loading === undefined', 'false', 'journal publication after first open'],
  [fake, "p.text.startsWith('/')", 'false', 'native prompt direct input'],
  [fake, "'missing_block',", '', 'recovery category releases missing_block'],
  [fake, '!unverified.has(log) &&', '', 'handoff background reader'],
  [journal, '  delete p.pending;\n  delete p.unverified;', '  delete p.pending;', 'an unverified stream still'],
  [journal, " || (e.type === 'exited' && !inputs.length)", '', 'an unverified stream still'],
  // 10. Preserve the production boundary.
  ['../../machines/link.ts', 'export const protocol = 23', 'export const protocol = 22', 'link 23 loads'],
  // Check the peer used for fault injection against the socket contract.
  [fake, 'verified.has(kind) &&', '', 'Herdr socket contract ready'],
  [fake, 'after < floor', 'false', 'Herdr socket contract cursor'],
  [fake, 'after > reader!.offered', 'false', 'Herdr socket contract cursor'],
  [fake, 'p.through > reader!.offered', 'false', 'Herdr socket contract ack'],
  [fake, 'Math.max(ack, p.through)', 'p.through', 'Herdr socket contract ack'],
  [fake, "code: 'unknown_reader'", "code: 'unknown_log'", 'Herdr socket contract reader'],
];
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-'));
const cwd = path.join(root, 'runtimes/herdr');
try {
  for (const dir of ['runtimes', 'machines', 'store', 'server', 'bin', 'releases', 'package.json'])
    fs.cpSync(dir, path.join(root, dir), { recursive: true });
  fs.symlinkSync(path.resolve('node_modules'), path.join(root, 'node_modules'), 'dir');
  const baseline = spawnSync(process.execPath, ['--test', '--test-reporter=spec', 'durable-runtime-test.ts'], {
    cwd,
    encoding: 'utf8',
    timeout: 180000,
  });
  if (baseline.status !== 0) throw Error('baseline failed ' + baseline.stdout + ' ' + baseline.stderr);
  for (const [, , , pattern] of checks) {
    if (!baseline.stdout.split('\n').some((line) => line.startsWith('✔ ') && line.includes(pattern)))
      throw Error('missing baseline ' + pattern);
  }
  console.log('baseline passed');
  for (const [i, [name, before, after, pattern]] of checks.entries()) {
    const file = path.resolve(cwd, name);
    const original = fs.readFileSync(file, 'utf8');
    let changed = original;
    for (const part of [before].flat()) {
      if (!changed.includes(part)) throw Error('Missing mutation target ' + part);
      if (changed.indexOf(part) !== changed.lastIndexOf(part)) throw Error('Ambiguous mutation target ' + part);
      changed = changed.replace(part, () => after);
    }
    fs.writeFileSync(file, changed);
    const result = spawnSync(
      process.execPath,
      ['--test', '--test-reporter=spec', '--test-name-pattern=' + pattern, 'durable-runtime-test.ts'],
      { cwd, encoding: 'utf8', timeout: 30000 },
    );
    fs.writeFileSync(file, original);
    const caught =
      result.status === 1 && result.stdout.split('\n').some((line) => line.startsWith('✖ ') && line.includes(pattern));
    console.log(i + 1, caught ? 'caught' : 'CHECK', pattern);
    if (!caught) process.exitCode = 1;
  }
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
