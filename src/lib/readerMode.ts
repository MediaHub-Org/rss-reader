import type { ArticleView } from '../types';

/**
 * How the reader opens an article.
 *
 * - `full`: the article takes the whole news column (desktop, card view) or the
 *   whole screen (phones and narrow windows, every view), with a Back button,
 *   previous/next and swipe gestures.
 * - `side`: desktop list-like views (compact, list, magazine) keep the list on
 *   the left and show the article in a resizable panel next to it.
 */
export type ReaderMode = 'full' | 'side';

/** Same breakpoint as the off-canvas sidebar. */
export const NARROW_QUERY = '(max-width: 68.75rem)';

export function readerMode(view: ArticleView, narrow: boolean): ReaderMode {
  if (narrow || view === 'card') return 'full';
  return 'side';
}

/* ------------------------------ panel width ------------------------------ */

const WIDTH_KEY = 'rss-reader:reader-width';
export const MIN_READER_WIDTH = 0.3;
export const MAX_READER_WIDTH = 0.7;
export const DEFAULT_READER_WIDTH = 0.5;

export function clampReaderWidth(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_READER_WIDTH;
  return Math.min(MAX_READER_WIDTH, Math.max(MIN_READER_WIDTH, value));
}

/** Share of the news column the side panel takes (0.3–0.7). */
export function loadReaderWidth(): number {
  try {
    const raw = localStorage.getItem(WIDTH_KEY);
    return raw === null ? DEFAULT_READER_WIDTH : clampReaderWidth(Number(raw));
  } catch {
    return DEFAULT_READER_WIDTH;
  }
}

export function saveReaderWidth(value: number): void {
  try {
    localStorage.setItem(WIDTH_KEY, String(Math.round(clampReaderWidth(value) * 1000) / 1000));
  } catch {
    /* private mode or full storage: the width just isn't remembered */
  }
}

/* -------------------------------- swipes --------------------------------- */

export type Swipe = 'previous' | 'next' | null;

/**
 * A horizontal swipe: long enough, clearly sideways and quick. Swiping left
 * (finger moves towards the left edge) shows the next article.
 */
export function swipeDirection(dx: number, dy: number, ms: number): Swipe {
  if (ms > 700) return null;
  if (Math.abs(dx) < 60) return null;
  if (Math.abs(dx) < Math.abs(dy) * 1.8) return null;
  return dx < 0 ? 'next' : 'previous';
}
