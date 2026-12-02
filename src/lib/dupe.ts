import type { Article } from '../types';

/**
 * Identity used to collapse a story syndicated through several feeds. Matches
 * the Rust `dupe_key`: normalised title plus the link without query/hash.
 */
export function duplicateKey(article: Article): string | null {
  const title = article.title.trim().replace(/\s+/g, ' ').toLowerCase();
  if (!title) return null;
  const link = article.link
    ?.split(/[?#]/, 1)[0]
    .replace(/\/+$/, '')
    .toLowerCase();
  return `${title}\n${link ?? ''}`;
}

/** Keep the first occurrence in the list; the caller sorts newest first. */
export function collapseDuplicates(list: Article[]): Article[] {
  const seen = new Set<string>();
  return list.filter((article) => {
    const key = duplicateKey(article);
    if (!key) return true;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
