import type { ArticleRepo } from './types';
import { WebArticleRepo } from './web';

let repoPromise: Promise<ArticleRepo> | null = null;

/**
 * One repository per app launch. The native backend will be selected here in
 * the migration task; until then every build uses the browser backend.
 */
export function getArticleRepo(): Promise<ArticleRepo> {
  repoPromise ??= Promise.resolve(new WebArticleRepo());
  return repoPromise;
}

/** Test hook: drop the singleton so the next call builds a fresh adapter. */
export function resetArticleRepoForTests(): void {
  repoPromise = null;
}
