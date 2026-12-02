import { isDesktopApp } from '../desktop';
import type { ArticleRepo } from './types';
import { NativeArticleRepo } from './native';
import { WebArticleRepo } from './web';

export const STORE_FLAG = 'rss-reader:store';

let repoPromise: Promise<ArticleRepo> | null = null;

function localFlag(): string | null {
  try {
    return localStorage.getItem(STORE_FLAG);
  } catch {
    return null;
  }
}

/** `web`, `native`, or null for the platform default. */
export function backendPreference(): 'web' | 'native' | null {
  const env = import.meta.env.VITE_STORE_BACKEND;
  if (env === 'web' || env === 'native') return env;
  const flag = localFlag();
  return flag === 'web' || flag === 'native' ? flag : null;
}

async function createRepo(): Promise<ArticleRepo> {
  // Native storage only exists inside the desktop shell; the PWA and Android
  // builds always use IndexedDB. The flag is an escape hatch, not a way to
  // force a missing backend.
  if (backendPreference() === 'web' || !isDesktopApp()) {
    return new WebArticleRepo();
  }
  return new NativeArticleRepo();
}

/** One repository per app launch. */
export function getArticleRepo(): Promise<ArticleRepo> {
  repoPromise ??= createRepo();
  return repoPromise;
}

/** Test hook: drop the singleton so the next call builds a fresh adapter. */
export function resetArticleRepoForTests(): void {
  repoPromise = null;
}
