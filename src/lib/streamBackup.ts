/**
 * Streaming full-backup reader.
 *
 * The ZIP/gzip is decompressed and parsed incrementally, so a 47k-article
 * backup never becomes one 650 MB string. Metadata is collected first (feeds,
 * folders, read/starred ids, rules, preferences) and articles are delivered in
 * small batches to the caller.
 */
import { parser } from 'clarinet';
import { Unzip, UnzipInflate } from 'fflate';
import type { Article } from '../types';

const BACKUP_ENTRY = 'rss-reader-backup.json';
const BATCH = 100;

export interface BackupMetadataJson {
  app: 'rss-reader';
  version: number;
  feeds: unknown;
  folders: unknown;
  readIds: unknown;
  starredIds: unknown;
  rules: unknown;
  preferences: unknown;
}

export interface StreamHandlers {
  onMetadata?: (metadata: BackupMetadataJson) => void;
  onBatch?: (feedId: string, articles: Article[]) => void | Promise<void>;
}

export interface StreamedBackup {
  metadata: BackupMetadataJson;
  articles: number;
}

type Frame =
  | { kind: 'object'; value: Record<string, unknown>; key?: string }
  | { kind: 'array'; value: unknown[] };

async function detectKind(file: File): Promise<'zip' | 'gzip' | 'json'> {
  const head = new Uint8Array(await file.slice(0, 4).arrayBuffer());
  if (head[0] === 0x50 && head[1] === 0x4b) return 'zip';
  if (head[0] === 0x1f && head[1] === 0x8b) return 'gzip';
  return 'json';
}

function zipStream(file: File): ReadableStream<Uint8Array> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let cancelled = false;
  let found = false;
  let finished = false;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const unzipper = new Unzip((entry) => {
        if (entry.name !== BACKUP_ENTRY) {
          entry.ondata = () => {};
          return;
        }
        found = true;
        entry.ondata = (error, chunk, final) => {
          if (cancelled) return;
          if (error) {
            controller.error(error);
            return;
          }
          if (chunk?.length) controller.enqueue(chunk);
          if (final && !finished) {
            finished = true;
            controller.close();
          }
        };
        entry.start();
      });
      unzipper.register(UnzipInflate);

      reader = file.stream().getReader();
      void (async () => {
        try {
          for (;;) {
            const { done, value } = await reader!.read();
            if (done) {
              unzipper.push(new Uint8Array(0), true);
              if (!found) controller.error(new Error('That ZIP has no RSS Reader backup entry.'));
              break;
            }
            unzipper.push(value, false);
            if (cancelled) break;
          }
        } catch (err) {
          if (!cancelled) controller.error(err);
        }
      })();
    },
    cancel() {
      cancelled = true;
      void reader?.cancel();
    },
  });
}

function gzipStream(file: File): ReadableStream<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('This browser cannot stream gzip backups. Import the ZIP export instead.');
  }
  return file.stream().pipeThrough(new DecompressionStream('gzip'));
}

function openStream(file: File, kind: 'zip' | 'gzip' | 'json'): ReadableStream<Uint8Array> {
  if (kind === 'zip') return zipStream(file);
  if (kind === 'gzip') return gzipStream(file);
  return file.stream();
}

function buildMetadata(root: Record<string, unknown>): BackupMetadataJson {
  const value = (key: string, fallback: unknown) => root[key] ?? fallback;
  return {
    app: 'rss-reader',
    version: typeof root.version === 'number' ? root.version : 1,
    feeds: value('feeds', []),
    folders: value('folders', []),
    readIds: value('readIds', []),
    starredIds: value('starredIds', []),
    rules: value('rules', []),
    preferences: value('preferences', {}),
  };
}

function cleanArticle(raw: Record<string, unknown>, feedId: string): Article | null {
  const id = typeof raw.id === 'string' ? raw.id : '';
  if (!id) return null;
  return {
    id,
    feedId,
    title: typeof raw.title === 'string' ? raw.title : '(untitled)',
    link: typeof raw.link === 'string' ? raw.link : undefined,
    summary: typeof raw.summary === 'string' ? raw.summary : '',
    contentHtml: typeof raw.contentHtml === 'string' ? raw.contentHtml : '',
    searchText: typeof raw.searchText === 'string' ? raw.searchText : undefined,
    author: typeof raw.author === 'string' ? raw.author : undefined,
    publishedAt: typeof raw.publishedAt === 'number' ? raw.publishedAt : 0,
    thumbnail: typeof raw.thumbnail === 'string' ? raw.thumbnail : undefined,
    youtubeId: typeof raw.youtubeId === 'string' ? raw.youtubeId : undefined,
    audioUrl: typeof raw.audioUrl === 'string' ? raw.audioUrl : undefined,
    audioType: typeof raw.audioType === 'string' ? raw.audioType : undefined,
  };
}

/**
 * Parse the metadata only. The stream is cancelled as soon as the `articles`
 * key appears, so large backups are not decompressed twice for a preview.
 */
export async function readBackupMetadata(file: File): Promise<BackupMetadataJson> {
  const { metadata } = await scanBackup(file, {}, true);
  return metadata;
}

/** Parse metadata and stream article batches. */
export async function restoreBackupStream(
  file: File,
  handlers: Pick<StreamHandlers, 'onBatch'>
): Promise<StreamedBackup> {
  return scanBackup(file, handlers, false);
}

async function scanBackup(
  file: File,
  handlers: StreamHandlers,
  metadataOnly: boolean
): Promise<StreamedBackup> {
  const kind = await detectKind(file);
  return scanBackupStream(openStream(file, kind), handlers, metadataOnly);
}

/** Exposed for tests and for callers that already have a byte stream. */
export async function scanBackupStream(
  stream: ReadableStream<Uint8Array>,
  handlers: StreamHandlers,
  metadataOnly: boolean
): Promise<StreamedBackup> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const json = parser();

  let root: Record<string, unknown> | null = null;
  const stack: Frame[] = [];
  let metadata: BackupMetadataJson | null = null;
  let count = 0;
  let phase: 'root' | 'articles' = 'root';
  let articlesMapOpen = false;
  let feedId: string | null = null;
  let inFeed = false;
  let article: Record<string, unknown> | null = null;
  let articleKey: string | undefined;
  let feedArticles: Article[] = [];
  const queue: Array<{ feedId: string; articles: Article[] }> = [];
  let stopped = false;
  let failure: Error | null = null;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    void reader.cancel().catch(() => {});
  };

  const flush = async () => {
    while (queue.length) {
      const item = queue.shift()!;
      await handlers.onBatch?.(item.feedId, item.articles);
    }
  };

  const emitMetadata = () => {
    if (!root || metadata) return;
    metadata = buildMetadata(root);
    handlers.onMetadata?.(metadata);
  };

  const attach = (value: unknown) => {
    const parent = stack[stack.length - 1];
    if (!parent) return;
    if (parent.kind === 'array') {
      parent.value.push(value);
    } else if (parent.key !== undefined) {
      parent.value[parent.key] = value;
      parent.key = undefined;
    }
  };

  const pushObject = (key?: string) => {
    const value: Record<string, unknown> = {};
    if (!root) root = value;
    else attach(value);
    stack.push({ kind: 'object', value, key });
  };

  const queueBatch = () => {
    if (!feedId || !feedArticles.length) return;
    queue.push({ feedId, articles: feedArticles });
    count += feedArticles.length;
    feedArticles = [];
  };

  json.onopenobject = (key) => {
    if (stopped) return;
    if (phase === 'articles') {
      if (!articlesMapOpen) {
        articlesMapOpen = true;
        feedId = key ?? null;
      } else if (inFeed && !article) {
        article = {};
        articleKey = key;
      } else {
        failure = new Error('Unexpected object inside a backup article.');
      }
      return;
    }
    pushObject(key);
  };

  json.onkey = (key) => {
    if (stopped) return;
    if (phase === 'articles') {
      if (article) articleKey = key;
      else if (!inFeed) feedId = key;
      return;
    }
    const top = stack[stack.length - 1];
    if (top?.kind === 'object') {
      top.key = key;
      if (stack.length === 1 && key === 'articles') {
        emitMetadata();
        if (metadataOnly) {
          stop();
          return;
        }
        phase = 'articles';
      }
    }
  };

  json.onopenarray = () => {
    if (stopped) return;
    if (phase === 'articles' && !inFeed) {
      inFeed = true;
      feedArticles = [];
      return;
    }
    if (phase === 'articles') {
      failure = new Error('Unexpected array inside a backup article.');
      return;
    }
    const value: unknown[] = [];
    attach(value);
    stack.push({ kind: 'array', value });
  };

  json.onvalue = (value) => {
    if (stopped) return;
    if (phase === 'articles') {
      if (article && articleKey !== undefined) {
        article[articleKey] = value;
        articleKey = undefined;
      }
      return;
    }
    attach(value);
  };

  json.oncloseobject = () => {
    if (stopped) return;
    if (phase === 'articles') {
      if (article) {
        const clean = cleanArticle(article, feedId ?? '');
        if (clean) {
          feedArticles.push(clean);
          if (feedArticles.length >= BATCH) queueBatch();
        }
        article = null;
        articleKey = undefined;
      } else if (articlesMapOpen && !inFeed) {
        articlesMapOpen = false;
      }
      return;
    }
    stack.pop();
    if (!stack.length) emitMetadata();
  };

  json.onclosearray = () => {
    if (stopped) return;
    if (phase === 'articles' && inFeed) {
      queueBatch();
      inFeed = false;
      feedId = null;
      return;
    }
    stack.pop();
  };

  json.onerror = (error) => {
    failure = error instanceof Error ? error : new Error(String(error));
    stop();
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      json.write(decoder.decode(value, { stream: true }));
      await flush();
      if (stopped) break;
    }
    if (!stopped) {
      const tail = decoder.decode();
      if (tail) json.write(tail);
      json.close();
      await flush();
    }
  } finally {
    if (!stopped) await reader.cancel().catch(() => {});
  }

  if (failure) throw failure;
  if (!metadata) {
    if (!root) throw new Error('That file is not an RSS Reader backup.');
    emitMetadata();
  }
  return { metadata: metadata!, articles: count };
}
