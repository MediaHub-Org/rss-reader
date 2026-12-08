import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, TouchEvent } from 'react';
import { useMediaQuery } from '../hooks/useMediaQuery';
import { useReader, useReadingPosition } from '../hooks/useReader';
import { leaveArticle } from '../lib/viewHistory';
import { NARROW_QUERY, swipeDirection } from '../lib/readerMode';
import { ArticleDetail } from './ArticleDetail';
import { Dialog } from './Dialog';
import { ReaderNav, ReaderPager } from './ReaderNav';
import { t } from '../lib/i18n';
import { cleanTitle } from '../lib/format';

/**
 * Full-screen reader. On desktop (card view) it takes the whole news column and
 * leaves the sidebar and the top bar usable; on phones and narrow windows it
 * takes the whole screen in every view. Back button, previous/next, arrow keys
 * and horizontal swipes move through the visible list.
 */
type Frame = { left: number; top: number; width: number; height: number };

/** Box of the news column: the desktop reader neither covers the sidebar nor the top bar. */
function readContentFrame(): Frame | null {
  const element = document.querySelector('.content-area');
  if (!element) return null;
  const rect = element.getBoundingClientRect();
  return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
}

/** Elements whose own horizontal gestures win over the article swipe. */
const OWN_GESTURES = 'iframe, video, audio, input, textarea, pre, table, .media-embed';

export function ArticleOverlay() {
  /**
   * On narrow layouts the sidebar is an off-canvas drawer, so the reader is
   * modal (trap, aria-modal, everything locked). On desktop it is non-modal:
   * the sidebar and the top bar stay reachable and usable.
   */
  const modal = useMediaQuery(NARROW_QUERY);
  const [frame, setFrame] = useState<Frame | null>(() => readContentFrame());

  useLayoutEffect(() => {
    if (modal) return;
    const sync = () => setFrame(readContentFrame());
    sync();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(sync);
    const content = document.querySelector('.content-area');
    const sidebar = document.querySelector('.sidebar');
    if (observer) {
      if (content) observer.observe(content);
      if (sidebar) observer.observe(sidebar);
    }
    window.addEventListener('resize', sync);
    return () => {
      window.removeEventListener('resize', sync);
      observer?.disconnect();
    };
  }, [modal]);

  const backdropStyle: CSSProperties | undefined =
    !modal && frame
      ? { left: frame.left, top: frame.top, width: frame.width, height: frame.height, right: 'auto', bottom: 'auto' }
      : undefined;

  /* The list behind the reader leaves the tab order and the accessibility tree. */
  useEffect(() => {
    const content = document.querySelector<HTMLElement>('.content-area');
    if (!content) return;
    content.inert = true;
    return () => {
      content.inert = false;
    };
  }, []);

  const { article, ids, position, previous, next, open } = useReader();

  const scrollerRef = useRef<HTMLElement | null>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const articleId = article?.id ?? null;
  useLayoutEffect(() => {
    scrollerRef.current = contentRef.current?.closest<HTMLElement>('.article-overlay__dialog') ?? null;
  });
  useReadingPosition(scrollerRef, articleId);

  /* Slide the new article in from the side it came from. */
  const lastIndex = useRef(position);
  const [enter, setEnter] = useState<'next' | 'previous' | null>(null);
  useEffect(() => {
    if (position && lastIndex.current && position !== lastIndex.current) {
      setEnter(position > lastIndex.current ? 'next' : 'previous');
    }
    lastIndex.current = position;
  }, [position]);

  const touch = useRef<{ x: number; y: number; at: number } | null>(null);
  const onTouchStart = (event: TouchEvent) => {
    const target = event.target as Element;
    if (event.touches.length !== 1 || target.closest(OWN_GESTURES)) {
      touch.current = null;
      return;
    }
    const point = event.touches[0];
    touch.current = { x: point.clientX, y: point.clientY, at: Date.now() };
  };
  const onTouchEnd = (event: TouchEvent) => {
    const start = touch.current;
    touch.current = null;
    if (!start || window.getSelection()?.toString()) return;
    const point = event.changedTouches[0];
    const swipe = swipeDirection(point.clientX - start.x, point.clientY - start.y, Date.now() - start.at);
    if (swipe === 'next' && next) open(next);
    if (swipe === 'previous' && previous) open(previous);
  };

  if (!article) return null;

  return (
    <Dialog
      open
      onClose={leaveArticle}
      title=""
      bare
      modal={modal}
      ariaLabelledBy="article-reader-title"
      size="lg"
      className="article-overlay__dialog"
      backdropClassName="article-overlay__backdrop"
      backdropStyle={backdropStyle}
    >
      <p className="sr-only" role="status" aria-live="polite">
        {t('Article {index} of {total}: {title}', {
          index: position,
          total: ids.length,
          title: cleanTitle(article.title),
        })}
      </p>
      <div
        ref={contentRef}
        key={article.id}
        className="reader-page"
        data-enter={enter ?? undefined}
        onTouchStart={onTouchStart}
        onTouchEnd={onTouchEnd}
      >
        <ArticleDetail
          lead={<ReaderNav />}
          pager={
            <ReaderPager
              position={position}
              total={ids.length}
              previous={previous}
              next={next}
              onOpen={open}
            />
          }
        />
      </div>
    </Dialog>
  );
}
