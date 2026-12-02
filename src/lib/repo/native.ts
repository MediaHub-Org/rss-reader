import { invokeDesktop } from '../desktop';
import type {
  ArticlePage,
  ArticleRepo,
  FeedCount,
  ListQuery,
  RepoStats,
} from './types';
import type { Article } from '../../types';

/** Articles sent per IPC call; keeps large libraries from one huge payload. */
const BATCH = 100;

export class NativeStoreError extends Error {
  constructor(command: string, cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(`Desktop store command ${command} failed: ${detail}`);
    this.name = 'NativeStoreError';
  }
}

async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invokeDesktop<T>(command, args);
  } catch (err) {
    throw new NativeStoreError(command, err);
  }
}

function idMap(ids: string[]): Record<string, true> {
  return Object.fromEntries(ids.map((id) => [id, true] as const));
}

/**
 * Desktop backend: SQLite + FTS5 through Tauri commands. Only selected inside
 * the desktop shell; the web/PWA build never imports Tauri at startup.
 */
export class NativeArticleRepo implements ArticleRepo {
  readonly backend = 'native' as const;

  async init(): Promise<void> {
    await call('store_init');
  }

  list(query: ListQuery): Promise<ArticlePage> {
    return call<ArticlePage>('store_list', { query });
  }

  ids(query: ListQuery): Promise<string[]> {
    return call<string[]>('store_ids', { query });
  }

  counts(): Promise<Record<string, FeedCount>> {
    return call<Record<string, FeedCount>>('store_counts');
  }

  async upsert(
    feedId: string,
    articles: Article[],
    mode: 'merge' | 'replace'
  ): Promise<void> {
    if (!articles.length) {
      if (mode === 'replace') {
        await call('store_upsert', { feedId, articles: [], mode });
      }
      return;
    }
    for (let index = 0; index < articles.length; index += BATCH) {
      await call('store_upsert', {
        feedId,
        articles: articles.slice(index, index + BATCH),
        // The first chunk clears the feed only when the caller asked to replace.
        mode: index === 0 ? mode : 'merge',
      });
    }
  }

  setRead(ids: string[], read: boolean): Promise<void> {
    return call('store_set_read', { ids, read });
  }

  setStarred(ids: string[], starred: boolean): Promise<void> {
    return call('store_set_starred', { ids, starred });
  }

  replaceReadIds(ids: Record<string, true>): Promise<void> {
    return call('store_replace_read_ids', { ids });
  }

  replaceStarredIds(ids: Record<string, true>): Promise<void> {
    return call('store_replace_starred_ids', { ids });
  }

  removeFeed(feedId: string): Promise<void> {
    return call('store_remove_feed', { feedId });
  }

  prune(feedId: string, keep: number): Promise<number> {
    return call<number>('store_prune', { feedId, keep });
  }

  exportAll(): Promise<Record<string, Article[]>> {
    return call<Record<string, Article[]>>('store_export_all');
  }

  async importAll(data: Record<string, Article[]>): Promise<void> {
    for (const [feedId, articles] of Object.entries(data)) {
      await this.upsert(feedId, articles, 'replace');
    }
  }

  clear(): Promise<void> {
    return call('store_clear', { keepState: true });
  }

  async readIds(): Promise<Record<string, true>> {
    return idMap(await call<string[]>('store_read_ids'));
  }

  async starredIds(): Promise<Record<string, true>> {
    return idMap(await call<string[]>('store_starred_ids'));
  }

  getMeta(key: string): Promise<string | null> {
    return call<string | null>('store_meta_get', { key });
  }

  setMeta(key: string, value: string): Promise<void> {
    return call('store_meta_set', { key, value });
  }

  stats(): Promise<RepoStats> {
    return call<RepoStats>('store_stats');
  }
}
