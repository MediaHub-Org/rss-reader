import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FeedParseError } from './feedParser';
import { fetchFeedArticles } from './fetchFeed';

const desktop = vi.hoisted(() => ({
  invokeDesktop: vi.fn(),
  isTauriApp: vi.fn(() => true),
  isDesktopApp: vi.fn(() => true),
}));

vi.mock('./desktop', () => ({
  invokeDesktop: desktop.invokeDesktop,
  isTauriApp: desktop.isTauriApp,
  isDesktopApp: desktop.isDesktopApp,
}));

const url = 'https://example.com/feed.xml';
const finalUrl = 'https://example.com/final-feed.xml';

const parsed = {
  feed: {
    url: finalUrl,
    title: 'Native feed',
    siteUrl: 'https://example.com',
    description: 'Description',
    iconUrl: undefined,
  },
  articles: [
    {
      id: 'f1-0123abcd',
      feedId: 'f1',
      title: 'One',
      summary: 'Summary',
      contentHtml: '<p>Body</p>',
      publishedAt: 1,
    },
  ],
};

beforeEach(() => {
  desktop.invokeDesktop.mockReset();
  desktop.isTauriApp.mockReturnValue(true);
  desktop.isDesktopApp.mockReturnValue(true);
});

describe('native feed parsing', () => {
  it('sends fetched XML to Rust and uses its articles', async () => {
    desktop.invokeDesktop.mockImplementation(async (command: string) => {
      if (command === 'fetch_feed') {
        return {
          status: 200,
          body: '<rss version="2.0"></rss>',
          finalUrl,
          contentType: 'application/rss+xml',
          etag: '"v1"',
          lastModified: null,
        };
      }
      return parsed;
    });

    const result = await fetchFeedArticles(url, 'f1');

    expect(result.notModified).toBeFalsy();
    if (!('parsed' in result)) throw new Error('expected parsed result');
    expect(result.parsed.feed.title).toBe('Native feed');
    expect(result.parsed.articles[0].contentHtml).toBe('<p>Body</p>');
    expect(desktop.invokeDesktop).toHaveBeenCalledWith('parse_feed', {
      xml: '<rss version="2.0"></rss>',
      feedId: 'f1',
      baseUrl: finalUrl,
    });
  });

  it('wraps a Rust parse failure as FeedParseError', async () => {
    desktop.invokeDesktop.mockImplementation(async (command: string) => {
      if (command === 'fetch_feed') {
        return {
          status: 200,
          body: '<rss version="2.0"></rss>',
          finalUrl,
          contentType: 'application/rss+xml',
          etag: null,
          lastModified: null,
        };
      }
      throw 'not a feed';
    });

    await expect(fetchFeedArticles(url, 'f1')).rejects.toBeInstanceOf(FeedParseError);
  });

  it('does not parse a 304', async () => {
    desktop.invokeDesktop.mockResolvedValueOnce({
      status: 304,
      body: '',
      finalUrl,
      contentType: 'text/plain',
      etag: '"v2"',
      lastModified: null,
    });

    const result = await fetchFeedArticles(url, 'f1');
    expect(result).toMatchObject({ notModified: true, etag: '"v2"' });
    expect(desktop.invokeDesktop).toHaveBeenCalledTimes(1);
    expect(desktop.invokeDesktop).not.toHaveBeenCalledWith('parse_feed', expect.anything());
  });
});
