import { ITEMS_PER_TOPIC, NEWS_TOPICS, type NewsItem, type NewsTopic } from '../../types/news';
import {
  isFreshRead,
  READ_HEADLINE_MAX_AGE_MS,
  snapshotToNewsItem,
  type ReadHistory,
} from './readHistory';

export { READ_HEADLINE_MAX_AGE_MS };

export type EditionEntry = {
  item: NewsItem;
  mode: 'full' | 'headline';
};

function publishedTime(value: string): number {
  const time = new Date(value).getTime();
  return Number.isNaN(time) ? 0 : time;
}

function byRelevance(items: NewsItem[]): NewsItem[] {
  return [...items].sort((left, right) => {
    const importanceDiff = (right.importance ?? 0) - (left.importance ?? 0);
    if (importanceDiff !== 0) {
      return importanceDiff;
    }
    return publishedTime(right.publishedAt) - publishedTime(left.publishedAt);
  });
}

/**
 * Per topic: up to ITEMS_PER_TOPIC most relevant unread as full stories.
 * Always keeps the last read as a headline when it was read within 1 week.
 * If there is no unread, falls back to the best items from the API cache.
 */
export function pickEditionEntries(
  items: readonly NewsItem[],
  readIds: ReadonlySet<string>,
  readHistory: ReadHistory,
  topic: NewsTopic | 'all',
  now = Date.now(),
): EditionEntry[] {
  const topics = topic === 'all' ? NEWS_TOPICS : [topic];
  const entries: EditionEntry[] = [];

  for (const currentTopic of topics) {
    const candidates = byRelevance(
      items.filter((item) => item.topic === currentTopic && Boolean(item.briefing?.trim())),
    );
    const unread = candidates.filter((item) => !readIds.has(item.id)).slice(0, ITEMS_PER_TOPIC);
    const lastRead = readHistory[currentTopic];
    const lastReadFresh = lastRead && isFreshRead(lastRead, now) ? lastRead : undefined;

    if (unread.length > 0) {
      for (const item of unread) {
        entries.push({ item, mode: 'full' });
      }
      if (lastReadFresh && !unread.some((item) => item.id === lastReadFresh.id)) {
        entries.push({ item: snapshotToNewsItem(lastReadFresh), mode: 'headline' });
      }
      continue;
    }

    if (lastReadFresh) {
      entries.push({ item: snapshotToNewsItem(lastReadFresh), mode: 'headline' });
      continue;
    }

    // Keep the category visible with something relevant from cache (even a few days old).
    for (const fallback of candidates.slice(0, ITEMS_PER_TOPIC)) {
      entries.push({
        item: fallback,
        mode: readIds.has(fallback.id) ? 'headline' : 'full',
      });
    }
  }

  return entries.sort((left, right) => {
    if (left.mode !== right.mode) {
      return left.mode === 'full' ? -1 : 1;
    }
    const importanceDiff = (right.item.importance ?? 0) - (left.item.importance ?? 0);
    if (importanceDiff !== 0) {
      return importanceDiff;
    }
    return publishedTime(right.item.publishedAt) - publishedTime(left.item.publishedAt);
  });
}
