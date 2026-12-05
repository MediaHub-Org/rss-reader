import { useEffect, useMemo } from 'react';
import type { RefObject } from 'react';
import { store } from '../store/store';
import { useStore } from './useStore';
import { useVisibleArticlesContext } from './visibleArticlesContext';
import { flushPositions, positionFor, rememberPosition, clampPosition } from '../lib/readingPosition';

/**
 * State shared by both reader layouts (full screen and side panel): the open
 * article, its neighbours in the visible list and how to move between them.
 */
export function useReader() {
  const state = useStore();
  const { ids, ensureIds } = useVisibleArticlesContext();

  // Full-view ids are resolved only when the reader opens, not at startup.
  useEffect(() => {
    ensureIds();
  }, [ensureIds]);

  const activeId = state.ui.activeArticleId;
  const article = useMemo(
    () =>
      Object.values(state.articles)
        .flat()
        .find((item) => item.id === activeId),
    [state.articles, activeId]
  );

  useEffect(() => {
    if (activeId && !article) void store.ensureArticle(activeId);
  }, [article, activeId]);

  const index = article ? ids.indexOf(article.id) : -1;
  const previous = index > 0 ? ids[index - 1] : null;
  const next = index >= 0 && index < ids.length - 1 ? ids[index + 1] : null;

  const open = (id: string) => {
    if (!store.getSnapshot().readIds[id]) store.toggleRead(id);
    void store.ensureArticle(id).then(() => store.setActiveArticle(id));
    // Keep the list in step with the reader (visible beside the side panel,
    // and where the user lands after closing the full-screen reader).
    requestAnimationFrame(() => {
      document
        .querySelector(`[data-article-id="${CSS.escape(id)}"]`)
        ?.scrollIntoView({ block: 'nearest' });
    });
  };

  return { article, ids, position: index >= 0 ? index + 1 : 0, previous, next, open };
}

/**
 * The reader keeps its own scroll container. Remember where each article was
 * left and restore it when it opens again; the list keeps its own position.
 */
export function useReadingPosition(scrollerRef: RefObject<HTMLElement | null>, articleId: string | null) {
  useEffect(() => {
    if (!articleId) return;
    const scroller = scrollerRef.current;
    if (!scroller) return;

    const target = positionFor(articleId);
    const frame = requestAnimationFrame(() => {
      const max = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      scroller.scrollTop = clampPosition(target, max);
    });
    const onScroll = () => rememberPosition(articleId, scroller.scrollTop);
    scroller.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      cancelAnimationFrame(frame);
      scroller.removeEventListener('scroll', onScroll);
      flushPositions();
    };
  }, [scrollerRef, articleId]);
}
