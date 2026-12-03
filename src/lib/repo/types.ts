import type { Article } from '../../types';

/**
 * Storage contract shared by the browser (IndexedDB) and desktop (SQLite)
 * backends. The UI never talks to either directly.
 */
export interface ListQuery {
  /** Undefined means every feed. */
  feedIds?: string[];
  filter?: 'all' | 'unread' | 'starred';
  /** Independent unread constraint; used for the view's unread count. */
  unread?: boolean;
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

/** Outcome of applying a feed's retention limit. */
export interface PruneResult {
  removed: number;
  /** Highest publishedAt among removed articles; 0 when nothing was removed. */
  prunedBefore: number;
}

export interface ArticleRepo {
  readonly backend: RepoBackend;
  init(): Promise<void>;
  list(query: ListQuery): Promise<ArticlePage>;
  ids(query: ListQuery): Promise<string[]>;
  get(id: string): Promise<Article | null>;
  counts(): Promise<Record<string, FeedCount>>;
  upsert(feedId: string, articles: Article[], mode: 'merge' | 'replace'): Promise<void>;
  /** Ids from `ids` that already exist for the feed; avoids scanning a whole feed. */
  existingIds?(feedId: string, ids: string[]): Promise<string[]>;
  setRead(
    ids: string[],
    read: boolean,
    onProgress?: (done: number, total: number) => void
  ): Promise<void>;
  setStarred(ids: string[], starred: boolean): Promise<void>;
  replaceReadIds(ids: Record<string, true>): Promise<void>;
  replaceStarredIds(ids: Record<string, true>): Promise<void>;
  removeFeed(feedId: string): Promise<void>;
  prune(feedId: string, keep: number): Promise<PruneResult>;
  /** Staged restore (native only): old rows survive until `commitRestore`. */
  beginRestore?(): Promise<void>;
  stageRestore?(feedId: string, articles: Article[]): Promise<void>;
  commitRestore?(): Promise<number>;
  abortRestore?(): Promise<void>;
  exportAll(): Promise<Record<string, Article[]>>;
  importAll(data: Record<string, Article[]>): Promise<void>;
  clear(): Promise<void>;
  /** Native-only maintenance: checkpoint, VACUUM and PRAGMA optimize. */
  compact?(): Promise<RepoStats>;
  readIds(): Promise<Record<string, true>>;
  starredIds(): Promise<Record<string, true>>;
  getMeta(key: string): Promise<string | null>;
  setMeta(key: string, value: string): Promise<void>;
  stats(): Promise<RepoStats>;
}
