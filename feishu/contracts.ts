import type { ResidentSetting } from '../topics/resident-types.ts';
// The open platform that an app uses: Feishu, Lark, or the https address of a custom one.
export type AppDomain = 'feishu' | 'lark' | `https://${string}`;
// What a group of this app gets the first time someone allowed to write to the bot (see access below) @-mentions it before any binding of
// the chat exists: a binding to projectId, with agentConfigId fixed when given (otherwise routed per topic, like any binding) and access
// deciding who may trigger it and then write to the bot there, under the same rule as Binding.access ('members', or the owner alone when
// left out). Without this field, the chat gets the binding card instead (see normalizeUnboundGroups and Platforms.receive in platform.ts).
export type UnboundGroupDefault = { projectId: string; agentConfigId?: string; access?: 'members' };
// A Feishu app (see normalizeApp in platform.ts). Feishu names the app and its bot (see Platforms.syncBot), whose avatar is stored beside
// the state file; createdVia marks an app that the registration flow added (see Registrations).
export type App = {
  id: string;
  name: string;
  appId: string;
  appSecret: string;
  domain: AppDomain;
  allowedUsers: string[];
  enabled: boolean;
  verifiedAt: number | null;
  botOpenId?: string;
  avatar?: { type: string; updatedAt: number };
  createdVia?: 'registration';
  unboundGroups?: UnboundGroupDefault;
};
// The agent kinds that a binding starts in its topics, and the permission modes of a Claude binding (see platform.ts).
export type Person = { id: string; name?: string; owner: boolean; bot?: true };
// Another bot that Bridge saw post in a bound group (see Platforms.receive).
export type SeenBot = { id: string; name?: string; lastSeenAt: number };
// A binding of one chat of an app (see normalizeBinding in platform.ts): what the topics of the chat default to. name is the chat's name in
// Feishu, which Bridge keeps current. A group has a default project and every topic of its chat works on it; a direct chat has none and
// each of its topics gets the project that fits its task. A binding has no agent configuration of its own: each topic and each run of a
// schedule gets one when it starts (see Lifecycle.route), unless a group's binding fixes one with agentConfigId, which every start of the
// chat then uses and nothing else is tried; a direct chat never fixes one. access says who may write to the bot in a group: only the
// owners of the app, or every member of the group (see openToMembers in access.ts); a binding without it is for the owners only, and a
// direct chat always is. A members binding only fixes a configuration that is open to members. seenBots records other bots observed in a
// bound group for message-triggered automation tasks. A direct chat may have a resident agent (resident): the project and the
// configuration of the one agent that takes the owner's messages there, a session a day (see ResidentSessions.handle); a binding without it
// opens a topic for each top-level message, as every binding of before it does.
export type Binding = {
  id: string;
  name: string;
  appId: string;
  chatId: string;
  chatType: 'p2p' | 'group';
  requireMention: boolean;
  enabled: boolean;
  access?: 'members';
  defaultProjectId?: string;
  agentConfigId?: string;
  seenBots?: SeenBot[];
  resident?: ResidentSetting;
};
