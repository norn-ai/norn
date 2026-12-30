import { privateOutput } from '../tasks/upstream.ts';
import type { Asks } from '../asks/asks.ts';
import type { Caller } from '../capabilities/commands.ts';
import type { Topic } from './contracts.ts';
import type { Topics } from './topics.ts';

// The one rule for what only the owner may have an agent do, such as making its topic lead a goal or changing a setting: the agent of a
// topic in the owner's direct chat, whose replies reach nobody else, in a turn that the owner themselves asked for. A background session,
// a run of an automation task and a topic of a group are no such place, whoever is behind them.

type Deps = {
  topics: Pick<Topics, 'topicOf' | 'turnSender' | 'chats' | 'topicOfConsumer' | 'replyFollowers'>;
  asks: Pick<Asks, 'find'>;
};

// What is missing when the rule does not hold, for the command to word:
// - place: the caller is in no topic of the owner's direct chat, or its replies reach others too.
// - pending: a message of the owner waits, and is not known yet to be part of this turn.
// - owner: this turn is not the owner's: a member of a group takes part in it, or nobody sent a message at all.
export type Missing = 'place' | 'pending' | 'owner';

// What to tell an agent for pending, whatever it was about to do.
export const retryOwner = '所有者的消息还没确认归入本轮，请稍后再试。';

// The topic of caller in a turn that the owner asked for, or what is missing.
export async function ownerTurn(
  deps: Deps,
  caller: Pick<Caller, 'labels'>,
): Promise<{ topic: Topic } | { missing: Missing }> {
  const topic = deps.topics.topicOf(caller);
  if (!topic || !privateOutput(deps, { topic })) return { missing: 'place' };
  const sender = await deps.topics.turnSender(topic);
  if (sender === 'pending') return { missing: 'pending' };
  return sender === 'owner' ? { topic } : { missing: 'owner' };
}
