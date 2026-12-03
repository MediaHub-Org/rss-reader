import type { ArticleRepo } from './types';
import { loadAllArticlesStrict, loadReadIds, loadStarredIds } from '../storage';

export const MIGRATION_KEY = 'migrated_from_indexeddb';
const ARTICLE_BATCH = 100;
const STATE_BATCH = 1000;
/** Article ids are `f<hex>-<hex>`; anything else cannot become article_state. */
const ARTICLE_ID = /^f[0-9a-z]+-[0-9a-z]+$/i;

function chunks<T>(list: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let index = 0; index < list.length; index += size) {
    out.push(list.slice(index, index + size));
  }
  return out;
}

/**
 * Copy the IndexedDB cache and the localStorage read/star maps into SQLite
 * once. The marker is written only after every batch succeeds, so a crash or
 * an IPC error simply retries on the next launch; IndexedDB is never deleted
 * here, which is what makes the `rss-reader:store=web` rollback safe.
 */
export async function migrateFromIndexedDb(
  repo: ArticleRepo,
  keepFeedIds?: Set<string>
): Promise<'skipped' | 'migrated'> {
  if (await repo.getMeta(MIGRATION_KEY)) return 'skipped';

  const [articles, read, starred] = await Promise.all([
    loadAllArticlesStrict(),
    Promise.resolve(loadReadIds()),
    Promise.resolve(loadStarredIds()),
  ]);

  const feeds = Object.entries(articles).filter(
    ([feedId, list]) =>
      Array.isArray(list) &&
      list.length > 0 &&
      (!keepFeedIds || keepFeedIds.has(feedId))
  );
  const readIds = Object.keys(read).filter((id) => ARTICLE_ID.test(id));
  const starredIds = Object.keys(starred).filter((id) => ARTICLE_ID.test(id));

  if (!feeds.length && !readIds.length && !starredIds.length) {
    await repo.setMeta(MIGRATION_KEY, '1');
    return 'skipped';
  }

  for (const [feedId, list] of feeds) {
    const batches = chunks(list, ARTICLE_BATCH);
    for (const [index, batch] of batches.entries()) {
      try {
        await repo.upsert(feedId, batch, index === 0 ? 'replace' : 'merge');
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        throw new Error(`feed ${feedId}, batch ${index + 1}/${batches.length}: ${detail}`);
      }
    }
  }

  for (const batch of chunks(readIds, STATE_BATCH)) {
    await repo.setRead(batch, true);
  }
  for (const batch of chunks(starredIds, STATE_BATCH)) {
    await repo.setStarred(batch, true);
  }

  await repo.setMeta(MIGRATION_KEY, '1');
  await repo.setMeta('migration_error', '');
  return 'migrated';
}
