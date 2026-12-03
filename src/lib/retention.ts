import type { PruneResult } from './repo/types';

/**
 * Retention cut helpers.
 *
 * A feed keeps at most `keepLimit` articles. After pruning, the newest removed
 * timestamp becomes a floor: a later refresh that still offers those old items
 * must not insert them again (otherwise they reappear as “new”, get pruned and
 * trigger a notification on every refresh).
 */
export function aboveRetentionCut<T extends { publishedAt: number }>(
  articles: T[],
  prunedBefore: number | undefined
): T[] {
  const cut = prunedBefore ?? 0;
  return cut > 0 ? articles.filter((article) => article.publishedAt > cut) : articles;
}

/** Keep the highest cut seen; a smaller one never reopens pruned history. */
export function nextRetentionCut(
  current: number | undefined,
  result: PruneResult
): number | undefined {
  if (result.removed <= 0 || result.prunedBefore <= 0) return current;
  return Math.max(current ?? 0, result.prunedBefore);
}
