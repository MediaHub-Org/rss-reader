import { describe, expect, it } from 'vitest';
import { aboveRetentionCut, nextRetentionCut } from './retention';

describe('retention cut', () => {
  it('drops candidates at or below the cut and keeps newer ones', () => {
    const articles = [
      { id: 'new', publishedAt: 5 },
      { id: 'edge', publishedAt: 3 },
      { id: 'old', publishedAt: 1 },
    ];
    expect(aboveRetentionCut(articles, 3).map((article) => article.id)).toEqual(['new']);
    expect(aboveRetentionCut(articles, undefined)).toBe(articles);
  });

  it('never lowers an existing cut', () => {
    expect(nextRetentionCut(10, { removed: 2, prunedBefore: 4 })).toBe(10);
    expect(nextRetentionCut(2, { removed: 2, prunedBefore: 9 })).toBe(9);
    expect(nextRetentionCut(undefined, { removed: 1, prunedBefore: 7 })).toBe(7);
    expect(nextRetentionCut(7, { removed: 0, prunedBefore: 0 })).toBe(7);
  });
});
