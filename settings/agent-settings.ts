import type { CallerOf, Commands } from '../capabilities/commands.ts';
import type { Asks } from '../asks/asks.ts';
import type { Schedules } from '../schedules/schedules.ts';
import type { Topics } from '../topics/topics.ts';
import { ownerTurn, retryOwner, type Missing } from '../topics/owner-turn.ts';
import { repliesPrivately } from '../tasks/upstream.ts';
import type { Setting, Settings } from './settings.ts';

// norn setting for agents (see docs/setup.md, 「设置」): the agent of a topic in the owner's direct chat changes a setting when the owner
// asks for it there, under the rule of ownerTurn. The list names what the owner runs, also outside norn, so it is only for sessions whose
// replies stay in the direct chat.

type Deps = {
  topics: Pick<Topics, 'topicOf' | 'turnSender' | 'chats' | 'topicOfConsumer' | 'replyFollowers'>;
  asks: Pick<Asks, 'askOf' | 'find'>;
  runs: Pick<Schedules, 'inDirectChat'>;
};
// What norn setting asks and what it reads, by operation.
export type SettingOps = {
  list: { request: object; answer: { settings: Setting[] } };
  set: { request: { key: string; value: string }; answer: { setting: Setting; previous: string } };
};

const refusals: Record<Missing, string> = {
  place:
    '只有所有者单聊里的话题能改设置，而且它的回复不能还转给群里的话题。群里的话题、后台会话和自动化任务的运行都不能改，请所有者在单聊里提出。',
  pending: retryOwner,
  owner: '这一轮不是所有者亲自提出的要求（没有所有者的消息，或者有群成员参与），不能改设置。',
};

export class AgentSettings {
  readonly #settings: Pick<Settings<string>, 'list' | 'set'>;
  readonly #deps: Deps;
  constructor(settings: Pick<Settings<string>, 'list' | 'set'>, deps: Deps) {
    this.#settings = settings;
    this.#deps = deps;
  }
  register(commands: Commands): void {
    const words = 'norn setting';
    commands.register('settings', 'list', { needs: 'session', words, run: (caller) => this.#list(caller) });
    commands.register('settings', 'set', { needs: 'session', words, run: (caller, body) => this.#set(caller, body) });
  }

  #list(caller: CallerOf<'session'>): SettingOps['list']['answer'] {
    if (!repliesPrivately(this.#deps, caller) && !this.#deps.runs.inDirectChat(caller))
      throw Error('设置只能在回复不会到群里的会话里看：所有者单聊里的话题、它的后台会话和挂在这个单聊上的自动化任务。');
    return { settings: this.#settings.list() };
  }
  async #set(caller: CallerOf<'session'>, body: Record<string, unknown>): Promise<SettingOps['set']['answer']> {
    const turn = await ownerTurn(this.#deps, caller);
    if ('missing' in turn) throw Error(refusals[turn.missing]);
    return this.#settings.set(body.key, body.value, `话题「${turn.topic.title}」里的 Agent`);
  }
}
