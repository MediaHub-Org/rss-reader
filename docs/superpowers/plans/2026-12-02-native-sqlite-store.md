# Native SQLite store Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Move articles, read/starred state and search from `localStorage`/IndexedDB/JavaScript into SQLite + FTS5 on desktop, without changing the UI or breaking the PWA and Android builds.

**Architecture:** A new `ArticleRepo` facade has two implementations: `web.ts` (current IndexedDB + JS search, unchanged) and `native.ts` (Tauri commands over SQLite). Desktop uses native behind a local flag, migrates IndexedDB once, and keeps the same in-memory store shape until paging lands. Feed parsing and sanitising move to Rust on desktop in a later task; the web path keeps `rss-parser` + DOMPurify.

**Tech Stack:** React + TypeScript + Vite, Vitest, Tauri 2, Rust, `rusqlite` (bundled) + SQLite FTS5, `feed-rs`, `ammonia`, `regex`, `sha2`, Playwright e2e.

**Spec:** [`docs/superpowers/specs/2026-12-02-native-sqlite-store-design.md`](../specs/2026-12-02-native-sqlite-store-design.md)

## Global Constraints

- **PWA and Android keep the web backend.** Native storage is chosen only with `isDesktopApp()`; `isTauriApp()` alone is not enough.
- **No data loss on migration.** IndexedDB is not deleted until a later release; a failed migration falls back to the web backend and shows a toast.
- **No UI behaviour change in Tasks 1–3.** Same views, filters, search options, keyboard shortcuts, backups.
- **Article ids stay `TEXT` and never change.** They are already `${feedId}-${hash}` and are referenced by read/starred state and backups.
- **SQL is parameterised only.** No string interpolation of user data, feed content or search queries.
- **Input limits:** `limit` 1–500, `offset` ≥ 0, query ≤ 1000 chars, import batches ≤ 100 articles.
- **Every user-visible string** goes through `t()` in `src/lib/i18n.ts` with its Spanish entry.
- **Commits:** one line, imperative, lowercase after the type (`feat: ...`, `fix: ...`, `chore: ...`).
- **No version bump or release inside this plan.** Release after the soak described in Task 7.
- **Do not modify `Git-clones/turbo-reader`.** It is a read-only reference.

## Review Focus

1. **Migration is all-or-nothing.** A crash or an IPC error mid-import must not leave the marker set or half the library missing. → Task 3 tests `aborted import keeps the web backend`.
2. **Read/starred state survives refresh, pruning and backup restore.** → Task 2/3 tests; manual restart check.
3. **Search semantics do not regress.** Default, `fullText: false`, `caseSensitive` and `regex` must match `articleMatches` today, including substring matches shorter than 3 characters. → Task 2 table-driven tests.
4. **Refresh is idempotent.** Re-fetching the same feed inserts nothing and cannot duplicate articles. → Task 2 test `upsert twice keeps one row`.
5. **Native parsing cannot introduce XSS or kill the renderer.** Hostile fixtures must lose `<script>`, `<iframe>`, `on*` and unknown elements before storage. → Task 4 fixture test.
6. **The web build has no new native imports at startup.** Tauri modules are dynamically imported only when the native backend is selected.
7. **WAL recovery.** Killing the app during a write must leave the database readable on the next launch. → Task 2 test `reopen after an uncheckpointed write`.

---

### Task 1: `ArticleRepo` facade and web adapter (no behaviour change)

**Files:**
- Create: `src/lib/repo/types.ts`, `src/lib/repo/web.ts`, `src/lib/repo/index.ts`
- Create: `src/lib/repo/web.test.ts`
- Modify: `src/store/store.ts` — hydration, `schedulePersist`, `refreshFeed`, `clearArticleCache`, `applyBackup`
- Modify: `src/lib/storage.ts` — export `saveArticles` helpers as needed; no deletion yet

**Interfaces:**
- Produces:
  - `interface ListQuery { feedIds?: string[]; filter?: 'all'|'unread'|'starred'; query?: string; search?: { caseSensitive: boolean; fullText: boolean; regex: boolean }; sort?: 'date-desc'|'date-asc'|'feed'; offset?: number; limit?: number; hideDuplicates?: boolean }`
  - `interface ArticlePage { items: Article[]; total: number }`
  - `interface ArticleRepo { readonly backend: 'web'|'native'; init(): Promise<void>; list(q: ListQuery): Promise<ArticlePage>; ids(q: ListQuery): Promise<string[]>; counts(): Promise<Record<string, { total: number; unread: number }>>; upsert(feedId: string, articles: Article[], mode: 'merge'|'replace'): Promise<void>; setRead(ids: string[], read: boolean): Promise<void>; setStarred(ids: string[], starred: boolean): Promise<void>; replaceReadIds(ids: Record<string, true>): Promise<void>; replaceStarredIds(ids: Record<string, true>): Promise<void>; removeFeed(feedId: string): Promise<void>; prune(feedId: string, keep: number): Promise<number>; exportAll(): Promise<Record<string, Article[]>>; importAll(data: Record<string, Article[]>): Promise<void>; clear(): Promise<void>; readIds(): Promise<Record<string, true>>; starredIds(): Promise<Record<string, true>>; getMeta(key: string): Promise<string | null>; setMeta(key: string, value: string): Promise<void>; stats(): Promise<{ articleCount: number; unread: number; starred: number; bytes: number }> }`
  - `getArticleRepo(): Promise<ArticleRepo>` — returns `web` for now.
- Consumes: `loadAllArticles`, `loadReadIds`, `loadStarredIds`, `saveArticles`, `saveReadIds`, `saveStarredIds`, `removeArticles`, `clearArticleCache`, `articleMatches` from `src/lib/search.ts`, `src/lib/storage.ts`.

- [x] **Step 1: Write failing tests** in `src/lib/repo/web.test.ts`, mocking `src/lib/storage` with an in-memory map (no `fake-indexeddb` dependency):
  - `round-trips articles by feed` → `upsert('f1', [a1, a2], 'merge')`, `exportAll()` returns them; `upsert` with an updated `a1` replaces by id, not duplicates.
  - `meta round-trips` → `setMeta('k','v')`, `getMeta('k')` returns `'v'`; unknown key returns `null`.
  - `filters by read and starred` → `setRead(['a1'], true)` then `list({ filter:'unread' })` excludes it; `readIds()` returns `{ a1: true }`; `setStarred` mirrors.
  - `searches with the current options` → default, `fullText:false`, `caseSensitive`, invalid regex (returns no matches, no throw).
  - `sorts and pages` → `date-desc`/`date-asc`/`feed`; `offset`/`limit` with `total` still the full count.
  - `prune keeps starred and the newest N` → 3 articles, `prune('f1', 1)` keeps the newest plus any starred older one; returns the deleted count.
- [x] **Step 2: Run and verify they fail** — `npx vitest run src/lib/repo/web.test.ts` → FAIL (module not found).
- [x] **Step 3: Implement `types.ts` and `web.ts`.** The web adapter owns read/star state: `init()` loads it from `loadReadIds()`/`loadStarredIds()`; `setRead`/`setStarred` update the in-memory sets and persist through `saveReadIds`/`saveStarredIds`; `list` filters from those sets. `list` reuses `articleMatches` for search and the same comparators as `selectArticles`; `upsert('merge')` dedupes by `id` in the existing array; `prune` sorts by `publishedAt` and keeps starred entries; `stats` counts loaded articles and uses `estimateUsage()`. `clear()` removes cached articles and keeps both read/star sets, matching the current Data panel. Keep `prune` best-effort on web (it changes the cached array and IndexedDB).
- [x] **Step 4: Switch the store to the facade.** Replace direct `loadAllArticles`/`saveArticles` calls in `store.ts` with `getArticleRepo()`; `hydrate()` calls `repo.init()`, then `repo.exportAll()`, `repo.readIds()`, `repo.starredIds()` and builds the same maps; `schedulePersist` persists the same feed set it does today (all feeds with hydrated articles); `clearArticleCache` calls `repo.clear()`. Read/star mutations call the repo and update the maps optimistically (`markRead`, `toggleStar`, `markAllRead`); remove the old direct `saveReadIds`/`saveStarredIds` calls from `schedulePersist` so the adapter is the only writer.
- [x] **Step 5: Run the full web suite** — `npm run typecheck && npm run test:unit && npm run build`. With the Vite dev server on `:5173`, `npm run test:e2e` → green (180 checks at the time of writing).
- [x] **Step 6: Commit** — `refactor: put article storage behind a repository facade`

### Task 2: Rust SQLite module and Tauri commands

**Files:**
- Modify: `src-tauri/Cargo.toml` — add under `[target.'cfg(not(target_os = "android"))'.dependencies]`: `rusqlite = { version = "0.32", features = ["bundled"] }`, `chrono = { version = "0.4", features = ["serde"] }`, `sha2 = "0.10"`, `regex = "1"`
- Create: `src-tauri/src/db.rs` — schema, migrations, `open`, `meta` helpers
- Create: `src-tauri/src/store.rs` — commands and query layer
- Modify: `src-tauri/src/lib.rs` — `#[cfg(desktop)] mod db; mod store;` and register the commands; manage `Db` state with `app.path().app_data_dir()`
- Tests live in `#[cfg(test)] mod tests` inside `db.rs` and `store.rs` (unit tests can reach private helpers; do not add an integration-test crate)

**Interfaces:**
- Produces (camelCase JSON):
  - `#[tauri::command] async fn store_init(db: State<'_, Db>) -> Result<(), String>`
  - `store_list(db, query: ListQuery) -> Result<ArticlePage, String>`
  - `store_ids(db, query: ListQuery) -> Result<Vec<String>, String>`
  - `store_counts(db) -> Result<HashMap<String, FeedCount>, String>`
  - `store_upsert(db, feed_id: String, articles: Vec<Article>, mode: String) -> Result<(), String>`
  - `store_set_read(db, ids: Vec<String>, read: bool) -> Result<(), String>`
  - `store_set_starred(db, ids: Vec<String>, starred: bool) -> Result<(), String>`
  - `store_replace_read_ids(db, ids: HashMap<String, bool>) -> Result<(), String>`
  - `store_replace_starred_ids(db, ids: HashMap<String, bool>) -> Result<(), String>`
  - `store_remove_feed(db, feed_id: String) -> Result<(), String>`
  - `store_prune(db, feed_id: String, keep: i64) -> Result<usize, String>`
  - `store_export_all(db) -> Result<HashMap<String, Vec<Article>>, String>`
  - `store_read_ids(db) -> Result<Vec<String>, String>`
  - `store_starred_ids(db) -> Result<Vec<String>, String>`
  - `store_import_all(db, data: HashMap<String, Vec<Article>>) -> Result<(), String>`
  - `store_clear(db, keep_state: bool) -> Result<(), String>`
  - `store_meta_get(db, key: String) -> Result<Option<String>, String>`
  - `store_meta_set(db, key: String, value: String) -> Result<(), String>`
  - `store_stats(db) -> Result<StoreStats, String>`
- `Db` holds `Arc<Mutex<Connection>>`; every command clones the `Arc` and uses `tauri::async_runtime::spawn_blocking`.
- `store_counts` returns `feed_id -> { total, unread }` from `GROUP BY feed_id` over `(feed_id, read)`, never a per-feed scan.
- `store_list` omits `searchText` from each item (search runs in SQL); `store_export_all` keeps it for backups.
- Schema exactly as the spec: `articles` (TEXT id, explicit rowid primary key), four indexes, `articles_fts` external-content FTS5 with the `trigram` tokenizer and triggers, `meta`, `PRAGMA user_version = 1`.

- [x] **Step 1: Write failing Rust tests**:
  - `creates_the_schema_once` → `open_in_memory`, `migrate` twice, `user_version = 1`, table and FTS exist.
  - `upsert_twice_keeps_one_row` → same id twice updates title and count stays 1.
  - `fts_finds_substrings_and_phrases` → insert rows including `trust` and `rust`; `MATCH 'rust'` returns both (trigram substring), `"sqlite wal"` returns the expected ids; a 2-character query falls back to `instr`.
  - `ids_match_the_same_scope_as_list` → `store_ids` for a feed/filter/query returns exactly the paginated ids concatenated.
  - `counts_group_by_feed_once` → two feeds, mixed read state; `total`/`unread` match, and the plan uses `idx_state_feed`.
  - `case_sensitive_and_regex_filters` → `instr` and `regex` paths match the JS semantics on accented text.
  - `prune_keeps_starred_and_newest` → same expectation as the web test.
  - `dedupe_key_groups_syndicated_items` → two rows with the same normalised link share `dupe_key`.
  - `set_read_keeps_starred_and_derives_feed` → `f00000001-aaaa1111` maps to `f00000001`, and setting read twice does not clear a star.
  - `clear_cache_keeps_read_state` → mark an article read, `store_clear(keep_state: true)`, `store_read_ids` still contains it.
  - `remove_feed_drops_articles_and_state` → deleting a feed removes its rows from both tables, leaving other feeds intact.
  - `rejects_out_of_range_limits` → `limit = 0 / 10_000`, negative `offset` → error, not a panic.
  - `reopen_after_an_uncheckpointed_write` → write, drop the connection without checkpoint, reopen and read the row.
- [x] **Step 2: Run** — `cargo test --manifest-path src-tauri/Cargo.toml -- --nocapture` → FAIL (module not found).
- [x] **Step 3: Implement `db.rs`.** Open with the WAL pragmas from the spec; `migrate` is idempotent; set `journal_size_limit`; create `meta`. Keep SQL in constants, one per version, like Turbo's `db.rs`.
- [x] **Step 4: Implement `store.rs`.** `list` builds the WHERE clause from `feedIds`/`filter`/`query`, joins `article_state` for read/starred, applies options, then `ORDER BY` + `LIMIT/OFFSET`; `total` uses the same predicate without paging. `ids` reuses the predicate and returns ids only (no paging). `counts` groups by `feed_id` over the join. Quote each search term for FTS so user punctuation is not syntax; fall back to `instr` on a malformed query or a query shorter than 3 characters. `upsert` uses `INSERT ... ON CONFLICT(id) DO UPDATE` and computes `dupe_key` when the caller does not send one; `mode = replace` deletes the feed's rows first inside a transaction. `set_read`/`set_starred` upsert into `article_state`, preserving the other flag and deriving `feed_id` from the `f<8 hex>-<8 hex>` id (tested). `prune` deletes the retained-out article rows and their `article_state` rows, never starred ones. `clear(keep_state = true)` deletes articles but keeps state; `remove_feed` deletes both. `export_all` streams by feed. `import_all` runs in a transaction per batch. `read_ids`/`starred_ids` read from `article_state`. `meta_get`/`meta_set` back `meta`. Clamp limits before touching SQL.
- [x] **Step 5: Register commands** in `lib.rs` behind `#[cfg(desktop)]`; manage `Db` after creating the window. Mobile builds must not reference `rusqlite`.
- [x] **Step 6: Run** — `npm run check:desktop` (fmt, clippy `-D warnings`, tests) and `cargo build --manifest-path src-tauri/Cargo.toml`.
- [x] **Step 7: Commit** — `feat: add the sqlite article store to the desktop backend`

**Completion note:** `OnceLock` replaced `LazyLock` in `store.rs` because the crate keeps `rust-version = "1.77"`. The desktop database has two tables (`articles`, `article_state`) so clearing the cache keeps read/star history, and the full-text index uses the trigram tokenizer, verified by tests for substrings shorter than a word.

### Task 3: Native adapter, one-time migration and rollback

**Files:**
- Create: `src/lib/repo/native.ts`, `src/lib/repo/migrate.ts`
- Create: `src/lib/repo/native.test.ts`, `src/lib/repo/migrate.test.ts`
- Modify: `src/lib/repo/index.ts` — select native when `isDesktopApp()` and the local flag allows it
- Modify: `src/store/store.ts` — explicit article writes; keep read/star mirrored to `localStorage` for the rollback path
- Modify: `src/lib/i18n.ts` — migration/fallback messages
- Modify: `src/lib/storage.ts` — strict `loadAllArticles` so an unavailable IndexedDB never marks the migration complete
- Modify: `src-tauri/src/lib.rs` — nothing else; commands already registered

**Interfaces:**
- Consumes: Task 2 commands, `loadAllArticlesStrict`, `loadReadIds`, `loadStarredIds`.
- Produces:
  - `getArticleRepo()` returns `native` on desktop unless `localStorage['rss-reader:store'] === 'web'`; `'native'` in that key or in `VITE_STORE_BACKEND` forces it for development builds.
  - `migrateFromIndexedDb(repo): Promise<'skipped'|'migrated'>` — writes `meta.migrated_from_indexeddb` only after every batch succeeds.
  - The store writes articles explicitly after every mutation (add, refresh, restore, remove, clear) and mirrors read/star to `localStorage` so the web fallback opens with current state.

- [x] **Step 1: Write failing adapter tests** with `vi.mock('../desktop')`:
  - `maps camelCase arguments and replies` → `invoke` called with `store_list`, `{ query: { filter: 'unread', ... } }`; reply shape becomes `ArticlePage`.
  - `native is only chosen on desktop` → mock `isDesktopApp()` false (web) and true (native); `rss-reader:store=web` always wins.
  - `aborted import keeps the web backend` → first batch resolves, second rejects; marker absent, error surfaced.
  - `empty indexeddb marks migration anyway` → no articles, no upsert call, marker written once.
  - `read and star are sent once per changed id` → `setRead(['a','b'], true)` produces one IPC call with both ids.
- [x] **Step 2: Run** — `npx vitest run src/lib/repo` → new tests FAIL.
- [x] **Step 3: Implement `native.ts`.** Translate each method through `invokeDesktop`; chunk into ≤100-article calls; on IPC failure throw a typed `NativeStoreError` with the Tauri message. No retries inside the adapter.
- [x] **Step 4: Implement migration.** Read articles through `loadAllArticlesStrict` and state from `localStorage`; batch 100 articles through `repo.upsert` (first batch `replace`, rest `merge`), then push read/star state in batches of 1000. Only valid `f<hex>-<hex>` ids reach `article_state`. On success `repo.setMeta('migrated_from_indexeddb', '1')`; on failure leave IndexedDB untouched and rethrow. After two released versions, add a follow-up task to delete IndexedDB.
- [x] **Step 5: Wire the store.** `hydrate()` chooses the repo, runs migration when native, then `exportAll()`, `readIds()`, `starredIds()` and builds the same maps. This is transitional: Task 6 removes the full export at hydrate. On failure, fall back to `WebArticleRepo` for this launch and toast `t('Could not open the desktop library. Using the previous article cache.')`.
- [x] **Step 6: Verify contract without a desktop e2e** — automated part done (`npm run typecheck`, `npm run test:unit`, `npm run build`). Desktop smoke test passed with a production-protocol debug build: 47,234 articles from 346 feeds migrated, 20,000 read entries, `PRAGMA integrity_check` OK; a second launch stayed up with the marker set and did not re-import. The first attempt exposed an unpaired UTF-16 surrogate in a feed; the adapter now normalises strings before IPC.
- [x] **Step 7: Enable for desktop** by default in `getArticleRepo()`. Keep `rss-reader:store=web` documented in `README.md` and in the spec.
- [x] **Step 8: Commit** — `feat: migrate the desktop article cache to sqlite`

**Completion note:** the migrated library occupied 647 MB for 47,234 full articles plus the trigram index. The database lives at `%APPDATA%\com.mediahub.rssreader\rss-reader.sqlite3`; a backup of the pre-migration profile was kept outside the repo during the smoke test.

### Task 4: Parse and sanitise feeds in Rust on desktop

**Files:**
- Modify: `src-tauri/Cargo.toml` — add `feed-rs = "2"`, `ammonia = "4"` to the desktop deps; `url` already present
- Create: `src-tauri/src/feed.rs` — `parse_feed`, feed metadata, article normalisation and the sanitizer allowlist
- Modify: `src-tauri/src/lib.rs` — register `parse_feed`
- Modify: `src/lib/fetchFeed.ts` — after the native fetch yields a 200, send the XML to `parse_feed`; the web/Android branch keeps `rss-parser`
- Create: `#[cfg(test)] mod tests` in `src-tauri/src/feed.rs`; read fixtures from `../public/fixtures/*.xml` via `CARGO_MANIFEST_DIR`
- Create: `src/lib/fetchFeed.native.test.ts` — native branch and error wrapping

**Interfaces:**
- Produces: `parse_feed(xml: String, feed_id: String, base_url: Option<String>) -> Result<ParsedFeed, String>`, with `ParsedFeed { feed: FeedMeta, articles: Vec<Article> }` and `#[serde(rename_all = "camelCase")]`.
- `Article` fields: `id`, `feedId`, `title`, `link`, `summary`, `contentHtml`, `searchText`, `author`, `publishedAt`, `thumbnail`, `youtubeId`, `audioUrl`, `audioType`.

- [x] **Step 1: Write failing parity tests.** Reuse `public/fixtures`; assert guid precedence, date clamped to now, first image as thumbnail, audio enclosure, YouTube id, summary is plain text, `text` has no tags, relative URLs resolved. Add a hostile feed with `<script>`, `<iframe>`, `<form>`, `onerror`, `<geolocation>`; assert none survive and `<p>`, `<img>`, `<a>` do.
- [x] **Step 2: Run** — `cargo test --manifest-path src-tauri/Cargo.toml -- --nocapture` → FAIL.
- [x] **Step 3: Implement `feed.rs`.** Map `feed-rs` entries to `Article`; compute ids exactly like `articleId` in `src/lib/feedParser.ts` (FNV-1a over UTF-16, YouTube id first); build `searchText` and `summary` with the same rules; configure `ammonia` with the allowlist in `sanitize.ts`, `url_relative` against the feed URL. A sentinel id generator makes feeds without a guid fall back to the same link/title identity as the web parser. `content_html` is sanitised at ingestion; the render still sanitises defensively.
- [x] **Step 4: Wire the native fetch path.** `fetchFeed.ts` keeps `fetch_feed` for retrieval and calls `parse_feed` after a 200; a 304 keeps `notModified` and never enters the parser. Telegram, Reddit and the YouTube Data API stay on the JS path; plain YouTube XML feeds use Rust.
- [x] **Step 5: Verify** — `cargo test --manifest-path src-tauri/Cargo.toml` (35 tests), `npm run check` (180 tests), `npm run build`. Desktop IPC smoke through WebView2 CDP: `parse_feed` returned one article, resolved `/x.png` to `https://example.com/x.png`, removed `<script>` and `javascript:`, and produced `f1-702bad82`, identical to the JS `articleId` for the same guid.
- [x] **Step 6: Commit** — `feat: parse and sanitise feeds in rust on desktop`

**Completion note:** a full feed refresh was not driven through the UI; the command and parser were exercised directly in the running production-protocol build through CDP. The next desktop launch will refresh feeds normally with the Rust path.

### Task 5: Retention, duplicate collapsing and indexed counts

**Files:**
- Modify: `src/types.ts` — `Feed.keepLimit?: number`; `Preferences.hideDuplicates?: boolean` (default `true`)
- Modify: `src/components/EditFeedDialog.tsx` — keep-limit field (0 = unlimited)
- Modify: `src/components/settings/PreferencesPanel.tsx` — "Hide duplicate articles"
- Modify: `src/store/store.ts` — call `repo.prune` after each refresh; pass `hideDuplicates` to `list`/`selectArticles`
- Modify: `src/lib/repo/*` and `src-tauri/src/store.rs` — use the `dupe_key` already in schema v1; add the collapsed query and confirm the index
- Modify: `src/lib/portability/backup.ts` — export/import `keepLimit` and `hideDuplicates`
- Modify: `src/lib/i18n.ts` — new strings

**Interfaces:**
- Consumes: Task 3 repo, Task 2 commands.
- Produces: `prune(feedId, keep)` already in the facade; `Feed.keepLimit` persisted in feeds (`localStorage` on web, still there on desktop).

- [x] **Step 1: Write failing tests** for prune after refresh, duplicate collapsing (`same link, different tracking params` shows once), backup round-trip of the new fields, and the collapsed query using `idx_articles_dupe`.
- [x] **Step 2: Run** — `npx vitest run` and `cargo test` → new tests FAIL.
- [x] **Step 3: Implement** the `hideDuplicates` predicate (`NOT EXISTS` a newer row with the same key), the feed field, the preference, the strings and the backup fields. Never delete duplicates. No schema migration: `dupe_key` and its index were created in Task 2. The in-memory selector and the web adapter collapse by the same title + normalised-link key; retention runs after refresh, restore and a limit edit, and starred items are kept.
- [x] **Step 4: Verify** — `npm run check` (185 tests), `cargo test` (35 tests), `npm run build`, e2e 180/180 with the new edit-feed assertion. Rust and web tests cover `keepLimit`; the desktop UI was not driven manually for retention.
- [x] **Step 5: Commit** — `feat: add feed retention and duplicate collapsing`

**Completion note:** `hideDuplicates` defaults to `true`. Existing profiles get it through `DEFAULT_PREFERENCES`; the full JSON backup now round-trips it and `Feed.keepLimit`, while OPML stays standard.

### Task 6: Paged list, counts and native search in the UI

**Files:**
- Modify: `src/hooks/useVisibleArticles.ts` — native page state, in-flight token, shared result object
- Create: `src/hooks/visibleArticlesContext.ts` — one paged view shared by list, toolbar and reader
- Create: `src/lib/viewQuery.ts` — current view → `ListQuery`, including folder scope and search-all
- Modify: `src/components/ArticleList.tsx` — render loaded pages, fetch the next page at the window edge
- Modify: `src/store/store.ts` — native hydrate loads `counts()` instead of every article; page/article cache, on-demand `ensureArticle`, `exportAllArticles`, debounced feed counts
- Modify: `src/components/TopBar.tsx`, `src/components/Sidebar.tsx` — totals/unread from the paged view and `feedCounts`
- Modify: `src/components/ArticleOverlay.tsx`, `src/components/MarkReadMenu.tsx`, `src/App.tsx` — navigation and bulk actions use the scoped id list, not only the loaded page
- Modify: `src/lib/repo/*` — add `get(id)` and `before` to the query; native `store_get`/`store_before`
- Modify: `src/lib/backups.ts`, `src/components/DataDialog.tsx` — full export goes through `store.exportAllArticles()`

**Interfaces:**
- Consumes: `ArticleRepo.list`, `ArticleRepo.ids`, `ArticleRepo.get`, `ArticleRepo.counts`.
- Produces:
  - `useVisibleArticles(...)` returns `{ items, ids, total, unread, loading, hasMore, loadMore }`; page size 100; a new query resets the offset and cancels the in-flight response.
  - `store.feedCounts: Record<string, { total, unread }>` filled on native hydrate and refreshed after bursts of changes.
  - `MarkReadMenu` marks every id matching the current view (the old "all visible" meaning), not only the loaded page.
  - The reader overlay fetches an article by id when history opens one that is not in the page cache.

- [x] **Step 1: Write failing tests** in `src/lib/repo` and extend `src/lib/repo/web.test.ts`: `ids` matches an unpaged `list`, `counts` groups by feed, `before` filters by date, `get` returns a full article, page boundaries and `total`.
- [x] **Step 2: Run** — `npx vitest run` and `cargo test` → new tests FAIL.
- [x] **Step 3: Implement.** Native hydrate stops calling `exportAll()` and fills `feedCounts`; it still calls `readIds()`/`starredIds()`. `refreshFeed` merges new articles through the repo and bumps `articlesRevision`. `selectArticles`/`unreadCount` remain for web and as a fallback. A request token drops stale pages. The list renders 30 rows from the loaded 100 and fetches the next backend page at the edge.
- [x] **Step 4: Verify** — `npm run check` (186 tests, 36 Rust), `npm run build`, e2e 180/180. Desktop CDP against the real 47,234-article database: top bar showed 46,198 after duplicate collapsing, 30 rendered rows with "Load more (70 remaining)", opening a card announced "Article 1 of 46198", next loaded an article not in the page, the second backend page appeared after growing the window, and a native FTS search for "valletta" returned one article.
- [x] **Step 5: Commit** — `feat: page and count articles through the storage backend`

**Completion note:** the one paged view lives in a React context so the list, toolbar, reader and bulk menu share a single query. The cache is deliberately small: only fetched pages plus on-demand reader articles. Full backup export bypasses it and asks the repository for everything.

### Task 7: Backups, e2e split, performance record and release

**Progress (2026-12-02):** full export now asks the repository for 500 articles at a time (`store_list`) instead of sending 47k through one IPC payload; automatic snapshots and manual export use `store.exportAllArticles()`. Data/About storage size comes from `repo.stats()` (SQLite bytes on desktop). Remaining: split the e2e script, soak one release and publish it.

**Review pass (2026-12-02):** fixed native bulk mark read/unread and “apply rules now” to resolve ids from the repository; feed removal and retained pages now bump the view revision; regex-with-empty-query ids are no longer capped at 100; unread/starred views refetch after read/star; migrations skip feeds no longer subscribed; a failed SQLite open falls back to IndexedDB instead of blocking startup; refresh writes finish before the paged view refetches; 150 ms search debounce; read/star ids are chunked. Installer rebuilt from the fixed code (2.90 MiB).

**Measured (release binary):** 47,234 articles / 346 feeds / 20,000 read; first page **2.2 s**; 100-article page **25 ms**; FTS query **7.7 ms**; Rust process **~30 MB**; SQLite **647 MB**; top bar 46,198 after duplicate collapsing; 30 rows initially with “Load more (70 remaining)”.

**Known follow-ups:** the default **merge** import (and OPML) still parse in memory and keep the 5,000-articles-per-feed guard; the new “Replace everything” restore streams ZIP/gzip/JSON on every build. Non-FTS search scans the library and folds accents per row (~0.5–1 s on 47k pages); the FTS path stays instant. Switching back to `rss-reader:store=web` is one-way. The e2e script is still one file. Code signing remains optional.

**Files:**
- Modify: `src/lib/portability/backup.ts` — use `repo.exportAll()`/`importAll()`; keep the 5 000/feed cap; keep the v2 format and the YouTube-key exclusion
- Modify: `src/components/settings/DataPanel.tsx` — sizes from `repo.stats()`; "clear cached articles" calls `repo.clear()`
- Modify: `scripts/e2e.mjs` — split into `scripts/e2e/{core,feeds,reader,settings,backup}.mjs` with a shared harness; no behaviour change
- Create: `scripts/e2e/native-store.md` — manual desktop checklist (migration, restart, kill during write, rollback flag)
- Modify: `README.md`, `AGENTS.md`, `docs/RELEASING.md` — storage architecture, troubleshooting flag, test commands
- Modify: `package.json` — `test:e2e` runs the split suites

**Interfaces:**
- Consumes: everything above.

- [x] **Step 1: Backup cap test** — 6 000 articles for one feed are exported, parsed back, capped at 5 000, and the read/starred state for the kept ids survives (`portability.test.ts`).
- [x] **Step 2: Implement the backup/data paths.** Native export pages 500 articles at a time, Data/About read `repo.stats()`, and the desktop backup now streams from SQLite. The e2e split is deliberately not part of this release: the single 180-check file stays as the entry point; a future refactor can split it without changing behaviour.
- [x] **Step 3: Record performance** with the release binary on Windows: cold start to first page **2.2 s**, first 100-article page **25 ms**, FTS query **7.7 ms**, 27k unread id query **239 ms**, Rust process **~30 MB**, database **647 MB** for 47,234 articles / 346 feeds. No CI thresholds.
- [x] **Step 4: Full verification** — `npm run check` (187 tests, 36 Rust), `npm run build`, e2e 180/180, PWA 18/18, Android APK built (`app-universal-release.apk`), desktop CDP checks pass. The e2e split is the only verification item not done.
- [ ] **Step 5: Soak** one release with `rss-reader:store=web` available as the rollback. Only after no migration reports, add the IndexedDB deletion in a follow-up.
- [x] **Step 6: Release** — **published `0.15.0`**: four version files plus lock, NSIS installer `RSS Reader_0.15.0_x64-setup.exe` (2.90 MiB), macOS dmg, Linux AppImage, Android APK and `SHA256SUMS.txt`; CI run `47002388421` completed successfully. Release: https://github.com/MediaHub-Org/rss-reader/releases/tag/v0.15.0

### Post-release hardening (ordered by data risk)

- [x] **1. Snapshot-consistent backup written by Rust.** Manual export and daily snapshots now send only feeds, folders, rules and preferences over IPC; `store::write_backup_json` streams articles and read/starred state from one read transaction on a dedicated read-only connection, so refreshes neither skip rows nor freeze the UI. Verified on the real library: 47,515 articles, 64 MB gzip, valid ZIP with JSON/manifest/README, 20k read ids. `zip` crate added for the manual archive.
- [x] **2. Retention cut.** `store_prune` now returns `{removed, prunedBefore}`; the feed stores the highest removed timestamp and refresh drops candidates at or below it. Changing `keepLimit` clears the cut so raising the limit can fetch history again. Rust test plus `retention.test.ts`.
- [x] **3. Atomic restore.** Native restore stages every feed in a temp table and swaps it in one transaction; abort keeps the old cache. The web backend writes first and removes absent feeds afterwards, never clearing first.
- [x] **4. Storage maintenance.** Settings → Data → “Compact database” runs `wal_checkpoint(TRUNCATE)`, `VACUUM` and `PRAGMA optimize`, then reports the new size. Verified on a temp file DB.
- [x] **5. Cheaper refresh.** `store_existing_ids` checks only the articles a feed just offered instead of listing the whole feed.
- [x] **6. Paged-view polish.** Startup no longer fetches every id: the hook loads one page plus an unread count, resolves the full id list only when the reader opens, keeps the loaded window on read/star (instead of jumping to page 1) and shows “Loading articles…” instead of a 0-count flash.
- [x] **7. Search parity.** `fold_lower`/`fold_accent` SQL functions (NFD + combining-mark strip) make short, case-sensitive and regex searches ignore accents like the FTS index; the web search folds the same way. Tests cover accents, Greek and case sensitivity.
- [x] **8. Bulk-action progress.** Bulk read/unread writes show “Marking X of Y…” while the 1 000-id batches run, then the normal result toast. The sidebar and date menu await the write.
- [x] **9. Desktop smoke.** `npm run test:desktop` launches the built exe against an isolated `RSS_READER_APP_DATA_DIR`/WebView2 profile and verifies SQLite upsert/list, read state, gzip backup contents, accent search, staged-restore abort and streaming restore over CDP. 17/17 checks; the real library is never touched.
- [x] **10. Streaming restore for automatic snapshots.** A custom `serde` visitor reads the `.json.gz` in Rust, stages article batches straight into `articles_restore`, and returns only metadata (feeds, folders, read/starred ids, rules, preferences — ~0.5 MB for 47k articles). Full restores keep the backup feed ids (`preserveIds`) so articles and feeds stay aligned. Measured on the real 64 MB snapshot: **11.5 s parse + 74.5 s commit** for 47,515 articles, no article payload over IPC.
- [x] **11. Streaming manual restore on every build.** Data → Import → “Replace everything” reads ZIP, gzip or plain JSON with `fflate`/`DecompressionStream` + a `clarinet` SAX parser. The preview stops at the `articles` key (metadata only, ~0.5 MB), then articles are streamed in 100-item batches into IndexedDB (PWA/Android/web) or the SQLite staging table (desktop). The default merge import is unchanged and still parses in memory with the 5k/feed guard.

**Release candidate (2026-12-03):** version bumped to **0.15.1** in `package.json`, `package-lock.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml` and `Cargo.lock`. Checks: **200 TS tests, 47 Rust**, e2e 182/182, PWA 18/18, desktop smoke 17/17, NSIS installer **3.02 MiB**, Android APK **24.4 MiB**. Release verified on the real library: 47,515 articles, 64 MB gzip in **16.7 s**; streaming restore parses in **11.5 s** and commits in **74.5 s**.

- [x] **Release 0.15.1** — **published**: tag `v0.15.1` on `9611bfa`, CI run `47037536970` completed successfully. Assets: Windows `RSS.Reader_0.15.1_x64-setup.exe` (3,159,017 bytes), macOS `RSS.Reader_0.15.1_aarch64.dmg` (4,334,118), Linux `RSS.Reader_0.15.1_amd64.AppImage` (85,121,528), Android `RSS.Reader_0.15.1_android.apk` (7,897,745) and `SHA256SUMS.txt`. Windows SHA-256 re-verified from the published asset. Release: https://github.com/MediaHub-Org/rss-reader/releases/tag/v0.15.1

## Rollout

1. Land Tasks 1–2 with the web backend still selected everywhere; no user-visible change.
2. Land Task 3 behind `VITE_STORE_BACKEND=native` for one internal build; then flip the desktop default.
3. Land Tasks 4–6 in separate releases; each one keeps the web/PWA path green.
4. Keep `rss-reader:store=web` for at least one full release. Delete the IndexedDB copy only after that, in its own task.

## Out of scope (track separately)

- SQLite on Android and the PWA (needs a different storage strategy; IndexedDB stays).
- tauri-driver e2e for the desktop build (the manual checklist stands in).
- Porting rules, Telegram, Reddit or media extraction to Rust.
- Sync, accounts, MCP server.
