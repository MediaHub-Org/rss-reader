import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AppState, Article } from '../types';
import { selectArticles, store } from '../store/store';
import { getArticleRepo } from '../lib/repo';
import type { ListQuery } from '../lib/repo/types';
import { viewQuery } from '../lib/viewQuery';

export interface VisibleArticles {
  items: Article[];
  /** Ids for overlay navigation; native fills them lazily on first use. */
  ids: string[];
  total: number;
  unread: number;
  loading: boolean;
  hasMore: boolean;
  loadMore: () => void;
  /** Native only: resolve every id in the view when the reader needs them. */
  ensureIds: () => void;
}

const PAGE = 100;

interface NativePage {
  items: Article[];
  ids: string[];
  total: number;
  unread: number;
  hasMore: boolean;
  loading: boolean;
}

/**
 * The filtered, sorted list currently visible in the reading pane.
 *
 * The web build still filters the in-memory library synchronously, exactly as
 * before. The desktop build keeps only the pages it has fetched in memory and
 * asks SQLite for the rest, so a large library no longer has to cross IPC at
 * startup. The full id list is resolved only when the reader needs prev/next.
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
  // Only unread/starred views change membership when an article is read.
  const viewRevision = state.prefs.articleFilter === 'all' ? 0 : state.stateRevision;

  const [native, setNative] = useState<NativePage>({
    items: [],
    ids: [],
    total: 0,
    unread: 0,
    hasMore: false,
    loading: true,
  });
  const offset = useRef(0);
  const token = useRef(0);
  const firstLoad = useRef(true);
  const idsLoaded = useRef(false);
  const idsRequest = useRef<string | null>(null);

  const load = useCallback(
    async (reset: boolean) => {
      if (store.getBackend() !== 'native') return;
      const current = ++token.current;
      const base = JSON.parse(queryKey) as ListQuery;
      setNative((previous) => ({ ...previous, loading: true }));
      try {
        const repo = await getArticleRepo();
        const at = reset ? 0 : offset.current;
        const [page, unreadPage] = await Promise.all([
          repo.list({ ...base, offset: at, limit: PAGE }),
          reset
            ? repo.list({ ...base, unread: true, offset: 0, limit: 1 })
            : Promise.resolve(null),
        ]);
        if (current !== token.current) return;
        offset.current = at + page.items.length;
        store.cacheArticles(page.items);
        setNative((previous) => ({
          items: reset ? page.items : [...previous.items, ...page.items],
          ids: reset ? page.items.map((article) => article.id) : previous.ids,
          total: page.total,
          unread: unreadPage ? unreadPage.total : previous.unread,
          hasMore: offset.current < page.total,
          loading: false,
        }));
      } catch {
        if (current === token.current) {
          setNative((previous) => ({ ...previous, loading: false, hasMore: false }));
        }
      }
    },
    [queryKey]
  );

  /**
   * Refresh the pages already on screen after a read/star change, so the list
   * does not jump back to the first page.
   */
  const reloadWindow = useCallback(async () => {
    if (store.getBackend() !== 'native') return;
    const current = ++token.current;
    const base = JSON.parse(queryKey) as ListQuery;
    const limit = Math.max(PAGE, offset.current);
    setNative((previous) => ({ ...previous, loading: true }));
    try {
      const repo = await getArticleRepo();
      const [page, unreadPage, ids] = await Promise.all([
        repo.list({ ...base, offset: 0, limit }),
        repo.list({ ...base, unread: true, offset: 0, limit: 1 }),
        idsLoaded.current ? repo.ids(base) : Promise.resolve(null),
      ]);
      if (current !== token.current) return;
      offset.current = page.items.length;
      store.cacheArticles(page.items);
      setNative(() => ({
        items: page.items,
        ids: ids ?? page.items.map((article) => article.id),
        total: page.total,
        unread: unreadPage.total,
        hasMore: page.items.length < page.total,
        loading: false,
      }));
    } catch {
      if (current === token.current) {
        setNative((previous) => ({ ...previous, loading: false }));
      }
    }
  }, [queryKey]);

  /** Resolve the whole view once, only when the reader needs prev/next. */
  const ensureIds = useCallback(() => {
    if (store.getBackend() !== 'native' || idsLoaded.current) return;
    if (idsRequest.current === queryKey) return;
    idsRequest.current = queryKey;
    void (async () => {
      try {
        const repo = await getArticleRepo();
        const ids = await repo.ids(JSON.parse(queryKey) as ListQuery);
        if (idsRequest.current !== queryKey) return;
        idsLoaded.current = true;
        idsRequest.current = null;
        setNative((previous) => ({ ...previous, ids }));
      } catch {
        idsRequest.current = null;
      }
    })();
  }, [queryKey]);

  useEffect(() => {
    const delay = firstLoad.current ? 0 : 150;
    firstLoad.current = false;
    idsLoaded.current = false;
    idsRequest.current = null;
    const timer = setTimeout(() => {
      offset.current = 0;
      if (backend === 'native') void load(true);
    }, delay);
    return () => clearTimeout(timer);
  }, [backend, load, state.articlesRevision]);

  useEffect(() => {
    if (!viewRevision || backend !== 'native') return;
    const timer = setTimeout(() => void reloadWindow(), 150);
    return () => clearTimeout(timer);
  }, [viewRevision, backend, reloadWindow]);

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
      ensureIds: () => {},
    };
  }

  return {
    items: native.items,
    ids: native.ids,
    total: native.total,
    unread: native.unread,
    loading: native.loading,
    hasMore: native.hasMore,
    loadMore,
    ensureIds,
  };
}
