import { agentNameOf } from './agent-name.ts';
import { brief } from './notices.ts';
import type { Store } from './storage.ts';
import type { App } from '../feishu/contracts.ts';
import type { Reaction, Topic } from './contracts.ts';
import type { Platforms } from '../feishu/platform.ts';

// Marks a message from the moment a topic accepts it until the agent's turn for it ends or it fails, unless a COT takes its place.
export const reactionEmoji = 'OneSecond';

export type ReactionsDeps = {
  store: Store;
  app: (id: string) => App;
  react: Platforms['react'];
  unreact: Platforms['unreact'];
  update: (t: Topic, fields: Partial<Topic>) => void;
};

// The OneSecond reactions that mark the messages of a topic whose inputs wait for their outcome (see TopicEvents). It is kept separate from
// Topics because adding and removing reactions only depends on the Feishu reaction API and topic persistence.
export class Reactions {
  #deps: ReactionsDeps;

  constructor(deps: ReactionsDeps) {
    this.#deps = deps;
  }

  // Marks message messageId of topic t, and resolves to the record kept in t.reactions, or to null when Feishu refused the reaction; the
  // delivery goes on either way.
  async add(a: App, t: Topic, messageId: string): Promise<Reaction | null> {
    try {
      const r: Reaction = { messageId, reactionId: await this.#deps.react(a, messageId, reactionEmoji) };
      this.#deps.update(t, { reactions: [...(t.reactions || []), r] });
      return r;
    } catch (e) {
      this.#deps.store.log('消息表情', `${agentNameOf(t)}：未能贴上表情，${brief(e)}`, 'error');
      return null;
    }
  }

  // Removes reaction r of topic t. At most once: the record is dropped before Feishu is called, and a failed removal is only logged.
  async drop(t: Topic, r?: Reaction | null) {
    if (!r || !t.reactions?.includes(r)) return;
    this.#deps.update(t, { reactions: t.reactions.filter((x) => x !== r) });
    try {
      await this.#deps.unreact(this.#deps.app(t.appId), r.messageId, r.reactionId);
    } catch (e) {
      this.#deps.store.log('消息表情', `${agentNameOf(t)}：未能取消表情，${brief(e)}`, 'error');
    }
  }

  // Removes the reaction of message messageId of topic t, if it has one.
  async dropOf(t: Topic, messageId: string | undefined) {
    if (messageId === undefined) return;
    await this.drop(
      t,
      t.reactions?.find((r) => r.messageId === messageId),
    );
  }

  // Removes all reactions remaining on topic t when the topic ends or is wrapped up.
  async dropAll(t: Topic) {
    for (const r of [...(t.reactions || [])]) await this.drop(t, r);
  }
}
