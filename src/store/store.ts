import type {
  AppState,
  Article,
  ArticleFilter,
  ArticleRule,
  Feed,
  FeedState,
  Preferences,
  SortMode,
  Toast,
  ToastKind,
} from '../types';
import {
  ALL_FEEDS,
  DEFAULT_PREFERENCES,
  folderNameFromViewId,
  folderViewId,
} from '../types';
import { feedIdForUrl, FeedParseError } from '../lib/feedParser';
import { resolveImportedFeedId, isFeedId } from '../lib/feedId';
import { isRetryDue, retryDelayMs } from '../lib/backoff';
import { fetchFeedArticles, FeedFetchError } from '../lib/fetchFeed';
import { queueNewArticles } from '../lib/notifications';
import { collapseDuplicates } from '../lib/dupe';
import { articleMatches } from '../lib/search';
import { clampFutureDates } from '../lib/articleDates';
import { plural, resolveLocale, setLocale, t } from '../lib/i18n';
import { applyRulesToArticles, idMap } from '../lib/rules';
import { normalizeFeedUrl } from '../lib/url';
import { aboveRetentionCut, nextRetentionCut } from '../lib/retention';
import { getArticleRepo } from '../lib/repo';
import { migrateFromIndexedDb } from '../lib/repo/migrate';
import { WebArticleRepo } from '../lib/repo/web';
import type { ArticleRepo } from '../lib/repo/types';
import {
  loadFeeds,
  loadFolders,
  loadPreferences,
  loadRules,
  saveFeeds,
  saveFolders,
  savePreferences,
  saveReadIds,
  saveRules,
  saveStarredIds,
} from '../lib/storage';

const HYDRATED_ARTICLE_LIMIT = 500;
const REFRESH_STAGGER_MS = 250;
const REFRESH_CONCURRENCY = 8;
/** Show a progress toast when a bulk read/unread write spans several batches. */
const BULK_PROGRESS_AT = 1000;

let toastSeq = 0;

function initialState(): AppState {
  return {
    feeds: [],
    folders: [],
    articles: {},
    feedCounts: {},
    articlesRevision: 0,
    stateRevision: 0,
    feedState: {},
    readIds: {},
    starredIds: {},
    rules: [],
    prefs: { ...DEFAULT_PREFERENCES },
    ui: {
      activeFeedId: ALL_FEEDS,
      activeArticleId: null,
      sort: 'date-desc',
      query: '',
      searchAllFeeds: false,
      sidebarOpen: false,
    },
    toasts: [],
    hydrated: false,
  };
}

export interface ActionResult {
  ok: boolean;
  message?: string;
}

/**
 * Plain, framework-agnostic store exposed to React through useSyncExternalStore.
 * Keeping state outside React means persistence and background refresh don't
 * depend on component lifetimes.
 */
export class Store {
  private state: AppState = initialState();
  private listeners = new Set<() => void>();
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private mediaQuery: MediaQueryList | null = null;
  private hydrationStarted = false;
  /** Feed ids with a request in flight, to avoid duplicate refreshes. */
  private refreshing = new Set<string>();
  /** Article/read/star persistence. Set once hydration has picked a backend. */
  private repo: ArticleRepo | null = null;
  /** Debounced copy of read/star state for the IndexedDB rollback path. */
  private mirrorTimer: ReturnType<typeof setTimeout> | null = null;
  /** Debounced sidebar-count refresh after bulk changes. */
  private countsTimer: ReturnType<typeof setTimeout> | null = null;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): AppState => this.state;

  private update(patch: Partial<AppState>): void {
    this.state = { ...this.state, ...patch };
    this.listeners.forEach((listener) => listener());
  }

  private schedulePersist(): void {
    if (this.persistTimer) clearTimeout(this.persistTimer);
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      saveFeeds(this.state.feeds);
      saveFolders(this.state.folders);
      saveRules(this.state.rules);
      savePreferences(this.state.prefs);
    }, 400);
  }

  /**
   * Native storage is authoritative, but keeping the old localStorage maps
   * current means `rss-reader:store=web` (or a failed desktop database) still
   * opens with the latest read/star state instead of a stale copy.
   */
  private mirrorNativeState(): void {
    if (this.repo?.backend !== 'native') return;
    if (this.mirrorTimer) clearTimeout(this.mirrorTimer);
    this.mirrorTimer = setTimeout(() => {
      this.mirrorTimer = null;
      saveReadIds(this.state.readIds);
      saveStarredIds(this.state.starredIds);
    }, 400);
  }

  /** Which storage backend this launch picked. */
  getBackend(): 'web' | 'native' {
    return this.repo?.backend ?? 'web';
  }

  /** The adapter actually in use (web after a failed native start). */
  currentRepo(): ArticleRepo | null {
    return this.repo;
  }

  notify(kind: ToastKind, text: string): void {
    const toast: Toast = { id: ++toastSeq, kind, text };
    // Never stack notifications: show only the latest one and auto-close it.
    this.update({ toasts: [toast] });
    setTimeout(() => this.dismissToast(toast.id), 3500);
  }

  dismissToast(id: number): void {
    if (!this.state.toasts.some((t) => t.id === id)) return;
    this.update({ toasts: this.state.toasts.filter((t) => t.id !== id) });
  }

  /* --------------------------------- theme -------------------------------- */

  applyPreferences(prefs: Preferences): void {
    const root = document.documentElement;
    const dark =
      prefs.theme === 'dark' ||
      (prefs.theme === 'system' &&
        typeof window !== 'undefined' &&
        window.matchMedia('(prefers-color-scheme: dark)').matches);

    root.dataset.theme = dark ? 'dark' : 'light';
    root.dataset.density = prefs.density;
    root.dataset.fontSize = prefs.fontSize;
    root.dataset.readerFont = prefs.readerFont;
    setLocale(resolveLocale(prefs.language));
    document.documentElement.style.colorScheme = dark ? 'dark' : 'light';

    if (prefs.theme === 'system' && !this.mediaQuery && typeof window !== 'undefined') {
      this.mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
      this.mediaQuery.addEventListener('change', () => {
        this.applyPreferences(this.state.prefs);
      });
    }
  }

  setPreferences(patch: Partial<Preferences>): void {
    const prefs = { ...this.state.prefs, ...patch };
    this.update({ prefs });
    this.applyPreferences(prefs);
    savePreferences(prefs);
  }

  /** Toggle notifications for one feed; returns the new muted state. */
  toggleMutedFeed(feedId: string): boolean {
    const muted = new Set(this.state.prefs.mutedFeedIds);
    const nowMuted = !muted.has(feedId);
    if (nowMuted) muted.add(feedId);
    else muted.delete(feedId);
    this.setPreferences({ mutedFeedIds: [...muted] });
    return nowMuted;
  }

  /* ------------------------------- hydration ------------------------------ */

  async hydrate(): Promise<void> {
    // React StrictMode mounts effects twice; only ever hydrate (and refresh) once.
    if (this.hydrationStarted) return;
    this.hydrationStarted = true;

    const prefs = loadPreferences();
    const feeds = loadFeeds();
    const folders = loadFolders();
    const rules = loadRules();

    const repo = await getArticleRepo();
    let activeRepo: ArticleRepo = repo;
    let readIds: Record<string, true> = {};
    let starredIds: Record<string, true> = {};
    let cached: Record<string, Article[]> = {};
    let feedCounts: Record<string, { total: number; unread: number }> = {};

    try {
      await activeRepo.init();
      if (activeRepo.backend === 'native') {
        await migrateFromIndexedDb(
          activeRepo,
          new Set(feeds.map((feed) => feed.id))
        );
      }
      [readIds, starredIds] = await Promise.all([
        activeRepo.readIds(),
        activeRepo.starredIds(),
      ]);
      if (activeRepo.backend === 'native') {
        feedCounts = await activeRepo.counts();
      } else {
        cached = await activeRepo.exportAll();
      }
    } catch (err) {
      // Keep the app usable: the previous cache is still in IndexedDB, and the
      // native marker was not written, so the next launch retries SQLite.
      console.error('Could not open the native article store', err);
      try {
        // Leave the reason on disk for the next launch to read.
        await activeRepo.setMeta('migration_error', String(err));
      } catch {
        /* if even meta cannot be written, the toast is the only report */
      }
      activeRepo = new WebArticleRepo();
      await activeRepo.init();
      [readIds, starredIds] = await Promise.all([
        activeRepo.readIds(),
        activeRepo.starredIds(),
      ]);
      cached = await activeRepo.exportAll();
      feedCounts = {};
      this.notify(
        'error',
        t('Could not open the desktop library. Using the previous article cache.')
      );
    }
    this.repo = activeRepo;

    this.update({ prefs, feeds, folders, readIds, starredIds, rules });
    this.applyPreferences(prefs);

    const known = new Set(feeds.map((f) => f.id));
    const articles: Record<string, Article[]> = {};
    const repaired: Array<[string, Article[]]> = [];
    const now = Date.now();
    for (const [feedId, list] of Object.entries(cached)) {
      if (!known.has(feedId)) continue;
      const normalized = clampFutureDates(list, now);
      if (normalized !== list) repaired.push([feedId, normalized]);
      articles[feedId] = normalized;
    }
    if (repaired.length) {
      void Promise.all(repaired.map(([feedId, list]) => activeRepo.upsert(feedId, list, 'replace')));
    }

    const feedState: Record<string, FeedState> = {};
    for (const feed of feeds) {
      const count =
        activeRepo.backend === 'native'
          ? (feedCounts[feed.id]?.total ?? 0)
          : (articles[feed.id]?.length ?? 0);
      feedState[feed.id] = { status: count ? 'ok' : 'idle', articleCount: count };
    }

    this.update({ articles, feedState, feedCounts, hydrated: true });
    this.mirrorNativeState();

    if (feeds.length && prefs.refreshInterval !== 'manual') {
      await this.refreshAll({ silent: true });
    }
  }

  /* --------------------------- paged view support -------------------------- */

  /** Add page items to the small in-memory cache used by the reader overlay. */
  cacheArticles(articles: Article[], options: { replaceFeed?: boolean } = {}): void {
    if (!articles.length) return;
    const next: Record<string, Article[]> = { ...this.state.articles };
    const byFeed = new Map<string, Map<string, Article>>();
    for (const article of articles) {
      let bucket = byFeed.get(article.feedId);
      if (!bucket) {
        bucket = new Map(
          (options.replaceFeed ? [] : (next[article.feedId] ?? [])).map(
            (item) => [item.id, item] as const
          )
        );
        byFeed.set(article.feedId, bucket);
      }
      bucket.set(article.id, article);
    }
    for (const [feedId, bucket] of byFeed) {
      next[feedId] = [...bucket.values()];
    }
    this.update({ articles: next });
  }

  /** Streaming restore for the web/PWA backend: write one batch at a time. */
  async upsertStreamedArticles(
    feedId: string,
    articles: Article[],
    replaceFeed: boolean
  ): Promise<void> {
    await this.repo?.upsert(feedId, articles, replaceFeed ? 'replace' : 'merge');
    if (articles.length) {
      this.cacheArticles(articles, { replaceFeed });
    } else if (replaceFeed) {
      const next = { ...this.state.articles };
      delete next[feedId];
      this.update({ articles: next });
    }
    this.update({ articlesRevision: this.state.articlesRevision + 1 });
  }

  async beginStagedRestore(): Promise<void> {
    await this.repo?.beginRestore?.();
  }

  async stageRestoreBatch(feedId: string, articles: Article[]): Promise<void> {
    await this.repo?.stageRestore?.(feedId, articles);
  }

  finishStreamedRestore(): void {
    this.update({ articlesRevision: this.state.articlesRevision + 1 });
    this.scheduleFeedCounts();
    this.schedulePersist();
  }

  /** Load one article on demand (opening a link from history, for example). */
  async ensureArticle(id: string): Promise<Article | null> {
    for (const list of Object.values(this.state.articles)) {
      const found = list.find((article) => article.id === id);
      if (found) return found;
    }
    const article = await this.repo?.get(id);
    if (article) this.cacheArticles([article]);
    return article ?? null;
  }

  /** Full article cache for a backup export, independent of what is paged in. */
  async exportAllArticles(): Promise<Record<string, Article[]>> {
    return this.repo ? this.repo.exportAll() : this.state.articles;
  }

  private async refreshFeedCounts(): Promise<void> {
    if (this.repo?.backend !== 'native') return;
    try {
      this.update({ feedCounts: await this.repo.counts() });
    } catch {
      /* counts are advisory; the view still works */
    }
  }

  /** Refresh sidebar counts once after a burst of refreshes. */
  private scheduleFeedCounts(): void {
    if (this.repo?.backend !== 'native') return;
    if (this.countsTimer) clearTimeout(this.countsTimer);
    this.countsTimer = setTimeout(() => {
      this.countsTimer = null;
      void this.refreshFeedCounts();
    }, 300);
  }

  /* -------------------------------- feeds --------------------------------- */

  private setFeedState(feedId: string, patch: Partial<FeedState>): void {
    const current: FeedState = this.state.feedState[feedId] ?? { status: 'idle', articleCount: 0 };
    this.update({
      feedState: { ...this.state.feedState, [feedId]: { ...current, ...patch } },
    });
  }

  async addFeed(rawUrl: string, folder?: string): Promise<ActionResult> {
    const validated = normalizeFeedUrl(rawUrl);
    if (!validated.ok) return { ok: false, message: validated.error };

    const url = validated.url;
    const feedId = feedIdForUrl(url);
    if (this.state.feeds.some((f) => f.id === feedId || f.url === url)) {
      return { ok: false, message: t('You are already subscribed to that feed.') };
    }

    const folderName = folder?.trim() || undefined;
    const placeholder: Feed = {
      id: feedId,
      url,
      title: url.replace(/^https?:\/\//, '').slice(0, 60),
      folder: folderName,
      addedAt: Date.now(),
    };
    this.update({
      feeds: [...this.state.feeds, placeholder],
      feedState: { ...this.state.feedState, [feedId]: { status: 'loading', articleCount: 0 } },
    });

    try {
      const result = await fetchFeedArticles(
        url,
        feedId,
        this.state.prefs.youtubeApiKey
      );
      if (result.notModified) {
        throw new FeedFetchError('The feed was not modified.');
      }
      const { parsed, finalUrl } = result;
      const feed: Feed = {
        ...placeholder,
        url,
        title: parsed.feed.title || placeholder.title,
        siteUrl: parsed.feed.siteUrl,
        description: parsed.feed.description,
        iconUrl: parsed.feed.iconUrl,
        etag: result.etag,
        lastModified: result.lastModified,
        failures: undefined,
        nextRetryAt: undefined,
      };

      const applied = applyRulesToArticles(parsed.articles, this.state.rules, [
        ...this.state.feeds,
        feed,
      ]);

      if (this.repo?.backend === 'native') {
        // Make the first page available before bumping the view revision.
        await this.repo.upsert(feedId, parsed.articles, 'replace');
      }

      this.update({
        feeds: this.state.feeds.map((f) => (f.id === feedId ? feed : f)),
        articles:
          this.repo?.backend === 'native'
            ? this.state.articles
            : { ...this.state.articles, [feedId]: parsed.articles },
        articlesRevision:
          this.repo?.backend === 'native'
            ? this.state.articlesRevision + 1
            : this.state.articlesRevision,
        readIds: applied.readIds.length
          ? { ...this.state.readIds, ...idMap(applied.readIds) }
          : this.state.readIds,
        starredIds: applied.starredIds.length
          ? { ...this.state.starredIds, ...idMap(applied.starredIds) }
          : this.state.starredIds,
        feedState: {
          ...this.state.feedState,
          [feedId]: {
            status: 'ok',
            articleCount: parsed.articles.length,
            updatedAt: Date.now(),
          },
        },
      });
      if (finalUrl !== url) this.trackAlternate(url, finalUrl);
      this.schedulePersist();
      if (this.repo?.backend !== 'native') {
        void this.repo?.upsert(feedId, parsed.articles, 'replace');
      }
      this.scheduleFeedCounts();
      return { ok: true, message: t('Subscribed to “{name}”', { name: feed.title }) };
    } catch (err) {
      const message =
        err instanceof FeedParseError || err instanceof FeedFetchError
          ? err.message
          : t('Something went wrong while reading that feed.');
      // Roll back: a feed that never loaded has no place in the list.
      this.update({
        feeds: this.state.feeds.filter((f) => f.id !== feedId),
        feedState: Object.fromEntries(
          Object.entries(this.state.feedState).filter(([id]) => id !== feedId)
        ),
        articles: Object.fromEntries(
          Object.entries(this.state.articles).filter(([id]) => id !== feedId)
        ),
      });
      return { ok: false, message };
    }
  }

  /** Remember a redirect target (e.g. homepage → feed) for future refreshes. */
  private trackAlternate(original: string, finalUrl: string): void {
    if (finalUrl === original) return;
    this.update({
      feeds: this.state.feeds.map((f) => (f.url === original ? { ...f, url: finalUrl } : f)),
    });
    this.schedulePersist();
  }

  async refreshFeed(
    feedId: string,
    options: { silent?: boolean; force?: boolean; notify?: boolean } = {}
  ): Promise<void> {
    const feed = this.state.feeds.find((f) => f.id === feedId);
    if (!feed) return;
    if (!options.force && !isRetryDue(feed)) return;
    if (this.refreshing.has(feedId)) return;

    this.refreshing.add(feedId);
    this.setFeedState(feedId, { status: 'loading' });
    try {
      const result = await fetchFeedArticles(
        feed.url,
        feedId,
        this.state.prefs.youtubeApiKey,
        { etag: feed.etag, lastModified: feed.lastModified }
      );
      // The feed may have been removed while the request was in flight.
      if (!this.state.feeds.some((f) => f.id === feedId)) return;
      const now = Date.now();

      if (result.notModified) {
        this.update({
          feeds: this.state.feeds.map((f) =>
            f.id === feedId
              ? {
                  ...f,
                  etag: result.etag ?? f.etag,
                  lastModified: result.lastModified ?? f.lastModified,
                  failures: 0,
                  nextRetryAt: undefined,
                }
              : f
          ),
          feedState: {
            ...this.state.feedState,
            [feedId]: {
              status: 'ok',
              updatedAt: now,
              articleCount:
                this.repo?.backend === 'native'
                  ? (this.state.feedCounts[feedId]?.total ?? 0)
                  : (this.state.articles[feedId] ?? []).length,
            },
          },
        });
        this.schedulePersist();
        return;
      }

      const parsed = result.parsed;
      const native = this.repo?.backend === 'native';
      // Retention already dropped anything at or below the feed's cut; do not
      // take it back from the feed on the next refresh.
      const candidates = aboveRetentionCut(parsed.articles, feed.prunedBefore);
      let truncated: Article[] = [];
      let incoming: Article[] = [];
      let added = 0;

      if (native) {
        const known = new Set(
          this.repo!.existingIds
            ? await this.repo!.existingIds(
                feedId,
                candidates.map((article) => article.id)
              )
            : await this.repo!.ids({ feedIds: [feedId] })
        );
        incoming = candidates.filter((article) => !known.has(article.id));
        added = incoming.length;
      } else {
        const existing = clampFutureDates(this.state.articles[feedId] ?? [], Date.now());
        const seen = new Set(existing.map((a) => a.id));
        const merged = [...existing];
        for (const article of candidates) {
          if (!seen.has(article.id)) {
            seen.add(article.id);
            merged.push(article);
            incoming.push(article);
            added++;
          }
        }
        merged.sort((a, b) => b.publishedAt - a.publishedAt);
        truncated = merged.slice(0, HYDRATED_ARTICLE_LIMIT);
      }

      const applied = applyRulesToArticles(incoming, this.state.rules, this.state.feeds);
      if (native) {
        // Write first so the paged view cannot refetch an older snapshot.
        await this.repo!.upsert(feedId, candidates, 'merge');
      }
      this.update({
        articles: native
          ? this.state.articles
          : { ...this.state.articles, [feedId]: truncated },
        articlesRevision:
          native && !options.silent
            ? this.state.articlesRevision + 1
            : this.state.articlesRevision,
        readIds: applied.readIds.length
          ? { ...this.state.readIds, ...idMap(applied.readIds) }
          : this.state.readIds,
        starredIds: applied.starredIds.length
          ? { ...this.state.starredIds, ...idMap(applied.starredIds) }
          : this.state.starredIds,
        feedState: {
          ...this.state.feedState,
          [feedId]: {
            status: 'ok',
            updatedAt: now,
            articleCount: native
              ? (this.state.feedCounts[feedId]?.total ?? 0) + added
              : truncated.length,
          },
        },
        feeds: this.state.feeds.map((f) =>
          f.id === feedId
            ? {
                ...f,
                title: f.title.startsWith('http') ? parsed.feed.title : f.title,
                siteUrl: f.siteUrl ?? parsed.feed.siteUrl,
                iconUrl: f.iconUrl ?? parsed.feed.iconUrl,
                description: f.description ?? parsed.feed.description,
                etag: result.etag,
                lastModified: result.lastModified,
                failures: 0,
                nextRetryAt: undefined,
              }
            : f
        ),
      });
      if (native) {
        this.scheduleFeedCounts();
      } else {
        await this.repo?.upsert(feedId, truncated, 'replace');
      }
      await this.pruneFeed(feedId);
      this.schedulePersist();
      if (options.notify && added > 0) {
        queueNewArticles({
          feedId,
          feedTitle: parsed.feed.title || feed.title,
          count: added,
          enabled: this.state.prefs.notifyNewArticles,
          muted: this.state.prefs.mutedFeedIds.includes(feedId),
        });
      }
    } catch (err) {
      // Do not recreate error state for a feed removed during the request.
      if (!this.state.feeds.some((f) => f.id === feedId)) return;
      const message =
        err instanceof FeedFetchError || err instanceof FeedParseError
          ? err.message
          : t('Refresh failed.');
      const current = this.state.feeds.find((f) => f.id === feedId);
      const failures = (current?.failures ?? 0) + 1;
      const nextRetryAt = Date.now() + retryDelayMs(failures);
      this.update({
        feeds: this.state.feeds.map((f) =>
          f.id === feedId ? { ...f, failures, nextRetryAt } : f
        ),
        feedState: {
          ...this.state.feedState,
          [feedId]: {
            status: 'error',
            message,
            updatedAt: Date.now(),
            articleCount: (this.state.articles[feedId] ?? []).length,
            failures,
            nextRetryAt,
          },
        },
      });
      this.schedulePersist();
      if (!options.silent) this.notify('error', message);
    } finally {
      this.refreshing.delete(feedId);
    }
  }

  /** Apply a feed's retention limit after a refresh, keeping starred items. */
  private async pruneFeed(feedId: string): Promise<void> {
    const feed = this.state.feeds.find((entry) => entry.id === feedId);
    const keep = feed?.keepLimit ?? 0;
    if (keep <= 0) return;
    const result = await this.repo?.prune(feedId, keep);
    if (!result || !result.removed) return;

    const prunedBefore = nextRetentionCut(feed?.prunedBefore, result);
    const list = this.state.articles[feedId] ?? [];
    const sorted = [...list].sort((a, b) => b.publishedAt - a.publishedAt);
    const kept = new Set(sorted.slice(0, keep).map((article) => article.id));
    for (const article of list) {
      if (this.state.starredIds[article.id]) kept.add(article.id);
    }
    const next = list.filter((article) => kept.has(article.id));
    const changed = next.length !== list.length;

    const current: FeedState =
      this.state.feedState[feedId] ?? { status: 'idle', articleCount: 0 };
    this.update({
      ...(changed
        ? {
            articles: { ...this.state.articles, [feedId]: next },
            articlesRevision: this.state.articlesRevision + 1,
            feedState: {
              ...this.state.feedState,
              [feedId]: { ...current, articleCount: next.length },
            },
          }
        : {}),
      feeds:
        prunedBefore !== undefined && prunedBefore !== feed?.prunedBefore
          ? this.state.feeds.map((entry) =>
              entry.id === feedId ? { ...entry, prunedBefore } : entry
            )
          : this.state.feeds,
    });
    this.schedulePersist();
    if (changed) this.scheduleFeedCounts();
  }

  async refreshAll(options: {
    silent?: boolean;
    force?: boolean;
    notify?: boolean;
  } = {}): Promise<void> {
    const now = Date.now();
    const feeds = this.state.feeds.filter((feed) => options.force || isRetryDue(feed, now));
    if (!feeds.length) return;

    // Bounded pool: a large subscription list must not open dozens of sockets
    // at once. Each worker takes the next feed as soon as it is free.
    const queue = [...feeds];
    const workers = Array.from(
      { length: Math.min(REFRESH_CONCURRENCY, queue.length) },
      async () => {
        for (let feed = queue.shift(); feed; feed = queue.shift()) {
          await this.refreshFeed(feed.id, {
            silent: true,
            force: options.force,
            notify: options.notify,
          });
        }
      }
    );
    await Promise.all(workers);
    if (!options.silent) this.notify('success', t('Feeds updated'));
  }

  removeFeed(feedId: string): void {
    const feed = this.state.feeds.find((f) => f.id === feedId);
    if (!feed) return;
    this.removeFeeds([feedId], { silent: true });
    this.notify('success', t('Unsubscribed from “{name}”', { name: feed.title }));
  }

  /**
   * Bulk-remove any set of feeds (one, several, all, or an entire folder) in a
   * single state update and clean up their cached articles.
   */
  removeFeeds(feedIds: string[], options: { silent?: boolean } = {}): number {
    const toRemove = new Set(feedIds);
    const remaining = this.state.feeds.filter((f) => !toRemove.has(f.id));
    const removedCount = this.state.feeds.length - remaining.length;
    if (removedCount === 0) return 0;

    const articles = { ...this.state.articles };
    const feedState = { ...this.state.feedState };
    const starred = { ...this.state.starredIds };
    const read = { ...this.state.readIds };
    const removedPrefixes = [...toRemove].map((id) => `${id}-`);

    // Article ids are always `${feedId}-${hash}`; scanning by prefix also
    // clears state for older cached articles that are no longer hydrated.
    for (const key of Object.keys(starred)) {
      if (removedPrefixes.some((prefix) => key.startsWith(prefix))) delete starred[key];
    }
    for (const key of Object.keys(read)) {
      if (removedPrefixes.some((prefix) => key.startsWith(prefix))) delete read[key];
    }
    for (const id of toRemove) {
      delete articles[id];
      delete feedState[id];
      void this.repo?.removeFeed(id);
    }

    const removedStarred = Object.keys(starred).length !== Object.keys(this.state.starredIds).length;
    const removedRead = Object.keys(read).length !== Object.keys(this.state.readIds).length;
    const rules = this.state.rules.filter(
      (rule) => ![...toRemove].some((id) => rule.scope === `feed:${id}`)
    );

    const activeFolder = folderNameFromViewId(this.state.ui.activeFeedId);    const activeGone =
      this.state.ui.activeFeedId !== null &&
      (toRemove.has(this.state.ui.activeFeedId) ||
        (activeFolder !== null &&
          !remaining.some((f) => f.folder === activeFolder) &&
          !this.state.folders.includes(activeFolder)));

    this.update({
      feeds: remaining,
      articles,
      articlesRevision: this.state.articlesRevision + 1,
      stateRevision: this.state.stateRevision + 1,
      feedState,
      readIds: removedRead ? read : this.state.readIds,
      starredIds: removedStarred ? starred : this.state.starredIds,
      rules: rules.length !== this.state.rules.length ? rules : this.state.rules,
      ui: activeGone
        ? { ...this.state.ui, activeFeedId: ALL_FEEDS, activeArticleId: null }
        : this.state.ui,
    });
    this.scheduleFeedCounts();
    this.schedulePersist();

    const muted = this.state.prefs.mutedFeedIds;
    const nextMuted = muted.filter((id) => !toRemove.has(id));
    if (nextMuted.length !== muted.length) {
      this.setPreferences({ mutedFeedIds: nextMuted });
    }

    if (!options.silent) {
      this.notify(
        'success',
        plural(removedCount, 'Removed {count} feed', 'Removed {count} feeds')
      );
    }
    return removedCount;
  }

  /**
   * Create an empty folder, so it shows in the sidebar before any feed is
   * put in it. Adding a feed to a folder name that doesn't exist yet (via
   * addFeed/updateFeed) already makes it show up on its own -- this is only
   * for the "start empty, add feeds later" order.
   */
  createFolder(name: string): ActionResult {
    const target = name.trim();
    if (!target) return { ok: false, message: t('Folder name cannot be empty.') };
    const exists =
      this.state.folders.includes(target) || this.state.feeds.some((f) => f.folder?.trim() === target);
    if (exists) return { ok: false, message: t('A folder named “{name}” already exists.', { name: target }) };

    this.update({ folders: [...this.state.folders, target] });
    this.schedulePersist();
    return { ok: true };
  }

  /** Delete a folder: every feed inside it (if any), and the empty-folder record itself. */
  removeFolder(folderName: string): number {
    const target = folderName.trim();
    const ids = this.state.feeds
      .filter((f) => (f.folder?.trim() ?? '') === target)
      .map((f) => f.id);
    const hadEmptyRecord = this.state.folders.includes(target);
    const removed = ids.length ? this.removeFeeds(ids, { silent: true }) : 0;

    // removeFeeds leaves a folder view alone while the explicit empty-folder
    // record still exists, so re-check after both removals and fall back to
    // "All articles" rather than leaving the sidebar on a folder that's gone.
    const stillActive = folderNameFromViewId(this.state.ui.activeFeedId) === target;
    if (hadEmptyRecord || stillActive) {
      this.update({
        folders: hadEmptyRecord
          ? this.state.folders.filter((f) => f !== target)
          : this.state.folders,
        ui: stillActive
          ? { ...this.state.ui, activeFeedId: ALL_FEEDS, activeArticleId: null }
          : this.state.ui,
      });
      this.schedulePersist();
    }

    if (this.state.prefs.collapsedFolders.includes(target)) {
      this.setPreferences({
        collapsedFolders: this.state.prefs.collapsedFolders.filter((name) => name !== target),
      });
    }

    if (removed > 0 || hadEmptyRecord) {
      this.notify(
        'success',
        removed > 0
          ? t('Removed folder “{name}” ({count} feeds)', { name: target, count: removed })
          : t('Removed folder “{name}”', { name: target })
      );
    }
    return removed;
  }

  /**
   * Edit a feed's display name, folder and source URL in place.
   *
   * The feed id is kept when the URL changes so rules and folder membership
   * survive. Cached articles and their read/starred state are dropped because
   * they belong to the old source; the new URL is fetched immediately.
   */
  async updateFeed(
    feedId: string,
    changes: { title: string; url: string; folder?: string; keepLimit?: number }
  ): Promise<ActionResult> {
    const feed = this.state.feeds.find((f) => f.id === feedId);
    if (!feed) return { ok: false, message: t('Feed not found.') };

    const title = changes.title.trim();
    if (!title) return { ok: false, message: t('Feed name cannot be empty.') };

    const validated = normalizeFeedUrl(changes.url);
    if (!validated.ok) return { ok: false, message: validated.error };
    const url = validated.url;
    const folder = changes.folder?.trim() || undefined;
    const keepLimit =
      typeof changes.keepLimit === 'number' && changes.keepLimit > 0
        ? Math.floor(changes.keepLimit)
        : undefined;
    const limitChanged = (feed.keepLimit ?? undefined) !== keepLimit;
    const urlChanged = url !== feed.url;

    const duplicate = this.state.feeds.some(
      (other) =>
        other.id !== feedId &&
        (other.url === url || other.id === feedIdForUrl(url))
    );
    if (duplicate) return { ok: false, message: t('Another source already uses that feed URL.') };

    if (
      !urlChanged &&
      title === feed.title &&
      (feed.folder?.trim() || undefined) === folder &&
      !limitChanged
    ) {
      return { ok: true };
    }

    if (!urlChanged) {
      this.update({
        feeds: this.state.feeds.map((f) =>
          f.id === feedId
            ? {
                ...f,
                title,
                folder,
                keepLimit,
                ...(limitChanged ? { prunedBefore: undefined } : {}),
              }
            : f
        ),
      });
      if (limitChanged) void this.pruneFeed(feedId);
      this.schedulePersist();
      this.notify('success', t('Feed updated'));
      return { ok: true };
    }

    const articles = { ...this.state.articles };
    delete articles[feedId];
    const read = { ...this.state.readIds };
    const starred = { ...this.state.starredIds };
    const prefix = `${feedId}-`;
    for (const key of Object.keys(read)) {
      if (key.startsWith(prefix)) delete read[key];
    }
    for (const key of Object.keys(starred)) {
      if (key.startsWith(prefix)) delete starred[key];
    }

    this.update({
      feeds: this.state.feeds.map((f) =>
        f.id === feedId
          ? {
              ...f,
              title,
              url,
              folder,
              keepLimit,
              siteUrl: undefined,
              iconUrl: undefined,
              description: undefined,
              etag: undefined,
              lastModified: undefined,
              failures: undefined,
              nextRetryAt: undefined,
              prunedBefore: undefined,
            }
          : f
      ),
      articles,
      readIds: read,
      starredIds: starred,
      feedState: {
        ...this.state.feedState,
        [feedId]: { status: 'loading', articleCount: 0 },
      },
    });
    this.schedulePersist();
    void this.repo?.removeFeed(feedId);
    this.notify('success', t('Feed updated — reloading…'));
    await this.refreshFeed(feedId, { force: true, notify: true });
    return { ok: true };
  }

  /** Move a feed into a different folder, or ungroup it with `folder: undefined`. */
  moveFeedToFolder(feedId: string, folder: string | undefined): ActionResult {
    const feed = this.state.feeds.find((f) => f.id === feedId);
    if (!feed) return { ok: false, message: t('Feed not found.') };
    const next = folder?.trim() || undefined;
    if ((feed.folder?.trim() || undefined) === next) return { ok: true };

    this.update({
      feeds: this.state.feeds.map((f) => (f.id === feedId ? { ...f, folder: next } : f)),
    });
    this.schedulePersist();
    return { ok: true };
  }

  /**
   * Move several feeds at once, in a single state update. Feeds already in the
   * destination are skipped, so the return value is the number that changed.
   */
  moveFeedsToFolder(feedIds: string[], folder: string | undefined): number {
    const next = folder?.trim() || undefined;
    const targets = new Set(feedIds);
    let changed = 0;

    const feeds = this.state.feeds.map((feed) => {
      if (!targets.has(feed.id)) return feed;
      if ((feed.folder?.trim() || undefined) === next) return feed;
      changed += 1;
      return { ...feed, folder: next };
    });

    if (!changed) return 0;
    this.update({ feeds });
    this.schedulePersist();
    return changed;
  }

  /**
   * Merge folders: every feed in `sources` moves to `target` (or becomes
   * ungrouped when it is undefined) and the source folder records disappear.
   * One update, one notification.
   */
  mergeFolders(
    sources: string[],
    target: string | undefined
  ): { feeds: number; folders: number } {
    const next = target?.trim() || undefined;
    const sourceSet = new Set(
      sources.map((name) => name.trim()).filter((name) => name && name !== next)
    );
    if (!sourceSet.size) return { feeds: 0, folders: 0 };

    let moved = 0;
    const feeds = this.state.feeds.map((feed) => {
      if (!sourceSet.has(feed.folder?.trim() ?? '')) return feed;
      moved += 1;
      return { ...feed, folder: next };
    });

    const removedRecords = this.state.folders.filter((name) => sourceSet.has(name));
    let folders = this.state.folders.filter((name) => !sourceSet.has(name));

    // Keep an otherwise-empty destination visible after the merge.
    if (next && !folders.includes(next) && !feeds.some((f) => f.folder === next)) {
      folders = [...folders, next];
    }

    if (moved || removedRecords.length) {
      const activeFolder = folderNameFromViewId(this.state.ui.activeFeedId);
      const activeMoved = activeFolder !== null && sourceSet.has(activeFolder);
      const rules = this.state.rules
        .map((rule) => {
          if (!rule.scope.startsWith('group:')) return rule;
          if (!sourceSet.has(rule.scope.slice('group:'.length))) return rule;
          return next ? { ...rule, scope: `group:${next}` } : null;
        })
        .filter((rule): rule is ArticleRule => rule !== null);

      this.update({
        feeds,
        folders,
        rules,
        ui: activeMoved
          ? {
              ...this.state.ui,
              activeFeedId: next ? folderViewId(next) : ALL_FEEDS,
              activeArticleId: null,
            }
          : this.state.ui,
      });
      this.schedulePersist();
    }

    const collapsed = this.state.prefs.collapsedFolders;
    const nextCollapsed = collapsed.filter((name) => !sourceSet.has(name));
    if (nextCollapsed.length !== collapsed.length) {
      this.setPreferences({ collapsedFolders: nextCollapsed });
    }

    const folderCount = removedRecords.length || sourceSet.size;
    if (moved || folderCount) {
      this.notify(
        'success',
        next
          ? t('Merged {count} folders into “{name}” ({feeds})', {
              count: folderCount,
              name: next,
              feeds: plural(moved, '{count} feed', '{count} feeds'),
            })
          : t('Removed {count} folders; {feeds} now ungrouped', {
              count: folderCount,
              feeds: plural(moved, '{count} feed', '{count} feeds'),
            })
      );
    }

    return { feeds: moved, folders: folderCount };
  }

  /**
   * Delete several folders in one go: their feeds, their records, their
   * collapsed state, and any view pointing at them. One notification.
   */
  removeFolders(folderNames: string[]): { folders: number; feeds: number } {
    const targets = new Set(folderNames.map((name) => name.trim()).filter(Boolean));
    if (!targets.size) return { folders: 0, feeds: 0 };

    const affected = this.state.feeds.filter((feed) =>
      targets.has(feed.folder?.trim() ?? '')
    );
    const namesWithFeeds = new Set(affected.map((feed) => feed.folder!.trim()));
    const removedRecords = this.state.folders.filter((name) => targets.has(name));
    const removed = affected.length
      ? this.removeFeeds(
          affected.map((feed) => feed.id),
          { silent: true }
        )
      : 0;

    const activeFolder = folderNameFromViewId(this.state.ui.activeFeedId);
    const activeGone = activeFolder !== null && targets.has(activeFolder);

    this.update({
      folders: this.state.folders.filter((name) => !targets.has(name)),
      rules: this.state.rules.filter(
        (rule) =>
          !targets.has(rule.scope.startsWith('group:') ? rule.scope.slice('group:'.length) : '')
      ),
      ui: activeGone
        ? { ...this.state.ui, activeFeedId: ALL_FEEDS, activeArticleId: null }
        : this.state.ui,
    });
    this.schedulePersist();

    const collapsed = this.state.prefs.collapsedFolders;
    const nextCollapsed = collapsed.filter((name) => !targets.has(name));
    if (nextCollapsed.length !== collapsed.length) {
      this.setPreferences({ collapsedFolders: nextCollapsed });
    }

    const folderCount = new Set([...removedRecords, ...namesWithFeeds]).size;
    if (folderCount) {
      this.notify(
        'success',
        t('Removed {count} folders', { count: folderCount }) +
          (removed ? ` (${plural(removed, '{count} feed', '{count} feeds')})` : '')
      );
    }

    return { folders: folderCount, feeds: removed };
  }

  /**
   * Rename a folder: updates the explicit empty-folder record (if any) and
   * every feed currently in it. Blocks renaming onto an existing folder's
   * name, same collision rule as createFolder.
   */
  renameFolder(oldName: string, newName: string): ActionResult {
    const from = oldName.trim();
    const to = newName.trim();
    if (!to) return { ok: false, message: t('Folder name cannot be empty.') };
    if (to === from) return { ok: true };
    const collision =
      this.state.folders.includes(to) || this.state.feeds.some((f) => f.folder?.trim() === to);
    if (collision) return { ok: false, message: t('A folder named “{name}” already exists.', { name: to }) };

    const collapsed = this.state.prefs.collapsedFolders;
    const nextCollapsed = collapsed.includes(from)
      ? collapsed.map((name) => (name === from ? to : name))
      : collapsed;
    const activeFolder = folderNameFromViewId(this.state.ui.activeFeedId);

    this.update({
      folders: this.state.folders.map((f) => (f === from ? to : f)),
      feeds: this.state.feeds.map((f) =>
        (f.folder?.trim() ?? '') === from ? { ...f, folder: to } : f
      ),
      rules: this.state.rules.map((rule) =>
        rule.scope === `group:${from}` ? { ...rule, scope: `group:${to}` } : rule
      ),
      ui:
        activeFolder === from
          ? { ...this.state.ui, activeFeedId: folderViewId(to) }
          : this.state.ui,
    });
    if (nextCollapsed !== collapsed) {
      this.setPreferences({ collapsedFolders: nextCollapsed });
    }
    this.schedulePersist();
    return { ok: true };
  }

  /* ------------------------------ subscriptions --------------------------- */

  /**
   * Merge or sync imported subscriptions.
   * - Existing feeds whose title, folder or siteUrl changed in the OPML are
   *   updated in place (so editing the OPML XML and re-importing works).
   * - Unchanged existing feeds are counted as `skipped`.
   * - With `replace: true` (OPML XML editor), feeds omitted from `incoming`
   *   are also removed.
   */
  importFeeds(
    incoming: Array<{
      url: string;
      /** Stable id from a full backup; keeps caches/read state aligned. */
      id?: string;
      title?: string;
      siteUrl?: string;
      folder?: string;
      description?: string;
      iconUrl?: string;
      addedAt?: number;
      keepLimit?: number;
    }>,
    options: {
      replace?: boolean;
      folders?: string[];
      skipRefresh?: boolean;
      /** Full snapshot restore: keep the ids carried by the backup exactly. */
      preserveIds?: boolean;
    } = {}
  ): { added: number; updated: number; removed: number; skipped: number } {
    const existingById = new Map(this.state.feeds.map((f) => [f.id, f]));
    const existingByUrl = new Map(this.state.feeds.map((f) => [f.url, f]));
    const seen = new Set<string>();
    const seenUrls = new Set<string>();
    const added: Feed[] = [];
    const updatedById = new Map<string, Feed>();
    let skipped = 0;

    for (const entry of incoming) {
      const validated = normalizeFeedUrl(entry.url);
      if (!validated.ok) {
        skipped++;
        continue;
      }
      if (seenUrls.has(validated.url)) {
        skipped++;
        continue;
      }
      seenUrls.add(validated.url);

      /**
       * A feed's id normally comes from its URL, but redirect/discovery can
       * change the stored URL without changing the id (trackAlternate). Full
       * backups carry that id so a restore does not add a duplicate; OPML has
       * no id, so an existing feed with the same URL supplies it instead.
       */
      const id =
        options.preserveIds && isFeedId(entry.id)
          ? entry.id
          : resolveImportedFeedId(entry.id, validated.url, existingById, existingByUrl);
      if (seen.has(id)) {
        skipped++;
        continue;
      }
      seen.add(id);

      const nextFolder = entry.folder?.trim() || undefined;
      const prev = existingById.get(id);
      if (prev) {
        const nextTitle = entry.title?.trim() || prev.title;
        const nextSite = entry.siteUrl || prev.siteUrl;
        const changed =
          nextTitle !== prev.title ||
          (nextFolder ?? '') !== (prev.folder?.trim() ?? '') ||
          nextSite !== prev.siteUrl ||
          (entry.keepLimit ?? undefined) !== prev.keepLimit;
        if (changed) {
          updatedById.set(id, {
            ...prev,
            // A snapshot restore is authoritative about the stored URL too.
            url: options.preserveIds ? validated.url : prev.url,
            title: nextTitle,
            folder: nextFolder,
            siteUrl: nextSite,
            description: entry.description ?? prev.description,
            iconUrl: entry.iconUrl ?? prev.iconUrl,
            keepLimit: entry.keepLimit,
          });
        } else {
          skipped++;
        }
        continue;
      }

      added.push({
        id,
        url: validated.url,
        title: entry.title?.trim() || validated.url.replace(/^https?:\/\//, ''),
        siteUrl: entry.siteUrl,
        folder: nextFolder,
        addedAt: Number.isFinite(entry.addedAt) ? entry.addedAt! : Date.now(),
        description: entry.description,
        iconUrl: entry.iconUrl,
        keepLimit: entry.keepLimit,
      });
    }

    let removed = 0;
    if (options.replace) {
      const toRemove = this.state.feeds
        .filter((f) => !seen.has(f.id))
        .map((f) => f.id);
      removed = this.removeFeeds(toRemove, { silent: true });
    }

    /**
     * Explicit folder names from the source file keep empty folders alive
     * through an export → import round-trip. On a replace (OPML XML editor)
     * the file becomes the whole folder list, so deleted folders disappear
     * too; on a merge we only add the new names.
     */
    const folderSet = new Set<string>(options.replace ? [] : this.state.folders);
    for (const entry of incoming) {
      const folder = entry.folder?.trim();
      if (folder) folderSet.add(folder);
    }
    for (const name of options.folders ?? []) {
      const folder = name.trim();
      if (folder) folderSet.add(folder);
    }
    const nextFolders = [...folderSet];
    const foldersChanged =
      nextFolders.length !== this.state.folders.length ||
      nextFolders.some((name) => !this.state.folders.includes(name));

    if (added.length || updatedById.size || foldersChanged) {
      const nextFeeds = [
        ...this.state.feeds.map((f) => updatedById.get(f.id) ?? f),
        ...added,
      ];
      this.update({
        feeds: nextFeeds,
        folders: nextFolders,
        feedState: {
          ...this.state.feedState,
          ...Object.fromEntries(
            added.map((f) => [f.id, { status: 'idle' as const, articleCount: 0 }])
          ),
        },
      });

      // Drop collapsed-state entries for folders that no longer exist.
      const existingFolders = new Set(nextFolders);
      const collapsed = this.state.prefs.collapsedFolders;
      const nextCollapsed = collapsed.filter((name) => existingFolders.has(name));
      if (nextCollapsed.length !== collapsed.length) {
        this.setPreferences({ collapsedFolders: nextCollapsed });
      }

      this.schedulePersist();
      if (!options.skipRefresh) {
        void added.forEach((feed, index) => {
          setTimeout(() => void this.refreshFeed(feed.id, { silent: true }), index * REFRESH_STAGGER_MS);
        });
      }
    }

    return { added: added.length, updated: updatedById.size, removed, skipped };
  }

  mergeReadIds(readIds: Record<string, true>): number {
    const merged = { ...this.state.readIds, ...readIds };
    const count = Object.keys(readIds).length;
    this.update({ readIds: merged, stateRevision: this.state.stateRevision + 1 });
    void this.repo?.setRead(Object.keys(readIds), true);
    this.mirrorNativeState();
    return count;
  }

  /** Replace the whole read map, used by a full backup restore. */
  replaceReadIds(readIds: Record<string, true>): number {
    const next = { ...readIds };
    this.update({ readIds: next, stateRevision: this.state.stateRevision + 1 });
    void this.repo?.replaceReadIds(next);
    this.mirrorNativeState();
    return Object.keys(next).length;
  }

  /* ------------------------------- starred -------------------------------- */

  setStarred(articleIds: string[], starred: boolean): void {
    if (!articleIds.length) return;
    const next = { ...this.state.starredIds };
    for (const id of articleIds) {
      if (starred) next[id] = true;
      else delete next[id];
    }
    this.update({ starredIds: next, stateRevision: this.state.stateRevision + 1 });
    void this.repo?.setStarred(articleIds, starred);
    this.mirrorNativeState();
  }

  toggleStar(articleId: string): void {
    this.setStarred([articleId], !this.state.starredIds[articleId]);
  }

  mergeStarredIds(starredIds: Record<string, true>): number {
    const merged = { ...this.state.starredIds, ...starredIds };
    this.update({ starredIds: merged, stateRevision: this.state.stateRevision + 1 });
    void this.repo?.setStarred(Object.keys(starredIds), true);
    this.mirrorNativeState();
    return Object.keys(starredIds).length;
  }

  replaceStarredIds(starredIds: Record<string, true>): number {
    const next = { ...starredIds };
    this.update({ starredIds: next, stateRevision: this.state.stateRevision + 1 });
    void this.repo?.replaceStarredIds(next);
    this.mirrorNativeState();
    return Object.keys(next).length;
  }

  /* -------------------------------- rules --------------------------------- */

  setRules(rules: ArticleRule[]): void {
    this.update({ rules });
    saveRules(rules);
  }

  addRule(rule: ArticleRule): void {
    this.setRules([...this.state.rules, rule]);
  }

  updateRule(id: string, patch: Partial<ArticleRule>): void {
    this.setRules(this.state.rules.map((rule) => (rule.id === id ? { ...rule, ...patch } : rule)));
  }

  removeRule(id: string): void {
    this.setRules(this.state.rules.filter((rule) => rule.id !== id));
  }

  mergeRules(rules: ArticleRule[]): number {
    const byId = new Map(this.state.rules.map((rule) => [rule.id, rule]));
    for (const rule of rules) byId.set(rule.id, rule);
    this.setRules([...byId.values()]);
    return rules.length;
  }

  replaceRules(rules: ArticleRule[]): number {
    this.setRules(rules);
    return rules.length;
  }

  /**
   * Apply every rule to the articles already cached. New arrivals are handled
   * during refresh; this is the explicit "apply now" path for rules added
   * later. Returns how many article states actually changed.
   */
  async applyRulesNow(): Promise<number> {
    const articles =
      this.repo?.backend === 'native'
        ? Object.values(await this.repo.exportAll()).flat()
        : Object.values(this.state.articles).flat();
    const applied = applyRulesToArticles(articles, this.state.rules, this.state.feeds);
    const readIds = { ...this.state.readIds };
    const starredIds = { ...this.state.starredIds };
    let changed = 0;

    for (const id of applied.readIds) {
      if (!readIds[id]) {
        readIds[id] = true;
        changed += 1;
      }
    }
    for (const id of applied.starredIds) {
      if (!starredIds[id]) {
        starredIds[id] = true;
        changed += 1;
      }
    }

    if (changed) {
      this.update({ readIds, starredIds, stateRevision: this.state.stateRevision + 1 });
      void this.repo?.setRead(applied.readIds, true);
      void this.repo?.setStarred(applied.starredIds, true);
      this.scheduleFeedCounts();
      this.mirrorNativeState();
    }
    return changed;
  }

  /**
   * Finish a snapshot restore whose metadata was already applied. The native
   * repo swaps the staged table in one transaction and returns the row count.
   */
  async commitStagedRestore(): Promise<number> {
    const repo = this.repo;
    if (!repo?.commitRestore) return 0;
    const count = await repo.commitRestore();
    this.update({ articles: {}, articlesRevision: this.state.articlesRevision + 1 });
    this.scheduleFeedCounts();
    this.schedulePersist();
    return count;
  }

  /** Drop a staging table after a failed restore. */
  async abortStagedRestore(): Promise<void> {
    await this.repo?.abortRestore?.();
  }

  /**
   * Restore the article cache from a full backup. Every article is written to
   * IndexedDB, while the in-memory view keeps the newest HYDRATED_ARTICLE_LIMIT
   * per feed — the same shape hydration and refresh produce.
   *
   * `replace` never clears the live cache first: native stages the snapshot and
   * swaps it in one transaction, and the web backend writes each feed before
   * removing the ones the backup no longer contains. A failure leaves the old
   * cache in place instead of an empty reader.
   */
  async restoreArticles(
    incoming: Record<string, Article[]>,
    options: { replace?: boolean } = {}
  ): Promise<number> {
    const knownFeeds = new Set(this.state.feeds.map((feed) => feed.id));
    const visible: Record<string, Article[]> = {};
    const staged = Boolean(
      options.replace &&
        this.repo?.beginRestore &&
        this.repo?.stageRestore &&
        this.repo?.commitRestore
    );
    let total = 0;

    try {
      if (staged) await this.repo!.beginRestore!();

      for (const [feedId, list] of Object.entries(incoming)) {
        if (!knownFeeds.has(feedId) || !Array.isArray(list) || !list.length) continue;
        const clean = clampFutureDates(
          list
            .filter((article) => article && typeof article.id === 'string')
            .map((article) => ({ ...article, feedId })),
          Date.now()
        ).sort((a, b) => b.publishedAt - a.publishedAt);
        if (!clean.length) continue;

        total += clean.length;
        visible[feedId] = clean.slice(0, HYDRATED_ARTICLE_LIMIT);
        if (staged) {
          await this.repo!.stageRestore!(feedId, clean);
        } else {
          await this.repo?.upsert(feedId, clean, 'replace');
        }
      }

      if (staged) {
        await this.repo!.commitRestore!();
      } else if (options.replace) {
        if (!total) {
          await this.repo?.clear();
        } else {
          const counts = (await this.repo?.counts()) ?? {};
          for (const feedId of Object.keys(counts)) {
            if (!(feedId in visible)) await this.repo?.removeFeed(feedId);
          }
        }
      }
    } catch (err) {
      if (staged) {
        try {
          await this.repo!.abortRestore!();
        } catch {
          // The original error is the useful one.
        }
      }
      throw err;
    }

    for (const feedId of Object.keys(visible)) void this.pruneFeed(feedId);

    if (!total) {
      if (options.replace) this.update({ articles: {}, feedState: {} });
      return 0;
    }

    const feedState: Record<string, FeedState> = options.replace
      ? {}
      : { ...this.state.feedState };
    for (const [feedId, list] of Object.entries(visible)) {
      feedState[feedId] = {
        ...(feedState[feedId] ?? { status: 'ok', articleCount: 0 }),
        status: 'ok',
        updatedAt: Date.now(),
        articleCount: list.length,
      };
    }
    this.update({
      articles: options.replace ? visible : { ...this.state.articles, ...visible },
      feedState,
      articlesRevision: this.state.articlesRevision + 1,
    });
    this.scheduleFeedCounts();
    this.schedulePersist();
    return total;
  }

  /* ------------------------------ read status ----------------------------- */

  /**
   * Drop the cached articles (Data → Clear cache). Read/starred state is kept,
   * because clearing a cache must not lose what you have already read.
   */
  async clearCachedArticles(): Promise<void> {
    await this.repo?.clear();
    const feedState: Record<string, FeedState> = {};
    for (const feed of this.state.feeds) {
      feedState[feed.id] = { status: 'idle', articleCount: 0 };
    }
    this.update({ articles: {}, feedState, articlesRevision: this.state.articlesRevision + 1 });
    this.scheduleFeedCounts();
  }

  async setRead(ids: string[], read: boolean): Promise<void> {
    if (!ids.length) return;
    const next = { ...this.state.readIds };
    for (const id of ids) {
      if (read) next[id] = true;
      else delete next[id];
    }
    this.update({ readIds: next, stateRevision: this.state.stateRevision + 1 });

    const repo = this.repo;
    if (repo) {
      if (ids.length >= BULK_PROGRESS_AT) {
        const toastId = ++toastSeq;
        const label = (done: number) =>
          t(
            read
              ? 'Marking {done} of {total} as read…'
              : 'Marking {done} of {total} as unread…',
            { done, total: ids.length }
          );
        this.update({ toasts: [{ id: toastId, kind: 'info', text: label(0) }] });
        try {
          await repo.setRead(ids, read, (done) =>
            this.update({ toasts: [{ id: toastId, kind: 'info', text: label(done) }] })
          );
        } finally {
          this.dismissToast(toastId);
        }
      } else {
        await repo.setRead(ids, read);
      }
      this.scheduleFeedCounts();
    }
    this.mirrorNativeState();
  }

  toggleRead(articleId: string): void {
    void this.setRead([articleId], !this.state.readIds[articleId]);
  }

  markAllRead(articleIds: string[]): Promise<void> {
    return this.setRead(articleIds, true);
  }

  markAllUnread(articleIds: string[]): Promise<void> {
    return this.setRead(articleIds, false);
  }

  /* ----------------------------------- UI --------------------------------- */

  setActiveFeed(feedId: string | null): void {
    this.update({
      ui: { ...this.state.ui, activeFeedId: feedId ?? ALL_FEEDS, activeArticleId: null },
    });
  }

  setActiveArticle(articleId: string | null): void {
    this.update({ ui: { ...this.state.ui, activeArticleId: articleId } });
  }

  /**
   * Replay a view from browser history: sets feed and article in one update so
   * the history effect sees a single transition (and does not push again).
   * Returns whether anything actually changed.
   */
  applyView(activeFeedId: string, activeArticleId: string | null): boolean {
    const ui = this.state.ui;
    if (ui.activeFeedId === activeFeedId && ui.activeArticleId === activeArticleId) {
      return false;
    }
    this.update({ ui: { ...ui, activeFeedId, activeArticleId } });
    return true;
  }

  setSort(sort: SortMode): void {
    this.update({ ui: { ...this.state.ui, sort } });
  }

  setQuery(query: string): void {
    this.update({ ui: { ...this.state.ui, query } });
  }

  setSearchAllFeeds(searchAllFeeds: boolean): void {
    this.update({ ui: { ...this.state.ui, searchAllFeeds } });
  }

  setSidebarOpen(sidebarOpen: boolean): void {
    this.update({ ui: { ...this.state.ui, sidebarOpen } });
  }
}

export const store = new Store();

/** Resolve the effective theme from preferences (system → OS preference). */
export function isDarkTheme(prefs: Preferences): boolean {
  if (prefs.theme === 'dark') return true;
  if (prefs.theme === 'light') return false;
  return typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches;
}

/* --------------------------------- selectors ------------------------------- */

/**
 * Flattening every cached article is O(total articles). The cache keyed by the
 * `articles` object keeps search, unread badges and view switches cheap when
 * nothing in the cache changed.
 */
let flatArticlesCache: { source: AppState['articles']; list: Article[] } | null = null;

function allArticles(articles: AppState['articles']): Article[] {
  if (flatArticlesCache?.source === articles) return flatArticlesCache.list;
  const list = Object.values(articles).flat();
  flatArticlesCache = { source: articles, list };
  return list;
}

export function unreadCount(state: AppState, feedId: string): number {
  if (Object.keys(state.feedCounts).length) {
    if (feedId === ALL_FEEDS) {
      return Object.values(state.feedCounts).reduce((sum, count) => sum + count.unread, 0);
    }
    return state.feedCounts[feedId]?.unread ?? 0;
  }
  const ids =
    feedId === ALL_FEEDS
      ? allArticles(state.articles)
      : (state.articles[feedId] ?? []);
  return ids.reduce((sum, article) => (state.readIds[article.id] ? sum : sum + 1), 0);
}

/** Every article in scope (one feed, or all), filtered, sorted, and query-matched. */
export function selectArticles(
  state: AppState,
  options: {
    feedId: string | null;
    sort: SortMode;
    query: string;
    filter?: ArticleFilter;
    caseSensitive?: boolean;
    fullText?: boolean;
    regex?: boolean;
    searchAll?: boolean;
  }
): Article[] {
  const feedId = options.feedId ?? ALL_FEEDS;
  const folderName = folderNameFromViewId(feedId);
  const needle = options.query.trim();

  // A query with "all feeds" ignores the sidebar filter; with an empty query
  // the scope button has no effect.
  const source =
    needle && options.searchAll
      ? allArticles(state.articles)
      : feedId === ALL_FEEDS
        ? allArticles(state.articles)
        : folderName !== null
          ? state.feeds
              .filter((f) => f.folder === folderName)
              .flatMap((f) => state.articles[f.id] ?? [])
          : (state.articles[feedId] ?? []);

  let list = source;

  if (options.filter === 'unread') {
    list = list.filter((article) => !state.readIds[article.id]);
  } else if (options.filter === 'starred') {
    list = list.filter((article) => Boolean(state.starredIds[article.id]));
  }

  if (needle) {
    list = list.filter((article) =>
      articleMatches(article, needle, {
        caseSensitive: options.caseSensitive,
        fullText: options.fullText,
        regex: options.regex,
      })
    );
  }

  const sorted = [...list];
  switch (options.sort) {
    case 'date-asc':
      sorted.sort((a, b) => a.publishedAt - b.publishedAt);
      break;
    case 'feed': {
      const feedTitles = new Map(state.feeds.map((feed) => [feed.id, feed.title ?? '']));
      sorted.sort((a, b) => {
        const byFeed = (feedTitles.get(a.feedId) ?? '').localeCompare(
          feedTitles.get(b.feedId) ?? ''
        );
        return byFeed !== 0 ? byFeed : b.publishedAt - a.publishedAt;
      });
      break;
    }
    default:
      sorted.sort((a, b) => b.publishedAt - a.publishedAt);
  }
  return state.prefs.hideDuplicates ? collapseDuplicates(sorted) : sorted;
}
