/** Domain types shared across the app. */

export type ThemeMode = 'light' | 'dark' | 'system';
export type Density = 'compact' | 'comfortable';
export type FontSize = 'small' | 'medium' | 'large';
export type ReaderFont = 'sans' | 'serif' | 'mono';
export type LanguagePreference = 'system' | 'en' | 'es';
export type RefreshInterval = 'manual' | '15' | '30' | '60' | '180';
export type SortMode = 'date-desc' | 'date-asc' | 'feed';
export type ArticleView = 'card' | 'list' | 'magazine' | 'compact';
export type ArticleFilter = 'all' | 'unread' | 'starred';
export type SidebarSort =
  | 'name-asc'
  | 'name-desc'
  | 'modified-desc'
  | 'modified-asc'
  | 'created-desc'
  | 'created-asc';

export interface Preferences {
  /**
   * Internal schema revision, persisted with the other preferences so one-time
   * migrations run exactly once and a later explicit choice is respected.
   */
  prefsVersion: number;
  theme: ThemeMode;
  density: Density;
  fontSize: FontSize;
  /** Reading typeface for article bodies. */
  readerFont: ReaderFont;
  /** UI language; system follows the browser/OS. */
  language: LanguagePreference;
  /** Automatic refresh cadence. Manual means only explicit refresh actions. */
  refreshInterval: RefreshInterval;
  /**
   * Play media inline in the reader — YouTube, Vimeo, Spotify, SoundCloud,
   * Deezer, Apple Podcasts/Music. When off, links open in a new tab instead.
   * On by default; profiles from before inline players are upgraded once in
   * loadPreferences (the old YouTube-only option defaulted to off).
   */
  embedMedia: boolean;
  /** Card / list / magazine / compact article layout. */
  viewMode: ArticleView;
  /** All articles, unread only, or starred only. */
  articleFilter: ArticleFilter;
  /** Collapse the same story when it arrives through several feeds. */
  hideDuplicates: boolean;
  /** Search options, edited from the search field. */
  searchCaseSensitive: boolean;
  searchFullText: boolean;
  /** Treat the search query as a regular expression. */
  searchRegex: boolean;
  /** Sidebar collapsed to a hidden state on desktop (persists across sessions). */
  sidebarCollapsed: boolean;
  /** Desktop: closing the window hides it to the tray instead of quitting. */
  closeToTray: boolean;
  /** Desktop: native notifications for new articles while in the background. */
  notifyNewArticles: boolean;
  /** Desktop: start the app when the user signs in. */
  startAtLogin: boolean;
  /** Feeds whose new articles should not trigger a notification. */
  mutedFeedIds: string[];
  /**
   * YouTube Data API v3 key (optional). When set, channel/playlist feeds
   * (youtube.com/feeds/videos.xml) fetch up to 50 recent videos through the
   * API instead of the ~15-item cap on YouTube's own public RSS feed.
   * Stored locally only, sent to no one but Google's API.
   */
  youtubeApiKey: string;
  /** How feeds are ordered within each folder/ungrouped section of the sidebar. */
  sidebarSort: SidebarSort;
  /** Sidebar width in pixels, drag-resizable (desktop only). */
  sidebarWidth: number;
  /** Folder names currently collapsed in the sidebar (persists across reloads). */
  collapsedFolders: string[];
}

export const SIDEBAR_WIDTH_MIN = 200;
export const SIDEBAR_WIDTH_MAX = 480;

export const DEFAULT_PREFERENCES: Preferences = {
  prefsVersion: 2,
  theme: 'system',
  density: 'comfortable',
  fontSize: 'medium',
  readerFont: 'sans',
  language: 'system',
  refreshInterval: 'manual',
  embedMedia: true,
  viewMode: 'card',
  articleFilter: 'all',
  hideDuplicates: true,
  searchCaseSensitive: false,
  searchFullText: true,
  searchRegex: false,
  sidebarCollapsed: false,
  closeToTray: false,
  notifyNewArticles: true,
  startAtLogin: false,
  mutedFeedIds: [],
  youtubeApiKey: '',
  sidebarSort: 'name-asc',
  sidebarWidth: 276, // matches the previous fixed --sidebar-width (17.25rem)
  collapsedFolders: [],
};

export interface Feed {
  id: string;
  /** URL the user subscribed to. */
  url: string;
  title: string;
  /** Site homepage, when the feed declares one. */
  siteUrl?: string;
  description?: string;
  iconUrl?: string;
  /** Folder/group from OPML import (or assigned when subscribing). */
  folder?: string;
  addedAt: number;
  /** HTTP validators from the last successful fetch (desktop conditional GETs). */
  etag?: string;
  lastModified?: string;
  /** Consecutive failures; drives the retry backoff. */
  failures?: number;
  /** Automatic refresh is skipped until this timestamp (ms). */
  nextRetryAt?: number;
  /** Keep at most this many articles (starred items are never removed). 0 = unlimited. */
  keepLimit?: number;
  /**
   * Highest publishedAt among articles already removed by retention. Newer
   * fetches at or below this cut are ignored, so pruning cannot resurrect them.
   */
  prunedBefore?: number;
}

export interface Article {
  id: string;
  feedId: string;
  title: string;
  link?: string;
  /** Plain-text excerpt for list rows. */
  summary: string;
  /** Feed-provided HTML, relative URLs already resolved, sanitized on render. */
  contentHtml: string;
  /** Lower-cased plain text for full-text search (optional for older cache). */
  searchText?: string;
  author?: string;
  publishedAt: number;
  /** Best still image for the card (enclosure / media:content / first <img>). */
  thumbnail?: string;
  /** Detected YouTube video id, if the item references one. */
  youtubeId?: string;
  /** Podcast/episode audio enclosure (Spotify-for-Podcasters, Anchor, Libsyn, SoundCloud RSS, etc. all publish one the same way). */
  audioUrl?: string;
  audioType?: string;
}

export interface FeedState {
  status: 'idle' | 'loading' | 'ok' | 'error';
  message?: string;
  updatedAt?: number;
  articleCount: number;
  /** Consecutive failures and the next automatic retry (mirrors Feed). */
  failures?: number;
  nextRetryAt?: number;
}

export interface UiState {
  activeFeedId: string | null;
  activeArticleId: string | null;
  sort: SortMode;
  query: string;
  /** When true, a non-empty query searches every feed, not just the view. */
  searchAllFeeds: boolean;
  sidebarOpen: boolean;
}

export type ToastKind = 'success' | 'error' | 'info';

export interface Toast {
  id: number;
  kind: ToastKind;
  text: string;
}

export type RuleField = 'title' | 'content';
export type RuleMatchMode = 'contains' | 'regex';
export type RuleAction = 'read' | 'star';

/**
 * Automatic rule applied to articles arriving from a feed refresh. Scope is a
 * stable string so it survives backup round-trips: `all`, `feed:<id>` or
 * `group:<folder name>`.
 */
export interface ArticleRule {
  id: string;
  enabled: boolean;
  pattern: string;
  field: RuleField;
  mode: RuleMatchMode;
  /** Invert the match ("doesn't match"). */
  negate: boolean;
  actions: RuleAction[];
  scope: string;
}

export interface AppState {
  feeds: Feed[];
  /**
   * Folder names created explicitly (e.g. via "New folder"), independent of
   * whether any feed is in them yet. A folder with feeds in it (feed.folder)
   * shows in the sidebar either way; this is what keeps an empty one around.
   */
  folders: string[];
  articles: Record<string, Article[]>;
  /** Per-feed totals for the sidebar; filled by the native backend. */
  feedCounts: Record<string, { total: number; unread: number }>;
  /** Bumped when the backend changes the article set, so paged views refetch. */
  articlesRevision: number;
  /** Bumped when read/star state changes, for unread/starred views. */
  stateRevision: number;
  feedState: Record<string, FeedState>;
  readIds: Record<string, true>;
  starredIds: Record<string, true>;
  rules: ArticleRule[];
  prefs: Preferences;
  ui: UiState;
  toasts: Toast[];
  hydrated: boolean;
}

/** Sentinel feed id for the "all articles" view. */
export const ALL_FEEDS = '__all__';

/**
 * `activeFeedId` doubles as a folder-view id, prefixed so it can never
 * collide with a real feed id (those come from `feedIdForUrl`'s hash, never
 * containing a colon). Lets every existing consumer of `activeFeedId`
 * (selectArticles, keyboard nav, mark-all-read, ...) keep working unchanged;
 * only `selectArticles` needs to know what the prefix means.
 */
const FOLDER_PREFIX = 'folder:';

export function folderViewId(folderName: string): string {
  return FOLDER_PREFIX + folderName;
}

export function folderNameFromViewId(id: string | null): string | null {
  return id?.startsWith(FOLDER_PREFIX) ? id.slice(FOLDER_PREFIX.length) : null;
}
