import type { Kind } from './contracts.ts';

// The hooks of the three kinds of agent, as far as Bridge uses them: a program of the agent's settings that it runs at some events, with the
// event as JSON on stdin and the answer as JSON on stdout. An agent of any kind has one before it runs a tool (PreToolUse), whose answer
// can refuse the tool with a reason that the model reads. An answer of nothing leaves the agent as if there were no hook.
//
// Where the formats come from (2026-12-31): for Claude Code the hooks reference, https://code.claude.com/docs/en/hooks; for Codex the JSON
// schemas in its program (0.180.0); for Antigravity the guide to hooks in its program (1.6.7).

// What an event says: command, the shell command that is about to run, in context; or compacted, the context whose conversation was
// just replaced by a summary of it. A context is one conversation of an agent, by a name that the agent gives it; a subagent has its own.
export type HookEvent = { command: string; context: string } | { compacted: string };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const objectOf = (v: unknown) => (isObject(v) ? v : {});

// The event that an agent of kind wrote as input, or null for one that says nothing here, also in a format that this does not know.
export function hookEvent(kind: Kind, input: string): HookEvent | null {
  let event: unknown;
  try {
    event = JSON.parse(input);
  } catch {
    return null;
  }
  if (!isObject(event)) return null;
  return kind === 'agy' ? antigravityEvent(event) : claudeEvent(event);
}

// Codex takes the format of Claude Code. A subagent has the session of the agent that started it and an agent_id. Codex also runs its hooks
// for a command that it only reviews (review_only), which nobody is about to run.
function claudeEvent(event: Record<string, unknown>): HookEvent | null {
  const { session_id: session, agent_id: agent } = event;
  if (typeof session !== 'string' || !session) return null;
  const context = typeof agent === 'string' && agent ? `${session}/${agent}` : session;
  if (event.hook_event_name === 'SessionStart') return event.source === 'compact' ? { compacted: context } : null;
  const { command } = objectOf(event.tool_input);
  if (typeof command !== 'string' || event.review_only === true) return null;
  return { command, context };
}

// A subagent of Antigravity has a conversation of its own. Antigravity has no event for a conversation that it compacted.
function antigravityEvent(event: Record<string, unknown>): HookEvent | null {
  const { conversationId: context } = event;
  const { CommandLine: command } = objectOf(objectOf(event.toolCall).args);
  if (typeof context !== 'string' || !context || typeof command !== 'string') return null;
  return { command, context };
}

// The answer of a hook that refuses the tool of an agent of kind, for reason.
export function hookRefusal(kind: Kind, reason: string): string {
  return JSON.stringify(
    kind === 'agy'
      ? { decision: 'deny', reason }
      : {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: reason,
          },
        },
  );
}
