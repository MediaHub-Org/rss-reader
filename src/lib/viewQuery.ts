import type { AppState } from '../types';
import { ALL_FEEDS, folderNameFromViewId } from '../types';
import type { ListQuery } from './repo/types';

/** Translate the current sidebar/search state into a backend query. */
export function viewQuery(state: AppState, extra: Partial<ListQuery> = {}): ListQuery {
  const feedId = state.ui.activeFeedId ?? ALL_FEEDS;
  const folder = folderNameFromViewId(feedId);
  const query = state.ui.query.trim();

  const scopedFeeds =
    folder !== null
      ? state.feeds.filter((feed) => feed.folder === folder).map((feed) => feed.id)
      : feedId === ALL_FEEDS
        ? undefined
        : [feedId];

  return {
    feedIds: query && state.ui.searchAllFeeds ? undefined : scopedFeeds,
    filter: state.prefs.articleFilter,
    query: query || undefined,
    search: {
      caseSensitive: state.prefs.searchCaseSensitive,
      fullText: state.prefs.searchFullText,
      regex: state.prefs.searchRegex,
    },
    sort: state.ui.sort,
    hideDuplicates: state.prefs.hideDuplicates,
    ...extra,
  };
}
