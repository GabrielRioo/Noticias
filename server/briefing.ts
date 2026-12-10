import { readCache, writeCache } from './cache.js';
import { readArticleLead } from './articleText.js';
import { clusterArticles, longestText, type ArticleCluster } from './cluster.js';
import { FEEDS } from './feeds.js';
import { collectArticles } from './rss.js';
import { draftFromCluster } from './summarize.js';
import { NEWS_TOPICS, type NewsItem, type NewsTopic } from '../src/types/news.js';

export type BriefingPayload = {
  items: NewsItem[];
  updatedAt: string | null;
  withoutAi: boolean;
};

/** One story per topic. The click should not stack a queue of headlines. */
const KEPT_PER_TOPIC = 1;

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

function publisherName(title: string, fallback: string): string {
  const parts = title
    .split(' - ')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const tail = parts.length > 1 ? parts[parts.length - 1] : '';
  if (!tail || tail.length > 60 || fallback !== 'Google Notícias') {
    return fallback;
  }
  return tail;
}

async function itemFromPage(cluster: ArticleCluster, topic: NewsTopic): Promise<NewsItem | null> {
  const article = longestText(cluster);
  const lead = await readArticleLead(article.url);
  if (!lead) {
    return null;
  }

  const drafted = draftFromCluster(cluster, topic, lead.text);
  if (!drafted) {
    return null;
  }

  const outlet = publisherName(article.title, drafted.sources[0]?.outlet ?? 'Fonte');
  const sources = [
    { outlet, url: lead.url },
    ...drafted.sources.filter((source) => source.url !== lead.url),
  ].slice(0, 4);

  return { ...drafted, sources };
}

/**
 * Newest stories with enough prose to follow the subject.
 * A headline-only feed item is opened on the publisher page before it can be kept.
 * Unread stories come first. Already-read ones stay as backup so the topic is not blank.
 */
async function rankTopicItems(
  clusters: readonly ArticleCluster[],
  excluded: ReadonlySet<string>,
  topic: NewsTopic,
): Promise<NewsItem[]> {
  const pool = clustersForTopic(clusters, topic).slice(0, 24);
  const fromFeeds: NewsItem[] = [];

  for (const cluster of pool) {
    const item = draftFromCluster(cluster, topic);
    if (!item || fromFeeds.some((current) => current.id === item.id)) {
      continue;
    }
    fromFeeds.push(item);
    if (fromFeeds.length >= 3) {
      break;
    }
  }

  const newest = pool[0];
  const newestIsThin = Boolean(newest) && !fromFeeds.some((item) => item.id === newest?.id);
  const opened = newest && newestIsThin ? await itemFromPage(newest, topic) : null;
  const found = [opened, ...fromFeeds].filter((item): item is NewsItem => item !== null);
  const unique = found.filter((item, index) => found.findIndex((current) => current.id === item.id) === index);
  const unread = unique.filter((item) => !isExcluded(item, excluded));
  return unread.length > 0 ? unread : unique;
}

function takeUniqueItem(options: readonly NewsItem[], used: Set<string>): NewsItem | null {
  for (const item of options) {
    const keys = [item.id, ...item.sources.map((source) => source.url)];
    if (keys.some((key) => used.has(key))) {
      continue;
    }
    for (const key of keys) {
      used.add(key);
    }
    return item;
  }
  return null;
}

function backfillTopic(
  items: NewsItem[],
  seedItems: readonly NewsItem[],
  topic: NewsTopic,
): void {
  if (items.some((item) => item.topic === topic && item.briefing?.trim())) {
    return;
  }

  const backup = byRecency(
    seedItems.filter((item) => {
      const body = `${item.briefing ?? ''} ${item.bullets.join(' ')}`.trim();
      return item.topic === topic && body.length >= 320;
    }),
  ).slice(0, KEPT_PER_TOPIC);
  items.push(...backup);
}

/**
 * Close the edition with one story per topic.
 * Gemini stays off here: a model call per story was blowing the host time limit.
 * When the feed is only a headline, the publisher page supplies the lead.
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
  const ranked = await Promise.all(
    topics.map((editionTopic) => rankTopicItems(clusters, excluded, editionTopic)),
  );
  const items: NewsItem[] = [];
  const used = new Set<string>();

  for (const [index, editionTopic] of topics.entries()) {
    const chosen = takeUniqueItem(ranked[index] ?? [], used);
    if (chosen) {
      items.push(chosen);
      continue;
    }
    console.warn(`Sem texto suficiente para preencher a editoria ${editionTopic}`);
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
