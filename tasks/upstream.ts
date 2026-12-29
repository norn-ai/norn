import type { Ask } from '../asks/contracts.ts';
import type { Asks } from '../asks/asks.ts';
import type { Consumer } from '../sessions/session-types.ts';
import type { Topic } from '../topics/contracts.ts';
import type { Topics } from '../topics/topics.ts';

// Where what the agent of a topic or of a background ask concludes goes on to, all the way up, and whether every chat on the way lets only
// the owners @ the bot. What the agent of a topic replies goes into the thread of its topic and on to the agents that follow its replies,
// such as the agent that asked it in a chat (see Topics.replyFollowers); what the agent of a background ask concludes goes to its asker, or
// for a delegation to its delegator, which is a topic or another background ask, and so on. Whatever the agent read, such as a notice in
// the owner's direct chat or the list of what waits on the owner, may reach every chat on the way, so one that every member may @ the bot
// in rules out what only the owners may read (see AgentRefs and Waiting.allowCaller), wherever it is on the way.

// What stands in the way: a chat on the way lets every member @ the bot (members), or the way ends nowhere, as when a background ask on it
// ended or its asker is gone (gone).
export type UpstreamBlock = 'members' | 'gone';

// The topic or the background ask whose conclusions are followed.
export type UpstreamPlace = { topic: Topic } | { ask: Ask };

type Deps = {
  topics: Pick<Topics, 'chats' | 'topicOfConsumer' | 'replyFollowers'>;
  asks: Pick<Asks, 'find'>;
};

// What stands in the way of what the agent of place concludes, all the way up; nothing when every chat that it reaches lets only the owners
// @ the bot.
//
// For a topic: its own chat, then the agents that follow its replies, each as far up as it goes. Only a chat open to members counts there: a
// follower that is gone or ended gets nothing more, and the replies still go into the thread of the topic. For a background ask: it must be
// open and its asker, or its delegator, must be there, and that one is followed up in the same way; a way that ends nowhere leaves what
// the agent concludes with no place to go. Each topic and ask is looked at once, so a loop of askers ends.
export function upstreamBlock(
  deps: Deps,
  place: UpstreamPlace,
  allowed = (t: Topic) => deps.topics.chats.ownersOnly(t),
): UpstreamBlock | undefined {
  const seen = new Set<string>();

  const ofTopic = (t: Topic): UpstreamBlock | undefined => {
    if (seen.has('topic:' + t.id)) return undefined;
    seen.add('topic:' + t.id);
    if (!allowed(t)) return 'members';
    for (const follower of deps.topics.replyFollowers(t)) if (ofConsumer(follower) === 'members') return 'members';
    return undefined;
  };

  const ofAsk = (ask: Ask): UpstreamBlock | undefined => {
    if (seen.has('ask:' + ask.id)) return undefined;
    seen.add('ask:' + ask.id);
    if (ask.state !== 'open') return 'gone';
    const asker = ask.delegation?.delegator ?? ask.asker;
    if (!asker) return 'gone';
    return ofConsumer(asker);
  };

  const ofConsumer = (consumer: Consumer): UpstreamBlock | undefined => {
    if ('external' in consumer) {
      const t = deps.topics.topicOfConsumer(consumer);
      return t ? ofTopic(t) : 'gone';
    }
    const ask = deps.asks.find(consumer.session);
    return ask ? ofAsk(ask) : 'gone';
  };

  return 'topic' in place ? ofTopic(place.topic) : ofAsk(place.ask);
}
