import type { Article } from '../../types';

/**
 * Storage contract shared by the browser (IndexedDB) and desktop (SQLite)
 * backends. The UI never talks to either directly.
 */
export interface ListQuery {
  /** Undefined means every feed. */
  feedIds?: string[];
  filter?: 'all' | 'unread' | 'starred';
  query?: string;
  /** Only articles published before this timestamp (ms). */
  before?: number;
  search?: { caseSensitive: boolean; fullText: boolean; regex: boolean };
  sort?: 'date-desc' | 'date-asc' | 'feed';
  offset?: number;
  limit?: number;
  hideDuplicates?: boolean;
}

export interface ArticlePage {
  items: Article[];
  total: number;
}

export interface FeedCount {
  total: number;
  unread: number;
}

export type RepoBackend = 'web' | 'native';

export interface RepoStats {
  articleCount: number;
  unread: number;
  starred: number;
  bytes: number;
}

export interface ArticleRepo {
  readonly backend: RepoBackend;
  init(): Promise<void>;
  list(query: ListQuery): Promise<ArticlePage>;
  ids(query: ListQuery): Promise<string[]>;
  get(id: string): Promise<Article | null>;
  counts(): Promise<Record<string, FeedCount>>;
  upsert(feedId: string, articles: Article[], mode: 'merge' | 'replace'): Promise<void>;
  setRead(ids: string[], read: boolean): Promise<void>;
  setStarred(ids: string[], starred: boolean): Promise<void>;
  replaceReadIds(ids: Record<string, true>): Promise<void>;
  replaceStarredIds(ids: Record<string, true>): Promise<void>;
  removeFeed(feedId: string): Promise<void>;
  prune(feedId: string, keep: number): Promise<number>;
  exportAll(): Promise<Record<string, Article[]>>;
  importAll(data: Record<string, Article[]>): Promise<void>;
  clear(): Promise<void>;
  readIds(): Promise<Record<string, true>>;
  starredIds(): Promise<Record<string, true>>;
  getMeta(key: string): Promise<string | null>;
  setMeta(key: string, value: string): Promise<void>;
  stats(): Promise<RepoStats>;
}
