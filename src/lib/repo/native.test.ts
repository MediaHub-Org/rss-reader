import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Article } from '../../types';
import { NativeArticleRepo, NativeStoreError } from './native';
import { getArticleRepo, resetArticleRepoForTests, STORE_FLAG } from './index';

const desktop = vi.hoisted(() => ({
  invokeDesktop: vi.fn(),
  isDesktopApp: vi.fn(() => true),
}));

vi.mock('../desktop', () => ({
  invokeDesktop: desktop.invokeDesktop,
  isDesktopApp: desktop.isDesktopApp,
}));

const article = (id: string): Article => ({
  id,
  feedId: 'f1',
  title: `Title ${id}`,
  summary: 'Summary',
  contentHtml: '<p>Body</p>',
  publishedAt: 1,
});

beforeEach(() => {
  desktop.invokeDesktop.mockReset();
  desktop.isDesktopApp.mockReturnValue(true);
  localStorage.clear();
  resetArticleRepoForTests();
});

describe('NativeArticleRepo', () => {
  it('maps list and page results to the commands', async () => {
    const page = { items: [article('f1-a')], total: 1 };
    desktop.invokeDesktop.mockResolvedValueOnce(page);

    const repo = new NativeArticleRepo();
    const result = await repo.list({ filter: 'unread', limit: 50 });

    expect(desktop.invokeDesktop).toHaveBeenCalledWith('store_list', {
      query: { filter: 'unread', limit: 50 },
    });
    expect(result).toEqual(page);
  });

  it('chunks a large upsert and clears only on the first chunk', async () => {
    desktop.invokeDesktop.mockResolvedValue(undefined);
    const repo = new NativeArticleRepo();
    const items = Array.from({ length: 250 }, (_, index) => article(`f1-${index}`));

    await repo.upsert('f1', items, 'replace');

    const calls = desktop.invokeDesktop.mock.calls.filter(([name]) => name === 'store_upsert');
    expect(calls.map(([, args]) => args.articles.length)).toEqual([100, 100, 50]);
    expect(calls.map(([, args]) => args.mode)).toEqual(['replace', 'merge', 'merge']);
  });

  it('keeps an empty replace as a deletion', async () => {
    desktop.invokeDesktop.mockResolvedValue(undefined);
    await new NativeArticleRepo().upsert('f1', [], 'replace');

    expect(desktop.invokeDesktop).toHaveBeenCalledWith('store_upsert', {
      feedId: 'f1',
      articles: [],
      mode: 'replace',
    });
  });

  it('maps get and before queries', async () => {
    desktop.invokeDesktop.mockResolvedValueOnce({ id: 'f1-a' });
    expect((await new NativeArticleRepo().get('f1-a'))?.id).toBe('f1-a');
    expect(desktop.invokeDesktop).toHaveBeenLastCalledWith('store_get', { id: 'f1-a' });

    desktop.invokeDesktop.mockResolvedValueOnce(['f1-b']);
    await new NativeArticleRepo().ids({ before: 10 });
    expect(desktop.invokeDesktop).toHaveBeenLastCalledWith('store_ids', {
      query: { before: 10 },
    });
  });

  it('exports the library in pages instead of one IPC payload', async () => {
    desktop.invokeDesktop.mockImplementation(async (command: string, args: any) => {
      if (command !== 'store_list') throw new Error(command);
      const offset = args.query.offset ?? 0;
      const limit = args.query.limit ?? 0;
      const items = Array.from({ length: Math.max(0, Math.min(limit, 1200 - offset)) }, (_, index) =>
        article(`f1-${offset + index}`)
      );
      return { items, total: 1200 };
    });

    const data = await new NativeArticleRepo().exportAll();

    expect(data.f1).toHaveLength(1200);
    expect(desktop.invokeDesktop).toHaveBeenCalledTimes(3);
  });

  it('maps read/star maps to the command shapes', async () => {
    desktop.invokeDesktop.mockResolvedValueOnce(['f1-a', 'f1-b']);
    expect(await new NativeArticleRepo().readIds()).toEqual({ 'f1-a': true, 'f1-b': true });

    desktop.invokeDesktop.mockResolvedValueOnce(undefined);
    await new NativeArticleRepo().replaceReadIds({ 'f1-a': true });
    expect(desktop.invokeDesktop).toHaveBeenLastCalledWith('store_replace_read_ids', {
      ids: { 'f1-a': true },
    });
  });

  it('normalises unpaired surrogates before IPC', async () => {
    desktop.invokeDesktop.mockResolvedValue(undefined);
    const repo = new NativeArticleRepo();
    const bad = { ...article('f1-a'), title: 'bad \uD800 title', summary: 'ok' };

    await repo.upsert('f1', [bad], 'merge');

    const [, args] = desktop.invokeDesktop.mock.calls[0];
    expect(args.articles[0].title).toBe('bad \uFFFD title');
  });

  it('wraps a command failure with its name', async () => {
    desktop.invokeDesktop.mockRejectedValue(new Error('disk full'));
    const repo = new NativeArticleRepo();

    await expect(repo.counts()).rejects.toBeInstanceOf(NativeStoreError);
    await expect(repo.counts()).rejects.toThrow(/store_counts/);
  });
});

describe('getArticleRepo', () => {
  it('uses SQLite by default on desktop', async () => {
    expect((await getArticleRepo()).backend).toBe('native');
  });

  it('uses IndexedDB on web and Android', async () => {
    desktop.isDesktopApp.mockReturnValue(false);
    expect((await getArticleRepo()).backend).toBe('web');
  });

  it('lets the local flag force the web backend', async () => {
    localStorage.setItem(STORE_FLAG, 'web');
    expect((await getArticleRepo()).backend).toBe('web');
  });

  it('never forces native on a web build', async () => {
    desktop.isDesktopApp.mockReturnValue(false);
    localStorage.setItem(STORE_FLAG, 'native');
    expect((await getArticleRepo()).backend).toBe('web');
  });
});
