import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Article } from '../../types';
import type { ArticleRepo } from './types';
import { migrateFromIndexedDb, MIGRATION_KEY } from './migrate';

const storage = vi.hoisted(() => {
  const state = {
    articles: {} as Record<string, Article[]>,
    read: {} as Record<string, true>,
    starred: {} as Record<string, true>,
  };
  return {
    state,
    loadAllArticles: vi.fn(async () => state.articles),
    loadAllArticlesStrict: vi.fn(async () => state.articles),
    loadReadIds: vi.fn(() => state.read),
    loadStarredIds: vi.fn(() => state.starred),
  };
});

vi.mock('../storage', () => ({
  loadAllArticles: storage.loadAllArticles,
  loadAllArticlesStrict: storage.loadAllArticlesStrict,
  loadReadIds: storage.loadReadIds,
  loadStarredIds: storage.loadStarredIds,
}));

const article = (id: string): Article => ({
  id,
  feedId: 'f1',
  title: `Title ${id}`,
  summary: 'Summary',
  contentHtml: '<p>Body</p>',
  publishedAt: 1,
});

function fakeRepo(): ArticleRepo {
  return {
    backend: 'native',
    init: vi.fn(async () => {}),
    list: vi.fn(),
    ids: vi.fn(),
    counts: vi.fn(),
    upsert: vi.fn(async () => {}),
    setRead: vi.fn(async () => {}),
    setStarred: vi.fn(async () => {}),
    replaceReadIds: vi.fn(async () => {}),
    replaceStarredIds: vi.fn(async () => {}),
    removeFeed: vi.fn(async () => {}),
    prune: vi.fn(async () => ({ removed: 0, prunedBefore: 0 })),
    exportAll: vi.fn(async () => ({})),
    importAll: vi.fn(async () => {}),
    clear: vi.fn(async () => {}),
    readIds: vi.fn(async () => ({})),
    starredIds: vi.fn(async () => ({})),
    getMeta: vi.fn(async () => null),
    setMeta: vi.fn(async () => {}),
    stats: vi.fn(async () => ({ articleCount: 0, unread: 0, starred: 0, bytes: 0 })),
  } as unknown as ArticleRepo;
}

beforeEach(() => {
  storage.state.articles = {};
  storage.state.read = {};
  storage.state.starred = {};
  storage.loadAllArticles.mockClear();
  storage.loadAllArticlesStrict.mockClear();
  storage.loadReadIds.mockClear();
  storage.loadStarredIds.mockClear();
});

describe('migrateFromIndexedDb', () => {
  it('skips when the marker is already present', async () => {
    const repo = fakeRepo();
    vi.mocked(repo.getMeta).mockResolvedValue('1');

    expect(await migrateFromIndexedDb(repo)).toBe('skipped');
    expect(storage.loadAllArticles).not.toHaveBeenCalled();
    expect(repo.setMeta).not.toHaveBeenCalled();
  });

  it('marks an empty cache as migrated without importing', async () => {
    const repo = fakeRepo();

    expect(await migrateFromIndexedDb(repo)).toBe('skipped');
    expect(repo.upsert).not.toHaveBeenCalled();
    expect(repo.setMeta).toHaveBeenCalledWith(MIGRATION_KEY, '1');
  });

  it('copies articles in batches and read/star state', async () => {
    storage.state.articles = {
      f1: Array.from({ length: 250 }, (_, index) => article(`f1-${index}`)),
    };
    storage.state.read = { 'f1-1': true, 'not-an-id': true };
    storage.state.starred = { 'f1-2': true };

    const repo = fakeRepo();
    expect(await migrateFromIndexedDb(repo)).toBe('migrated');

    const calls = vi.mocked(repo.upsert).mock.calls;
    expect(calls.map(([, list]) => list.length)).toEqual([100, 100, 50]);
    expect(calls.map(([, , mode]) => mode)).toEqual(['replace', 'merge', 'merge']);
    expect(repo.setRead).toHaveBeenCalledWith(['f1-1'], true);
    expect(repo.setStarred).toHaveBeenCalledWith(['f1-2'], true);
    expect(repo.setMeta).toHaveBeenCalledWith(MIGRATION_KEY, '1');
  });

  it('chunks large read maps', async () => {
    storage.state.read = Object.fromEntries(
      Array.from({ length: 1500 }, (_, index) => [`f1-${index}`, true] as const)
    );
    const repo = fakeRepo();

    await migrateFromIndexedDb(repo);

    expect(vi.mocked(repo.setRead).mock.calls.map(([ids]) => ids.length)).toEqual([1000, 500]);
  });

  it('does not mark the migration when a batch fails', async () => {
    storage.state.articles = {
      f1: Array.from({ length: 250 }, (_, index) => article(`f1-${index}`)),
    };
    const repo = fakeRepo();
    vi.mocked(repo.upsert)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('disk full'));

    await expect(migrateFromIndexedDb(repo)).rejects.toThrow('disk full');
    expect(repo.setMeta).not.toHaveBeenCalled();
  });

  it('does not mark the migration when IndexedDB cannot be read', async () => {
    storage.loadAllArticlesStrict.mockRejectedValueOnce(new Error('blocked'));
    const repo = fakeRepo();

    await expect(migrateFromIndexedDb(repo)).rejects.toThrow('blocked');
    expect(repo.setMeta).not.toHaveBeenCalled();
  });
});
