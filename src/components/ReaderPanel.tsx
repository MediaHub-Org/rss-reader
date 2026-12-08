import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent, PointerEvent } from 'react';
import { useReader, useReadingPosition } from '../hooks/useReader';
import {
  clampReaderWidth,
  loadReaderWidth,
  saveReaderWidth,
  MAX_READER_WIDTH,
  MIN_READER_WIDTH,
} from '../lib/readerMode';
import { ArticleDetail } from './ArticleDetail';
import { ReaderNav, ReaderPager } from './ReaderNav';
import { t } from '../lib/i18n';
import { cleanTitle } from '../lib/format';

/**
 * Desktop side panel for the compact, list and magazine views: the list stays
 * visible and usable on the left, the article opens on the right. The divider
 * is draggable (and keyboard-resizable); the width is remembered.
 */
export function ReaderPanel() {
  const { article, ids, position, previous, next, open } = useReader();
  const [width, setWidth] = useState(loadReaderWidth);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const titleFocused = useRef(false);
  const articleId = article?.id ?? null;

  useReadingPosition(scrollerRef, articleId);

  /* Move focus to the article when the panel opens, not on every step: the
     list keeps focus while the user walks it with j/k or the mouse. */
  useEffect(() => {
    if (!articleId || titleFocused.current) return;
    titleFocused.current = true;
    document.getElementById('article-reader-title')?.focus({ preventScroll: true });
  }, [articleId]);

  const resize = (value: number) => {
    const next = clampReaderWidth(value);
    setWidth(next);
    saveReaderWidth(next);
  };

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    const area = event.currentTarget.parentElement?.getBoundingClientRect();
    if (!area) return;
    event.preventDefault();
    const handle = event.currentTarget;
    handle.setPointerCapture(event.pointerId);
    document.body.dataset.resizing = 'reader';
    const move = (e: globalThis.PointerEvent) => resize((area.right - e.clientX) / area.width);
    const up = () => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
      handle.removeEventListener('pointercancel', up);
      delete document.body.dataset.resizing;
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
    handle.addEventListener('pointercancel', up);
  };

  const onHandleKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 0.1 : 0.02;
    const keys: Record<string, number> = {
      ArrowLeft: width + step,
      ArrowRight: width - step,
      Home: MAX_READER_WIDTH,
      End: MIN_READER_WIDTH,
    };
    if (!(event.key in keys)) return;
    // The app's own arrow shortcuts (previous/next article) must not run.
    event.preventDefault();
    event.stopPropagation();
    resize(keys[event.key]);
  };

  if (!article) return null;

  const percent = Math.round(width * 100);
  return (
    <>
      <div
        className="reader-resizer"
        role="separator"
        aria-orientation="vertical"
        aria-label={t('Resize the reader')}
        aria-valuemin={Math.round(MIN_READER_WIDTH * 100)}
        aria-valuemax={Math.round(MAX_READER_WIDTH * 100)}
        aria-valuenow={percent}
        tabIndex={0}
        onPointerDown={onPointerDown}
        onKeyDown={onHandleKey}
        onDoubleClick={() => resize(0.5)}
      />
      <aside
        className="reader-panel"
        style={{ flexBasis: `${percent}%` }}
        aria-labelledby="article-reader-title"
      >
        <p className="sr-only" role="status" aria-live="polite">
          {t('Article {index} of {total}: {title}', {
            index: position,
            total: ids.length,
            title: cleanTitle(article.title),
          })}
        </p>
        <div className="reader-panel__scroll" ref={scrollerRef}>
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
      </aside>
    </>
  );
}
