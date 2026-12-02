/**
 * Feed retrieval for the web build, local only:
 *
 *   1. direct browser fetch (works for CORS-enabled origins)
 *   2. local proxy   — /proxy on this app's own server (server/app-server.mjs,
 *                      or the Vite dev server), or VITE_PROXY_URL
 *
 * There is deliberately no third-party proxy: feed URLs never leave this
 * device except to the feed's own origin. The desktop build fetches natively.
 * Every failure is reported with a readable message so the UI can explain
 * *why* a feed is unavailable.
 */
import { looksLikeFeed, parseFeedXml, FeedParseError, type ParseResult } from './feedParser';
import { t } from './i18n';
import { extractYouTubeFeedTarget, fetchYouTubeChannelFeed } from './youtubeApi';
import { fetchRedditSubreddit, subredditFromUrl } from './reddit';
import { parseTelegramChannel, telegramChannelFromUrl } from './telegram';
import { invokeDesktop, isDesktopApp, isTauriApp } from './desktop';

export const PROXY_URL: string | undefined =
  (import.meta.env.VITE_PROXY_URL as string | undefined) || undefined;

export type Via = 'native' | 'direct' | 'local-proxy';

const LOCAL_SERVER_DOWN = 'The local app server is not running. Start it with npm start, or install the autostart task (scripts/windows/install-autostart.ps1).';

export interface FeedValidators {
  etag?: string;
  lastModified?: string;
}

interface NativeFeedResponse {
  body: string;
  finalUrl: string;
  status: number;
  contentType: string;
  etag?: string | null;
  lastModified?: string | null;
}

interface FetchTextResult {
  text: string;
  via: Via;
  finalUrl: string;
  notModified?: boolean;
  etag?: string;
  lastModified?: string;
}

export class FeedFetchError extends Error {
  constructor(
    message: string,
    readonly status?: number
  ) {
    super(message);
    this.name = 'FeedFetchError';
  }
}

/** Fetch raw text, trying each strategy in turn. */
async function getText(
  url: string,
  validators?: FeedValidators,
  accept = 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*'
): Promise<FetchTextResult> {
  // Desktop: one native request, no CORS and no third-party proxy.
  if (isTauriApp()) {
    try {
      const result = await invokeDesktop<NativeFeedResponse>('fetch_feed', {
        url,
        etag: validators?.etag ?? null,
        lastModified: validators?.lastModified ?? null,
      });
      const etag = result.etag ?? undefined;
      const lastModified = result.lastModified ?? undefined;

      if (result.status === 304) {
        return {
          text: '',
          via: 'native',
          finalUrl: result.finalUrl || url,
          notModified: true,
          etag: etag ?? validators?.etag,
          lastModified: lastModified ?? validators?.lastModified,
        };
      }
      if (!result.body.trim()) {
        throw new FeedFetchError(t('The feed returned an empty response.'), result.status);
      }
      return { text: result.body, via: 'native', finalUrl: result.finalUrl || url, etag, lastModified };
    } catch (err) {
      if (err instanceof FeedFetchError) throw err;
      const message = typeof err === 'string' ? err : String((err as Error)?.message ?? err);
      throw new FeedFetchError(t('Could not fetch this feed ({message}).', { message }));
    }
  }

  const attempts: Array<{ via: Via; target: string; init?: RequestInit }> = [
    { via: 'direct', target: url },
    { via: 'local-proxy', target: `${PROXY_URL || '/proxy'}?url=${encodeURIComponent(url)}` },
  ];

  const errors: string[] = [];

  for (const attempt of attempts) {
    try {
      // Validators belong to the feed origin, not to a proxy's response.
      const headers: Record<string, string> = { Accept: accept };
      if (attempt.via === 'direct') {
        if (validators?.etag) headers['If-None-Match'] = validators.etag;
        if (validators?.lastModified) headers['If-Modified-Since'] = validators.lastModified;
      }
      const response = await fetch(attempt.target, {
        method: 'GET',
        redirect: 'follow',
        headers,
        signal: AbortSignal.timeout(20_000),
      });

      const etag = attempt.via === 'direct' ? response.headers.get('ETag') ?? undefined : undefined;
      const lastModified = attempt.via === 'direct'
        ? response.headers.get('Last-Modified') ?? undefined
        : undefined;
      if (attempt.via === 'direct' && response.status === 304) {
        return {
          text: '',
          via: attempt.via,
          finalUrl: response.url || url,
          notModified: true,
          etag: etag ?? validators?.etag,
          lastModified: lastModified ?? validators?.lastModified,
        };
      }

      if (!response.ok) {
        // Our own app server reports "no /proxy here" as a 404. With an
        // absolute VITE_PROXY_URL that 404 belongs to the standalone proxy, so
        // blaming "the app server is not running" would be wrong.
        if (attempt.via === 'local-proxy' && response.status === 404 && !PROXY_URL) {
          throw new FeedFetchError(t(LOCAL_SERVER_DOWN));
        }
        const detail = await safeMessage(response);
        errors.push(`${attempt.via}: ${response.status}${detail ? ` — ${detail}` : ''}`);
        if (response.status === 404 || response.status === 410) {
          throw new FeedFetchError(t('That feed URL returned 404 Not Found.'), response.status);
        }
        continue;
      }

      const text = await response.text();
      if (!text.trim()) {
        errors.push(`${attempt.via}: empty response`);
        continue;
      }
      return { text, via: attempt.via, finalUrl: response.url || url, etag, lastModified };
    } catch (err) {
      if (err instanceof FeedFetchError) throw err;
      if (attempt.via === 'local-proxy' && err instanceof TypeError) {
        throw new FeedFetchError(
          PROXY_URL
            ? t('Could not reach the feed proxy at {url}.', { url: PROXY_URL })
            : t(LOCAL_SERVER_DOWN)
        );
      }
      const message =
        err instanceof DOMException && err.name === 'TimeoutError'
          ? 'request timed out'
          : err instanceof TypeError
            ? 'blocked by CORS or network'
            : String((err as Error)?.message || err);
      errors.push(`${attempt.via}: ${message}`);
    }
  }

  throw new FeedFetchError(
    t('Could not fetch this feed ({message}).', {
      message: errors[errors.length - 1] || 'no route succeeded',
    }),
    0
  );
}

async function safeMessage(response: Response): Promise<string> {
  try {
    const text = await response.text();
    const match = /\berror\b[^<]{0,120}/i.exec(text);
    return match ? match[0].trim().slice(0, 120) : '';
  } catch {
    return '';
  }
}

/** Fetch any remote text with the same native/direct/proxy fallback chain. */
export async function fetchRemoteText(url: string, accept?: string): Promise<string> {
  const result = await getText(url, undefined, accept);
  return result.text;
}

/** Pull an alternate feed link out of an HTML homepage. */
function discoverFeedLink(html: string, baseUrl: string): string | undefined {
  for (const tag of html.match(/<link\b[^>]*>/gi) || []) {
    const type = /\btype\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1] || '';
    if (!/(rss|atom|xml)/i.test(type)) continue;
    const href = /\bhref\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1];
    if (!href) continue;
    try {
      return new URL(href, baseUrl).toString();
    } catch {
      /* ignore */
    }
  }
  return undefined;
}

export interface ResolvedFeed {
  xml: string;
  finalUrl: string;
  via: Via;
  notModified?: boolean;
  etag?: string;
  lastModified?: string;
}

/**
 * Fetch a user-supplied URL and work out what it is.
 * Accepts a feed URL directly, or a homepage from which a feed is discovered.
 */
export async function fetchFeedDocument(
  input: string,
  validators?: FeedValidators
): Promise<ResolvedFeed> {
  const first = await getText(input, validators);
  if (first.notModified) {
    return {
      xml: '',
      finalUrl: first.finalUrl,
      via: first.via,
      notModified: true,
      etag: first.etag,
      lastModified: first.lastModified,
    };
  }

  const looksLike = looksLikeFeed(first.text);
  if (looksLike) {
    return {
      xml: first.text,
      finalUrl: first.finalUrl,
      via: first.via,
      etag: first.etag,
      lastModified: first.lastModified,
    };
  }

  if (
    /<html[\s>]/i.test(first.text.slice(0, 2048)) ||
    /<!doctype html/i.test(first.text.slice(0, 200))
  ) {
    const discovered = discoverFeedLink(first.text, first.finalUrl);
    if (discovered && discovered !== first.finalUrl) {
      const nested = await getText(discovered);
      if (looksLikeFeed(nested.text)) {
        return {
          xml: nested.text,
          finalUrl: nested.finalUrl,
          via: nested.via,
          etag: nested.etag,
          lastModified: nested.lastModified,
        };
      }
    }
    throw new FeedFetchError(
      t('That page is a website, not a feed — and no RSS/Atom link was found on it.')
    );
  }

  throw new FeedFetchError(t('The response is not valid RSS or Atom content.'));
}

function lowestTelegramPost(html: string): number | null {
  const ids = [...html.matchAll(/data-post="[^"/]+\/(\d+)"/g)].map((match) =>
    Number(match[1])
  );
  return ids.length ? Math.min(...ids) : null;
}

export type FeedArticlesResult =
  | {
      parsed: ParseResult;
      finalUrl: string;
      notModified?: false;
      etag?: string;
      lastModified?: string;
    }
  | {
      notModified: true;
      finalUrl: string;
      etag?: string;
      lastModified?: string;
    };

/**
 * Resolve a subscribed URL into parsed articles. Routes a YouTube channel
 * feed through the Data API when a key is configured (see youtubeApi.ts for
 * why); any other feed, or a Data API failure, uses the plain RSS/Atom path.
 */
export async function fetchFeedArticles(
  url: string,
  feedId: string,
  youtubeApiKey?: string,
  validators?: FeedValidators
): Promise<FeedArticlesResult> {
  const telegramChannel = telegramChannelFromUrl(url);
  if (telegramChannel) {
    try {
      const page = await getText(
        `https://t.me/s/${telegramChannel}`,
        validators,
        'text/html, application/xhtml+xml'
      );
      if (page.notModified) {
        return {
          notModified: true,
          finalUrl: page.finalUrl,
          etag: page.etag,
          lastModified: page.lastModified,
        };
      }
      const parsed = parseTelegramChannel(page.text, telegramChannel, feedId);
      const seen = new Set(parsed.articles.map((article) => article.id));
      const articles = [...parsed.articles];
      let before = lowestTelegramPost(page.text);
      // The preview page shows ~20 posts. Fetch two older pages so a quiet
      // channel still has a useful history, stopping as soon as the archive
      // stops returning new posts.
      for (let pageIndex = 0; pageIndex < 2 && before; pageIndex += 1) {
        const older = await getText(
          `https://t.me/s/${telegramChannel}?before=${before}`,
          undefined,
          'text/html, application/xhtml+xml'
        );
        const next = parseTelegramChannel(older.text, telegramChannel, feedId);
        let added = 0;
        for (const article of next.articles) {
          if (seen.has(article.id)) continue;
          seen.add(article.id);
          articles.push(article);
          added += 1;
        }
        if (!added) break;
        before = lowestTelegramPost(older.text);
      }
      if (!articles.length) throw new Error('The Telegram channel has no posts.');
      articles.sort((a, b) => b.publishedAt - a.publishedAt);
      return {
        parsed: { feed: parsed.feed, articles },
        finalUrl: page.finalUrl,
        etag: page.etag,
        lastModified: page.lastModified,
      };
    } catch (err) {
      console.warn('Telegram channel fetch failed, falling back to feed parsing:', err);
    }
  }

  // Reddit retired RSS in late 2026; prefer the public Arctic Shift archive and
  // fall back to the legacy RSS URL while it still exists.
  const subreddit = subredditFromUrl(url);
  if (subreddit) {
    try {
      const parsed = await fetchRedditSubreddit(subreddit, feedId);
      return { parsed, finalUrl: url };
    } catch (err) {
      console.warn('Reddit archive fetch failed, falling back to RSS:', err);
    }
  }

  const target = youtubeApiKey ? extractYouTubeFeedTarget(url) : null;
  if (target) {
    try {
      const parsed = await fetchYouTubeChannelFeed(target, feedId, youtubeApiKey!);
      return { parsed, finalUrl: url };
    } catch (err) {
      console.warn('YouTube Data API fetch failed, falling back to the RSS feed:', err);
    }
  }

  const document = await fetchFeedDocument(url, validators);
  if (document.notModified) {
    return {
      notModified: true,
      finalUrl: document.finalUrl,
      etag: document.etag,
      lastModified: document.lastModified,
    };
  }

  const parsed = isDesktopApp()
    ? await parseFeedNatively(document.xml, feedId, document.finalUrl)
    : await parseFeedXml(document.xml, feedId);
  return {
    parsed,
    finalUrl: document.finalUrl,
    etag: document.etag,
    lastModified: document.lastModified,
  };
}

/**
 * Desktop path: Rust parses and sanitises the feed, so the webview never sees
 * raw feed HTML. Errors become FeedParseError so the UI shows the same message
 * as the browser parser.
 */
async function parseFeedNatively(
  xml: string,
  feedId: string,
  baseUrl: string
): Promise<ParseResult> {
  try {
    return await invokeDesktop<ParseResult>('parse_feed', {
      xml,
      feedId,
      baseUrl,
    });
  } catch (err) {
    const message = typeof err === 'string' ? err : String((err as Error)?.message ?? err);
    throw new FeedParseError(message);
  }
}
