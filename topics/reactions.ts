import { turnEnded } from '../sessions/agent-state.ts';
import { brief } from './notices.ts';
import type { Store } from '../store/core.ts';
import type { App, Reaction, Topic } from '../store/state.ts';
import type { AgentState } from '../machines/runtime.ts';
import type { Platforms } from '../feishu/platform.ts';

// Marks a message from the moment a topic accepts it until the agent's turn for it ends, unless a COT takes its place.
export const reactionEmoji = 'OneSecond';

// Reactions of prompted messages whose turn has ended.
export const endedReactions = (t: Topic, agent: AgentState) =>
  (t.reactions || []).filter((r) => turnEnded(r.stateSeq, agent));

export type ReactionsDeps = {
  store: Store;
  app: (id: string) => App;
  react: Platforms['react'];
  unreact: Platforms['unreact'];
  update: (t: Topic, fields: Partial<Topic>) => void;
};

// Tracks the OneSecond reactions that mark accepted messages of a topic until their turn ends or a COT takes their place. It is kept
// separate from Topics because adding and removing reactions only depends on the Feishu reaction API and topic persistence.
export class Reactions {
  declare private deps: ReactionsDeps;

  constructor(deps: ReactionsDeps) {
    this.deps = deps;
  }

  // Resolves to the record kept in t.reactions, or to null when Feishu refused the reaction; delivery goes on either way.
  async add(a: App, t: Topic, messageId: string): Promise<Reaction | null> {
    try {
      const r: Reaction = {
        messageId,
        reactionId: await this.deps.react(a, messageId, reactionEmoji),
        stateSeq: null,
      };
      this.deps.update(t, { reactions: [...(t.reactions || []), r] });
      return r;
    } catch (e) {
      this.deps.store.log('消息表情', `${t.agentName}：未能贴上表情，${brief(e)}`, 'error');
      return null;
    }
  }

  // At most once: the record is dropped before Feishu is called, and a failed removal is only logged.
  async drop(t: Topic, r?: Reaction | null | '') {
    if (!r || !t.reactions?.includes(r)) return;
    this.deps.update(t, { reactions: t.reactions.filter((x) => x !== r) });
    try {
      await this.deps.unreact(this.deps.app(t.appId), r.messageId, r.reactionId);
    } catch (e) {
      this.deps.store.log('消息表情', `${t.agentName}：未能取消表情，${brief(e)}`, 'error');
    }
  }

  // Removes reactions of prompted messages whose turn has ended.
  async dropEnded(t: Topic, agent: AgentState) {
    for (const r of endedReactions(t, agent)) await this.drop(t, r);
  }

  // Removes all reactions remaining on topic t when the topic ends or is wrapped up.
  async dropAll(t: Topic) {
    for (const r of t.reactions || []) await this.drop(t, r);
  }
}
