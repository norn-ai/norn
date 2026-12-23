import type { View } from '../store/core.ts';
import type { Schedule, Proposal } from './contracts.ts';
import type { Machine } from '../capabilities/contracts.ts';
import type { Project, AgentConfig } from '../capabilities/contracts.ts';
import type { Binding, App } from '../feishu/contracts.ts';
import type { TopicRoute } from '../topics/task-routing.ts';
export function schedulesState() {
  return {
    schedules: [] as Schedule[],
    scheduleProposals: [] as { topicId: string; proposal: Proposal }[],
    scheduleNotices: [] as { topicId: string; messageIds: string[] }[],
  };
}
// The secrets of the event schedules, a collection of the schedules apart from their records: the records are what the console and norn
// schedule list show with a few fields left out, and a secret on them would one day be shown with them. A secret is kept as its SHA-256,
// since it is given once (see ScheduleEvents.issue) and never shown again; issued counts the secrets that the schedule was given, which
// numbers the input that hands one to the agent that submitted the schedule. Only while that input is not handed over yet the secret is
// kept in plain as well, in unhanded, so that a control plane that went down meanwhile hands the same one again (see
// ScheduleEvents.handSecret).
export type ScheduleSecret = { scheduleId: string; hash: string; issued: number; unhanded?: string };
export function scheduleSecretsState() {
  return { scheduleSecrets: [] as ScheduleSecret[] };
}
export type SecretStore = View<ReturnType<typeof scheduleSecretsState>>;
export type Store = View<
  ReturnType<typeof schedulesState>,
  {
    machines: readonly Readonly<Machine>[];
    projects: readonly Readonly<Project>[];
    agentConfigs: readonly Readonly<AgentConfig>[];
    defaultAgentConfigId?: string;
  }
> & {
  binding(id: string): Readonly<Binding> | undefined;
  ownerChats(app: App): string[];
  routes(): readonly TopicRoute[];
  isResident(topicId: string): boolean;
  routing: ScheduleRouting;
};

export class ScheduleRouting {
  private store: View<ReturnType<typeof schedulesState>>;
  private routes: Store['routes'];
  constructor(store: View<ReturnType<typeof schedulesState>>, routes: Store['routes']) {
    this.store = store;
    this.routes = routes;
  }
  proposal(topicId: string) {
    return this.store.data.scheduleProposals.find((row) => row.topicId === topicId)?.proposal;
  }
  reserve(topicId: string, proposal: Proposal) {
    if (this.proposal(topicId)) throw Error('已有待确认的定时任务');
    this.store.data.scheduleProposals.push({ topicId, proposal });
    this.store.save();
  }
  posted(topicId: string, proposal: Proposal, messageId: string) {
    // A click or expiry may settle this proposal while its post is still in flight.
    if (this.proposal(topicId) !== proposal) return;
    proposal.messageId = messageId;
    this.store.save();
  }
  clear(topicId: string, proposal: Proposal) {
    if (this.proposal(topicId) !== proposal) return;
    this.store.data.scheduleProposals = this.store.data.scheduleProposals.filter((row) => row.topicId !== topicId);
    this.store.save();
  }
  keepNotice(topicId: string, messageId: string) {
    if (!this.routes().some((t) => t.id === topicId)) return;
    const notices = this.store.data.scheduleNotices;
    let row = notices.find((n) => n.topicId === topicId);
    if (!row) {
      row = { topicId, messageIds: [] };
      notices.push(row);
    }
    row.messageIds = [...row.messageIds, messageId].slice(-50);
    this.store.save();
  }
  noticeTopic(appId: string, ids: string[]) {
    const matches = new Set(
      this.store.data.scheduleNotices.filter((n) => n.messageIds.some((id) => ids.includes(id))).map((n) => n.topicId),
    );
    return this.routes().find((t) => t.appId === appId && !t.going && matches.has(t.id))?.id;
  }
  forgetTopic(id: string) {
    const data = this.store.data;
    data.scheduleNotices = data.scheduleNotices.filter((row) => row.topicId !== id);
    data.scheduleProposals = data.scheduleProposals.filter((row) => row.topicId !== id);
  }
}
