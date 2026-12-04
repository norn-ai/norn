// herdr's JSON as the herdr module reads it, and how it maps onto norn's runtime types (see runtime.ts). herdr leaves out empty lists,
// false flags and missing values, and older herdr versions leave out what they do not keep: reply_seq, request_ids and tool_call_seq.
import { agentStatuses } from '../../runtime.ts';
import type {
  AgentReply,
  AgentRequest,
  AgentState,
  AgentStatus,
  Decision,
  ListedAgent,
  Question,
  RequestAnswer,
  ToolCall,
} from '../../runtime.ts';

// An agent of `herdr agent list`, which `herdr api snapshot` and `herdr agent prompt` report too. The agent of norn's reference runs in
// pane pane_id: herdr names an agent by its pane.
export type HerdrAgent = {
  pane_id: string;
  workspace_id: string;
  tab_id: string;
  agent?: string;
  display_agent?: string;
  name?: string;
  agent_session?: { value: string };
  agent_status: string;
  state_change_seq?: number;
  reply_seq?: number;
  request_ids?: number[];
  tool_call_seq?: number;
  remote_answers?: boolean;
  cwd?: string;
  foreground_cwd?: string;
};
export type HerdrSnapshot = {
  agents: HerdrAgent[];
  panes: { pane_id: string; label?: string }[];
  tabs: { tab_id: string; label?: string }[];
  workspaces: { workspace_id: string; label?: string }[];
};
// What `herdr workspace list` prints, and what `herdr workspace create` and `herdr tab create` print of the tab and the pane they open.
export type HerdrWorkspaces = { workspaces: { workspace_id: string; label?: string }[] };
export type HerdrOpened = { tab: { tab_id: string }; root_pane: { pane_id: string } };
export type HerdrReply = { seq: number; text: string; truncated?: boolean };
export type HerdrToolCall = {
  seq: number;
  tool_call_id: string;
  phase: 'start' | 'end';
  tool_name: string;
  title?: string;
  failed?: boolean;
};
type HerdrQuestion = {
  question: string;
  header?: string;
  options?: { label: string; description?: string }[];
  multi_select?: boolean;
};
export type HerdrRequest = {
  id: number;
  kind: 'permission' | 'question';
  tool_name: string;
  description?: string;
  input_preview: string;
  decisions?: Decision[];
  questions?: HerdrQuestion[];
};

// o without its fields whose value is undefined, so that what herdr left out stays out.
function defined<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, value]) => value !== undefined)) as T;
}

const statusOf = (status: string): AgentStatus =>
  agentStatuses.includes(status as AgentStatus) ? (status as AgentStatus) : 'unknown';

// The directory where the agent runs comes before the one of the pane's shell.
export function agentState(agent: HerdrAgent): AgentState {
  return defined({
    ref: agent.pane_id,
    kind: agent.agent,
    kindName: agent.display_agent,
    name: agent.name,
    cwd: agent.foreground_cwd ?? agent.cwd,
    status: statusOf(agent.agent_status),
    claimed: agent.remote_answers === true,
    session: agent.agent_session?.value,
    requestIds: agent.request_ids ?? [],
    replySeq: agent.reply_seq,
    toolCallSeq: agent.tool_call_seq,
    stateSeq: agent.state_change_seq ?? 0,
  });
}

// The labels of the pane, the tab and the workspace of agent in snapshot. herdr shows the position of a tab that nobody named as its
// label, which names nothing.
function labelsOf(snapshot: HerdrSnapshot, agent: HerdrAgent) {
  const pane = snapshot.panes.find((p) => p.pane_id === agent.pane_id)?.label;
  const tab = snapshot.tabs.find((t) => t.tab_id === agent.tab_id)?.label;
  const workspace = snapshot.workspaces.find((w) => w.workspace_id === agent.workspace_id)?.label;
  const namedTab = tab && !/^\d+$/.test(tab) ? tab : undefined;
  return [pane, namedTab, workspace].filter((label): label is string => Boolean(label));
}

export function listedAgents(snapshot: HerdrSnapshot): ListedAgent[] {
  return snapshot.agents.map((agent) => ({ ...agentState(agent), labels: labelsOf(snapshot, agent) }));
}

export const reply = (r: HerdrReply): AgentReply => ({ seq: r.seq, text: r.text, truncated: r.truncated === true });

export function toolCall(call: HerdrToolCall): ToolCall {
  return defined({
    seq: call.seq,
    callId: call.tool_call_id,
    phase: call.phase,
    toolName: call.tool_name,
    title: call.title,
    failed: call.failed === true,
  });
}

function question(q: HerdrQuestion): Question {
  return defined({
    question: q.question,
    header: q.header,
    options: (q.options ?? []).map((o) => defined({ label: o.label, description: o.description })),
    multiSelect: q.multi_select === true,
  });
}

export function request(r: HerdrRequest): AgentRequest {
  const common = defined({
    id: r.id,
    toolName: r.tool_name,
    description: r.description,
    inputPreview: r.input_preview,
  });
  if (r.kind === 'question') return { ...common, kind: 'question', questions: (r.questions ?? []).map(question) };
  return { ...common, kind: 'permission', decisions: r.decisions ?? [] };
}

// The arguments of `herdr agent answer <pane> <request id>` that give answer.
export function answerArguments(answer: RequestAnswer): string[] {
  if ('answers' in answer) return ['--answers', JSON.stringify(answer.answers)];
  const message = answer.message ? ['--message', answer.message] : [];
  return ['--decision', answer.decision, ...message];
}
