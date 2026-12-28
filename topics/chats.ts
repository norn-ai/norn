import { directBindings } from '../feishu/owner-chat.ts';
import { openToMembers } from './access.ts';
import { hasResident } from './resident.ts';
import type { Store } from './storage.ts';
import type { Binding } from '../feishu/contracts.ts';

// The chats that are bound to Bridge, as the commands of agents name and reach them (see AgentTasks): every binding is a chat of the
// topics plugin, which keeps their records, and the commands read them only through this.

// A chat as norn task chats lists it: the binding's name, whether the chat is a group or the owner's direct chat (p2p), and whether the
// binding is enabled; a topic can only be opened in an enabled one.
export type ChatEntry = { name: string; chatType: Binding['chatType']; enabled: boolean };

// A chat in which a message of the owner gets an agent to work, as GET /api/chats lists it for a web page on which the owner hands out work:
// the ID that Feishu gives the chat and its app, by which the page finds them in Feishu, whether it is a direct chat with the bot, the name
// of the bot, and whether a resident agent takes the messages there. The name of a chat alone does not say who gets the message: every
// direct chat may be named 私聊, and a group may be bound to several apps.
export type WorkChat = {
  chatId: string;
  name: string;
  direct: boolean;
  bot: string;
  appId: string;
  resident?: true;
};

export class Chats {
  #store: Store;

  constructor(store: Store) {
    this.#store = store;
  }

  // Every chat, in the order of the bindings.
  list(): ChatEntry[] {
    return this.#store.data.bindings.map((b) => ({ name: b.name, chatType: b.chatType, enabled: b.enabled }));
  }

  // The chats that take work now, in the order of the bindings: a disabled binding answers nothing, and neither does any chat of an app that is
  // disabled, whose bot is not connected.
  takingWork(): WorkChat[] {
    const { apps, bindings } = this.#store.data;
    return bindings.flatMap((b) => {
      const app = apps.find((a) => a.id === b.appId);
      if (!b.enabled || !app?.enabled) return [];
      const direct = b.chatType === 'p2p';
      return [
        {
          chatId: b.chatId,
          name: b.name,
          direct,
          bot: app.name,
          appId: app.appId,
          ...(hasResident(b) && { resident: true as const }),
        },
      ];
    });
  }

  // The one enabled binding named name exactly, in which an agent is doing something (binding, opening a topic, asking). Throws with the
  // names that can be chosen when none or several are named so, and when the binding is disabled.
  named(name: string, doing = '绑定'): Binding {
    const named = this.#store.data.bindings.filter((b) => b.name === name);
    if (!named.length) throw Error(`没有名为「${name}」的聊天。现有的聊天：${this.names()}`);
    if (named.length > 1)
      throw Error(`有 ${named.length} 个聊天叫「${name}」，不能确定是哪一个。现有的聊天：${this.names()}`);
    if (!named[0].enabled) throw Error(`「${name}」已停用，不能${doing}。现有的聊天：${this.names()}`);
    return named[0];
  }

  // The binding of record, a topic or a background ask, while it is there.
  of(record: { bindingId: string }): Binding | undefined {
    return this.#store.data.bindings.find((b) => b.id === record.bindingId);
  }

  // Whether record, a topic or a background ask, may get what is the owner's alone, such as the drafts and the names in norn task waiting or
  // the content of the events on the links that a task holds: its chat is there and lets only the owners @ the bot. In a group open to its
  // members (see openToMembers), every member reads what the agent of a topic there writes.
  ownersOnly(record: { bindingId: string }) {
    const chat = this.of(record);
    return chat !== undefined && !openToMembers(chat);
  }

  // The owner's direct chat with the bot of app appId, in which an agent opens a topic without naming a chat and on which a background ask
  // routes: the one enabled binding of a direct chat of that app. The app does not say whose direct chat a binding is, so with none or
  // several the agent is told to name the chat; a direct chat of another app is another bot's, and not the owner's direct chat for this one.
  ownerChat(appId: string): Binding {
    const direct = directBindings(this.#store.data.bindings, appId);
    if (direct.length === 1) return direct[0];
    const detail = direct.length
      ? `这个话题的机器人有 ${direct.length} 个单聊（${namesOf(direct)}），不能确定是哪一个`
      : '这个话题的机器人没有可用的单聊';
    throw Error(`${detail}：用 --chat 指定聊天。现有的聊天：${this.names()}`);
  }

  // The names of every chat, as an agent is told to choose from them; a disabled one is marked.
  names() {
    return namesOf(this.#store.data.bindings);
  }
}

const namesOf = (bindings: readonly Binding[]) =>
  bindings.map((b) => `「${b.name}」${b.enabled ? '' : '（已停用）'}`).join('、') || '没有';
