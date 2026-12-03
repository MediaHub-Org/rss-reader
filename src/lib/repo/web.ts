import type { Article } from '../../types';
import { collapseDuplicates } from '../dupe';
import { articleMatches } from '../search';
import {
  clearArticleCache,
  estimateUsage,
  loadAllArticles,
  loadReadIds,
  loadStarredIds,
  removeArticles,
  saveArticles,
  saveReadIds,
  saveStarredIds,
} from '../storage';
import type {
  ArticlePage,
  ArticleRepo,
  FeedCount,
  ListQuery,
  PruneResult,
  RepoStats,
} from './types';

const META_PREFIX = 'rss-reader:meta:';

function copyFeed(list: Article[]): Article[] {
  return list.map((article) => ({ ...article }));
}

function copyAll(all: Record<string, Article[]>): Record<string, Article[]> {
  return Object.fromEntries(
    Object.entries(all).map(([feedId, list]) => [feedId, copyFeed(list)])
  );
}

function compare(sort: ListQuery['sort']): (a: Article, b: Article) => number {
  switch (sort) {
    case 'date-asc':
      return (a, b) => a.publishedAt - b.publishedAt;
    case 'feed':
      return (a, b) => a.feedId.localeCompare(b.feedId) || b.publishedAt - a.publishedAt;
    default:
      return (a, b) => b.publishedAt - a.publishedAt;
  }
}

function positive(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : fallback;
}

/**
 * Browser backend: the current IndexedDB article cache plus the localStorage
 * read/star maps. It is both the PWA implementation and the reference the
 * native backend has to match.
 */
export class WebArticleRepo implements ArticleRepo {
  readonly backend = 'web' as const;

  private articles: Record<string, Article[]> = {};
  private read: Record<string, true> = {};
  private starred: Record<string, true> = {};
  private ready = false;

  async init(): Promise<void> {
    if (this.ready) return;
    const [articles, read, starred] = await Promise.all([
      loadAllArticles(),
      Promise.resolve(loadReadIds()),
      Promise.resolve(loadStarredIds()),
    ]);
    this.articles = copyAll(articles);
    this.read = { ...read };
    this.starred = { ...starred };
    this.ready = true;
  }

  async list(query: ListQuery): Promise<ArticlePage> {
    const matches = this.select(query);
    const offset = positive(query.offset, 0);
    const limit =
      query.limit === undefined
        ? matches.length
        : Math.max(0, Math.min(Math.floor(query.limit), 500));
    return {
      items: matches.slice(offset, offset + limit),
      total: matches.length,
    };
  }

  async ids(query: ListQuery): Promise<string[]> {
    return this.select(query).map((article) => article.id);
  }

  async get(id: string): Promise<Article | null> {
    return this.all().find((article) => article.id === id) ?? null;
  }

  async counts(): Promise<Record<string, FeedCount>> {
    const counts: Record<string, FeedCount> = {};
    for (const article of this.all()) {
      const current = counts[article.feedId] ?? { total: 0, unread: 0 };
      current.total += 1;
      if (!this.read[article.id]) current.unread += 1;
      counts[article.feedId] = current;
    }
    return counts;
  }

  async upsert(
    feedId: string,
    articles: Article[],
    mode: 'merge' | 'replace'
  ): Promise<void> {
    const next =
      mode === 'replace'
        ? copyFeed(articles)
        : (() => {
            const byId = new Map(this.articles[feedId]?.map((a) => [a.id, a]) ?? []);
            for (const article of articles) byId.set(article.id, article);
            return [...byId.values()];
          })();
    this.articles = { ...this.articles, [feedId]: next };
    await saveArticles(feedId, next);
  }

  async setRead(
    ids: string[],
    read: boolean,
    onProgress?: (done: number, total: number) => void
  ): Promise<void> {
    if (!ids.length) return;
    const next = { ...this.read };
    for (const id of ids) {
      if (read) next[id] = true;
      else delete next[id];
    }
    this.read = next;
    await saveReadIds(next);
    onProgress?.(ids.length, ids.length);
  }

  async setStarred(ids: string[], starred: boolean): Promise<void> {
    if (!ids.length) return;
    const next = { ...this.starred };
    for (const id of ids) {
      if (starred) next[id] = true;
      else delete next[id];
    }
    this.starred = next;
    await saveStarredIds(next);
  }

  async replaceReadIds(ids: Record<string, true>): Promise<void> {
    this.read = { ...ids };
    await saveReadIds(this.read);
  }

  async replaceStarredIds(ids: Record<string, true>): Promise<void> {
    this.starred = { ...ids };
    await saveStarredIds(this.starred);
  }

  async removeFeed(feedId: string): Promise<void> {
    const removedIds = new Set((this.articles[feedId] ?? []).map((a) => a.id));
    const rest = { ...this.articles };
    delete rest[feedId];
    this.articles = rest;

    const prefix = `${feedId}-`;
    const belongs = (id: string): boolean => id.startsWith(prefix) || removedIds.has(id);
    const read = Object.fromEntries(
      Object.entries(this.read).filter(([id]) => !belongs(id))
    ) as Record<string, true>;
    const starred = Object.fromEntries(
      Object.entries(this.starred).filter(([id]) => !belongs(id))
    ) as Record<string, true>;
    this.read = read;
    this.starred = starred;

    await Promise.all([
      removeArticles(feedId),
      saveReadIds(read),
      saveStarredIds(starred),
    ]);
  }

  async existingIds(feedId: string, ids: string[]): Promise<string[]> {
    const known = new Set((this.articles[feedId] ?? []).map((article) => article.id));
    return ids.filter((id) => known.has(id));
  }

  async prune(feedId: string, keep: number): Promise<PruneResult> {
    const list = this.articles[feedId] ?? [];
    if (keep <= 0 || list.length <= keep) {
      return { removed: 0, prunedBefore: 0 };
    }

    const sorted = [...list].sort((a, b) => b.publishedAt - a.publishedAt);
    const kept = new Set(sorted.slice(0, keep).map((article) => article.id));
    for (const article of sorted) {
      if (this.starred[article.id]) kept.add(article.id);
    }
    const removedList = list.filter((article) => !kept.has(article.id));
    if (!removedList.length) return { removed: 0, prunedBefore: 0 };

    const next = list.filter((article) => kept.has(article.id));
    this.articles = { ...this.articles, [feedId]: next };
    await saveArticles(feedId, next);
    return {
      removed: removedList.length,
      prunedBefore: removedList.reduce(
        (latest, article) => Math.max(latest, article.publishedAt),
        0
      ),
    };
  }

  async exportAll(): Promise<Record<string, Article[]>> {
    return copyAll(this.articles);
  }

  async importAll(data: Record<string, Article[]>): Promise<void> {
    this.articles = copyAll(data);
    await Promise.all(
      Object.entries(this.articles).map(([feedId, list]) => saveArticles(feedId, list))
    );
  }

  async clear(): Promise<void> {
    this.articles = {};
    await clearArticleCache();
  }

  async readIds(): Promise<Record<string, true>> {
    return { ...this.read };
  }

  async starredIds(): Promise<Record<string, true>> {
    return { ...this.starred };
  }

  async getMeta(key: string): Promise<string | null> {
    try {
      return localStorage.getItem(META_PREFIX + key);
    } catch {
      return null;
    }
  }

  async setMeta(key: string, value: string): Promise<void> {
    try {
      localStorage.setItem(META_PREFIX + key, value);
    } catch {
      /* metadata is best-effort; the cache itself still works */
    }
  }

  async stats(): Promise<RepoStats> {
    const articles = this.all();
    let unread = 0;
    for (const article of articles) if (!this.read[article.id]) unread += 1;
    return {
      articleCount: articles.length,
      unread,
      starred: Object.keys(this.starred).length,
      bytes: estimateUsage().used,
    };
  }

  /* ------------------------------- helpers ------------------------------- */

  private all(): Article[] {
    return Object.values(this.articles).flat();
  }

  private scope(feedIds?: string[]): Article[] {
    if (!feedIds) return this.all();
    return feedIds.flatMap((feedId) => this.articles[feedId] ?? []);
  }

  private select(query: ListQuery): Article[] {
    let list = this.scope(query.feedIds);

    if (query.filter === 'unread') {
      list = list.filter((article) => !this.read[article.id]);
    } else if (query.filter === 'starred') {
      list = list.filter((article) => Boolean(this.starred[article.id]));
    }

    const needle = query.query?.trim();
    if (needle) {
      list = list.filter((article) => articleMatches(article, needle, query.search));
    }
    if (typeof query.before === 'number') {
      list = list.filter((article) => article.publishedAt < query.before!);
    }

    list = [...list].sort(compare(query.sort));

    if (query.hideDuplicates) {
      list = collapseDuplicates(list);
    }

    return list;
  }
}
