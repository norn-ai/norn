import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { invalid, run } from './machine-tools.ts';
import type { ClientApi, Methods, TranscriptEntry, TranscriptResult } from './link.ts';
import { agentKinds } from '../store/state.ts';
import type { Kind } from '../store/state.ts';

// Finds and reads local JSONL transcript files for Claude Code, Codex and Antigravity CLI sessions, and asks agy for the conversations it
// has. Used both by prepareLaunch (to check whether a session can be resumed before resuming it) and by the readTranscript client method
// (to show conversation history in the console). Uses only Node built-ins.

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 100;
const MAX_TEXT_CHARS = 1000;
const FIRST_READ_BYTES = 128 * 1024;
const MAX_READ_BYTES = 8 * 1024 * 1024;

const CLAUDE_INJECTED_PREFIXES = ['<system-reminder', '<command-', '<local-command'];
const CLAUDE_NON_OWNER_ORIGINS = ['task-notification', 'peer'];
const AGY_REQUEST_OPEN = '<USER_REQUEST>';
const AGY_REQUEST_CLOSE = '</USER_REQUEST>';
const PLAIN_SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;
const SESSION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Listing its conversations takes agy a fraction of a second. The limit keeps an agy that hangs from using up the time of prepareLaunch,
// so that the launch goes on with a new conversation instead of failing.
const AGY_LIST_TIMEOUT_MS = 10000;

type RawEntry = {
  from: 'owner' | 'agent';
  at?: string;
  text: string;
};

type ClipKeeps = 'start' | 'end';

export type ReadTranscriptOptions = {
  cwd?: string;
  limit?: number;
  maxReadBytes?: number;
  maxTextChars?: number;
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const homeDir = (env: NodeJS.ProcessEnv) => env.HOME || os.homedir();

// Session ids become path components, so only plain identifier characters are accepted.
export function isPlainSessionId(id: string) {
  return PLAIN_SESSION_ID.test(id);
}

// Whether id is a UUID, which the sessions of Claude, Codex and Antigravity are. prepareLaunch looks a session up only by such an id, which
// no option and no path can be taken for, since it goes into a file name and an argument; and a row of the listing of agy conversations
// starts with one.
export function isSessionUuid(id: string) {
  return SESSION_UUID.test(id);
}

async function isFile(filePath: string) {
  try {
    return (await fs.promises.stat(filePath)).isFile();
  } catch {
    return false;
  }
}

async function sortedChildrenDesc(dir: string) {
  try {
    const names = await fs.promises.readdir(dir);
    names.sort();
    names.reverse();
    return names.map((name) => path.join(dir, name));
  } catch {
    return [];
  }
}

async function firstLine(filePath: string) {
  const input = fs.createReadStream(filePath);
  try {
    for await (const line of readline.createInterface({ input, crlfDelay: Infinity })) return line;
    return '';
  } finally {
    input.destroy();
  }
}

// ---- Finding transcript files ----

function claudeProjectsDir(env: NodeJS.ProcessEnv) {
  return path.join(env.CLAUDE_CONFIG_DIR || path.join(homeDir(env), '.claude'), 'projects');
}

// Whether this machine has Claude session id as one that ran in directory real. Claude keeps a session as
// <config>/projects/<key>/<id>.jsonl, where the key is the real path of the directory it started in with
// every character other than a letter or a digit as -, past 200 characters the first 200 and - and a hash.
export async function hasClaudeSession(env: NodeJS.ProcessEnv, real: string, id: string) {
  if (!isPlainSessionId(id)) return false;
  const projects = claudeProjectsDir(env);
  const key = real.replace(/[^a-zA-Z0-9]/g, '-');
  const keys =
    key.length <= 200
      ? [key]
      : (await fs.promises.readdir(projects).catch(() => [])).filter((k) => k.startsWith(key.slice(0, 200) + '-'));
  for (const k of keys) {
    if (await isFile(path.join(projects, k, `${id}.jsonl`))) return true;
  }
  return false;
}

async function findClaudeTranscript(env: NodeJS.ProcessEnv, id: string, cwd?: string) {
  const projects = claudeProjectsDir(env);
  const fileName = `${id}.jsonl`;
  // Try the launch directory's key first when known, then scan every project directory so swept or moved workspaces still match.
  if (cwd) {
    const candidates = [cwd];
    const real = await fs.promises.realpath(cwd).catch(() => null);
    if (real && real !== cwd) candidates.unshift(real);
    for (const dir of candidates) {
      const key = dir.replace(/[^a-zA-Z0-9]/g, '-');
      if (key.length <= 200) {
        const direct = path.join(projects, key, fileName);
        if (await isFile(direct)) return direct;
      }
    }
  }
  const entries = await fs.promises.readdir(projects).catch(() => []);
  for (const entry of entries) {
    const candidate = path.join(projects, entry, fileName);
    if (await isFile(candidate)) return candidate;
  }
  return null;
}

function codexSessionsDir(env: NodeJS.ProcessEnv) {
  return path.join(env.CODEX_HOME || path.join(homeDir(env), '.codex'), 'sessions');
}

// Whether this machine has Codex session id as one that ran in directory real. Codex keeps a session as
// <CODEX_HOME>/sessions/<year>/<month>/<day>/rollout-<time>-<id>.jsonl, whose first line has payload.cwd === real.
export async function hasCodexSession(env: NodeJS.ProcessEnv, real: string, id: string) {
  if (!isPlainSessionId(id)) return false;
  const sessions = codexSessionsDir(env);
  const files = (await fs.promises.readdir(sessions, { recursive: true }).catch(() => [])).filter((f) =>
    f.endsWith(`-${id}.jsonl`),
  );
  for (const file of files) {
    try {
      const meta = JSON.parse(await firstLine(path.join(sessions, file)));
      if (meta?.payload?.cwd === real) return true;
    } catch {}
  }
  return false;
}

async function findCodexTranscript(env: NodeJS.ProcessEnv, id: string) {
  const suffix = `-${id}.jsonl`;
  const sessions = codexSessionsDir(env);
  // Newest day first: the session being read is usually a recent one.
  for (const year of await sortedChildrenDesc(sessions)) {
    for (const month of await sortedChildrenDesc(year)) {
      for (const day of await sortedChildrenDesc(month)) {
        for (const file of await sortedChildrenDesc(day)) {
          const base = path.basename(file);
          if (base.startsWith('rollout-') && base.endsWith(suffix) && (await isFile(file))) return file;
        }
      }
    }
  }
  return null;
}

// The conversations in the output of `agy conversations list`, by id, each idle when agy says that no agy process runs it. agy 1.5.26 prints
// a summary line, a blank line and a header, then one row per conversation in columns padded with spaces: ID, SIZE (a number and a unit),
// MODIFIED (a date and a time), STATUS (active or idle) and TITLE, which is free text; with a limit below the total, a footer follows. The
// width of a column depends on what the listing holds (SIZE was 10 wide in one listing and 9 in another), so only the header tells where a
// column is. It prints the same, header included and without colours, when its output is a pipe, as it is for the client (2026-12-08). A
// row is a line whose first field is a UUID, and every other line is left out, so that a change of the lines around the rows does not matter.
// The status of a row is read from its STATUS column only: the word that starts at the column where STATUS starts in the last header above
// it. A row is idle only when that word is exactly idle; with no header above it, with a blank or the middle of another word at the column,
// or with another word there, such as active, a translation or a coloured idle, it is not idle.
// The column comes from the header rather than from counting fields after the id because counting fails towards idle when the format
// changes: an empty STATUS cell, or a SIZE or MODIFIED printed as one field, moves the first word of the title into the place of the status,
// so a title that starts with idle would make a running conversation look idle. With the header, those changes leave a blank or part of
// another word at the column. So do colour codes or wide characters before STATUS, which move a row against its header, and a listing
// without a header has no column, so none of its conversations is idle. The known limit is a change that moves a row against its header
// so that a word idle of its title starts exactly at the column, which agy's layout gives no reason for. Whatever this does not read makes
// the check fail towards a new conversation that the topic tells of, never towards resuming a conversation that may be running.
export function agyConversations(listing: string) {
  const conversations = new Map<string, { idle: boolean }>();
  let statusColumn = -1;
  for (const line of listing.split('\n')) {
    const [first] = line.trim().split(/\s+/);
    if (first === 'ID') {
      statusColumn = line.search(/(?<!\S)STATUS(?!\S)/);
      continue;
    }
    if (!isSessionUuid(first)) continue;
    const status = statusColumn < 0 ? '' : wordAt(line, statusColumn);
    conversations.set(first, { idle: status === 'idle' });
  }
  return conversations;
}

// The word of line that starts at column, or '' when column is not the start of a word. A column inside a word means that the line does
// not line up with its header, and then the end of that word must not pass for a status.
function wordAt(line: string, column: number) {
  if (/\S/.test(line.charAt(column - 1))) return '';
  return line.slice(column).split(/\s/, 1)[0];
}

// Whether agy on this machine lists conversation id as idle, that is, no agy process runs it, which is when prepareLaunch resumes it. It
// runs the agy that the PATH of env finds (on a client, the environment it took from the login shell, in which the runtime and git run
// too), for at most timeoutMs and never more than AGY_LIST_TIMEOUT_MS. A conversation that runs, or whose status agy does not print as
// idle, counts as one that cannot be resumed: agy lets a second process resume a running conversation, and one that runs outside the
// runtime is not among the agents that Bridge checks before it resumes a session (see Lifecycle.heldElsewhere), so the topic gets a new
// conversation and says so rather than two agents working on one conversation. Resolves false when agy cannot be run, fails, does not
// finish in time or does not list id as idle; it never rejects, so that the check never fails a launch. The answer holds only when agy
// lists: the agent starts in a later request of the control plane, and an agy that someone starts on the conversation in between, outside
// the runtime, still shares it, since agy (1.5.26) offers no way to hold a conversation.
export async function hasAgyConversation(env: NodeJS.ProcessEnv, id: string, timeoutMs = AGY_LIST_TIMEOUT_MS) {
  try {
    const listed = await run('agy', ['conversations', 'list', '--limit', '0'], {
      env,
      timeoutMs: Math.min(timeoutMs, AGY_LIST_TIMEOUT_MS),
    });
    if (listed.code !== 0) return false;
    return agyConversations(listed.stdout).get(id)?.idle === true;
  } catch {
    return false;
  }
}

async function findAgyTranscript(env: NodeJS.ProcessEnv, id: string) {
  const filePath = path.join(
    homeDir(env),
    '.gemini',
    'antigravity-cli',
    'brain',
    id,
    '.system_generated',
    'logs',
    'transcript.jsonl',
  );
  return (await isFile(filePath)) ? filePath : null;
}

async function findTranscript(env: NodeJS.ProcessEnv, kind: Kind, id: string, cwd?: string) {
  if (kind === 'claude') return findClaudeTranscript(env, id, cwd);
  if (kind === 'codex') return findCodexTranscript(env, id);
  return findAgyTranscript(env, id);
}

// ---- Record parsers ----

function textOfClaudeBlocks(blocks: unknown[]) {
  const parts: string[] = [];
  for (const block of blocks) {
    if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    }
  }
  return parts.join('\n\n');
}

function claudeOwnerText(content: unknown) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  if (content.some((block) => isRecord(block) && block.type === 'tool_result')) return null;
  return textOfClaudeBlocks(content);
}

function claudeEntryFromRecord(record: Record<string, unknown>): RawEntry | null {
  if (record.isSidechain === true) return null;
  const at = typeof record.timestamp === 'string' ? record.timestamp : undefined;
  const message = isRecord(record.message) ? record.message : null;
  if (!message) return null;

  if (record.type === 'user') {
    if (record.promptSource !== 'typed' && record.promptSource !== 'queued') return null;
    if (record.isMeta === true || record.isCompactSummary === true) return null;
    const originKind = isRecord(record.origin) ? record.origin.kind : undefined;
    if (typeof originKind === 'string' && CLAUDE_NON_OWNER_ORIGINS.includes(originKind)) return null;
    const text = claudeOwnerText(message.content);
    if (text === null || !text.trim()) return null;
    const trimmed = text.trimStart();
    if (CLAUDE_INJECTED_PREFIXES.some((prefix) => trimmed.startsWith(prefix))) return null;
    return { from: 'owner', ...(at !== undefined && { at }), text };
  }

  if (record.type === 'assistant') {
    if (message.stop_reason !== 'end_turn' || !Array.isArray(message.content)) return null;
    const text = textOfClaudeBlocks(message.content);
    if (!text.trim()) return null;
    return { from: 'agent', ...(at !== undefined && { at }), text };
  }

  return null;
}

function codexEntryFromRecord(record: Record<string, unknown>): RawEntry | null {
  if (record.type !== 'event_msg') return null;
  const payload = isRecord(record.payload) ? record.payload : null;
  if (!payload || payload.type !== 'item_completed') return null;
  const item = isRecord(payload.item) ? payload.item : null;
  if (!item) return null;

  let from: 'owner' | 'agent';
  if (item.type === 'UserMessage') from = 'owner';
  else if (item.type === 'AgentMessage' && item.phase === 'final_answer') from = 'agent';
  else return null;

  if (!Array.isArray(item.content)) return null;
  const parts: string[] = [];
  for (const part of item.content) {
    if (
      isRecord(part) &&
      typeof part.type === 'string' &&
      part.type.toLowerCase() === 'text' &&
      typeof part.text === 'string'
    ) {
      parts.push(part.text);
    }
  }
  const text = parts.join('\n');
  if (!text.trim()) return null;
  const at = typeof record.timestamp === 'string' ? record.timestamp : undefined;
  return { from, ...(at !== undefined && { at }), text };
}

function agyUserRequest(content: string) {
  const openAt = content.indexOf(AGY_REQUEST_OPEN);
  const afterOpen = openAt >= 0 ? content.slice(openAt + AGY_REQUEST_OPEN.length) : content;
  const closeAt = afterOpen.indexOf(AGY_REQUEST_CLOSE);
  const inside = closeAt >= 0 ? afterOpen.slice(0, closeAt) : afterOpen;
  return inside.trim();
}

function agyEntryFromRecord(record: Record<string, unknown>): RawEntry | null {
  if (typeof record.content !== 'string') return null;
  let from: 'owner' | 'agent';
  let text: string;
  if (record.type === 'USER_INPUT') {
    from = 'owner';
    text = agyUserRequest(record.content);
  } else if (
    record.type === 'PLANNER_RESPONSE' &&
    record.source === 'MODEL' &&
    (!Array.isArray(record.tool_calls) || record.tool_calls.length === 0)
  ) {
    from = 'agent';
    text = record.content.trim();
  } else {
    return null;
  }
  if (!text) return null;
  const at = typeof record.created_at === 'string' ? record.created_at : undefined;
  return { from, ...(at !== undefined && { at }), text };
}

function entryFromRecord(kind: Kind, record: unknown): RawEntry | null {
  if (!isRecord(record)) return null;
  if (kind === 'claude') return claudeEntryFromRecord(record);
  if (kind === 'codex') return codexEntryFromRecord(record);
  return agyEntryFromRecord(record);
}

// ---- Tail reading and clipping ----

// Cuts text to maxChars Unicode characters without splitting surrogate pairs, reporting which end was removed.
export function clipText(
  text: string,
  maxChars: number,
  keeps: ClipKeeps,
): { text: string; truncated: false | 'start' | 'end' } {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return { text, truncated: false };
  if (keeps === 'start') {
    return { text: chars.slice(0, maxChars).join(''), truncated: 'end' };
  }
  return { text: chars.slice(chars.length - maxChars).join(''), truncated: 'start' };
}

async function readLastBytes(fh: fs.promises.FileHandle, fileLen: number, count: number) {
  const size = Math.min(count, fileLen);
  const buffer = Buffer.allocUnsafe(size);
  let offset = 0;
  while (offset < size) {
    const { bytesRead } = await fh.read(buffer, offset, size - offset, fileLen - size + offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  return offset === size ? buffer : buffer.subarray(0, offset);
}

function entriesInTail(buffer: Buffer, startsAtFileStart: boolean, kind: Kind, limit: number): RawEntry[] {
  const lines: Buffer[] = [];
  let start = 0;
  for (let i = 0; i < buffer.length; i += 1) {
    if (buffer[i] === 0x0a) {
      lines.push(buffer.subarray(start, i));
      start = i + 1;
    }
  }
  if (start < buffer.length) lines.push(buffer.subarray(start));
  // When the read window does not start at byte 0, the first slice may be cut mid-line or mid-character.
  const firstIndex = startsAtFileStart ? 0 : 1;

  const entries: RawEntry[] = [];
  for (let i = lines.length - 1; i >= firstIndex; i -= 1) {
    const rawLine = lines[i].toString('utf8').trim();
    if (!rawLine) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawLine);
    } catch {
      continue;
    }
    const entry = entryFromRecord(kind, parsed);
    if (entry) {
      entries.push(entry);
      if (entries.length === limit) break;
    }
  }
  entries.reverse();
  return entries;
}

async function readEntriesFromEnd(
  filePath: string,
  kind: Kind,
  limit: number,
  maxReadBytes: number,
): Promise<{ entries: RawEntry[]; incomplete: boolean }> {
  const fh = await fs.promises.open(filePath, 'r');
  try {
    const { size: fileLen } = await fh.stat();
    if (fileLen === 0 || limit <= 0) return { entries: [], incomplete: false };
    const maxWindow = Math.min(maxReadBytes, fileLen);
    let window = Math.min(FIRST_READ_BYTES, maxWindow);
    for (;;) {
      const bytes = await readLastBytes(fh, fileLen, window);
      const startsAtFileStart = window >= fileLen;
      const entries = entriesInTail(bytes, startsAtFileStart, kind, limit);
      if (entries.length >= limit || startsAtFileStart) {
        return { entries, incomplete: false };
      }
      if (window >= maxWindow) {
        return { entries, incomplete: true };
      }
      window = Math.min(window * 2, maxWindow);
    }
  } finally {
    await fh.close();
  }
}

// Reads the recent conversation entries for a session on this machine.
export async function readTranscript(
  env: NodeJS.ProcessEnv,
  kind: Kind,
  sessionId: string,
  options: ReadTranscriptOptions = {},
): Promise<TranscriptResult> {
  if (!isPlainSessionId(sessionId)) return { found: false, entries: [], incomplete: false };
  const filePath = await findTranscript(env, kind, sessionId, options.cwd);
  if (!filePath) return { found: false, entries: [], incomplete: false };

  const limit = Math.min(Math.max(1, options.limit ?? DEFAULT_LIMIT), MAX_LIMIT);
  const maxReadBytes = options.maxReadBytes ?? MAX_READ_BYTES;
  const maxTextChars = options.maxTextChars ?? MAX_TEXT_CHARS;

  const { entries: rawEntries, incomplete } = await readEntriesFromEnd(filePath, kind, limit, maxReadBytes);
  const entries: TranscriptEntry[] = rawEntries.map((raw) => {
    // Only Antigravity inputs carry a long fixed preamble before the actual message; all other entries keep their start.
    const keeps: ClipKeeps = kind === 'agy' && raw.from === 'owner' ? 'end' : 'start';
    const clipped = clipText(raw.text, maxTextChars, keeps);
    return {
      from: raw.from,
      ...(raw.at !== undefined && { at: raw.at }),
      text: clipped.text,
      truncated: clipped.truncated,
    };
  });
  return { found: true, entries, incomplete };
}

export function transcriptMethods(env: NodeJS.ProcessEnv): Pick<Methods<ClientApi>, 'readTranscript'> {
  return {
    async readTranscript({ kind, sessionId, cwd, limit }) {
      if (!agentKinds.includes(kind)) throw invalid('kind');
      if (typeof sessionId !== 'string') throw invalid('sessionId');
      if (cwd !== undefined && typeof cwd !== 'string') throw invalid('cwd');
      if (limit !== undefined && (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1)) {
        throw invalid('limit');
      }
      return readTranscript(env, kind, sessionId, { cwd, limit });
    },
  };
}
