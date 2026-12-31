import type { App, Binding } from '../feishu/contracts.ts';

// Where Bridge reaches the owners of an app in person, each app on its own: no app stands in for another, since every bot has its own
// owners (its allowlist, see isOwner in access.ts) and its own direct chats with them.

// The enabled bindings of direct chats (p2p) of the app with Bridge's id appId, or of all apps without one.
export function directBindings(bindings: readonly Binding[], appId?: string): Binding[] {
  return bindings.filter((b) => b.chatType === 'p2p' && b.enabled && (appId === undefined || b.appId === appId));
}

// The direct chats of the owners of app a, where Bridge tells them what is for them alone, as the ids that the bot posts to (see
// Platforms.send): the chat of each enabled binding of a direct chat of the app, when it has any; else the open_id of each person on its
// allowlist, which reaches that person's direct chat with the bot whether or not Bridge has a binding for it. Never a group.
export function ownerChats(bindings: readonly Binding[], a: App): string[] {
  const bound = directBindings(bindings, a.id);
  return bound.length ? bound.map((b) => b.chatId) : [...a.allowedUsers];
}
