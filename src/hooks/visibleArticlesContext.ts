import { createContext, useContext } from 'react';
import type { VisibleArticles } from './useVisibleArticles';

/** One paged view shared by the list, toolbar and reader in the same render. */
export const VisibleArticlesContext = createContext<VisibleArticles | null>(null);

export function useVisibleArticlesContext(): VisibleArticles {
  const value = useContext(VisibleArticlesContext);
  if (!value) throw new Error('VisibleArticlesContext is missing');
  return value;
}
