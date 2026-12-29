import { publicText } from '../store/core.ts';
import { clip } from '../feishu/request-cards.ts';
import type { Sessions } from '../sessions/sessions.ts';
import type { FailureReason, SessionEvent } from '../sessions/session-types.ts';

// What the two kinds of runs without a Feishu topic share: the runs of automation tasks in mode run (see Schedules.startRun) and the runs
// that a service asks for through the interface (see ApiRuns). Each run is a session of its own (see sessions/sessions.ts) that nobody
// attends. Both kinds follow its events by the same rules (see followRun), and say in the same words why a run failed in the same case.

// The longest result that a schedule records for a run: the start of the final reply.
export const conclusionLimit = 2000;

// Why a run is stopped or fails.
export const blockedReason = 'Agent 在等待确认（权限请求或终端里的提示），没有人能回答，已中止';
export const exitedReason = 'Agent 会话意外退出';
export const interruptedReason = 'Bridge 重启，这次运行中断了';
export const promptFailedReason = '任务没有发给 Agent';
export const restartFailedReason = 'Agent 退出后没能再启动';

// How many permission requests of one run are denied before the next one stops it.
const denialLimit = 3;
// What the agent is told with the denial. Claude Code shows its agent a text of its own instead, which says to stop and wait for the user,
// so the input after the interrupted turn says it again.
const denialMessage =
  '这次运行没有人能批准权限请求，所以这一条被拒绝了，它要做的操作没有执行。请换一种不需要确认的做法继续，例如拆成几条简单的命令，或者写成脚本文件再运行。确实做不了的，按这次任务要求的方式报告没有做成和原因。';
const goOnText =
  '[Bridge] 上一轮因为一条权限请求被拒绝而中断。这次运行没有人能批准权限请求，那条命令没有执行。请接着做原来的任务，已经做完的部分不用重做。换一种不需要确认的做法，例如拆成几条简单的命令，或者写成脚本文件再运行，不要原样再试。确实做不了的，按这次任务要求的方式报告没有做成和原因。';

// What a run keeps of the permission requests that it denied.
// - count: how many it denied; event: the cursor of the event of the latest one, by which an event that comes again is recognised.
// - interrupts: a request was denied since the agent last got an input, so a turn that ends cancelled was ended by the denial.
// - input: the id of the input that the agent got after an interrupted turn, until the turn that answers it ended.
export type Denials = { count: number; event: string; interrupts?: true; input?: string };

// What a run keeps while it waits on the background work that a turn left: original is the final reply that it had by then, if any. Records
// of earlier releases also name turns, which nothing reads any more.
export type Background = { original?: string };

// What a run of either kind records of how far it got.
type FollowedRun = { background?: Background; denials?: Denials };
// - input: the id of the input that gave the run its task; deadline: when its time is over; replyLimit: the longest reply that it keeps.
// - save writes the record of the run down; log writes a line about the run, which names it.
type RunContext = {
  sessions: Pick<Sessions, 'answer' | 'finalReply' | 'send'>;
  input: string;
  deadline: number;
  replyLimit: number;
  save: () => void;
  log: (line: string, level: 'info' | 'error') => void;
};
// The conclusion of the agent of a run: its final reply, and a note on what is missing. unconfirmed: the runtime cannot tell whether the agent
// finished.
export type Conclusion = { reply?: string; note?: string; unconfirmed?: true };
// What ends a run: the conclusion of its agent, or why it fails.
export type RunEnd = { conclusion: Conclusion } | { failed: 'blocked' | FailureReason };

// What event of the session of run means for the run: how the run ends, or nothing when it goes on. What the run records changes in run, and
// the caller saves it. An event can come again, after a restart or when its handling failed, and then finds the run as it left it.
export async function followRun(
  run: FollowedRun,
  event: SessionEvent,
  context: RunContext,
): Promise<RunEnd | undefined> {
  switch (event.type) {
    case 'request.opened':
      return (await denied(run, event, context)) ? undefined : blocked(run);
    case 'stuck':
      return event.reason === 'terminal' ? blocked(run) : undefined;
    case 'turn.ended':
      return turnEnded(run, event, context);
    case 'failed':
      if (!event.inputs.includes(run.denials?.input ?? context.input)) return;
      // The first final reply is still there when only the input after a denial failed. A session that closed says so in an event of its own.
      return run.background && event.reason !== 'closed' ? blocked(run) : { failed: event.reason };
  }
}

// The conclusion of a run whose background work brought none: the final reply from before it, and why there is no later one.
export function backgroundFallback({ original }: Background, reason: 'blocked' | 'timeout'): Conclusion {
  const note = reason === 'blocked' ? '后台工作停在等待操作上' : '后台工作没有在期限内完成';
  return { reply: original, note: original ? note : `${noReply}，${note}` };
}
const noReply = '这一轮没有最终回复';

// Nobody can give the agent what it waits on: the run ends with the final reply that it had before its background work, or fails.
function blocked(run: FollowedRun): RunEnd {
  return run.background ? { conclusion: backgroundFallback(run.background, 'blocked') } : { failed: 'blocked' };
}

// Denies the request of event, since nobody is there to allow it. It is never allowed instead: also an agent that skips permissions asks
// before what it takes for dangerous. Returns whether the run goes on; it does not when the request cannot be denied, when the run denied as
// many as it may, or when the runtime refuses the denial.
async function denied(
  run: FollowedRun,
  { cursor, session, request }: Extract<SessionEvent, { type: 'request.opened' }>,
  { sessions, save, log }: RunContext,
) {
  if (request.kind !== 'permission' || !request.decisions?.includes('deny')) return false;
  const before = run.denials;
  const again = before?.event === cursor;
  if (!again) {
    const count = before?.count ?? 0;
    if (count >= denialLimit) return false;
    // Saved before the answer: after a restart in between, the request counts once, and the turn that the denial interrupts is known as such.
    run.denials = { ...before, count: count + 1, event: cursor, interrupts: true };
    save();
  }
  try {
    await sessions.answer(session, request, { decision: 'deny', message: denialMessage });
  } catch (e) {
    // The event comes again, after a wait that doubles up to a minute (see Sessions.consume), until the machine and its herdr are back or
    // the time of the run is over. A denial whose answer was lost on the way may have been given; the next try then finds the request gone.
    if (['machine_offline', 'runtime_unreachable'].includes(e.code)) throw e;
    if (!notWaitedOn.includes(e.code)) {
      log(`没能拒绝权限请求，${publicText(e.message).split('\n')[0].slice(0, 200)}`, 'error');
      return false;
    }
    // The denial of an event that comes again was given the first time. Otherwise the agent stopped waiting by itself: nothing was denied, and
    // what follows, such as its exit, says how the run goes on.
    if (!again) {
      run.denials = before;
      return true;
    }
  }
  // Only the tool: for a tool that files a ticket or sends a message, the description of the request is the text itself.
  log(`拒绝了 Agent 的一条权限请求（${request.toolName}），这次运行没有人能批准`, 'info');
  return true;
}
// The codes of an answer to a request that the agent no longer waits on (see Sessions.answer).
const notWaitedOn = ['request_not_found', 'process_not_found', 'closed', 'session_not_found'];

// Which turn the run is waiting for. A pending input after a denial takes precedence over background work.
export function runTurn(run: FollowedRun, input: string, event: Extract<SessionEvent, { type: 'turn.ended' }>) {
  const next = run.denials?.input;
  if (event.inputs.includes(next ?? input)) return 'input';
  if (!next && run.background && event.continuesTurnId) return 'continuation';
}

// A turn of the session ended. The turn of the latest input of the run has the conclusion, unless a denial interrupted it: then the agent
// gets another input to go on with. An agent that a denial does not interrupt ends its turn as completed, and gets none. A turn that left
// background work leaves the conclusion to the turns that the agent goes on with by itself: the first one with a final reply has it. Which
// turn that one goes on from does not matter: the agent of the session works for this run only, and once somebody typed in its terminal,
// herdr names the turn of that.
async function turnEnded(
  run: FollowedRun,
  event: Extract<SessionEvent, { type: 'turn.ended' }>,
  context: RunContext,
): Promise<RunEnd | undefined> {
  const { denials, background } = run;
  const next = denials?.input;
  const turn = runTurn(run, context.input, event);
  // A turn that the runtime cannot confirm may have been completed, so it is not taken for an interrupted one.
  if (denials?.interrupts && event.reason === 'cancelled') {
    // An input that still waits for its turn is the one to go on with.
    if (!next || turn === 'input') denials.input = await goOn(event.session, denials.count, context);
    delete denials.interrupts;
    return;
  }
  const finalReply = () => clip(context.sessions.finalReply(event)?.text.trim() ?? '', context.replyLimit);
  if (!turn) return;
  if (turn === 'continuation' && background) {
    if (event.at >= context.deadline) return { conclusion: backgroundFallback(background, 'timeout') };
    const reply = finalReply();
    return reply ? { conclusion: { reply } } : undefined;
  }
  const confirmed = !event.unconfirmed && event.reason !== 'cancelled';
  const reply = confirmed ? finalReply() : '';
  if (confirmed && event.backgroundPending) {
    run.background = { original: reply || background?.original };
    delete denials?.input;
    return;
  }
  if (reply) return { conclusion: { reply } };
  // Without a final reply after the denial, the one from before the background work is still the conclusion.
  if (background) return blocked(run);
  if (event.unconfirmed) return { conclusion: { unconfirmed: true, note: '无法确认是否完成' } };
  return { conclusion: { note: event.reason === 'cancelled' ? '这一轮已取消' : noReply } };
}

// Gives the agent the input to go on with after denial number count interrupted its turn, and returns the id of the input. The id makes the
// input the same one when the event of the turn comes again. The end of a session that is closed comes as an event of its own.
async function goOn(session: string, count: number, { sessions, input }: RunContext) {
  const id = `${input}/denied-${count}`;
  try {
    await sessions.send(session, { id, text: goOnText });
  } catch (e) {
    if (e.code !== 'closed') throw e;
  }
  return id;
}
