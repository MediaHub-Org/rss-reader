import type { Article } from '../types';

export interface SearchOptions {
  caseSensitive?: boolean;
  fullText?: boolean;
  /** Interpret the needle as a regular expression. */
  regex?: boolean;
}

const foldedCache = new WeakMap<Article, string>();
const rawFoldedCache = new WeakMap<Article, string>();
let regexCache: { key: string; pattern: RegExp | null } | null = null;

/** Diacritic-insensitive text; mirrors the desktop search fold. */
export function foldAccent(text: string): string {
  return text.normalize('NFD').replace(/\p{M}/gu, '');
}

function foldLower(text: string): string {
  return foldAccent(text).toLowerCase();
}

function stripHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&[a-z#0-9]+;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Original-case text for case-sensitive body searches. */
export function rawSearchableText(article: Article): string {
  const cached = rawFoldedCache.get(article);
  if (cached !== undefined) return cached;

  const text = [
    article.title,
    article.summary,
    article.author ?? '',
    stripHtml(article.contentHtml),
  ]
    .join('\n');
  rawFoldedCache.set(article, text);
  return text;
}

/** Plain, accent-folded lower-case text for search. */
export function searchableText(article: Article): string {
  const cached = foldedCache.get(article);
  if (cached !== undefined) return cached;

  const text = foldLower(article.searchText ?? rawSearchableText(article));
  foldedCache.set(article, text);
  return text;
}

function rawFoldedText(article: Article): string {
  return foldAccent(rawSearchableText(article));
}

export function articleMatches(
  article: Article,
  query: string,
  options: SearchOptions = {}
): boolean {
  const needle = query.trim();
  if (!needle) return true;

  const fullText = options.fullText !== false;
  const caseSensitive = Boolean(options.caseSensitive);
  const titleText = [article.title, article.summary, article.author ?? ''].join('\n');

  if (options.regex) {
    // articleMatches runs once per article; compile the pattern only when the
    // query or case-sensitivity changes, not thousands of times per keystroke.
    const folded = foldAccent(needle);
    const key = `${caseSensitive ? '1' : '0'}\u0000${folded}`;
    if (!regexCache || regexCache.key !== key) {
      try {
        regexCache = { key, pattern: new RegExp(folded, caseSensitive ? '' : 'i') };
      } catch {
        regexCache = { key, pattern: null };
      }
    }
    if (!regexCache.pattern) return false;
    return regexCache.pattern.test(
      foldAccent(fullText ? rawSearchableText(article) : titleText)
    );
  }

  if (!fullText) {
    return caseSensitive
      ? foldAccent(titleText).includes(foldAccent(needle))
      : foldLower(titleText).includes(foldLower(needle));
  }

  if (caseSensitive) return rawFoldedText(article).includes(foldAccent(needle));
  return searchableText(article).includes(foldLower(needle));
}
