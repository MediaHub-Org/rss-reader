import { invokeDesktop } from '../desktop';
import type {
  ArticlePage,
  ArticleRepo,
  FeedCount,
  ListQuery,
  PruneResult,
  RepoStats,
} from './types';
import type { Article } from '../../types';

/** Articles sent per IPC call; keeps large libraries from one huge payload. */
const BATCH = 100;
/** Backup export page size; full articles without the search index text. */
const EXPORT_PAGE = 500;
/** State ids per IPC call; a bulk mark can touch the whole library. */
const STATE_BATCH = 1000;

/**
 * A feed can carry an unpaired UTF-16 surrogate. The browser keeps it, but the
 * JSON IPC boundary cannot encode it, so the whole batch would fail. Replace
 * only the invalid halves with U+FFFD before sending.
 */
const LONE_SURROGATE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

function wellFormed(value: string): string {
  return value.replace(LONE_SURROGATE, '\uFFFD');
}

function safeOptional(value: string | undefined): string | undefined {
  return value === undefined ? undefined : wellFormed(value);
}

function safeArticle(article: Article): Article {
  return {
    ...article,
    id: wellFormed(article.id),
    feedId: wellFormed(article.feedId),
    title: wellFormed(article.title),
    link: safeOptional(article.link),
    summary: wellFormed(article.summary),
    contentHtml: wellFormed(article.contentHtml),
    searchText: safeOptional(article.searchText),
    author: safeOptional(article.author),
    thumbnail: safeOptional(article.thumbnail),
    youtubeId: safeOptional(article.youtubeId),
    audioUrl: safeOptional(article.audioUrl),
    audioType: safeOptional(article.audioType),
  };
}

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

  get(id: string): Promise<Article | null> {
    return call<Article | null>('store_get', { id });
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
        feedId: wellFormed(feedId),
        articles: articles.slice(index, index + BATCH).map(safeArticle),
        // The first chunk clears the feed only when the caller asked to replace.
        mode: index === 0 ? mode : 'merge',
      });
    }
  }

  async existingIds(feedId: string, ids: string[]): Promise<string[]> {
    const found: string[] = [];
    for (let index = 0; index < ids.length; index += BATCH) {
      found.push(
        ...(await call<string[]>('store_existing_ids', {
          feedId: wellFormed(feedId),
          ids: ids.slice(index, index + BATCH).map(wellFormed),
        }))
      );
    }
    return found;
  }

  beginRestore(): Promise<void> {
    return call('store_restore_begin');
  }

  async stageRestore(feedId: string, articles: Article[]): Promise<void> {
    for (let index = 0; index < articles.length; index += BATCH) {
      await call('store_restore_feed', {
        feedId: wellFormed(feedId),
        articles: articles.slice(index, index + BATCH).map(safeArticle),
      });
    }
  }

  commitRestore(): Promise<number> {
    return call<number>('store_restore_commit');
  }

  abortRestore(): Promise<void> {
    return call('store_restore_abort');
  }

  async setRead(
    ids: string[],
    read: boolean,
    onProgress?: (done: number, total: number) => void
  ): Promise<void> {
    for (let index = 0; index < ids.length; index += STATE_BATCH) {
      await call('store_set_read', {
        ids: ids.slice(index, index + STATE_BATCH).map(wellFormed),
        read,
      });
      onProgress?.(Math.min(index + STATE_BATCH, ids.length), ids.length);
    }
  }

  async setStarred(ids: string[], starred: boolean): Promise<void> {
    for (let index = 0; index < ids.length; index += STATE_BATCH) {
      await call('store_set_starred', {
        ids: ids.slice(index, index + STATE_BATCH).map(wellFormed),
        starred,
      });
    }
  }

  replaceReadIds(ids: Record<string, true>): Promise<void> {
    return call('store_replace_read_ids', {
      ids: Object.fromEntries(Object.keys(ids).map((id) => [wellFormed(id), true])),
    });
  }

  replaceStarredIds(ids: Record<string, true>): Promise<void> {
    return call('store_replace_starred_ids', {
      ids: Object.fromEntries(Object.keys(ids).map((id) => [wellFormed(id), true])),
    });
  }

  removeFeed(feedId: string): Promise<void> {
    return call('store_remove_feed', { feedId });
  }

  prune(feedId: string, keep: number): Promise<PruneResult> {
    return call<PruneResult>('store_prune', { feedId, keep });
  }

  async exportAll(): Promise<Record<string, Article[]>> {
    const out: Record<string, Article[]> = {};
    let offset = 0;
    for (;;) {
      const page = await call<ArticlePage>('store_list', {
        query: { offset, limit: EXPORT_PAGE, sort: 'date-desc' },
      });
      for (const article of page.items) {
        (out[article.feedId] ??= []).push(article);
      }
      offset += page.items.length;
      if (!page.items.length || offset >= page.total) break;
    }
    return out;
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
    return call<string | null>('store_meta_get', { key: wellFormed(key) });
  }

  setMeta(key: string, value: string): Promise<void> {
    return call('store_meta_set', { key: wellFormed(key), value: wellFormed(value) });
  }

  stats(): Promise<RepoStats> {
    return call<RepoStats>('store_stats');
  }

  compact(): Promise<RepoStats> {
    return call<RepoStats>('store_compact');
  }
}
