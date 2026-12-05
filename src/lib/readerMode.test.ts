import { beforeEach, describe, expect, it } from 'vitest';
import {
  clampReaderWidth,
  DEFAULT_READER_WIDTH,
  loadReaderWidth,
  readerMode,
  saveReaderWidth,
  swipeDirection,
} from './readerMode';

describe('readerMode', () => {
  it('opens card view full screen and the other views in a side panel on desktop', () => {
    expect(readerMode('card', false)).toBe('full');
    expect(readerMode('compact', false)).toBe('side');
    expect(readerMode('list', false)).toBe('side');
    expect(readerMode('magazine', false)).toBe('side');
  });

  it('always opens full screen on narrow screens', () => {
    for (const view of ['card', 'compact', 'list', 'magazine'] as const) {
      expect(readerMode(view, true)).toBe('full');
    }
  });
});

describe('reader width', () => {
  beforeEach(() => localStorage.clear());

  it('clamps to 30–70 % and falls back to half', () => {
    expect(clampReaderWidth(0.1)).toBe(0.3);
    expect(clampReaderWidth(0.9)).toBe(0.7);
    expect(clampReaderWidth(Number.NaN)).toBe(DEFAULT_READER_WIDTH);
    expect(loadReaderWidth()).toBe(DEFAULT_READER_WIDTH);
  });

  it('remembers the chosen width', () => {
    saveReaderWidth(0.62);
    expect(loadReaderWidth()).toBe(0.62);
    localStorage.setItem('rss-reader:reader-width', 'garbage');
    expect(loadReaderWidth()).toBe(DEFAULT_READER_WIDTH);
  });
});

describe('swipeDirection', () => {
  it('maps a quick sideways swipe to next/previous', () => {
    expect(swipeDirection(-120, 10, 200)).toBe('next');
    expect(swipeDirection(120, -10, 200)).toBe('previous');
  });

  it('ignores short, vertical or slow gestures', () => {
    expect(swipeDirection(-40, 0, 200)).toBeNull();
    expect(swipeDirection(-100, 90, 200)).toBeNull();
    expect(swipeDirection(-200, 0, 1200)).toBeNull();
  });
});
