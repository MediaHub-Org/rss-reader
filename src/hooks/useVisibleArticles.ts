import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AppState, Article } from '../types';
import { selectArticles, store } from '../store/store';
import { getArticleRepo } from '../lib/repo';
import type { ListQuery } from '../lib/repo/types';
import { viewQuery } from '../lib/viewQuery';

export interface VisibleArticles {
  items: Article[];
  /** Every id in the current view, for overlay navigation and bulk actions. */
  ids: string[];
  total: number;
  unread: number;
  loading: boolean;
  hasMore: boolean;
  loadMore: () => void;
}

const PAGE = 100;

interface NativePage {
  items: Article[];
  ids: string[];
  total: number;
  hasMore: boolean;
  loading: boolean;
}

/**
 * The filtered, sorted list currently visible in the reading pane.
 *
 * The web build still filters the in-memory library synchronously, exactly as
 * before. The desktop build keeps only the pages it has fetched in memory and
 * asks SQLite for the rest, so a large library no longer has to cross IPC at
 * startup.
 */
export function useVisibleArticles(state: AppState): VisibleArticles {
  const backend = store.getBackend();
  const query = useMemo(
    () => viewQuery(state),
    [
      state.ui.activeFeedId,
      state.ui.sort,
      state.ui.query,
      state.ui.searchAllFeeds,
      state.prefs.articleFilter,
      state.prefs.searchCaseSensitive,
      state.prefs.searchFullText,
      state.prefs.searchRegex,
      state.prefs.hideDuplicates,
      state.feeds,
    ]
  );
  const queryKey = JSON.stringify(query);
  const stateRevision =
    state.prefs.articleFilter === 'all' ? 0 : state.stateRevision;

  const [native, setNative] = useState<NativePage>({
    items: [],
    ids: [],
    total: 0,
    hasMore: false,
    loading: true,
  });
  const offset = useRef(0);
  const token = useRef(0);
  const firstLoad = useRef(true);

  const load = useCallback(
    async (reset: boolean) => {
      if (store.getBackend() !== 'native') return;
      const current = ++token.current;
      setNative((previous) => ({ ...previous, loading: true }));
      try {
        const repo = await getArticleRepo();
        const base = JSON.parse(queryKey) as ListQuery;
        const at = reset ? 0 : offset.current;
        const [page, ids] = await Promise.all([
          repo.list({ ...base, offset: at, limit: PAGE }),
          reset ? repo.ids(base) : Promise.resolve(null),
        ]);
        if (current !== token.current) return;
        offset.current = at + page.items.length;
        store.cacheArticles(page.items);
        setNative((previous) => ({
          items: reset ? page.items : [...previous.items, ...page.items],
          ids: ids ?? previous.ids,
          total: page.total,
          hasMore: offset.current < page.total,
          loading: false,
        }));
      } catch {
        if (current === token.current) {
          setNative((previous) => ({ ...previous, loading: false, hasMore: false }));
        }
      }
    },
    [queryKey, state.articlesRevision, stateRevision]
  );

  useEffect(() => {
    const delay = firstLoad.current ? 0 : 150;
    firstLoad.current = false;
    const timer = setTimeout(() => {
      offset.current = 0;
      if (backend === 'native') void load(true);
    }, delay);
    return () => clearTimeout(timer);
  }, [backend, load]);

  const loadMore = useCallback(() => {
    if (!native.loading && native.hasMore) void load(false);
  }, [native.loading, native.hasMore, load]);

  const webItems = useMemo(
    () =>
      backend === 'web'
        ? selectArticles(state, {
            feedId: state.ui.activeFeedId,
            sort: state.ui.sort,
            query: state.ui.query,
            filter: state.prefs.articleFilter,
            caseSensitive: state.prefs.searchCaseSensitive,
            fullText: state.prefs.searchFullText,
            regex: state.prefs.searchRegex,
            searchAll: state.ui.searchAllFeeds,
          })
        : [],
    [
      backend,
      state.articles,
      state.feeds,
      state.readIds,
      state.starredIds,
      state.ui.activeFeedId,
      state.ui.sort,
      state.ui.query,
      state.ui.searchAllFeeds,
      state.prefs.articleFilter,
      state.prefs.searchCaseSensitive,
      state.prefs.searchFullText,
      state.prefs.searchRegex,
      state.prefs.hideDuplicates,
    ]
  );

  if (backend === 'web') {
    return {
      items: webItems,
      ids: webItems.map((article) => article.id),
      total: webItems.length,
      unread: webItems.reduce(
        (sum, article) => (state.readIds[article.id] ? sum : sum + 1),
        0
      ),
      loading: false,
      hasMore: false,
      loadMore: () => {},
    };
  }

  return {
    items: native.items,
    ids: native.ids,
    total: native.total,
    unread: native.ids.reduce(
      (sum, id) => (state.readIds[id] ? sum : sum + 1),
      0
    ),
    loading: native.loading,
    hasMore: native.hasMore,
    loadMore,
  };
}
