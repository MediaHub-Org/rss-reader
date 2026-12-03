import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Article } from '../../types';
import { WebArticleRepo } from './web';

const storage = vi.hoisted(() => {
  const state = {
    feeds: new Map<string, Article[]>(),
    read: {} as Record<string, true>,
    starred: {} as Record<string, true>,
  };

  return {
    state,
    loadAllArticles: vi.fn(async () => {
      const out: Record<string, Article[]> = {};
      for (const [feedId, list] of state.feeds) out[feedId] = list.map((a) => ({ ...a }));
      return out;
    }),
    saveArticles: vi.fn(async (feedId: string, list: Article[]) => {
      state.feeds.set(
        feedId,
        list.map((a) => ({ ...a }))
      );
    }),
    removeArticles: vi.fn(async (feedId: string) => {
      state.feeds.delete(feedId);
    }),
    clearArticleCache: vi.fn(async () => {
      state.feeds.clear();
    }),
    loadReadIds: vi.fn(() => ({ ...state.read })),
    saveReadIds: vi.fn((ids: Record<string, true>) => {
      state.read = { ...ids };
    }),
    loadStarredIds: vi.fn(() => ({ ...state.starred })),
    saveStarredIds: vi.fn((ids: Record<string, true>) => {
      state.starred = { ...ids };
    }),
    estimateUsage: vi.fn(() => ({ used: 1234, quota: 5 * 1024 * 1024 })),
  };
});

vi.mock('../storage', () => ({
  loadAllArticles: storage.loadAllArticles,
  saveArticles: storage.saveArticles,
  removeArticles: storage.removeArticles,
  clearArticleCache: storage.clearArticleCache,
  loadReadIds: storage.loadReadIds,
  saveReadIds: storage.saveReadIds,
  loadStarredIds: storage.loadStarredIds,
  saveStarredIds: storage.saveStarredIds,
  estimateUsage: storage.estimateUsage,
}));

const article = (
  id: string,
  feedId: string,
  publishedAt: number,
  overrides: Partial<Article> = {}
): Article => ({
  id,
  feedId,
  title: `Title ${id}`,
  summary: `Summary ${id}`,
  contentHtml: `<p>Body of ${id}</p>`,
  publishedAt,
  ...overrides,
});

async function repoWith(...feeds: Array<[string, Article[]]>) {
  for (const [feedId, list] of feeds) storage.state.feeds.set(feedId, list);
  const repo = new WebArticleRepo();
  await repo.init();
  return repo;
}

beforeEach(() => {
  storage.state.feeds.clear();
  storage.state.read = {};
  storage.state.starred = {};
  localStorage.clear();
  vi.clearAllMocks();
});

describe('WebArticleRepo', () => {
  it('round-trips articles by feed and merges by id', async () => {
    const repo = await repoWith();
    const first = article('a1', 'f1', 2);
    const second = article('a2', 'f1', 1);
    await repo.upsert('f1', [first, second], 'merge');

    expect((await repo.exportAll()).f1).toHaveLength(2);

    const updated = { ...first, title: 'Updated title' };
    await repo.upsert('f1', [updated], 'merge');

    const exported = await repo.exportAll();
    expect(exported.f1).toHaveLength(2);
    expect(exported.f1.find((a) => a.id === 'a1')?.title).toBe('Updated title');
  });

  it('round-trips metadata', async () => {
    const repo = await repoWith();
    expect(await repo.getMeta('migrated')).toBeNull();
    await repo.setMeta('migrated', '1');
    expect(await repo.getMeta('migrated')).toBe('1');
  });

  it('filters by read and starred and returns the id maps', async () => {
    const repo = await repoWith(['f1', [article('a1', 'f1', 2), article('a2', 'f1', 1)]]);
    await repo.setRead(['a1'], true);
    await repo.setStarred(['a2'], true);

    expect((await repo.list({ feedIds: ['f1'], filter: 'unread' })).items.map((a) => a.id)).toEqual([
      'a2',
    ]);
    expect(
      (await repo.list({ feedIds: ['f1'], filter: 'starred' })).items.map((a) => a.id)
    ).toEqual(['a2']);
    expect(await repo.readIds()).toEqual({ a1: true });
    expect(await repo.starredIds()).toEqual({ a2: true });
  });

  it('replaces the whole read and starred maps for a backup restore', async () => {
    const repo = await repoWith(['f1', [article('a1', 'f1', 1)]]);
    await repo.replaceReadIds({ a1: true, old: true });
    await repo.replaceStarredIds({ a1: true });

    expect(await repo.readIds()).toEqual({ a1: true, old: true });
    expect(await repo.starredIds()).toEqual({ a1: true });
    expect(storage.saveReadIds).toHaveBeenCalledWith({ a1: true, old: true });
  });

  it('keeps the current search options', async () => {
    const repo = await repoWith([
      'f1',
      [
        article('a1', 'f1', 3, { title: 'Rust WAL', contentHtml: '<p>Storage notes</p>' }),
        article('a2', 'f1', 2, { title: 'SQLite', contentHtml: '<p>rust in the body</p>' }),
        article('a3', 'f1', 1, { title: 'Unrelated' }),
      ],
    ]);

    expect((await repo.list({ query: 'rust' })).items.map((a) => a.id)).toEqual(['a1', 'a2']);
    expect(
      (await repo.list({ query: 'Rust', search: { caseSensitive: true, fullText: true, regex: false } }))
        .items.map((a) => a.id)
    ).toEqual(['a1']);
    expect(
      (await repo.list({ query: 'Rust', search: { caseSensitive: false, fullText: false, regex: false } }))
        .items.map((a) => a.id)
    ).toEqual(['a1']);
    expect(
      (await repo.list({ query: '^Rust', search: { caseSensitive: true, fullText: true, regex: true } }))
        .items.map((a) => a.id)
    ).toEqual(['a1']);
    expect(
      (await repo.list({ query: '[', search: { caseSensitive: false, fullText: true, regex: true } }))
        .items
    ).toEqual([]);
  });

  it('sorts and pages without losing the total', async () => {
    const repo = await repoWith(
      [
        'f1',
        [
          article('a1', 'f1', 1),
          article('a2', 'f1', 3),
          article('a3', 'f1', 2),
        ],
      ],
      ['f2', [article('b1', 'f2', 4)]]
    );

    expect((await repo.list({ sort: 'date-asc' })).items.map((a) => a.id)).toEqual([
      'a1',
      'a3',
      'a2',
      'b1',
    ]);
    const page = await repo.list({ sort: 'date-desc', offset: 1, limit: 2 });
    expect(page.items.map((a) => a.id)).toEqual(['a2', 'a3']);
    expect(page.total).toBe(4);
    expect((await repo.ids({ feedIds: ['f2'] }))).toEqual(['b1']);
    expect((await repo.ids({ feedIds: ['f1'], before: 3 }))).toEqual(['a3', 'a1']);
    expect((await repo.get('a1'))?.id).toBe('a1');
    expect(await repo.get('missing')).toBeNull();
  });

  it('counts total and unread per feed', async () => {
    const repo = await repoWith(
      ['f1', [article('a1', 'f1', 2), article('a2', 'f1', 1)]],
      ['f2', [article('b1', 'f2', 3)]]
    );
    await repo.setRead(['a1'], true);

    expect(await repo.counts()).toEqual({
      f1: { total: 2, unread: 1 },
      f2: { total: 1, unread: 1 },
    });
  });

  it('hides duplicate stories when asked', async () => {
    const repo = await repoWith(
      [
        'f1',
        [article('a1', 'f1', 3, { title: 'Same story', link: 'https://example.com/story?utm_source=a' })],
      ],
      [
        'f2',
        [article('b1', 'f2', 1, { title: 'Same story', link: 'https://example.com/story/' })],
      ]
    );

    expect((await repo.list({})).total).toBe(2);
    expect((await repo.list({ hideDuplicates: true })).items.map((a) => a.id)).toEqual(['a1']);
  });

  it('prunes to the newest N and never drops a starred article', async () => {
    const repo = await repoWith([
      'f1',
      [article('old', 'f1', 1), article('mid', 'f1', 2), article('new', 'f1', 3)],
    ]);
    await repo.setStarred(['old'], true);

    const result = await repo.prune('f1', 1);
    expect(result).toEqual({ removed: 1, prunedBefore: 2 });
    expect((await repo.exportAll()).f1.map((a) => a.id).sort()).toEqual(['new', 'old']);
  });

  it('removes a feed and its read/star state but keeps the rest', async () => {
    const repo = await repoWith(
      ['f1', [article('a1', 'f1', 1)]],
      ['f2', [article('b1', 'f2', 2)]]
    );
    await repo.setRead(['a1', 'b1'], true);
    await repo.setStarred(['a1'], true);

    await repo.removeFeed('f1');

    expect(Object.keys(await repo.exportAll())).toEqual(['f2']);
    expect(await repo.readIds()).toEqual({ b1: true });
    expect(await repo.starredIds()).toEqual({});
  });

  it('clears cached articles but keeps read and starred state', async () => {
    const repo = await repoWith(['f1', [article('a1', 'f1', 1)]]);
    await repo.setRead(['a1'], true);
    await repo.setStarred(['a1'], true);

    await repo.clear();

    expect(await repo.exportAll()).toEqual({});
    expect(await repo.readIds()).toEqual({ a1: true });
    expect(await repo.starredIds()).toEqual({ a1: true });
    expect(storage.clearArticleCache).toHaveBeenCalled();
  });

  it('reports stats from the loaded articles', async () => {
    const repo = await repoWith(['f1', [article('a1', 'f1', 1), article('a2', 'f1', 2)]]);
    await repo.setRead(['a1'], true);
    await repo.setStarred(['a2'], true);

    expect(await repo.stats()).toEqual({
      articleCount: 2,
      unread: 1,
      starred: 1,
      bytes: 1234,
    });
  });
});
