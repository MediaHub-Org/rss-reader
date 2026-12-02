import { describe, expect, it } from 'vitest';
import type { Article } from '../types';
import { collapseDuplicates, duplicateKey } from './dupe';

const article = (overrides: Partial<Article> = {}): Article => ({
  id: 'a1',
  feedId: 'f1',
  title: 'Same story',
  link: 'https://example.com/story?utm_source=one',
  summary: 'Summary',
  contentHtml: '<p>Body</p>',
  publishedAt: 1,
  ...overrides,
});

describe('duplicateKey', () => {
  it('ignores tracking parameters and a trailing slash', () => {
    expect(duplicateKey(article())).toBe(
      duplicateKey(article({ link: 'https://example.com/story/' }))
    );
  });

  it('does not collapse different titles that share a link', () => {
    expect(duplicateKey(article({ title: 'One' }))).not.toBe(
      duplicateKey(article({ title: 'Two' }))
    );
  });

  it('returns null for an untitled article', () => {
    expect(duplicateKey(article({ title: '  ' }))).toBeNull();
  });
});

describe('collapseDuplicates', () => {
  it('keeps the first (newest) copy per story', () => {
    const newest = article({ id: 'a1', feedId: 'f1', publishedAt: 3 });
    const older = article({
      id: 'b1',
      feedId: 'f2',
      link: 'https://example.com/story/',
      publishedAt: 1,
    });
    const other = article({ id: 'c1', title: 'Other', link: 'https://example.com/other' });

    expect(collapseDuplicates([newest, older, other]).map((item) => item.id)).toEqual([
      'a1',
      'c1',
    ]);
  });
});
