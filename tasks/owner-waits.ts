import { publicText } from '../store/core.ts';
import type { AgentSchedules } from '../schedules/agent-schedules.ts';
import type { Asks } from '../asks/asks.ts';
import type { Messages } from '../messages/messages.ts';
import type { TopicViews } from '../topics/topic-views.ts';
import type { OnOwner, OwnerOn } from './waiting.ts';

// Where what waits on the owner and what the owner waits on (see waiting.ts) come from: the modules that keep the records, put together here
// for the two readers, Waiting and ApiPending, and for the tests of both. A record that cannot be read, or a module that cannot say what it
// has, takes nothing from the rest: the reading names the kind of item of which some may be missing, so that a list never gets shorter
// without saying so, and the log says why.

// What a module finds in its records: the items, and a line for the log on each record that it could not read, whose items are missing.
export type Found<T> = { items: T[]; unread: string[] };
// What a reading has: the items of all sources, and the names of those of which some are missing.
export type Reading<T> = { items: T[]; missing: string[] };

// What find finds in each of records, together. A record that cannot be read costs no other its items; nameOf names it for the log.
export async function foundIn<R, T>(
  records: Iterable<R>,
  nameOf: (record: R) => string,
  find: (record: R) => T[] | Promise<T[]>,
): Promise<Found<T>> {
  const found: Found<T> = { items: [], unread: [] };
  for (const record of records) {
    try {
      found.items.push(...(await find(record)));
    } catch (e) {
      found.unread.push(`${nameOf(record)}：${reasonOf(e)}`);
    }
  }
  return found;
}

const reasonOf = (e: Error) => publicText(e.message).split('\n')[0].slice(0, 200);

// Logs what is wrong with something that is read again and again: each line when it is new, and once more only after a reading without it,
// since a page reads every few seconds and what is wrong stays so until somebody looks.
export function newComplaints(log: (line: string) => void) {
  let before = new Set<string>();
  return (lines: string[]) => {
    for (const line of new Set(lines)) if (!before.has(line)) log(line);
    before = new Set(lines);
  };
}

// name is what the owner reads the items of the source as, in what a reading misses.
type Source<T> = { name: string; find: () => Found<T> | Promise<Found<T>>; complain: (lines: string[]) => void };

type Deps = {
  topicViews: Pick<TopicViews, 'waitingAgents' | 'openInDirectChats' | 'unansweredAsks'>;
  asks: Pick<Asks, 'waitingAgents' | 'unanswered'>;
  messages: Pick<Messages, 'waitingDrafts'>;
  agentSchedules: Pick<AgentSchedules, 'waitingProposals'>;
  log: (line: string) => void;
};

export class OwnerWaits {
  #onOwner: Source<OnOwner>[];
  #ownerOn: Source<OwnerOn>[];

  constructor({ topicViews, asks, messages, agentSchedules, log }: Deps) {
    const source = <T>(name: string, find: Source<T>['find']): Source<T> => ({
      name,
      find,
      complain: newComplaints((line) => log(`${name}没有读全，${line}`)),
    });
    this.#onOwner = [
      source('Agent 的请求', () => topicViews.waitingAgents()),
      source('Agent 的请求', () => asks.waitingAgents()),
      source('待发消息', () => messages.waitingDrafts()),
      source('定时任务提案', () => agentSchedules.waitingProposals()),
    ];
    this.#ownerOn = [
      source('进行中的话题', () => topicViews.openInDirectChats()),
      source('还没有回复的请求', () => topicViews.unansweredAsks()),
      source('还没有回复的请求', () => asks.unanswered()),
    ];
  }

  // What waits on the owner, in the order of the sources.
  onOwner(): Promise<Reading<OnOwner>> {
    return read(this.#onOwner);
  }

  // What the owner waits on, in the same way.
  ownerOn(): Promise<Reading<OwnerOn>> {
    return read(this.#ownerOn);
  }
}

// Reads sources, all of them whatever one of them does.
async function read<T>(sources: Source<T>[]): Promise<Reading<T>> {
  const reading: Reading<T> = { items: [], missing: [] };
  for (const { name, find, complain } of sources) {
    let found: Found<T>;
    try {
      found = await find();
    } catch (e) {
      found = { items: [], unread: [reasonOf(e)] };
    }
    complain(found.unread);
    reading.items.push(...found.items);
    if (found.unread.length && !reading.missing.includes(name)) reading.missing.push(name);
  }
  return reading;
}
