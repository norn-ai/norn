import type { Ask } from '../asks/contracts.ts';
import type { Asks } from '../asks/asks.ts';
import type { Consumer, SessionCaller } from '../sessions/session-types.ts';
import type { Topic } from '../topics/contracts.ts';
import type { Topics } from '../topics/topics.ts';

// A topic replies in its thread and to the agents following its replies. A background
// ask reports to its asker or delegator. Follow both paths to check every audience
// that could receive information read by a command.
//
// 'members' means a reachable chat failed the caller's audience check. 'gone' means
// the path ended without a recipient, e.g. when an intermediate ask has ended.
export type UpstreamBlock = 'members' | 'gone';

// The topic or the background ask whose conclusions are followed.
export type UpstreamPlace = { topic: Topic } | { ask: Ask };

type Deps = {
  topics: Pick<Topics, 'chats' | 'topicOfConsumer' | 'replyFollowers'>;
  asks: Pick<Asks, 'find'>;
};

// By default a chat is safe if only owners can address the bot. A caller with
// stricter visibility requirements can pass a chatAcceptsOutput predicate, e.g.
// to require direct chats even in groups where only owners can address the bot.
// A departed follower receives nothing and does not block the topic's own thread.
// Visit each topic and ask once, including when agents follow one another.
export function upstreamBlock(
  deps: Deps,
  place: UpstreamPlace,
  chatAcceptsOutput = (t: Topic) => deps.topics.chats.ownersOnly(t),
): UpstreamBlock | undefined {
  const seen = new Set<string>();

  const ofTopic = (t: Topic): UpstreamBlock | undefined => {
    if (seen.has('topic:' + t.id)) return undefined;
    seen.add('topic:' + t.id);
    if (!chatAcceptsOutput(t)) return 'members';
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

export function privateOutput(deps: Deps, place: UpstreamPlace) {
  return !upstreamBlock(deps, place, (t) => deps.topics.chats.of(t)?.chatType === 'p2p');
}

// Whether what the session of caller reads stays in direct chats of the owner. What an
// agent reads may be relayed by any follower, including a nested ask. A group remains a
// public destination even when only its owners can address the bot.
export function repliesPrivately(
  deps: Deps & { topics: Pick<Topics, 'topicOf'>; asks: Pick<Asks, 'askOf'> },
  caller: SessionCaller,
) {
  const ask = deps.asks.askOf(caller);
  const topic = deps.topics.topicOf(caller);
  const place = ask ? { ask } : topic ? { topic } : undefined;
  return place !== undefined && privateOutput(deps, place);
}
