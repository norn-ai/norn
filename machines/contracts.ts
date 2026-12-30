// A machine of Bridge (see normalizeMachine in operations.ts). tokenHash is the SHA-256 of its client's token (see Clients.issue).
export type Machine = { id: string; name: string; enabled: boolean; tokenHash?: string; updateRuntime?: string };
export const agentKinds = ['claude', 'codex', 'agy'] as const;
export type Kind = (typeof agentKinds)[number];
// dontAsk refuses what is not allowed in advance without asking, which an agent that nobody watches needs; only Claude has it.
export const permissionModes = ['default', 'auto', 'bypassPermissions', 'dontAsk'] as const;
export type PermissionMode = (typeof permissionModes)[number];
// A command that a Claude configuration may run (see allowedCommands of AgentConfig): a program name followed by fixed words, such as helper or
// mkdir -p images, single-spaced and without a character that a shell or the permission rule of Claude would read as more than a word. The
// control plane checks it when a configuration is saved and the client again when it starts the agent, so both share this one definition.
export const allowedCommandPattern = /^[A-Za-z0-9_][\w.+-]*(?: [\w.+=:@/,-]+){0,7}$/;
export const allowedCommandLimit = 60;
export const allowedCommandLength = 200;
export const isAllowedCommand = (c: unknown): c is string =>
  typeof c === 'string' && c.length <= allowedCommandLength && allowedCommandPattern.test(c);
// How the topics of a project share its directory: each in a directory of its own, or all in one.
export type WorkMode = 'isolated' | 'shared';
// A chat as the owner channel reads it (see machines/owner-channel.ts), with the channel's id, which is not the open platform's id of the
// bot: chatName is the group's name, or the other person's for a direct chat (p2p). openChatId is the id of the same chat on the open platform
// (oc_…), when the channel can tell it. topicGroup is true for a group in which every message opens a topic, where a reply to one always goes.
export type OwnerChat = {
  chatId: string;
  chatName: string;
  chatType: 'p2p' | 'group';
  openChatId?: string;
  topicGroup?: boolean;
};
// A person mentioned in a message sent as the owner: the owner channel's id of the user, and the name, which the text holds as @<name>.
export type Mention = { id: string; name: string };
