// The resident agent of a direct chat: the project it runs in and the agent configuration it runs as, both of which exist.
export type ResidentSetting = { projectId: string; agentConfigId: string };
// The topic of the resident agent of a direct chat (see ResidentSessions): one per chat, whose session is renewed every day. posted holds
// the ids of the latest messages that it posted in the chat, by which a reply to one of them reaches the resident; replyTo is the owner
// message that the turn under way answers, which its replies quote (none for a turn without one, whose replies go out as plain messages);
// handoffInput is the id of the handoff that the agent writes while a renew that the session took waits, handoffRequestedAt when the agent
// was asked for it, handingOff marks the turn in which it writes it, whose replies the chat does not see, and handoffLate the renew without
// it once the handoff took too long; renewAt is when the session is renewed next. startFailedAt is when its latest start failed, after which
// no other start is tried for restartAfterMs, and ownerTold marks that the chat was told that the resident cannot take what waits, once for
// a run of failures.
export type Resident = {
  posted: string[];
  replyTo?: string;
  handoffInput?: string;
  handoffRequestedAt?: number;
  handingOff?: true;
  handoffLate?: true;
  renewAt?: number;
  startFailedAt?: number;
  ownerTold?: true;
};
