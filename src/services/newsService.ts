import type { NewsItem, NewsTopic, SearchHit } from '../types/news';

export type NewsListResponse = {
  items: NewsItem[];
  updatedAt: string | null;
  withoutAi?: boolean;
};

async function parseJson<T>(response: Response): Promise<T> {
  if (!response.ok) {
    const payload = (await response.json().catch(() => ({}))) as { error?: string };
    if (payload.error) {
      throw new Error(payload.error);
    }
    if (response.status === 504 || response.status === 408) {
      throw new Error('O fechamento demorou demais. Tente de novo em instantes.');
    }
    throw new Error('Não foi possível falar com o servidor');
  }
  return (await response.json()) as T;
}

export async function listNews(): Promise<NewsListResponse> {
  const response = await fetch('/api/news');
  return parseJson<NewsListResponse>(response);
}

export type SearchResponse = {
  query: string;
  items: SearchHit[];
};

export async function searchNews(query: string): Promise<SearchResponse> {
  const params = new URLSearchParams({ q: query });
  const response = await fetch(`/api/news/search?${params.toString()}`);
  return parseJson<SearchResponse>(response);
}

export async function refreshNews(
  readIds: readonly string[],
  items: readonly NewsItem[] = [],
  topic?: NewsTopic,
): Promise<NewsListResponse> {
  const response = await fetch('/api/news/refresh', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(topic ? { readIds, items, topic } : { readIds, items }),
  });
  return parseJson<NewsListResponse>(response);
}
