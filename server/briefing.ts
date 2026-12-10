import { readCache, writeCache } from './cache.js';
import { clusterArticles, type ArticleCluster } from './cluster.js';
import { FEEDS } from './feeds.js';
import { collectArticles } from './rss.js';
import { draftFromCluster } from './summarize.js';
import { NEWS_TOPICS, type NewsItem, type NewsTopic } from '../src/types/news.js';

export type BriefingPayload = {
  items: NewsItem[];
  updatedAt: string | null;
  withoutAi: boolean;
};

/** Newest stories kept per topic. The page shows one; the rest are the next unread. */
const KEPT_PER_TOPIC = 3;
const FRESH_MS = 14 * 24 * 60 * 60 * 1000;

const CONFLICT_HINT =
  /guerra|conflito|gaza|ucr[aâ]nia|israel|hamas|otan|m[ií]ssil|ataque|hezbollah|ir[aã]|taiwan|ciss[aã]o|ocupa/i;

const FEED_TOPIC = new Map<string, NewsTopic>(
  FEEDS.filter((feed) => feed.opensEdition !== false).map((feed) => [feed.id, feed.topic]),
);

function publishedTime(value: string): number {
  const time = new Date(value).getTime();
  return Number.isNaN(time) ? 0 : time;
}

function byRecency(items: NewsItem[]): NewsItem[] {
  return [...items].sort((left, right) => {
    const timeDiff = publishedTime(right.publishedAt) - publishedTime(left.publishedAt);
    if (timeDiff !== 0) {
      return timeDiff;
    }
    return (right.importance ?? 0) - (left.importance ?? 0);
  });
}

function withBriefing(items: readonly NewsItem[]): NewsItem[] {
  return items.filter((item) => Boolean(item.briefing?.trim()));
}

function isExcluded(
  item: Pick<NewsItem, 'id' | 'sources'>,
  excluded: ReadonlySet<string>,
): boolean {
  if (excluded.has(item.id)) {
    return true;
  }
  return item.sources.some((source) => excluded.has(source.url));
}

function retainRecent(items: NewsItem[]): NewsItem[] {
  const grouped = new Map<NewsTopic, NewsItem[]>();

  for (const item of withBriefing(items)) {
    const bucket = grouped.get(item.topic) ?? [];
    bucket.push(item);
    grouped.set(item.topic, bucket);
  }

  const kept: NewsItem[] = [];
  for (const topic of NEWS_TOPICS) {
    const bucket = grouped.get(topic) ?? [];
    kept.push(...byRecency(bucket).slice(0, KEPT_PER_TOPIC));
  }
  return kept;
}

function clusterTopic(cluster: ArticleCluster): NewsTopic | undefined {
  const feedId = cluster.articles[0]?.feedId;
  return feedId ? FEED_TOPIC.get(feedId) : undefined;
}

function clusterLooksLikeConflict(cluster: ArticleCluster): boolean {
  const seed = cluster.articles[0];
  if (!seed) {
    return false;
  }
  return CONFLICT_HINT.test(`${seed.title} ${seed.text.slice(0, 400)}`);
}

function clusterPublished(cluster: ArticleCluster): number {
  return Math.max(...cluster.articles.map((article) => publishedTime(article.publishedAt)), 0);
}

function clustersForTopic(clusters: readonly ArticleCluster[], topic: NewsTopic): ArticleCluster[] {
  const direct = clusters.filter((cluster) => clusterTopic(cluster) === topic);
  const borrowed =
    topic === 'conflitos'
      ? clusters.filter(
          (cluster) => clusterTopic(cluster) === 'mundo' && clusterLooksLikeConflict(cluster),
        )
      : [];

  const seen = new Set<string>();
  const unique: ArticleCluster[] = [];
  for (const cluster of [...direct, ...borrowed]) {
    if (seen.has(cluster.id)) {
      continue;
    }
    seen.add(cluster.id);
    unique.push(cluster);
  }

  return unique.sort((left, right) => clusterPublished(right) - clusterPublished(left));
}

/**
 * Keep the newest unread stories for a topic.
 * When every fresh story was already read, keep the newest anyway so the topic is not blank.
 */
function fillTopicFromFeeds(
  clusters: readonly ArticleCluster[],
  items: NewsItem[],
  excluded: ReadonlySet<string>,
  topic: NewsTopic,
): void {
  const pool = clustersForTopic(clusters, topic);
  const prose = pool
    .map((cluster) => draftFromCluster(cluster, topic))
    .filter((item): item is NewsItem => item !== null);
  const freshProse = prose.filter((item) => publishedTime(item.publishedAt) >= Date.now() - FRESH_MS);
  const freshTitles =
    freshProse.length > 0
      ? []
      : pool
          .map((cluster) => draftFromCluster(cluster, topic, true))
          .filter((item): item is NewsItem => item !== null)
          .filter((item) => publishedTime(item.publishedAt) >= Date.now() - FRESH_MS);
  const drafted = freshProse.length > 0 ? freshProse : freshTitles.length > 0 ? freshTitles : prose;
  if (drafted.length === 0) {
    console.warn(`Sem RSS utilizável para preencher a editoria ${topic}`);
    return;
  }

  const unread = drafted.filter((item) => !isExcluded(item, excluded));
  const chosen = (unread.length > 0 ? unread : drafted).slice(0, KEPT_PER_TOPIC);
  items.push(...chosen);
}

function backfillTopic(
  items: NewsItem[],
  seedItems: readonly NewsItem[],
  topic: NewsTopic,
): void {
  if (items.some((item) => item.topic === topic && item.briefing?.trim())) {
    return;
  }

  const backup = byRecency(seedItems.filter((item) => item.topic === topic && item.briefing?.trim())).slice(
    0,
    KEPT_PER_TOPIC,
  );
  items.push(...backup);
}

/**
 * Close the edition from fresh RSS only.
 * Gemini is skipped here: sequential model calls were blowing the 60s host limit
 * and the click returned nothing. Feed text is enough to always show news.
 */
export async function refreshBriefing(
  readIds: readonly string[] = [],
  seedItems: readonly NewsItem[] = [],
  topic?: NewsTopic,
): Promise<BriefingPayload> {
  const topics = topic ? [topic] : [...NEWS_TOPICS];
  const excluded = new Set(readIds);
  const articles = await collectArticles(topic);
  const clusters = clusterArticles(articles);
  const items: NewsItem[] = [];

  for (const editionTopic of topics) {
    fillTopicFromFeeds(clusters, items, excluded, editionTopic);
    backfillTopic(items, seedItems, editionTopic);
  }

  const next = {
    updatedAt: new Date().toISOString(),
    items: retainRecent(items),
    skippedIds: [] as string[],
    withoutAi: true,
  };
  writeCache(next);

  return { items: next.items, updatedAt: next.updatedAt, withoutAi: true };
}

export function listBriefing(): BriefingPayload {
  const cache = readCache();
  return {
    items: withBriefing(cache.items),
    updatedAt: cache.updatedAt,
    withoutAi: cache.withoutAi,
  };
}
