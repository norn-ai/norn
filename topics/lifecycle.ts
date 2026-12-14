import { oneOf } from '../store/core.ts';
import { resumableKinds } from '../machines/link.ts';
import { notice } from '../feishu/message-cards.ts';
import { slash } from './commands.ts';
import { workspaceOf, sweepable, unused, hasBranch, freeBranch } from './workspaces.ts';
import { randomBranch } from './worktree-branch.mjs';
import { startAgentSession } from './agent-start.ts';
import { routeTask } from '../capabilities/task-routing.ts';
import { workspaceTimeoutMs } from '../capabilities/agent-spec.ts';
import {
  startableConfigs,
  chosenConfigText,
  noConfigOnline,
  noConfigForMembers,
  fixedConfigCodes,
  residentConfig,
  chosenConfig,
} from './agent-configs.ts';
import { confirmedGone, heldAgent, idleAgent } from '../machines/agent-state.ts';
import { linked, free, hasNewReplies } from './agent-status.ts';
import { waitingHandovers } from './handovers.ts';
import { silentTurns } from './awaited-turns.ts';
import { brief, offline } from './notices.ts';
import type { Operations, Store } from '../store/core.ts';
import type { App, AgentConfig, Binding, Kind, Machine, Project, Topic } from '../store/state.ts';
import type { MachineRuntime } from '../machines/machine-runtime.ts';
import type { AgentState } from '../machines/runtime.ts';
import type { Platforms } from '../feishu/platform.ts';
import type { AskModel } from './model.ts';
import type { Routed } from '../capabilities/task-routing.ts';
import type { LaunchKnowledgeBase } from '../capabilities/agent-spec.ts';
import type { TaskState } from '../tasks/task-types.ts';
import type { OpenedEvent } from './opened-topics.ts';
import type { Failure, Inbound } from './inbound.ts';

const endedNotice = '该话题所在的 Agent 会话已退出，请发起新话题',
  adoptedGone = '被接管的 Agent 已退出、已被替换或所在的终端已关闭，话题已结束接管';

// What a new topic says when no agent configuration can run it (see startableConfigs), by the code of the error: none whose machine is
// online, which a later message may find, or none that the owner opened to members, which only the owner can change. A chat whose binding
// fixes a configuration says why that one cannot (see fixedConfigCodes) instead.
const unstartedNotices: Record<string, string> = {
  configs_offline: `${noConfigOnline}，话题没有启动，请稍后重发消息。`,
  no_member_configs: `${noConfigForMembers}，话题没有启动。`,
};

// What a topic that starts again says when it could not resume the agent session it recorded (see open), and when a live agent outside it
// holds that session (see heldElsewhere).
const notResumed = '未能恢复之前的 Agent 会话，已启动新的会话',
  sessionElsewhere = `该话题的 Agent 会话正在 Bridge 之外的终端里运行，没有再启动一个。要在飞书里继续，请在聊天里发送 ${slash.adopt} 接管它`;

// How long the agent of a topic may sit idle, with nothing happening in the topic, before Bridge closes it (see exitIdle). It is long enough
// that an agent the owner comes back to within a working session stays, and short enough that the agents of the topics of a day do not
// pile up: the next message brings the agent back in its session anyway.
export const idleExitMs = 2 * 3600000;
const idleHours = idleExitMs / 3600000;

// Whether one of agents, as a list of a machine shows them, runs session s, the agent session that a topic recorded: then that live agent
// holds it, and Bridge starts no second agent on it (see heldElsewhere).
const holdsSession = (agents: AgentState[], s: { agent: string; id: string }) =>
  agents.some((x) => x.kind === s.agent && x.session === s.id);

// The kinds whose sessions a topic resumes even without a recorded directory, which no session recorded before Bridge recorded directories
// has (see Topics.keepSession): the client resumes a Claude or Codex session only when that session ran in the directory of the start,
// which it reads from the session's own files (see prepareLaunch in ClientApi). It cannot read where an Antigravity conversation ran, and
// agy resumes a conversation in the directory where it first ran, so a conversation whose directory is unknown is not resumed: the topic
// starts a new one and says so.
const clientChecksDir: readonly Kind[] = ['claude', 'codex'];

export type LifecycleDeps = {
  store: Store;
  runtime: MachineRuntime;
  askModel: AskModel;
  prepareWorkspace: Operations['prepareWorkspace'];
  removeWorkspace: Operations['removeWorkspace'];
  prepareLaunch: Operations['prepareLaunch'];
  placeSkills: (m: Machine, cwd: string, kind: Kind, skills: string[]) => Promise<string[]>;
  knowledgeForProject: () => ((project: Project | undefined) => LaunchKnowledgeBase[]) | undefined;
  online: (m: Machine) => boolean;
  app: (id: string) => App;
  reply: Platforms['reply'];
  now: () => number;
  queue: <T>(t: Topic, task: () => T | Promise<T>) => Promise<T>;
  target: (t: Topic) => Machine;
  update: (t: Topic, fields: Partial<Topic>) => void;
  notify: (a: App, t: Topic, text: string) => Promise<void>;
  openedByOwner: (t: Topic) => boolean;
  taskState: (t: Topic) => TaskState;
  finishTask: (t: Topic) => Promise<void>;
  tellProgress: (t: Topic, event: OpenedEvent, occurrence: number) => void;
  dropDigests: (t: Topic, reason: string) => void;
  dropHandbacks: (t: Topic, reason: string) => void;
  closeCotError: (t: Topic, reason: string) => Promise<void>;
  closeCotInterrupted: (t: Topic) => Promise<void>;
  dropReactions: (t: Topic) => Promise<void>;
  dropCards: (a: App, t: Topic) => Promise<void>;
  cleanAttachments: (t: Topic) => Promise<void>;
  dropResidentInbox: (bindingId: string) => void;
  draftsWaiting: (t: Topic) => boolean;
};

// Owns the lifecycle of a topic's agent session: routing, opening and resuming, liveness checks, ending and wrapping up, closing an agent
// that sat idle, 7-day workspace sweeping, binding-removal cleanup, and /stop interruption. It is separate from Topics so session startup,
// teardown, and workspace housekeeping stay independent of message routing and polling.
export class Lifecycle {
  declare private deps: LifecycleDeps;

  constructor(deps: LifecycleDeps) {
    this.deps = deps;
  }

  // Reads the agent list of the topic's machine and ends a ready topic whose agent is no longer linked to it (see lost). Resolves to the
  // linked agent, or to nothing when the topic ended or was no longer ready.
  async alive(a: App, t: Topic) {
    if (t.state !== 'ready') return;
    const agent = await heldAgent(this.deps.runtime, this.deps.target(t), t.agent);
    if (!agent && t.state === 'ready') await this.lost(a, t);
    return agent;
  }

  // Ends ready topic t, whose agent is gone: an adopted topic and one of before the projects say so in their thread, any other one ends
  // quietly, and the next message starts it again (see continuable). An agent that went before its task ended went unexpectedly, which the
  // topic that opened this one, or asked it in the background, hears of (see Handovers.tellProgress); an end that the agent asked for in its
  // last turn is applied first (see end).
  async lost(a: App, t: Topic) {
    const text = t.adopted ? adoptedGone : t.routed ? undefined : endedNotice;
    await this.end(a, t, text, 'Agent 会话已退出');
    if (this.deps.taskState(t) === 'open') this.deps.tellProgress(t, { kind: 'exited' }, t.endedAt!);
  }

  // Ends a ready topic, posting text when given; its open COT shows the run failed, its reactions are removed, its cards show 已失效 and
  // the directory of its attachments is removed. A reaction still being added is removed when its message settles, unprompted.
  async end(a: App, t: Topic, text: string | undefined, reason: string) {
    this.deps.update(t, { state: 'closed', endedAt: this.deps.now() });
    await this.deps.finishTask(t);
    if (text) await this.deps.notify(a, t, text);
    await this.wrapUp(a, t, reason);
  }

  // Ends ready topic t because its root message was withdrawn before Bridge could use it: creating its COT or replying under it is
  // refused by Feishu, and @larksuite/channel would otherwise answer a reply by falling back to a new top-level message in the chat,
  // under nobody's eyes (see isRootWithdrawn and reply in platform.ts). Closes the agent of t too, since nothing it says can reach the
  // owner through this topic any more; the chat gets nothing, since there is no message left to answer under, and the reason shows in
  // t.error and the log for the console. Idempotent: a topic that is not ready any more (already ending, or ended by an earlier call for
  // the same reason) is left alone, since the message that was withdrawn cannot be withdrawn twice. Never rejects.
  async abandonWithdrawnRoot(a: App, t: Topic) {
    if (t.state !== 'ready') return;
    const reason = '发起的消息已撤回';
    try {
      await this.deps.runtime.close(this.deps.target(t), t.agent);
    } catch (e) {
      this.deps.store.log('话题结束', `${t.agentName}：${reason}，未能关闭 Agent，${brief(e)}`, 'error');
    }
    this.deps.update(t, { error: reason });
    await this.end(a, t, undefined, reason);
    this.deps.store.log('话题结束', `${t.agentName}：${reason}，已结束话题`);
  }

  // What a topic leaves behind when its agent is gone, ended or replaced: the digests and what other topics gave back that wait for it are
  // dropped, its open COT shows the run failed with reason, its reactions are removed, its request cards show 已失效 and the directory of
  // its attachments is removed. A session of the resident agent holds none of what waits for the resident, which its inbox keeps for the
  // session after it (see ResidentInbox).
  async wrapUp(a: App, t: Topic, reason: string) {
    this.deps.dropDigests(t, reason);
    this.deps.dropHandbacks(t, reason);
    await this.deps.closeCotError(t, reason);
    await this.deps.dropReactions(t);
    await this.deps.dropCards(a, t);
    await this.deps.cleanAttachments(t);
  }

  // Whether a message that comes into topic t reaches an agent: t has one or starts one for it, which is not so for a topic that waits for
  // the owner to choose an agent to adopt, an adopted one (its agent is the owner's, outside Bridge) or one that ended without Bridge being
  // able to start it again.
  takesMessages(t: Topic) {
    if (t.adopted || t.state === 'choosing') return false;
    return t.state !== 'closed' || this.continuable(t);
  }

  // Whether topic t, which ended, starts again with the next message (see restarts).
  continuable(t: Topic) {
    return t.state === 'closed' && this.restarts(t);
  }

  // Whether Bridge starts the agent of topic t again when a message comes after the agent went: Bridge started it, with a workspace of its
  // project. A session of the resident agent never starts again: the next message for the resident begins another session.
  restarts(t: Topic) {
    return Boolean(t.routed) && !t.adopted && !t.resident;
  }

  // Whether the agent of topic t comes back with its context when Bridge starts it again: Bridge does (see restarts), and the start
  // resumes the agent session that t recorded (see resumable).
  comesBack(t: Topic) {
    return this.restarts(t) && Boolean(this.resumable(t));
  }

  // Records since when the agent of ready topic t has been idle, from agent, as a list shows it (none when the list lacks it): the time
  // that a list first showed it idle, waiting for nothing (see idleAgent), at its stateSeq, with every reply of its turns relayed and every
  // turn that ended without a reply told. Every change of the agent changes its stateSeq and so starts the time again, which covers a turn
  // that someone typed into its terminal too; the prompts of Bridge start it again where they are given (see notIdle). A turn counts until
  // its reply is relayed, which hands the reply to the topic that asked t, if any, or, for a turn that the topic that opened or asked t
  // waits on and that ended without a reply, until that topic is told so (see AwaitedTurns), so that topic never sees t idle before it has
  // what came of the turn (see awaitsTopic). On disk, so that a restart of Bridge does not start the time again.
  watchIdle(t: Topic, agent: AgentState | undefined) {
    if (!agent || !idleAgent(agent)) return this.notIdle(t);
    if (hasNewReplies(t, agent.replySeq) || silentTurns(t, agent).length) return this.notIdle(t);
    if (t.idleSince?.stateSeq !== agent.stateSeq)
      this.deps.update(t, { idleSince: { stateSeq: agent.stateSeq, at: this.deps.now() } });
  }

  // The agent of topic t is not idle: a list showed it otherwise, or Bridge gave it something to do (see Topics.turnStarted).
  // A prompt says so by itself, since a list right after it may still show the agent as it was before, and a topic in the background has
  // no COT or reaction that would show the turn.
  notIdle(t: Topic) {
    if (!t.idleSince) return;
    delete t.idleSince;
    this.deps.store.save();
  }

  // Whether the agent of ready topic t, as agent shows it, is due to exit (see exitIdle): t comes back with its context (see comesBack),
  // the agent has been idle for idleExitMs (see watchIdle), and nothing waits on it (see waitsOnAgent).
  idleExitDue(t: Topic, agent: AgentState) {
    if (t.state !== 'ready' || !this.comesBack(t)) return false;
    const since = t.idleSince;
    if (!since || since.stateSeq !== agent.stateSeq || this.deps.now() - since.at < idleExitMs) return false;
    return !this.waitsOnAgent(t, agent);
  }

  // Whether something waits on the agent of ready topic t, as agent shows it, which closing the agent would drop or leave without the
  // agent it is for: a turn under way or a confirmation (see free), a request card, digests or what other topics gave back (see
  // waitingHandovers), an end that the agent asked for, a reply that is not relayed yet, a schedule that it submitted and whose card can
  // still be clicked, a topic that it asked or opened and that works on something that it will tell t of (see awaitsTopic), or a draft
  // that the owner still decides on, whose outcome goes back to the agent (see draftsWaiting). The drafts are read from the task core,
  // so they come last.
  waitsOnAgent(t: Topic, agent: AgentState) {
    if (!free(t, agent) || t.cards?.length || waitingHandovers(t) || t.endRequest) return true;
    if (hasNewReplies(t, agent.replySeq)) return true;
    if (t.proposal && this.deps.now() < t.proposal.expiresAt) return true;
    return this.awaitsTopic(t) || this.deps.draftsWaiting(t);
  }

  // Whether a topic that topic t asked (see Topic.askedBy), opened (see Topic.openedBy) or sent a message that it did not ask for (see
  // Topic.pendingHandbacks and AgentTasks.continueAsked) works on something that it will tell t of: it starts, or it is ready and the
  // latest list of its machine did not find its agent idle (see watchIdle), which it does not until its reply went to t, or for a topic that
  // t asked or opened, the notice that its turn ended without one. Once that agent is idle, what the topic says next comes from a turn that
  // someone else starts, which t need not stay for.
  awaitsTopic(t: Topic) {
    return this.deps.store.data.topics.some(
      (x) =>
        (x.askedBy === t.id || x.openedBy === t.id || x.pendingHandbacks?.includes(t.id)) &&
        (x.state === 'starting' || (x.state === 'ready' && !x.idleSince)),
    );
  }

  // In the queue of ready topic t, whose agent a list found due to exit (see idleExitDue): a fresh list confirms it, then the agent is
  // closed through the runtime and the topic ends quietly, so that the next message starts it again in its session (see continuable).
  // Nothing waits on the agent, so nothing is dropped (see wrapUp). Neither its thread nor the topic that opened or asked it hears of it,
  // since the agent did not go unexpectedly (see lost), and its task stays open. Its attachments stay for the session that comes back,
  // until the sweep removes them with its workspace. The topic is marked (see Topic.idleExited), so that what is handed to it later still
  // reaches it as if the agent had stayed (see wake). An agent that the fresh list no longer has went by itself, which lost tells as
  // before. A message that comes meanwhile waits in the queue and then starts the agent again.
  async exitIdle(a: App, t: Topic) {
    const agent = await this.alive(a, t);
    if (!agent || !this.idleExitDue(t, agent)) return;
    if (!(await this.closeIdle(t, agent))) return;
    this.deps.update(t, { state: 'closed', endedAt: this.deps.now(), idleExited: true });
    this.deps.store.log('Agent 会话', `${t.agentName}：空闲 ${idleHours} 小时，Agent 已退出，下一条消息会恢复会话`);
  }

  // Closes agent, the idle agent of topic t, and resolves to whether it went. A close that failed went all the same when a fresh list
  // confirms that the agent is gone (see confirmedGone), as after a close that timed out; otherwise the failure is logged and the idle
  // time starts again, so that a runtime that refuses is asked once per idleExitMs and not with every list.
  async closeIdle(t: Topic, agent: AgentState) {
    const m = this.deps.target(t);
    try {
      await this.deps.runtime.close(m, t.agent);
      return true;
    } catch (e) {
      if (await confirmedGone(this.deps.runtime, m, t.agent)) return true;
      this.deps.store.log('Agent 会话', `${t.agentName}：空闲 ${idleHours} 小时，未能关闭 Agent，${brief(e)}`, 'error');
      this.deps.update(t, { idleSince: { stateSeq: agent.stateSeq, at: this.deps.now() } });
      return false;
    }
  }

  // Starts again the agent of topic t, which Bridge closed for sitting idle (see exitIdle), once something was handed to it and waits for it
  // (see waitingHandovers and takesHandovers): in its queue, through open, the way a message brings it back in its session, and then it
  // gets what waits once free (see Handovers.give), as it would have if it had stayed. agents is the latest list of the machine of t,
  // which every list calls this with (see Topics.sync), so a topic whose machine is offline waits until it is back. While a live agent
  // there holds the session, as one that the owner resumed in a terminal, the start would only refuse, so it is not tried. A start that
  // fails leaves the topic failed, as one that a message started, with what waits kept for its next start; nobody wrote in the thread, so
  // the thread hears nothing of it, and the log says why (see open). Never rejects.
  async wake(t: Topic, agents: AgentState[]) {
    if (t.state !== 'closed' || !t.idleExited || !waitingHandovers(t)) return;
    const s = this.resumable(t);
    if (s && holdsSession(agents, s)) return;
    const b = this.deps.store.data.bindings.find((x) => x.id === t.bindingId);
    if (!b) return;
    try {
      await this.deps.queue(t, async () => {
        // Checked again in the queue: a message may have started the topic meanwhile.
        if (t.state !== 'closed' || !t.idleExited) return;
        this.deps.store.log('Agent 会话', `${t.agentName}：有内容要交给空闲退出的 Agent，正在重新启动它`);
        await this.open(this.deps.app(t.appId), b, t, async () => {});
      });
    } catch (e) {
      this.deps.store.log('Agent 会话', `${t.agentName}：未能重新启动空闲退出的 Agent，${brief(e)}`, 'error');
    }
  }

  // Removes the workspace of the topics that ended or failed more than 7 days ago (see sweepable), once each, in their queues, with the
  // attachments that a topic whose agent exited idle kept (see exitIdle); the next message of such a topic prepares it again. A workspace
  // with changes that are not committed stays whole (see removeWorkspace in link.ts): the log says so, and every later sweep looks at it
  // again, so that it goes once the changes are committed or gone. A removal that fails, such as one on a machine whose client is offline,
  // is logged and tried again by the next sweep; a topic whose project is gone has nothing to remove it by and counts as swept. Never
  // rejects; resolves when all are done.
  sweep() {
    return Promise.all(
      this.deps.store.data.topics
        .filter((t) => sweepable(t, this.deps.now()))
        .map((t) =>
          this.deps.queue(t, async () => {
            // Checked again in the queue: a message may have started the topic again meanwhile.
            if (!sweepable(t, this.deps.now())) return;
            try {
              await this.removeWorkspaceOf(t);
              this.deps.update(t, { swept: true });
              this.deps.store.log('话题清理', `${t.agentName}：已删除工作目录`);
            } catch (e) {
              if (e.code === 'uncommitted_changes')
                return this.deps.store.log('话题清理', `${t.agentName}：保留了工作目录，${brief(e)}，下次清理时再看`);
              if (e.code === 'project_gone') this.deps.update(t, { swept: true });
              this.deps.store.log('话题清理', `${t.agentName}：未能删除工作目录，${brief(e)}`, 'error');
            }
            if (t.swept) await this.deps.cleanAttachments(t);
          }),
        ),
    );
  }

  // Starts the agent of topic t: decides its project, branch and agent configuration (see route), prepares the workspace on the machine of
  // that configuration, places Bridge's skills in it, prepares the launch, and starts the agent through the runtime, which then gets claimed.
  // The agent resumes the session that the topic recorded when it can: the start resumes only one that ran in the directory it prepared
  // (see resumable and startAgentSession), and the client only one that it can resume there. A topic that recorded one and starts a new
  // session forgets it and says so once it is ready, and the new agent's session is recorded as it reports it (see Topics.sync). Returns
  // false when that failed; the topic is then failed and notified. Returns false too, with the topic as it was, when a live agent outside
  // it holds the session it would resume (see heldElsewhere).
  async open(a: App, b: Binding, t: Topic, fail: Failure = (text) => this.deps.notify(a, t, text)) {
    let m: Machine,
      config: AgentConfig,
      routed: Routed | undefined,
      resumed = false;
    try {
      if (await this.heldElsewhere(a, t, fail)) return false;
      // The agent of an earlier start is gone: its reference may name another agent by now, and its idle time and the turns it was on are
      // not those of the next.
      this.deps.update(t, { state: 'starting', error: '', agent: '' });
      delete t.endedAt;
      delete t.swept;
      delete t.idleSince;
      delete t.idleExited;
      delete t.awaitedTurns;
      routed = await this.route(b, t);
      config = this.agentConfig(t);
      m = this.deps.target(t);
      const started = await startAgentSession(
        this.deps.store,
        {
          runtime: this.deps.runtime,
          prepareWorkspace: this.deps.prepareWorkspace,
          prepareLaunch: this.deps.prepareLaunch,
          placeSkills: this.deps.placeSkills,
          knowledgeForProject: this.deps.knowledgeForProject(),
        },
        {
          machine: m,
          binding: b,
          config,
          project: this.projectOf(t),
          workspaceId: t.id,
          branch: t.branch,
          existingCwd: t.routed ? undefined : t.cwd,
          agentName: t.agentName,
          title: t.title,
          resume: this.resumable(t),
          onWorkspace: (dir) => this.deps.update(t, { cwd: dir }),
          onAgent: (agent) => this.deps.update(t, { agent }),
        },
      );
      resumed = started.resumed;
    } catch (e) {
      this.deps.update(t, { state: 'failed', error: brief(e), endedAt: this.deps.now() });
      this.deps.store.log('Agent 会话', `${b.name}：启动失败，${t.error}`, 'error');
      // Details can hold local paths and raw runtime errors; they stay in the topic and the log, unless the client of the machine is
      // offline, which the person can wait out, or no configuration can run the topic, which says why. The topic that opened this one hears
      // the same.
      const text =
        e.code === 'client_offline'
          ? offline(e, '话题没有启动，请稍后重发消息')
          : fixedConfigCodes.includes(e.code)
            ? `Agent 启动失败：${e.message}`
            : (unstartedNotices[e.code] ?? '启动失败，请在 Bridge 管理台查看原因');
      await fail(text, e);
      this.deps.tellProgress(t, { kind: 'unstarted', reason: text }, t.endedAt!);
      return false;
    }
    this.deps.update(t, { state: 'ready' });
    // The configuration and how routing chose it, which only the start that routed the topic knows.
    const configNote = chosenConfigText(config, routed?.choice);
    const resumeNote = resumed ? '，恢复了之前的 Agent 会话' : '';
    this.deps.store.log('Agent 会话', `${b.name}：已在 ${m.name} 启动 ${t.agentName}，${configNote}${resumeNote}`);
    if (t.session && !resumed) {
      const wasResumable = oneOf(resumableKinds, t.session.agent);
      this.deps.update(t, { session: undefined });
      if (wasResumable) await this.deps.notify(a, t, notResumed);
    }
    return true;
  }

  // The session that the start of topic t resumes: the one it recorded, while its kind is resumable and matches the current agent
  // configuration, and while its directory is known or the client checks it (see clientChecksDir). The start still resumes it only in the
  // directory where it ran (see startAgentSession).
  resumable(t: Topic) {
    const s = t.session;
    if (!s || !oneOf(resumableKinds, s.agent)) return undefined;
    if (this.deps.store.data.agentConfigs.find((c) => c.id === t.agentConfigId)?.kind !== s.agent) return undefined;
    if (s.dir === undefined && !oneOf(clientChecksDir, s.agent)) return undefined;
    return s;
  }

  // Whether a live agent on the machine of topic t holds the session that the start of t would resume, such as one that the owner resumed
  // by hand in a terminal: the topic then says so, and Bridge starts no second agent on the session. Only a topic that started before has a
  // session, and with it a machine. It runs before the workspace is prepared, so before the directory of this start is known: a session
  // that a live agent holds keeps the topic from starting even when it ran in another directory, and one that no agent holds and that ran
  // in another directory leads to a new session once the directory is known. A session that the start would not resume is not looked
  // for. Rejects when the runtime fails.
  async heldElsewhere(_a: App, t: Topic, fail: Failure) {
    const s = this.resumable(t);
    if (!s) return false;
    const m = this.deps.target(t);
    const agents = await this.deps.runtime.list(m);
    if (!holdsSession(agents, s)) return false;
    this.deps.store.log('Agent 会话', `${t.agentName}：Agent 会话 ${s.id} 正在 ${m.name} 的其他终端里运行，没有启动`);
    await fail(sessionElsewhere);
    return true;
  }

  // The agent configuration that topic t starts with.
  agentConfig(t: Topic) {
    const config = this.deps.store.data.agentConfigs.find((c) => c.id === t.agentConfigId);
    if (!config) throw Error('Agent 配置不存在');
    return config;
  }

  // The project of topic t, or nothing for a topic that found none.
  projectOf(t: Topic) {
    return this.deps.store.data.projects.find((p) => p.id === t.projectId);
  }

  // Decides, once, the project of topic t, the branch of its worktrees and the agent configuration that runs it, among those that can run
  // it now (see startableConfigs: a topic that a member opened only gets one that the owner opened to members, and the one that the binding
  // fixes is the only one there is); the topic is routed then, and keeps them: a start that failed later, and the start of a topic that
  // ended, do not decide again. A topic that has a configuration before it is routed got it from the agent that opened it, which is then
  // the only candidate (see chosenConfig); a project that it got so is never asked about either. A topic of before the projects has a
  // directory and is never routed. Resolves to what it decided, or to nothing for a topic that was decided before. Fails when the project of
  // the topic is gone or no configuration can run it.
  async route(b: Binding, t: Topic) {
    // Also for a topic that is routed: one that ended in a project deleted since must not start in the empty directory of a topic without one.
    if (t.projectId && !this.projectOf(t)) throw Error('项目不存在');
    if (t.routed || t.cwd) return;
    if (t.resident) return this.routeResident(t);
    const members = !this.deps.openedByOwner(t);
    const candidates = t.agentConfigId
      ? [
          chosenConfig(this.deps.store.data, this.deps.online, {
            id: t.agentConfigId,
            members,
            fixedConfigId: b.agentConfigId,
          }),
        ]
      : startableConfigs(this.deps.store.data, this.deps.online, { members, fixedConfigId: b.agentConfigId });
    return routeTask({
      store: this.deps.store,
      askModel: this.deps.askModel,
      binding: b,
      task: t.task!.content,
      projectId: t.projectId,
      branch: t.branch,
      candidates,
      chosenConfigId: t.agentConfigId,
      currentTopic: t,
      randomPrefix: 'topic',
      onRouted: ({ project, branch, config }) => {
        if (!branch) delete t.branch;
        this.deps.update(t, {
          routed: true,
          agentConfigId: config.id,
          machineId: config.machineId,
          ...(project && { projectId: project.id }),
          ...(branch && { branch }),
        });
      },
    });
  }

  // A resident session runs in the project and as the configuration that its binding set when it began (see ResidentSessions.beginResident), under the rules
  // of a configuration that a binding fixes: nothing is asked of the model. A project whose worktrees need a branch gets a random one.
  routeResident(t: Topic): Routed {
    const config = residentConfig(this.deps.store.data, this.deps.online, t.agentConfigId!);
    const project = this.projectOf(t);
    const { topics, schedules } = this.deps.store.data;
    const branch = hasBranch(project) ? freeBranch(randomBranch('resident'), t, topics, schedules) : undefined;
    this.deps.update(t, { routed: true, machineId: config.machineId, ...(branch && { branch }) });
    return { project, branch, config, choice: 'fixed' };
  }

  // Removes the workspace that topic t was prepared, on its machine, with the branch it keeps where it has commits (see removeWorkspace in
  // link.ts). Nothing was prepared for a topic that is not routed. Rejects when the client fails or the project is gone, which the caller
  // logs.
  async removeWorkspaceOf(t: Topic) {
    if (!t.routed) return;
    const m = this.deps.target(t),
      project = this.projectOf(t);
    if (t.projectId && !project) throw Object.assign(Error('项目已删除'), { code: 'project_gone' });
    await this.deps.removeWorkspace(
      m,
      { project: workspaceOf(project, m.id), topicId: t.id, ...(t.branch && { branch: t.branch }) },
      { timeoutMs: workspaceTimeoutMs },
    );
  }

  // /stop in ready topic t: interrupts the turn of its agent (see Runtime.interrupt), and the open COT shows the run interrupted; without
  // one a notice says that the turn stops. Only an agent that works or waits for a confirmation is interrupted: at an idle prompt the Esc
  // of an interrupt can open a menu of the agent (Claude's rewind). Never rejects.
  async stop(a: App, t: Topic) {
    try {
      const agent = await this.alive(a, t);
      if (!agent) return;
      if (!['working', 'blocked'].includes(agent.status))
        return await this.deps.notify(a, t, 'Agent 当前空闲，无需停止');
      await this.deps.runtime.interrupt(this.deps.target(t), t.agent);
    } catch (e) {
      this.deps.store.log('话题停止', `${t.agentName}：未能停止，${brief(e)}`, 'error');
      return await this.deps.notify(a, t, '未能停止 Agent，请稍后重试');
    }
    this.deps.store.log('话题停止', `${t.agentName}：已发送停止`);
    if (t.cot) await this.deps.closeCotInterrupted(t);
    else await this.deps.notify(a, t, '已停止 Agent 当前的工作');
  }

  // /stop as a root message of binding b, which the stop button of a COT sends in a direct chat: it stops the one ready topic of the chat
  // whose COT is open; with none or several the bot asks in the message's thread for /stop in the topic. It never opens a topic. Never
  // rejects.
  async stopChat(a: App, b: Binding, msg: Inbound) {
    const open = this.workCots(b);
    if (open.length === 1) return this.deps.queue(open[0], () => this.stop(a, open[0]));
    try {
      await this.deps.reply(a, b.chatId, msg.messageId, { card: notice(`请在要停止的话题里发送 ${slash.stop}`) });
    } catch (e) {
      this.deps.store.log('话题停止', `${b.name}：${brief(e)}`, 'error');
    }
  }

  // The ready work topics of binding b whose COT is open.
  workCots(b: Binding) {
    return this.deps.store.data.topics.filter(
      (t) => t.bindingId === b.id && t.state === 'ready' && t.cot && !t.resident,
    );
  }

  // Drops the topics of a removed binding. Their agents keep running; those of ready topics are released and stop waiting for Feishu's
  // answers, and their open COT shows the run failed. The directories of their attachments are removed, also those that an ended topic
  // failed to remove, and so are the workspaces of the topics that ended or failed, which no record would remove after this (see
  // removeWorkspaceOf); the workspace of a ready topic stays, as its agent still works in it. Never rejects; resolves once the runtimes
  // and Feishu were told.
  unbind(bindingId: string) {
    const dropped = this.deps.store.data.topics.filter((t) => t.bindingId === bindingId);
    this.deps.store.data.topics = this.deps.store.data.topics.filter((t) => t.bindingId !== bindingId);
    // What waited for the resident agent of the chat has nobody to go to any more.
    this.deps.dropResidentInbox(bindingId);
    this.deps.store.save();
    return Promise.all(
      dropped.map(async (t) => {
        if (unused(t))
          await this.deps.queue(t, async () => {
            try {
              await this.removeWorkspaceOf(t);
              this.deps.store.log('话题清理', `${t.agentName}：已删除工作目录`);
            } catch (e) {
              this.deps.store.log('话题清理', `${t.agentName}：未能删除工作目录，${brief(e)}`, 'error');
            }
          });
        if (t.state === 'ready') {
          try {
            await this.deps.runtime.release(this.deps.target(t), t.agent);
          } catch (e) {
            this.deps.store.log('Agent 会话', `${t.agentName}：未能释放 Agent，${brief(e)}`, 'error');
          }
          await this.deps.closeCotError(t, '会话绑定已移除');
        }
        await this.deps.cleanAttachments(t);
      }),
    );
  }
}
