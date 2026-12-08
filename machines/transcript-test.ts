import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { agyConversations, clipText, hasClaudeSession, hasCodexSession, readTranscript } from './transcript.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'norn-transcript-test-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

const SESSION = '0c5e9b66-72a5-4c53-8d1a-52d129be308d';

function makeHome(name: string) {
  const home = path.join(root, name);
  fs.mkdirSync(home, { recursive: true });
  const env: NodeJS.ProcessEnv = { HOME: home };
  function writeRaw(relative: string, data: string | Buffer) {
    const file = path.join(home, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
    return file;
  }
  function writeJsonl(relative: string, lines: unknown[]) {
    return writeRaw(relative, lines.map((line) => JSON.stringify(line) + '\n').join(''));
  }
  return { home, env, writeRaw, writeJsonl };
}

// ---- Claude Code ----

const claudePath = (session: string, projectKey = '-work-project') => `.claude/projects/${projectKey}/${session}.jsonl`;

const claudeUser = (text: string, source: string, at: string, extra: Record<string, unknown> = {}) => ({
  type: 'user',
  promptSource: source,
  timestamp: at,
  origin: { kind: 'human' },
  message: { role: 'user', content: text },
  ...extra,
});

const claudeReply = (text: string, stopReason: string, at: string, extra: Record<string, unknown> = {}) => ({
  type: 'assistant',
  timestamp: at,
  message: {
    role: 'assistant',
    stop_reason: stopReason,
    content: [
      { type: 'thinking', thinking: 'internal thoughts' },
      { type: 'text', text },
    ],
  },
  ...extra,
});

test('Claude reads typed and queued inputs and final replies oldest first', async () => {
  const { env, writeJsonl } = makeHome('claude-basic');
  writeJsonl(claudePath(SESSION), [
    claudeUser('typed question', 'typed', '2026-12-03T01:00:00Z'),
    claudeReply('first answer', 'end_turn', '2026-12-03T01:00:05Z'),
    claudeUser('queued follow-up', 'queued', '2026-12-03T01:00:10Z'),
    claudeReply('second answer', 'end_turn', '2026-12-03T01:00:15Z'),
  ]);

  const result = await readTranscript(env, 'claude', SESSION);

  assert.deepEqual(result, {
    found: true,
    incomplete: false,
    entries: [
      { from: 'owner', at: '2026-12-03T01:00:00Z', text: 'typed question', truncated: false },
      { from: 'agent', at: '2026-12-03T01:00:05Z', text: 'first answer', truncated: false },
      { from: 'owner', at: '2026-12-03T01:00:10Z', text: 'queued follow-up', truncated: false },
      { from: 'agent', at: '2026-12-03T01:00:15Z', text: 'second answer', truncated: false },
    ],
  });
});

test('Claude skips tool results, meta, compact summaries, non-owner origins, injected prefixes, sidechains, and non-final replies', async () => {
  const { env, writeJsonl } = makeHome('claude-excluded');
  writeJsonl(claudePath(SESSION), [
    claudeUser('real input', 'typed', '2026-12-03T01:00:00Z'),
    {
      type: 'user',
      promptSource: 'typed',
      message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] },
    },
    claudeUser('meta text', 'typed', '2026-12-03T01:00:00Z', { isMeta: true }),
    claudeUser('summary of the past', 'typed', '2026-12-03T01:00:00Z', { isCompactSummary: true }),
    claudeUser('<task-notification>done', 'typed', '2026-12-03T01:00:00Z', { origin: { kind: 'task-notification' } }),
    claudeUser('peer says hi', 'typed', '2026-12-03T01:00:00Z', { origin: { kind: 'peer' } }),
    claudeUser('<system-reminder>hook</system-reminder>', 'typed', 't'),
    claudeUser('<command-name>/compact</command-name>', 'typed', 't'),
    claudeUser('<local-command-stdout>x</local-command-stdout>', 'typed', 't'),
    claudeUser('/compact', '', 't'),
    claudeReply('subagent answer', 'end_turn', '2026-12-03T01:00:00Z', { isSidechain: true }),
    claudeReply('calling a tool', 'tool_use', '2026-12-03T01:00:01Z'),
    {
      type: 'assistant',
      timestamp: 't',
      message: { stop_reason: 'end_turn', content: [{ type: 'tool_use', name: 'Bash' }] },
    },
    { type: 'attachment' },
    claudeReply('real answer', 'end_turn', '2026-12-03T01:00:02Z'),
  ]);

  const result = await readTranscript(env, 'claude', SESSION);

  assert.deepEqual(result.entries, [
    { from: 'owner', at: '2026-12-03T01:00:00Z', text: 'real input', truncated: false },
    { from: 'agent', at: '2026-12-03T01:00:02Z', text: 'real answer', truncated: false },
  ]);
});

test('Claude reads typed input carrying an image block and skips mixed tool_result or image-only blocks', async () => {
  const { env, writeJsonl } = makeHome('claude-image');
  writeJsonl(claudePath(SESSION), [
    {
      type: 'user',
      promptSource: 'typed',
      timestamp: '2026-12-03T01:00:00Z',
      origin: { kind: 'human' },
      message: {
        role: 'user',
        content: [
          { type: 'text', text: '[Image #3] 请帮忙看看' },
          { type: 'image', source: { type: 'base64', data: 'AAAA' } },
        ],
      },
    },
    {
      type: 'user',
      promptSource: 'typed',
      timestamp: 't',
      message: {
        role: 'user',
        content: [
          { type: 'text', text: 'not an input' },
          { type: 'tool_result', content: 'ok' },
        ],
      },
    },
    {
      type: 'user',
      promptSource: 'typed',
      timestamp: 't',
      message: { role: 'user', content: [{ type: 'image', source: {} }] },
    },
  ]);

  const result = await readTranscript(env, 'claude', SESSION);

  assert.deepEqual(result.entries, [
    { from: 'owner', at: '2026-12-03T01:00:00Z', text: '[Image #3] 请帮忙看看', truncated: false },
  ]);
});

test('Claude finds transcripts under CLAUDE_CONFIG_DIR and falls back across project directories when cwd is absent or moved', async () => {
  const { home, writeJsonl } = makeHome('claude-config-dir');
  const customConfig = path.join(home, 'custom-claude');
  writeJsonl(`custom-claude/projects/-other-dir/${SESSION}.jsonl`, [
    claudeUser('from custom config', 'typed', '2026-12-03T01:00:00Z'),
  ]);

  const result = await readTranscript({ HOME: home, CLAUDE_CONFIG_DIR: customConfig }, 'claude', SESSION, {
    cwd: '/nonexistent/path',
  });

  assert.equal(result.found, true);
  assert.deepEqual(result.entries, [
    { from: 'owner', at: '2026-12-03T01:00:00Z', text: 'from custom config', truncated: false },
  ]);
  assert.equal(await hasClaudeSession({ HOME: home, CLAUDE_CONFIG_DIR: customConfig }, '/other/dir', SESSION), true);
  assert.equal(await hasClaudeSession({ HOME: home, CLAUDE_CONFIG_DIR: customConfig }, '/wrong/dir', SESSION), false);
});

// ---- Codex ----

const codexPath = (session: string, day = '2026/12/03') =>
  `.codex/sessions/${day}/rollout-${day.replaceAll('/', '-')}T09-00-00-${session}.jsonl`;

const codexUser = (text: string, at: string) => ({
  timestamp: at,
  type: 'event_msg',
  payload: {
    type: 'item_completed',
    item: { type: 'UserMessage', content: [{ type: 'text', text }] },
  },
});

const codexAgent = (text: string, phase: string, at: string) => ({
  timestamp: at,
  type: 'event_msg',
  payload: {
    type: 'item_completed',
    item: { type: 'AgentMessage', phase, content: [{ type: 'Text', text }] },
  },
});

test('Codex reads UserMessage and final_answer AgentMessage only', async () => {
  const { env, writeJsonl } = makeHome('codex-basic');
  writeJsonl(codexPath(SESSION), [
    { type: 'session_meta', payload: { id: SESSION, cwd: '/work/repo' } },
    {
      timestamp: 't',
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions' }] },
    },
    codexUser('please review', '2026-12-03T01:00:00Z'),
    codexAgent('looking at it', 'commentary', '2026-12-03T01:00:01Z'),
    { timestamp: 't', type: 'event_msg', payload: { type: 'item_completed', item: { type: 'CommandExecution' } } },
    { timestamp: 't', type: 'compacted', payload: { message: 'summary' } },
    codexAgent('review done', 'final_answer', '2026-12-03T01:00:09Z'),
    codexUser('and the tests?', '2026-12-03T01:00:20Z'),
  ]);

  const result = await readTranscript(env, 'codex', SESSION);

  assert.deepEqual(result, {
    found: true,
    incomplete: false,
    entries: [
      { from: 'owner', at: '2026-12-03T01:00:00Z', text: 'please review', truncated: false },
      { from: 'agent', at: '2026-12-03T01:00:09Z', text: 'review done', truncated: false },
      { from: 'owner', at: '2026-12-03T01:00:20Z', text: 'and the tests?', truncated: false },
    ],
  });
  assert.equal(await hasCodexSession(env, '/work/repo', SESSION), true);
  assert.equal(await hasCodexSession(env, '/work/other', SESSION), false);
});

test('Codex respects CODEX_HOME and searches across date directories', async () => {
  const { home, writeJsonl } = makeHome('codex-home');
  const codexHome = path.join(home, 'my-codex');
  const other = '99999999-9999-9999-9999-999999999999';
  writeJsonl(`my-codex/sessions/2026/11/30/rollout-2026-11-30T09-00-00-${other}.jsonl`, [
    codexUser('other session', 't'),
  ]);
  writeJsonl(`my-codex/sessions/2026/12/03/rollout-2026-12-03T09-00-00-${SESSION}.jsonl`, [codexUser('mine', 't')]);

  const result = await readTranscript({ HOME: home, CODEX_HOME: codexHome }, 'codex', SESSION);

  assert.equal(result.found, true);
  assert.deepEqual(result.entries, [{ from: 'owner', at: 't', text: 'mine', truncated: false }]);
});

// ---- Antigravity CLI ----

const agyPath = (session: string) => `.gemini/antigravity-cli/brain/${session}/.system_generated/logs/transcript.jsonl`;

const agyInput = (message: string, at: string) => ({
  step_index: 0,
  source: 'USER_EXPLICIT',
  type: 'USER_INPUT',
  created_at: at,
  content: `<USER_REQUEST>\n# Collaboration\n\nA long preamble.\n\n${message}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: x\n</ADDITIONAL_METADATA>`,
});

const agyResponse = (content: string | null, toolCalls: unknown[] | undefined, at: string) => ({
  source: 'MODEL',
  type: 'PLANNER_RESPONSE',
  created_at: at,
  ...(content !== null && { content }),
  ...(toolCalls !== undefined && { tool_calls: toolCalls }),
});

test('Antigravity reads user requests and final planner responses only', async () => {
  const { env, writeJsonl } = makeHome('agy-basic');
  writeJsonl(agyPath(SESSION), [
    agyInput('what is in this repo?', '2026-12-03T01:00:00Z'),
    agyResponse(null, [{ name: 'list_dir' }], '2026-12-03T01:00:01Z'),
    { source: 'MODEL', type: 'GENERIC', content: 'dir listing' },
    agyResponse('with tools', [{ name: 'x' }], 't'),
    agyResponse('', undefined, 't'),
    { source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: 'notice' },
    { source: 'SYSTEM', type: 'CHECKPOINT', content: 'summary' },
    agyResponse('It is a TypeScript project.', [], '2026-12-03T01:00:09Z'),
  ]);

  const result = await readTranscript(env, 'agy', SESSION);

  assert.equal(result.found, true);
  assert.equal(result.entries.length, 2);
  assert.equal(result.entries[0].from, 'owner');
  assert.equal(result.entries[0].at, '2026-12-03T01:00:00Z');
  assert.equal(result.entries[0].text.endsWith('what is in this repo?'), true);
  assert.equal(result.entries[0].text.includes('USER_REQUEST'), false);
  assert.equal(result.entries[0].text.includes('ADDITIONAL_METADATA'), false);
  assert.deepEqual(result.entries[1], {
    from: 'agent',
    at: '2026-12-03T01:00:09Z',
    text: 'It is a TypeScript project.',
    truncated: false,
  });
});

test('Antigravity keeps the end of a long owner input and the start of a long agent reply', async () => {
  const { env, writeJsonl } = makeHome('agy-clip');
  writeJsonl(agyPath(SESSION), [
    agyInput('the real question', 't1'),
    agyResponse('answer starts here ' + 'z'.repeat(40), [], 't2'),
  ]);

  const result = await readTranscript(env, 'agy', SESSION, { maxTextChars: 30 });

  assert.equal(result.entries.length, 2);
  assert.equal(result.entries[0].truncated, 'start');
  assert.equal(result.entries[0].text.endsWith('the real question'), true);
  assert.equal(Array.from(result.entries[0].text).length, 30);

  assert.equal(result.entries[1].truncated, 'end');
  assert.equal(result.entries[1].text.startsWith('answer starts here '), true);
  assert.equal(Array.from(result.entries[1].text).length, 30);
});

// A listing in the layout of `agy conversations list --limit 0` of agy 1.5.26 (2026-12-08). The first three rows are as agy printed them; the
// last two, whose titles hold the words of a status, are made up for the test, and so is the footer that the next test adds.
const agyHeader = 'ID                                    SIZE      MODIFIED          STATUS  TITLE';
const agyListing = [
  'Saved conversations: 243 (total 515.7 MB)',
  '',
  agyHeader,
  '71958c8e-badb-460a-8a66-ef78c49a1e07  116.0 KB  2026-08-24 15:26  idle    Reply with exact',
  '9e07557a-7d69-4c07-8082-4285af3a370d  1.8 MB    2026-12-08 17:02  active  Remember the code word',
  '2019b94d-b268-4dea-b3f4-1073b7d57aea  136.0 KB  2026-08-27 13:09  idle    你好',
  '5d2c1a90-3e4f-4b6a-9c8d-7e6f5a4b3c2d  2.4 MB    2026-12-07 09:41  idle    keep the active branch',
  '8a7b6c5d-4e3f-4a1b-8c9d-0e1f2a3b4c5d  640.0 KB  2026-12-08 16:55  active  修复 登录页 的 idle 超时',
].join('\n');

test('the listing of agy conversations gives each conversation by its id, idle exactly when its status is idle, whatever its title says', () => {
  assert.deepEqual(
    agyConversations(agyListing + '\n'),
    new Map([
      ['71958c8e-badb-460a-8a66-ef78c49a1e07', { idle: true }],
      ['9e07557a-7d69-4c07-8082-4285af3a370d', { idle: false }],
      ['2019b94d-b268-4dea-b3f4-1073b7d57aea', { idle: true }],
      ['5d2c1a90-3e4f-4b6a-9c8d-7e6f5a4b3c2d', { idle: true }],
      ['8a7b6c5d-4e3f-4a1b-8c9d-0e1f2a3b4c5d', { idle: false }],
    ]),
  );
});

test('the listing of agy conversations with a limit below the total has a footer, which is no conversation', () => {
  const limited = agyListing.split('\n').slice(0, 6).join('\n');
  assert.deepEqual(
    agyConversations(limited + '\n\nShowing 3 of 243 conversations (use --limit 0 to show all).\n'),
    new Map([
      ['71958c8e-badb-460a-8a66-ef78c49a1e07', { idle: true }],
      ['9e07557a-7d69-4c07-8082-4285af3a370d', { idle: false }],
      ['2019b94d-b268-4dea-b3f4-1073b7d57aea', { idle: true }],
    ]),
  );
});

test('only a line that starts with a UUID is a conversation, and one whose status is not recognised is not idle', () => {
  assert.deepEqual(agyConversations(''), new Map());
  assert.deepEqual(
    agyConversations(
      [
        'error: conversation "71958c8e-badb-460a-8a66-ef78c49a1e07" not found',
        'Usage: agy [options] [command]',
        '71958c8e-badb-460a-8a66-ef78c49a1e07x  116.0 KB  2026-08-24 15:26  idle    Not an id',
        'conversation 9e07557a-7d69-4c07-8082-4285af3a370d active',
        'Saved conversations: 0 (total 0 B)',
      ].join('\n'),
    ),
    new Map(),
  );
  // Another word, no status at all, an empty status before a title that starts with idle, a translated status and a coloured one: none
  // of them says that no agy runs the conversation.
  assert.deepEqual(
    agyConversations(
      [
        agyHeader,
        '71958c8e-badb-460a-8a66-ef78c49a1e07  116.0 KB  2026-08-24 15:26  paused  Reply with exact\r',
        '9e07557a-7d69-4c07-8082-4285af3a370d  1.8 MB    2026-12-08 17:02',
        '8a7b6c5d-4e3f-4a1b-8c9d-0e1f2a3b4c5d  640.0 KB  2026-12-08 16:55          idle timeout notes',
        '2019b94d-b268-4dea-b3f4-1073b7d57aea  136.0 KB  2026-08-27 13:09  空闲    你好',
        '5d2c1a90-3e4f-4b6a-9c8d-7e6f5a4b3c2d  2.4 MB    2026-12-07 09:41  \x1b[32midle\x1b[0m  keep going',
      ].join('\n'),
    ),
    new Map([
      ['71958c8e-badb-460a-8a66-ef78c49a1e07', { idle: false }],
      ['9e07557a-7d69-4c07-8082-4285af3a370d', { idle: false }],
      ['8a7b6c5d-4e3f-4a1b-8c9d-0e1f2a3b4c5d', { idle: false }],
      ['2019b94d-b268-4dea-b3f4-1073b7d57aea', { idle: false }],
      ['5d2c1a90-3e4f-4b6a-9c8d-7e6f5a4b3c2d', { idle: false }],
    ]),
  );
});

// A conversation that the fixture does not have, for a row that a test adds to it.
const addedConversation = 'c4e1f7a2-6b3d-4e8f-9a0c-2d5b7e9f1a3c';

test('a conversation whose status is a word other than idle is not idle, even when its title says idle', () => {
  const listing = `${agyListing}\n${addedConversation}  640.0 KB  2026-12-08 16:55  paused  investigate idle timeout\n`;
  assert.deepEqual(agyConversations(listing).get(addedConversation), { idle: false });
});

test('a conversation whose status agy prints as active in colour is not idle, even when its title says idle', () => {
  const listing = `${agyListing}\n${addedConversation}  640.0 KB  2026-12-08 16:55  \x1b[32mactive\x1b[0m  investigate idle timeout\n`;
  assert.deepEqual(agyConversations(listing).get(addedConversation), { idle: false });
});

// agy pads each column to what the listing holds: in this layout, which agy 1.5.26 printed into a pipe on 2026-12-08 (with another id and
// title), SIZE is one character narrower than in agyListing, so STATUS starts one column earlier.
test('the STATUS column is where the header of the listing puts it, whatever the width of the columns before it', () => {
  const listing = [
    'Saved conversations: 247 (total 510.4 MB)',
    '',
    'ID                                    SIZE     MODIFIED          STATUS  TITLE',
    `${addedConversation}  38.3 MB  2026-12-07 16:36  idle    Audit the brief`,
    '',
    'Showing 1 of 247 conversations (use --limit 0 to show all).',
  ].join('\n');
  assert.deepEqual(agyConversations(listing + '\n'), new Map([[addedConversation, { idle: true }]]));
});

test('the rows of a listing without the header have no STATUS column to read, so none of them is idle', () => {
  const rows = agyListing.split('\n').slice(3).join('\n');
  assert.deepEqual(
    agyConversations(rows + '\n'),
    new Map([
      ['71958c8e-badb-460a-8a66-ef78c49a1e07', { idle: false }],
      ['9e07557a-7d69-4c07-8082-4285af3a370d', { idle: false }],
      ['2019b94d-b268-4dea-b3f4-1073b7d57aea', { idle: false }],
      ['5d2c1a90-3e4f-4b6a-9c8d-7e6f5a4b3c2d', { idle: false }],
      ['8a7b6c5d-4e3f-4a1b-8c9d-0e1f2a3b4c5d', { idle: false }],
    ]),
  );
});

// ---- limits, clipping, tail reading, errors ----

test('only the newest limit entries are returned and long entries are clipped by characters', async () => {
  const { env, writeJsonl } = makeHome('limit-and-clip');
  const lines = [];
  for (let n = 0; n < 30; n += 1) lines.push(claudeUser(`input ${n}`, 'typed', 't'));
  lines.push(claudeUser('x'.repeat(1500), 'typed', 't'));
  writeJsonl(claudePath(SESSION), lines);

  const limited = await readTranscript(env, 'claude', SESSION, { limit: 3 });

  assert.equal(limited.incomplete, false);
  assert.equal(limited.entries.length, 3);
  assert.equal(limited.entries[0].text, 'input 28');
  assert.equal(limited.entries[1].text, 'input 29');
  assert.equal(limited.entries[2].truncated, 'end');
  assert.equal(limited.entries[2].text, 'x'.repeat(1000));

  assert.deepEqual(clipText('你好世界和平', 4, 'start'), { text: '你好世界', truncated: 'end' });
  assert.deepEqual(clipText('你好世界', 4, 'start'), { text: '你好世界', truncated: false });
  assert.deepEqual(clipText('你好世界和平', 4, 'end'), { text: '世界和平', truncated: 'start' });
});

test('a file larger than maxReadBytes reads only the end and marks incomplete', async () => {
  const { env, writeJsonl } = makeHome('bound');
  const lines: unknown[] = [claudeUser('the very first input', 'typed', 't')];
  for (let n = 0; n < 200; n += 1) lines.push({ type: 'api-request-blob', blob: 'z'.repeat(1000), n });
  lines.push(claudeUser('recent input', 'typed', 't'));
  writeJsonl(claudePath(SESSION), lines);

  const bounded = await readTranscript(env, 'claude', SESSION, { limit: 10, maxReadBytes: 20 * 1024 });
  const unbounded = await readTranscript(env, 'claude', SESSION, { limit: 10 });

  assert.deepEqual(
    bounded.entries.map((e) => e.text),
    ['recent input'],
  );
  assert.equal(bounded.incomplete, true);
  assert.deepEqual(
    unbounded.entries.map((e) => e.text),
    ['the very first input', 'recent input'],
  );
  assert.equal(unbounded.incomplete, false);
});

test('a cut first line in the window and unparseable lines are skipped', async () => {
  const { env, writeJsonl, writeRaw } = makeHome('cut-and-garbage');
  const lines = [];
  for (let n = 0; n < 400; n += 1) lines.push(claudeUser(`input ${n} ${'y'.repeat(500)}`, 'typed', 't'));
  writeJsonl(claudePath(SESSION), lines);

  const windowed = await readTranscript(env, 'claude', SESSION, { limit: 5 });
  assert.equal(windowed.entries.length, 5);
  assert.equal(windowed.entries[4].text.startsWith('input 399 '), true);
  assert.equal(windowed.incomplete, false);

  const other = '11111111-1111-1111-1111-111111111111';
  writeRaw(claudePath(other), `not json at all\n${JSON.stringify(claudeUser('kept', 'typed', 't'))}\n{"truncated": \n`);
  const cleaned = await readTranscript(env, 'claude', other);
  assert.deepEqual(cleaned.entries, [{ from: 'owner', at: 't', text: 'kept', truncated: false }]);
});

test('missing transcripts and invalid session ids return found: false', async () => {
  const { env } = makeHome('missing-and-invalid');
  for (const kind of ['claude', 'codex', 'agy'] as const) {
    assert.deepEqual(await readTranscript(env, kind, SESSION), { found: false, entries: [], incomplete: false });
  }
  for (const bad of ['', '../etc/passwd', 'a/b', 'id with space', 'x\0y']) {
    assert.deepEqual(await readTranscript(env, 'claude', bad), { found: false, entries: [], incomplete: false });
  }
});
