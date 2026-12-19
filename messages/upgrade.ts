import type { Topic } from '../topics/contracts.ts';
import { moveTopicFields } from '../topics/upgrade.ts';
import type { CardSet } from './cards.ts';
type Fields = {
  deliveryCards?: Record<string, string>;
  cardCopies?: Record<string, string[]>;
  cardsInOwnerChat?: string[];
};

function encode(topicId: string, { deliveryCards, cardCopies, cardsInOwnerChat }: Fields): CardSet {
  const primary = Object.keys(deliveryCards ?? {}),
    copies = Object.keys(cardCopies ?? {});
  const keys = new Set([...primary, ...copies, ...(cardsInOwnerChat ?? [])]);
  const deliveries = Array.from(keys, (deliveryId) => ({
    deliveryId,
    ...(deliveryCards && Object.hasOwn(deliveryCards, deliveryId) && { primary: deliveryCards[deliveryId] }),
    ...(cardCopies && Object.hasOwn(cardCopies, deliveryId) && { copies: cardCopies[deliveryId] }),
  }));
  return {
    topicId,
    deliveries,
    ...(cardsInOwnerChat && { ownerChat: cardsInOwnerChat }),
    ...(deliveryCards && !primary.length && { emptyPrimary: true }),
    ...(cardCopies && !copies.length && { emptyCopies: true }),
  };
}
function decode(row: CardSet): Fields {
  const primary = row.deliveries.filter((d) => d.primary !== undefined);
  const copies = row.deliveries.filter((d) => d.copies !== undefined);
  return {
    ...((row.emptyPrimary || primary.length) && {
      deliveryCards: Object.fromEntries(primary.map((d) => [d.deliveryId, d.primary!])),
    }),
    ...((row.emptyCopies || copies.length) && {
      cardCopies: Object.fromEntries(copies.map((d) => [d.deliveryId, d.copies!])),
    }),
    ...(row.ownerChat && { cardsInOwnerChat: row.ownerChat }),
  };
}
export function importCards(topics: Topic[], rows: CardSet[]) {
  const changed = moveTopicFields<CardSet, Fields>(
    topics,
    rows,
    ['deliveryCards', 'cardCopies', 'cardsInOwnerChat'],
    encode,
    decode,
  );
  for (const row of rows) {
    const keys = new Set<string>();
    for (const d of row.deliveries) {
      if (typeof d.deliveryId !== 'string' || !d.deliveryId || keys.has(d.deliveryId))
        throw Error('草稿交付 ID 缺失或重复：' + row.topicId);
      keys.add(d.deliveryId);
    }
  }
  return changed;
}
