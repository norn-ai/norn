import type { View } from '../store/core.ts';
import type { TopicRoute } from '../topics/task-routing.ts';

type Card = { deliveryId: string; primary?: string; copies?: string[] };
// Empty maps have no delivery keys. Keep their presence so an upgrade can be checked losslessly.
export type CardSet = {
  topicId: string;
  deliveries: Card[];
  ownerChat?: string[];
  emptyPrimary?: true;
  emptyCopies?: true;
};
export function messagesState() {
  return { messageCards: [] as CardSet[] };
}

export class MessageCards {
  #store: View<ReturnType<typeof messagesState>>;
  #routes: () => readonly TopicRoute[];
  constructor(store: View<ReturnType<typeof messagesState>>, routes: () => readonly TopicRoute[]) {
    this.#store = store;
    this.#routes = routes;
  }
  #set(topicId: string) {
    return this.#store.data.messageCards.find((row) => row.topicId === topicId);
  }
  #card(topicId: string, id: string) {
    return this.#set(topicId)?.deliveries.find((card) => card.deliveryId === id);
  }
  primary(topicId: string, id: string) {
    return this.#card(topicId, id)?.primary;
  }
  ownerChat(topicId: string): readonly string[] {
    return this.#set(topicId)?.ownerChat ?? [];
  }
  ids(topicId: string, id: string) {
    const card = this.#card(topicId, id);
    return card?.primary ? [card.primary, ...(card.copies ?? [])] : [];
  }
  draftTopic(appId: string, replied: readonly string[]) {
    if (!replied.length) return;
    return this.#routes().find(
      (t) =>
        !t.going &&
        t.appId === appId &&
        this.ownerChat(t.id).some((id) => this.ids(t.id, id).some((message) => replied.includes(message))),
    )?.id;
  }
  #record(topicId: string, id: string, primary: string, copies?: string[]) {
    if (!this.#routes().some((t) => t.id === topicId)) return;
    let row = this.#set(topicId);
    if (!row) {
      row = { topicId, deliveries: [] };
      this.#store.data.messageCards.push(row);
    }
    let card = this.#card(topicId, id);
    if (!card) {
      card = { deliveryId: id };
      row.deliveries.push(card);
    }
    card.primary = primary;
    delete row.emptyPrimary;
    if (copies) {
      if (copies.length) {
        card.copies = copies;
        delete row.emptyCopies;
      } else delete card.copies;
      if (!row.ownerChat?.includes(id)) (row.ownerChat ??= []).push(id);
    }
    this.#store.save();
  }
  recordDelivery(topicId: string, id: string, posted: string[]) {
    this.#record(topicId, id, posted[0], posted.slice(1));
  }
  recordClick(topicId: string, id: string, messageId: string) {
    if (!this.primary(topicId, id)) this.#record(topicId, id, messageId);
  }
  forgetTopic(topicId: string) {
    this.#store.data.messageCards = this.#store.data.messageCards.filter((row) => row.topicId !== topicId);
  }
}
