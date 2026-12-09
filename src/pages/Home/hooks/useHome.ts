import { useCallback, useEffect, useRef, useState } from 'react';
import { listNews, refreshNews, searchNews } from '../../../services/newsService';
import {
  NEWS_TOPICS,
  SEARCH_QUERY_MAX_LENGTH,
  SEARCH_QUERY_MIN_LENGTH,
  type NewsItem,
  type NewsTopic,
  type SearchHit,
} from '../../../types/news';
import {
  loadEditionCache,
  mergeEditionItems,
  replaceEditionTopics,
  saveEditionCache,
} from '../editionCache';
import {
  hydrateReadHistory,
  loadReadHistory,
  rememberReadItem,
  type ReadHistory,
} from '../readHistory';

const READ_KEY = 'briefing-read-ids';
const STALE_EDITION_MS = 6 * 60 * 60 * 1000;

function refreshFailureMessage(caught: unknown, fallback: string): string {
  if (
    caught instanceof Error &&
    (caught.name === 'TimeoutError' || caught.name === 'AbortError')
  ) {
    return 'A atualização demorou demais. Tente de novo.';
  }
  return caught instanceof Error ? caught.message : fallback;
}

type Status = 'loading' | 'error' | 'empty' | 'success';

export type SearchStatus = 'idle' | 'loading' | 'error' | 'empty' | 'success';

function readSearchParam(): string {
  const query = new URLSearchParams(window.location.search).get('q')?.trim().replace(/\s+/g, ' ') ?? '';
  if (query.length < SEARCH_QUERY_MIN_LENGTH || query.length > SEARCH_QUERY_MAX_LENGTH) {
    return '';
  }
  return query;
}

function writeSearchParam(query: string): void {
  const url = new URL(window.location.href);
  const current = url.searchParams.get('q');
  if (query) {
    url.searchParams.set('q', query);
  } else {
    url.searchParams.delete('q');
  }
  if ((current ?? '') === query) {
    window.history.replaceState({}, '', url);
    return;
  }
  window.history.pushState({}, '', url);
}

function readStoredIds(): Set<string> {
  try {
    const raw = localStorage.getItem(READ_KEY);
    if (!raw) {
      return new Set();
    }
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      return new Set();
    }
    return new Set(
      parsed
        .filter((id): id is string => typeof id === 'string')
        .map((id) => id.trim())
        .filter((id) => id.length > 0 && id.length <= 4_000)
        .slice(-200),
    );
  } catch {
    return new Set();
  }
}

function initialEdition(): {
  items: NewsItem[];
  updatedAt: string | null;
  withoutAi: boolean;
  status: Status;
} {
  const cached = loadEditionCache();
  if (!cached) {
    return { items: [], updatedAt: null, withoutAi: false, status: 'loading' };
  }
  return {
    items: cached.items,
    updatedAt: cached.updatedAt,
    withoutAi: cached.withoutAi,
    status: 'success',
  };
}

export function useHome() {
  const initial = initialEdition();
  const [items, setItems] = useState<NewsItem[]>(initial.items);
  const [updatedAt, setUpdatedAt] = useState<string | null>(initial.updatedAt);
  const [withoutAi, setWithoutAi] = useState(initial.withoutAi);
  const [status, setStatus] = useState<Status>(initial.status);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState<null | 'all' | NewsTopic>(null);
  const [readIds, setReadIds] = useState<Set<string>>(readStoredIds);
  const [readHistory, setReadHistory] = useState<ReadHistory>(loadReadHistory);
  const [searchQuery, setSearchQuery] = useState(readSearchParam);
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [searchStatus, setSearchStatus] = useState<SearchStatus>(readSearchParam() ? 'loading' : 'idle');
  const [searchError, setSearchError] = useState<string | null>(null);
  const searchRequest = useRef(0);
  const itemsRef = useRef(items);
  const updatedAtRef = useRef(updatedAt);
  const refreshRef = useRef<(topic?: NewsTopic) => Promise<void>>(async () => {});
  const autoRefreshStarted = useRef(false);
  itemsRef.current = items;
  updatedAtRef.current = updatedAt;

  const applyPayload = useCallback(
    (
      payload: { items: NewsItem[]; updatedAt: string | null; withoutAi?: boolean },
      mergeLocal: boolean,
    ) => {
      const nextItems = mergeLocal
        ? mergeEditionItems(itemsRef.current, payload.items)
        : replaceEditionTopics(itemsRef.current, payload.items);
      const nextUpdatedAt = payload.updatedAt ?? (nextItems.length > 0 ? new Date().toISOString() : null);
      const nextWithoutAi = payload.withoutAi === true;
      setItems(nextItems);
      setUpdatedAt(nextUpdatedAt);
      setWithoutAi(nextWithoutAi);
      setStatus(nextItems.length === 0 ? 'empty' : 'success');
      saveEditionCache(nextItems, nextUpdatedAt, nextWithoutAi);
      setReadHistory((current) => hydrateReadHistory(nextItems, readStoredIds(), current));
    },
    [],
  );

  useEffect(() => {
    let cancelled = false;

    async function loadWithRetry(): Promise<void> {
      if (itemsRef.current.length === 0) {
        setStatus('loading');
      }
      setError(null);
      let lastError: unknown;
      for (let attempt = 0; attempt < 8; attempt += 1) {
        try {
          const payload = await listNews();
          if (!cancelled) {
            // Keep local edition when the server cache is empty (common on Vercel /tmp).
            if (payload.items.length === 0 && itemsRef.current.length > 0) {
              setStatus('success');
              if (!autoRefreshStarted.current) {
                autoRefreshStarted.current = true;
                void refreshRef.current();
              }
              return;
            }
            applyPayload(payload, true);
            const stamp = payload.updatedAt ?? updatedAtRef.current;
            const age = stamp ? Date.now() - new Date(stamp).getTime() : Number.POSITIVE_INFINITY;
            if (!autoRefreshStarted.current && (payload.items.length === 0 || age > STALE_EDITION_MS)) {
              autoRefreshStarted.current = true;
              void refreshRef.current();
            }
          }
          return;
        } catch (caught) {
          lastError = caught;
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
      }
      if (!cancelled) {
        if (itemsRef.current.length > 0) {
          setStatus('success');
          if (!autoRefreshStarted.current) {
            autoRefreshStarted.current = true;
            void refreshRef.current();
          }
          return;
        }
        setError(lastError instanceof Error ? lastError.message : 'Falha ao carregar');
        setStatus('error');
      }
    }

    void loadWithRetry();
    return () => {
      cancelled = true;
    };
  }, [applyPayload]);

  const runSearch = useCallback(async (raw: string, updateHistory: boolean) => {
    const query = raw.trim().replace(/\s+/g, ' ');
    if (query.length < SEARCH_QUERY_MIN_LENGTH || query.length > SEARCH_QUERY_MAX_LENGTH) {
      return;
    }

    const requestId = searchRequest.current + 1;
    searchRequest.current = requestId;
    setSearchQuery(query);
    setSearchStatus('loading');
    setSearchError(null);
    setHits([]);
    if (updateHistory) {
      writeSearchParam(query);
    }

    try {
      const payload = await searchNews(query);
      if (searchRequest.current !== requestId) {
        return;
      }
      setHits(payload.items);
      setSearchStatus(payload.items.length === 0 ? 'empty' : 'success');
    } catch (caught) {
      if (searchRequest.current !== requestId) {
        return;
      }
      setSearchError(caught instanceof Error ? caught.message : 'Falha ao buscar');
      setSearchStatus('error');
    }
  }, []);

  useEffect(() => {
    const initialQuery = readSearchParam();
    if (initialQuery) {
      void runSearch(initialQuery, false);
    }

    function onPopState(): void {
      const query = readSearchParam();
      if (!query) {
        searchRequest.current += 1;
        setSearchQuery('');
        setHits([]);
        setSearchError(null);
        setSearchStatus('idle');
        return;
      }
      void runSearch(query, false);
    }

    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [runSearch]);

  const load = useCallback(async () => {
    if (itemsRef.current.length === 0) {
      setStatus('loading');
    }
    setError(null);
    try {
      const payload = await listNews();
      if (payload.items.length === 0 && itemsRef.current.length > 0) {
        setStatus('success');
        return;
      }
      applyPayload(payload, true);
    } catch (caught) {
      if (itemsRef.current.length > 0) {
        setStatus('success');
        return;
      }
      setError(caught instanceof Error ? caught.message : 'Falha ao carregar');
      setStatus('error');
    }
  }, [applyPayload]);

  const refresh = useCallback(async () => {
    setRefreshing('all');
    setError(null);
    saveEditionCache(itemsRef.current, updatedAt, withoutAi);
    try {
      const payload = await refreshNews([...readIds].slice(-200));
      if (payload.items.length === 0) {
        setError('Os feeds não trouxeram notícia agora. A edição anterior foi mantida.');
        setStatus(itemsRef.current.length === 0 ? 'empty' : 'success');
        return;
      }
      applyPayload(payload, false);
    } catch (caught) {
      setError(refreshFailureMessage(caught, 'Falha ao atualizar'));
      setStatus((current) => (itemsRef.current.length === 0 ? 'error' : current));
    } finally {
      setRefreshing(null);
    }
  }, [applyPayload, readIds, updatedAt, withoutAi]);

  const refreshTopic = useCallback(
    async (topic: NewsTopic) => {
      setRefreshing(topic);
      setError(null);
      saveEditionCache(itemsRef.current, updatedAt, withoutAi);
      try {
        const payload = await refreshNews([...readIds].slice(-200), topic);
        const fresh = payload.items.filter((item) => item.topic === topic);
        if (fresh.length === 0) {
          setError('Essa editoria não trouxe notícia agora.');
          setStatus(itemsRef.current.length === 0 ? 'empty' : 'success');
          return;
        }
        applyPayload(
          { items: fresh, updatedAt: payload.updatedAt, withoutAi: payload.withoutAi },
          false,
        );
      } catch (caught) {
        setError(refreshFailureMessage(caught, 'Falha ao atualizar a editoria'));
        setStatus((current) => (itemsRef.current.length === 0 ? 'error' : current));
      } finally {
        setRefreshing(null);
      }
    },
    [applyPayload, readIds, updatedAt, withoutAi],
  );

  refreshRef.current = refresh;

  const clearSearch = useCallback(() => {
    searchRequest.current += 1;
    setSearchQuery('');
    setHits([]);
    setSearchError(null);
    setSearchStatus('idle');
    writeSearchParam('');
  }, []);

  const markRead = useCallback((item: NewsItem) => {
    setReadIds((current) => {
      const next = new Set(current);
      next.add(item.id);
      localStorage.setItem(READ_KEY, JSON.stringify([...next].slice(-200)));
      return next;
    });
    setReadHistory((current) => rememberReadItem(item, current));
  }, []);

  return {
    topics: NEWS_TOPICS,
    items,
    updatedAt,
    withoutAi,
    status,
    error,
    refreshing,
    readIds,
    readHistory,
    load,
    refresh,
    refreshTopic,
    markRead,
    searchQuery,
    hits,
    searchStatus,
    searchError,
    search: (query: string) => runSearch(query, true),
    clearSearch,
  };
}
