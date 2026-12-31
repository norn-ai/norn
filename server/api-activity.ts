import type { Topic } from '../topics/contracts.ts';
import type { TopicViews } from '../topics/topic-views.ts';
import type { FeishuLinks } from '../topics/feishu-links.ts';

function integer(raw: string | null, fallback?: number) {
  if (raw === null && fallback !== undefined) return fallback;
  if (!raw || !/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw Error('时间或分页参数无效');
  return Number(raw);
}

// Both reads use local indexes. Only a page of recent activity needs to read message history.
export function activityPage(views: TopicViews, params: URLSearchParams) {
  const since = integer(params.get('since'));
  const offset = integer(params.get('offset'), 0);
  const limit = integer(params.get('limit'), 20);
  if (limit < 1 || limit > 50) throw Error('每页需要 1 至 50 条');
  const all = views
    .activity()
    .filter((r) => r.lastAt > since)
    .sort((a, b) => b.lastAt - a.lastAt || a.topic.id.localeCompare(b.topic.id));
  const topics = all.slice(offset, offset + limit).map(({ topic, lastAt }) => ({
    topicId: topic.id,
    title: topic.title,
    bindingId: topic.bindingId,
    lastAt,
    messages: views.recentMessages(topic),
  }));
  return { topics, ...(offset + limit < all.length && { nextOffset: offset + limit }) };
}

export function topicPlaces(views: TopicViews, links: FeishuLinks, records: readonly Topic[], ids: string[]) {
  if (!ids.length || ids.some((id) => !id)) throw Error('需要话题 ID');
  const places = views.places(new Set(ids), links);
  const byId = new Map(records.map((topic) => [topic.id, topic]));
  const topics = ids.flatMap((id) => {
    const place = places.get(id);
    const topic = byId.get(id);
    if (!place || !topic) return [];
    return [
      { ...place, bindingId: topic.bindingId, createdAt: topic.createdAt, state: topic.state, session: topic.session },
    ];
  });
  return { topics };
}
