//! Tauri commands over the desktop SQLite article store.
//!
//! Every command is sync inside and wrapped in `spawn_blocking` so a slow
//! query never blocks the UI thread. SQL is always parameterised; the only
//! dynamic SQL fragments are internal constants or generated `?` placeholders.

use crate::backups::BackupMeta;
use crate::db;
use rusqlite::types::Value;
use rusqlite::{params, params_from_iter, Connection, OpenFlags, OptionalExtension, Row};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::Duration;
use tauri::State;

const MAX_LIMIT: i64 = 500;
const DEFAULT_LIMIT: i64 = 100;
const MAX_QUERY: usize = 1000;

const LIST_COLUMNS: &str = "a.id, a.feed_id, a.title, a.link, a.summary, a.content_html, a.author, a.published_at, a.thumbnail, a.youtube_id, a.audio_url, a.audio_type";
const FULL_COLUMNS: &str = "a.id, a.feed_id, a.title, a.link, a.summary, a.content_html, a.text, a.author, a.published_at, a.thumbnail, a.youtube_id, a.audio_url, a.audio_type";

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Article {
    pub id: String,
    pub feed_id: String,
    pub title: String,
    #[serde(default)]
    pub link: Option<String>,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub content_html: String,
    #[serde(default)]
    pub search_text: Option<String>,
    #[serde(default)]
    pub author: Option<String>,
    #[serde(default)]
    pub published_at: i64,
    #[serde(default)]
    pub thumbnail: Option<String>,
    #[serde(default)]
    pub youtube_id: Option<String>,
    #[serde(default)]
    pub audio_url: Option<String>,
    #[serde(default)]
    pub audio_type: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchOptions {
    #[serde(default)]
    pub case_sensitive: bool,
    #[serde(default = "full_text_default")]
    pub full_text: bool,
    #[serde(default)]
    pub regex: bool,
}

impl Default for SearchOptions {
    fn default() -> Self {
        Self {
            case_sensitive: false,
            full_text: true,
            regex: false,
        }
    }
}

fn full_text_default() -> bool {
    true
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ListQuery {
    #[serde(default)]
    pub feed_ids: Option<Vec<String>>,
    #[serde(default)]
    pub filter: Option<String>,
    #[serde(default)]
    pub unread: Option<bool>,
    #[serde(default)]
    pub query: Option<String>,
    #[serde(default)]
    pub before: Option<i64>,
    #[serde(default)]
    pub search: Option<SearchOptions>,
    #[serde(default)]
    pub sort: Option<String>,
    #[serde(default)]
    pub offset: Option<i64>,
    #[serde(default)]
    pub limit: Option<i64>,
    #[serde(default)]
    pub hide_duplicates: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArticlePage {
    pub items: Vec<Article>,
    pub total: i64,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FeedCount {
    pub total: i64,
    pub unread: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoreStats {
    pub article_count: i64,
    pub unread: i64,
    pub starred: i64,
    pub bytes: i64,
}

/// Result of applying a feed's retention limit.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PruneResult {
    pub removed: i64,
    /// Highest `published_at` among the removed rows. Older or equal items are
    /// never inserted again, so a refresh cannot resurrect pruned articles.
    pub pruned_before: i64,
}

#[derive(Clone)]
pub struct Db {
    conn: Arc<Mutex<Connection>>,
    /// Kept so a backup can stream from its own read-only connection: a long
    /// snapshot must not hold the write lock and freeze the UI.
    path: Option<PathBuf>,
}

impl Db {
    pub fn open(path: &Path) -> Result<Self, String> {
        Ok(Self {
            conn: Arc::new(Mutex::new(db::open(path)?)),
            path: Some(path.to_path_buf()),
        })
    }

    #[cfg(test)]
    pub fn in_memory() -> Result<Self, String> {
        Ok(Self {
            conn: Arc::new(Mutex::new(db::open_in_memory()?)),
            path: None,
        })
    }

    fn lock(&self) -> Result<MutexGuard<'_, Connection>, String> {
        self.conn
            .lock()
            .map_err(|_| "The article store lock is poisoned.".to_string())
    }

    pub fn list(&self, query: ListQuery) -> Result<ArticlePage, String> {
        let needle = query.query.as_deref().unwrap_or("").trim().to_string();
        let search = query.search.clone().unwrap_or_default();
        if needle.len() > MAX_QUERY {
            return Err("The search query is too long.".into());
        }
        if search.regex {
            return self.list_regex(&query, &needle, &search, true);
        }
        self.list_sql(&query)
    }

    pub fn ids(&self, query: ListQuery) -> Result<Vec<String>, String> {
        let needle = query.query.as_deref().unwrap_or("").trim().to_string();
        let search = query.search.clone().unwrap_or_default();
        if search.regex && !needle.is_empty() {
            return Ok(self
                .list_regex(&query, &needle, &search, false)?
                .items
                .into_iter()
                .map(|article| article.id)
                .collect());
        }

        let conn = self.lock()?;
        let (where_sql, params) = build_where(&query)?;
        let sql = format!(
            "SELECT a.id FROM articles a LEFT JOIN article_state s ON s.id = a.id WHERE {where_sql} ORDER BY {}",
            order_by(query.sort.as_deref())
        );
        let mut stmt = conn.prepare(&sql).map_err(|err| err.to_string())?;
        let rows = stmt
            .query_map(params_from_iter(params.iter()), |row| row.get(0))
            .map_err(|err| err.to_string())?;
        rows.collect::<rusqlite::Result<Vec<String>>>()
            .map_err(|err| err.to_string())
    }

    /// Which of these candidate ids are already stored for the feed. A refresh
    /// only has to check the articles the feed just offered, not its whole
    /// history.
    pub fn existing_ids(&self, feed_id: String, ids: Vec<String>) -> Result<Vec<String>, String> {
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        let conn = self.lock()?;
        let sql = format!(
            "SELECT a.id FROM articles a
              WHERE a.feed_id = ?1 AND a.id IN ({})",
            placeholders(ids.len())
        );
        let mut values: Vec<Value> = Vec::with_capacity(ids.len() + 1);
        values.push(Value::Text(feed_id));
        values.extend(ids.into_iter().map(Value::Text));
        let mut stmt = conn.prepare(&sql).map_err(|err| err.to_string())?;
        let rows = stmt
            .query_map(params_from_iter(values.iter()), |row| row.get(0))
            .map_err(|err| err.to_string())?;
        rows.collect::<rusqlite::Result<Vec<String>>>()
            .map_err(|err| err.to_string())
    }

    pub fn get(&self, id: String) -> Result<Option<Article>, String> {
        let conn = self.lock()?;
        let sql = format!("SELECT {FULL_COLUMNS} FROM articles a WHERE a.id = ?1");
        conn.query_row(&sql, [&id], row_to_article_full)
            .optional()
            .map_err(|err| err.to_string())
    }

    pub fn counts(&self) -> Result<HashMap<String, FeedCount>, String> {
        let conn = self.lock()?;
        let mut stmt = conn
            .prepare(
                "SELECT a.feed_id, COUNT(*), SUM(CASE WHEN COALESCE(s.read, 0) = 0 THEN 1 ELSE 0 END)
                   FROM articles a
                   LEFT JOIN article_state s ON s.id = a.id
                  GROUP BY a.feed_id",
            )
            .map_err(|err| err.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    FeedCount {
                        total: row.get(1)?,
                        unread: row.get(2)?,
                    },
                ))
            })
            .map_err(|err| err.to_string())?;

        let mut out = HashMap::new();
        for row in rows {
            let (feed_id, count) = row.map_err(|err| err.to_string())?;
            out.insert(feed_id, count);
        }
        Ok(out)
    }

    pub fn upsert(
        &self,
        feed_id: String,
        articles: Vec<Article>,
        mode: String,
    ) -> Result<(), String> {
        if feed_id.is_empty() {
            return Err("A feed id is required.".into());
        }
        let mut conn = self.lock()?;
        let tx = conn.transaction().map_err(|err| err.to_string())?;
        if mode == "replace" {
            tx.execute("DELETE FROM articles WHERE feed_id = ?1", [&feed_id])
                .map_err(|err| err.to_string())?;
        }
        insert_articles(&tx, "articles", &feed_id, articles)?;
        tx.commit().map_err(|err| err.to_string())
    }

    pub fn set_read(&self, ids: Vec<String>, read: bool) -> Result<(), String> {
        self.set_state(&ids, "read", read)
    }

    pub fn set_starred(&self, ids: Vec<String>, starred: bool) -> Result<(), String> {
        self.set_state(&ids, "starred", starred)
    }

    pub fn replace_read_ids(&self, ids: HashMap<String, bool>) -> Result<(), String> {
        self.replace_state(ids, "read")
    }

    pub fn replace_starred_ids(&self, ids: HashMap<String, bool>) -> Result<(), String> {
        self.replace_state(ids, "starred")
    }

    pub fn remove_feed(&self, feed_id: String) -> Result<(), String> {
        let mut conn = self.lock()?;
        let tx = conn.transaction().map_err(|err| err.to_string())?;
        tx.execute("DELETE FROM articles WHERE feed_id = ?1", [&feed_id])
            .map_err(|err| err.to_string())?;
        tx.execute("DELETE FROM article_state WHERE feed_id = ?1", [&feed_id])
            .map_err(|err| err.to_string())?;
        tx.commit().map_err(|err| err.to_string())
    }

    pub fn prune(&self, feed_id: String, keep: i64) -> Result<PruneResult, String> {
        if keep <= 0 {
            return Ok(PruneResult {
                removed: 0,
                pruned_before: 0,
            });
        }
        let mut conn = self.lock()?;
        let tx = conn.transaction().map_err(|err| err.to_string())?;
        let removal = "feed_id = ?1
                    AND id NOT IN (
                        SELECT id FROM articles
                         WHERE feed_id = ?1
                         ORDER BY published_at DESC
                         LIMIT ?2
                    )
                    AND COALESCE((SELECT starred FROM article_state s WHERE s.id = articles.id), 0) = 0";
        let pruned_before: i64 = tx
            .query_row(
                &format!("SELECT COALESCE(MAX(published_at), 0) FROM articles WHERE {removal}"),
                params![&feed_id, keep],
                |row| row.get(0),
            )
            .map_err(|err| err.to_string())?;
        let removed = tx
            .execute(
                &format!("DELETE FROM articles WHERE {removal}"),
                params![&feed_id, keep],
            )
            .map_err(|err| err.to_string())?;
        tx.execute(
            "DELETE FROM article_state
              WHERE feed_id = ?1 AND starred = 0
                AND id NOT IN (SELECT id FROM articles WHERE feed_id = ?1)",
            [&feed_id],
        )
        .map_err(|err| err.to_string())?;
        tx.commit().map_err(|err| err.to_string())?;
        Ok(PruneResult {
            removed: removed as i64,
            pruned_before,
        })
    }

    pub fn export_all(&self) -> Result<HashMap<String, Vec<Article>>, String> {
        let conn = self.lock()?;
        let sql = format!(
            "SELECT {FULL_COLUMNS} FROM articles a ORDER BY a.feed_id, a.published_at DESC"
        );
        let mut stmt = conn.prepare(&sql).map_err(|err| err.to_string())?;
        let rows = stmt
            .query_map([], row_to_article_full)
            .map_err(|err| err.to_string())?;

        let mut out: HashMap<String, Vec<Article>> = HashMap::new();
        for row in rows {
            let article = row.map_err(|err| err.to_string())?;
            out.entry(article.feed_id.clone())
                .or_default()
                .push(article);
        }
        Ok(out)
    }

    pub fn import_all(&self, data: HashMap<String, Vec<Article>>) -> Result<(), String> {
        for (feed_id, articles) in data {
            self.upsert(feed_id, articles, "replace".into())?;
        }
        Ok(())
    }

    /// Start a restore into a temporary table. The live cache is untouched
    /// until `restore_commit`, so a failure cannot leave the reader empty.
    pub fn restore_begin(&self) -> Result<(), String> {
        let conn = self.lock()?;
        conn.execute_batch(
            "CREATE TEMP TABLE IF NOT EXISTS articles_restore (
                rowid        INTEGER PRIMARY KEY,
                id           TEXT    NOT NULL UNIQUE,
                feed_id      TEXT    NOT NULL,
                title        TEXT    NOT NULL,
                link         TEXT,
                summary      TEXT    NOT NULL,
                content_html TEXT    NOT NULL,
                text         TEXT    NOT NULL,
                author       TEXT,
                published_at INTEGER NOT NULL,
                thumbnail    TEXT,
                youtube_id   TEXT,
                audio_url    TEXT,
                audio_type   TEXT,
                dupe_key     TEXT,
                fetched_at   INTEGER NOT NULL
            );
            DELETE FROM articles_restore;",
        )
        .map_err(|err| err.to_string())
    }

    pub fn restore_feed(&self, feed_id: String, articles: Vec<Article>) -> Result<(), String> {
        if feed_id.is_empty() {
            return Err("A feed id is required.".into());
        }
        let mut conn = self.lock()?;
        let tx = conn.transaction().map_err(|err| err.to_string())?;
        insert_articles(&tx, "articles_restore", &feed_id, articles)?;
        tx.commit().map_err(|err| err.to_string())
    }

    /// Swap the staged snapshot in with one transaction: delete the old rows
    /// (which clears the FTS index through its triggers) and copy the staged
    /// rows back, rebuilding the index as they land.
    pub fn restore_commit(&self) -> Result<i64, String> {
        let mut conn = self.lock()?;
        let tx = conn.transaction().map_err(|err| err.to_string())?;
        tx.execute("DELETE FROM articles", [])
            .map_err(|err| err.to_string())?;
        tx.execute(
            "INSERT INTO articles
                (id, feed_id, title, link, summary, content_html, text, author,
                 published_at, thumbnail, youtube_id, audio_url, audio_type, dupe_key, fetched_at)
             SELECT id, feed_id, title, link, summary, content_html, text, author,
                    published_at, thumbnail, youtube_id, audio_url, audio_type, dupe_key, fetched_at
               FROM articles_restore",
            [],
        )
        .map_err(|err| err.to_string())?;
        let count: i64 = tx
            .query_row("SELECT COUNT(*) FROM articles_restore", [], |row| {
                row.get(0)
            })
            .map_err(|err| err.to_string())?;
        tx.execute("DELETE FROM articles_restore", [])
            .map_err(|err| err.to_string())?;
        tx.commit().map_err(|err| err.to_string())?;
        Ok(count)
    }

    pub fn restore_abort(&self) -> Result<(), String> {
        let conn = self.lock()?;
        conn.execute("DROP TABLE IF EXISTS temp.articles_restore", [])
            .map_err(|err| err.to_string())?;
        Ok(())
    }

    /// Stream the full v2 backup JSON from one SQLite read transaction.
    ///
    /// The renderer sends only feeds, folders, rules and preferences: article
    /// content, read state and starred state all come from the snapshot, so a
    /// concurrent refresh cannot make the file skip or duplicate rows.
    pub fn write_backup_json<W: Write>(
        &self,
        meta: &BackupMeta,
        out: &mut W,
    ) -> Result<(), String> {
        match &self.path {
            Some(path) => {
                let conn = Connection::open_with_flags(
                    path,
                    OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
                )
                .map_err(|err| err.to_string())?;
                conn.busy_timeout(Duration::from_secs(5))
                    .map_err(|err| err.to_string())?;
                write_backup_json_on(&conn, meta, out)
            }
            // Unit tests use an in-memory database, which has no second
            // connection to open; the main lock is fine there.
            None => {
                let conn = self.lock()?;
                write_backup_json_on(&conn, meta, out)
            }
        }
    }

    pub fn clear(&self, keep_state: bool) -> Result<(), String> {
        let mut conn = self.lock()?;
        let tx = conn.transaction().map_err(|err| err.to_string())?;
        tx.execute("DELETE FROM articles", [])
            .map_err(|err| err.to_string())?;
        if !keep_state {
            tx.execute("DELETE FROM article_state", [])
                .map_err(|err| err.to_string())?;
        }
        tx.commit().map_err(|err| err.to_string())
    }

    pub fn read_ids(&self) -> Result<Vec<String>, String> {
        self.state_ids("read")
    }

    pub fn starred_ids(&self) -> Result<Vec<String>, String> {
        self.state_ids("starred")
    }

    pub fn meta_get(&self, key: String) -> Result<Option<String>, String> {
        let conn = self.lock()?;
        conn.query_row("SELECT value FROM meta WHERE key = ?1", [&key], |row| {
            row.get(0)
        })
        .optional()
        .map_err(|err| err.to_string())
    }

    pub fn meta_set(&self, key: String, value: String) -> Result<(), String> {
        let conn = self.lock()?;
        conn.execute(
            "INSERT INTO meta(key, value) VALUES(?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![key, value],
        )
        .map_err(|err| err.to_string())?;
        Ok(())
    }

    /// Reclaim free pages and refresh the query planner after large deletes.
    /// `VACUUM` rewrites the file, so the UI disables the action while it runs.
    pub fn compact(&self) -> Result<StoreStats, String> {
        let conn = self.lock()?;
        conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE); VACUUM; PRAGMA optimize;")
            .map_err(|err| err.to_string())?;
        drop(conn);
        self.stats()
    }

    pub fn stats(&self) -> Result<StoreStats, String> {
        let conn = self.lock()?;
        let (article_count, unread): (i64, i64) = conn
            .query_row(
                "SELECT COUNT(*), COALESCE(SUM(CASE WHEN COALESCE(s.read, 0) = 0 THEN 1 ELSE 0 END), 0)
                   FROM articles a LEFT JOIN article_state s ON s.id = a.id",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map_err(|err| err.to_string())?;
        let starred: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM article_state WHERE starred = 1",
                [],
                |row| row.get(0),
            )
            .map_err(|err| err.to_string())?;
        let pages: i64 = conn
            .query_row("PRAGMA page_count", [], |row| row.get(0))
            .map_err(|err| err.to_string())?;
        let page_size: i64 = conn
            .query_row("PRAGMA page_size", [], |row| row.get(0))
            .map_err(|err| err.to_string())?;
        Ok(StoreStats {
            article_count,
            unread,
            starred,
            bytes: pages * page_size,
        })
    }

    /* ------------------------------- internals ------------------------------ */

    fn list_sql(&self, query: &ListQuery) -> Result<ArticlePage, String> {
        let limit = checked_limit(query.limit)?;
        let offset = checked_offset(query.offset)?;
        let conn = self.lock()?;
        let (where_sql, params) = build_where(query)?;

        let count_sql = format!(
            "SELECT COUNT(*) FROM articles a LEFT JOIN article_state s ON s.id = a.id WHERE {where_sql}"
        );
        let total: i64 = conn
            .query_row(&count_sql, params_from_iter(params.iter()), |row| {
                row.get(0)
            })
            .map_err(|err| err.to_string())?;

        let sql = format!(
            "SELECT {LIST_COLUMNS}
               FROM articles a LEFT JOIN article_state s ON s.id = a.id
              WHERE {where_sql}
              ORDER BY {}
              LIMIT ? OFFSET ?",
            order_by(query.sort.as_deref())
        );
        let mut page_params = params;
        page_params.push(Value::Integer(limit));
        page_params.push(Value::Integer(offset));

        let mut stmt = conn.prepare(&sql).map_err(|err| err.to_string())?;
        let rows = stmt
            .query_map(params_from_iter(page_params.iter()), row_to_article)
            .map_err(|err| err.to_string())?;
        let items = rows
            .collect::<rusqlite::Result<Vec<Article>>>()
            .map_err(|err| err.to_string())?;
        Ok(ArticlePage { items, total })
    }

    fn list_regex(
        &self,
        query: &ListQuery,
        needle: &str,
        search: &SearchOptions,
        paged: bool,
    ) -> Result<ArticlePage, String> {
        if needle.is_empty() {
            return self.list_sql(query);
        }
        let pattern = regex::RegexBuilder::new(&db::fold_accent(needle))
            .case_insensitive(!search.case_sensitive)
            .build();
        let Ok(pattern) = pattern else {
            // The web build treats an invalid expression as "matches nothing".
            return Ok(ArticlePage {
                items: Vec::new(),
                total: 0,
            });
        };

        let conn = self.lock()?;
        let mut base = query.clone();
        base.query = None;
        base.search = None;
        let (where_sql, params) = build_where(&base)?;
        let sql = format!(
            "SELECT {FULL_COLUMNS}
               FROM articles a LEFT JOIN article_state s ON s.id = a.id
              WHERE {where_sql}
              ORDER BY {}",
            order_by(query.sort.as_deref())
        );
        let mut stmt = conn.prepare(&sql).map_err(|err| err.to_string())?;
        let rows = stmt
            .query_map(params_from_iter(params.iter()), row_to_article_full)
            .map_err(|err| err.to_string())?;
        let mut matched = Vec::new();
        for row in rows {
            let article = row.map_err(|err| err.to_string())?;
            let haystack = if search.full_text {
                format!(
                    "{}\n{}\n{}\n{}",
                    article.title,
                    article.summary,
                    article.author.clone().unwrap_or_default(),
                    article.search_text.clone().unwrap_or_default()
                )
            } else {
                format!(
                    "{}\n{}\n{}",
                    article.title,
                    article.summary,
                    article.author.clone().unwrap_or_default()
                )
            };
            if pattern.is_match(&db::fold_accent(&haystack)) {
                matched.push(article);
            }
        }

        let total = matched.len() as i64;
        if !paged {
            return Ok(ArticlePage {
                items: matched,
                total,
            });
        }
        let offset = checked_offset(query.offset)? as usize;
        let limit = checked_limit(query.limit)? as usize;
        let items = matched.into_iter().skip(offset).take(limit).collect();
        Ok(ArticlePage { items, total })
    }

    fn set_state(&self, ids: &[String], column: &str, value: bool) -> Result<(), String> {
        let conn = self.lock()?;
        let tx = conn
            .unchecked_transaction()
            .map_err(|err| err.to_string())?;
        state_upsert(&tx, ids, column, value)?;
        tx.commit().map_err(|err| err.to_string())
    }

    fn replace_state(&self, ids: HashMap<String, bool>, column: &str) -> Result<(), String> {
        let conn = self.lock()?;
        let tx = conn
            .unchecked_transaction()
            .map_err(|err| err.to_string())?;
        let sql = format!("UPDATE article_state SET {column} = 0");
        tx.execute(&sql, []).map_err(|err| err.to_string())?;
        let wanted: Vec<String> = ids
            .into_iter()
            .filter(|(_, on)| *on)
            .map(|(id, _)| id)
            .collect();
        state_upsert(&tx, &wanted, column, true)?;
        tx.commit().map_err(|err| err.to_string())
    }

    fn state_ids(&self, column: &str) -> Result<Vec<String>, String> {
        let conn = self.lock()?;
        let sql = format!("SELECT id FROM article_state WHERE {column} = 1");
        let mut stmt = conn.prepare(&sql).map_err(|err| err.to_string())?;
        let rows = stmt
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|err| err.to_string())?;
        rows.collect::<rusqlite::Result<Vec<String>>>()
            .map_err(|err| err.to_string())
    }
}

/// Serialize the v2 backup from one consistent read snapshot.
///
/// Shared by the manual ZIP export and the automatic gzip snapshots so both
/// use the same format and the same transaction boundaries.
fn write_backup_json_on<W: Write>(
    conn: &Connection,
    meta: &BackupMeta,
    out: &mut W,
) -> Result<(), String> {
    let tx = conn
        .unchecked_transaction()
        .map_err(|err| err.to_string())?;
    let exported_at = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);

    let state_ids = |column: &str| -> Result<Vec<String>, String> {
        let sql = format!("SELECT id FROM article_state WHERE {column} = 1 ORDER BY id");
        let mut stmt = tx.prepare(&sql).map_err(|err| err.to_string())?;
        let rows = stmt
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|err| err.to_string())?;
        rows.collect::<rusqlite::Result<Vec<String>>>()
            .map_err(|err| err.to_string())
    };
    let read_ids = state_ids("read")?;
    let starred_ids = state_ids("starred")?;

    let write = |result: std::io::Result<()>| result.map_err(|err| err.to_string());

    write(write!(
        out,
        "{{\"app\":\"rss-reader\",\"version\":2,\"exportedAt\":"
    ))?;
    serde_json::to_writer(&mut *out, &exported_at).map_err(|err| err.to_string())?;
    write(write!(out, ",\"feeds\":"))?;
    serde_json::to_writer(&mut *out, &meta.feeds).map_err(|err| err.to_string())?;
    write(write!(out, ",\"folders\":"))?;
    serde_json::to_writer(&mut *out, &meta.folders).map_err(|err| err.to_string())?;
    write(write!(out, ",\"readIds\":"))?;
    serde_json::to_writer(&mut *out, &read_ids).map_err(|err| err.to_string())?;
    write(write!(out, ",\"starredIds\":"))?;
    serde_json::to_writer(&mut *out, &starred_ids).map_err(|err| err.to_string())?;
    write(write!(out, ",\"rules\":"))?;
    serde_json::to_writer(&mut *out, &meta.rules).map_err(|err| err.to_string())?;
    write(write!(out, ",\"preferences\":"))?;
    serde_json::to_writer(&mut *out, &meta.preferences).map_err(|err| err.to_string())?;
    write(write!(out, ",\"articles\":{{"))?;

    let sql =
        format!("SELECT {FULL_COLUMNS} FROM articles a ORDER BY a.feed_id, a.published_at DESC");
    let mut stmt = tx.prepare(&sql).map_err(|err| err.to_string())?;
    let rows = stmt
        .query_map([], row_to_article_full)
        .map_err(|err| err.to_string())?;
    let mut current: Option<String> = None;
    for row in rows {
        let article = row.map_err(|err| err.to_string())?;
        let feed_id = article.feed_id.clone();
        if current.as_deref() == Some(feed_id.as_str()) {
            write(write!(out, ","))?;
        } else {
            if current.is_some() {
                write(write!(out, "]"))?;
            }
            if current.replace(feed_id.clone()).is_some() {
                write(write!(out, ","))?;
            }
            serde_json::to_writer(&mut *out, &feed_id).map_err(|err| err.to_string())?;
            write(write!(out, ":["))?;
        }
        serde_json::to_writer(&mut *out, &article).map_err(|err| err.to_string())?;
    }
    if current.is_some() {
        write(write!(out, "]"))?;
    }
    write(write!(out, "}}}}"))?;
    drop(stmt);
    tx.commit().map_err(|err| err.to_string())
}

/// Shared insert path for the live table and the restore staging table.
/// `table` is always an internal constant, never user input.
fn insert_articles(
    tx: &rusqlite::Transaction<'_>,
    table: &str,
    feed_id: &str,
    articles: Vec<Article>,
) -> Result<(), String> {
    let sql = format!(
        "INSERT INTO {table}
            (id, feed_id, title, link, summary, content_html, text, author,
             published_at, thumbnail, youtube_id, audio_url, audio_type, dupe_key, fetched_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
         ON CONFLICT(id) DO UPDATE SET
            feed_id = excluded.feed_id,
            title = excluded.title,
            link = excluded.link,
            summary = excluded.summary,
            content_html = excluded.content_html,
            text = excluded.text,
            author = excluded.author,
            published_at = excluded.published_at,
            thumbnail = excluded.thumbnail,
            youtube_id = excluded.youtube_id,
            audio_url = excluded.audio_url,
            audio_type = excluded.audio_type,
            dupe_key = excluded.dupe_key,
            fetched_at = excluded.fetched_at"
    );
    let mut stmt = tx.prepare(&sql).map_err(|err| err.to_string())?;
    let now = chrono::Utc::now().timestamp_millis();
    for article in articles {
        let owner = if article.feed_id.is_empty() {
            feed_id
        } else {
            article.feed_id.as_str()
        };
        let text = article
            .search_text
            .clone()
            .unwrap_or_else(|| plain_text(&article.content_html));
        stmt.execute(params![
            article.id,
            owner,
            article.title,
            article.link,
            article.summary,
            article.content_html,
            text,
            article.author,
            article.published_at,
            article.thumbnail,
            article.youtube_id,
            article.audio_url,
            article.audio_type,
            dupe_key(&article.title, article.link.as_deref()),
            now,
        ])
        .map_err(|err| err.to_string())?;
    }
    Ok(())
}

fn checked_limit(limit: Option<i64>) -> Result<i64, String> {
    match limit {
        None => Ok(DEFAULT_LIMIT),
        Some(value) if (1..=MAX_LIMIT).contains(&value) => Ok(value),
        Some(_) => Err(format!("limit must be between 1 and {MAX_LIMIT}")),
    }
}

fn checked_offset(offset: Option<i64>) -> Result<i64, String> {
    match offset {
        None => Ok(0),
        Some(value) if value >= 0 => Ok(value),
        Some(_) => Err("offset must be zero or greater".into()),
    }
}

fn order_by(sort: Option<&str>) -> &'static str {
    match sort {
        Some("date-asc") => "a.published_at ASC, a.id ASC",
        Some("feed") => "a.feed_id ASC, a.published_at DESC, a.id DESC",
        _ => "a.published_at DESC, a.id DESC",
    }
}

fn placeholders(count: usize) -> String {
    std::iter::repeat("?")
        .take(count)
        .collect::<Vec<_>>()
        .join(", ")
}

fn build_where(query: &ListQuery) -> Result<(String, Vec<Value>), String> {
    let mut clauses: Vec<String> = Vec::new();
    let mut params: Vec<Value> = Vec::new();

    if let Some(feed_ids) = &query.feed_ids {
        if feed_ids.is_empty() {
            clauses.push("0 = 1".into());
        } else {
            clauses.push(format!("a.feed_id IN ({})", placeholders(feed_ids.len())));
            params.extend(feed_ids.iter().cloned().map(Value::Text));
        }
    }

    match query.filter.as_deref() {
        Some("unread") => clauses.push("COALESCE(s.read, 0) = 0".into()),
        Some("starred") => clauses.push("COALESCE(s.starred, 0) = 1".into()),
        _ => {}
    }
    if query.unread.unwrap_or(false) {
        clauses.push("COALESCE(s.read, 0) = 0".into());
    }

    if let Some(before) = query.before {
        clauses.push("a.published_at < ?".into());
        params.push(Value::Integer(before));
    }

    let search = query.search.clone().unwrap_or_default();
    let needle = query.query.as_deref().unwrap_or("").trim();
    if !needle.is_empty() {
        if search.regex {
            return Err("regex queries are handled separately".into());
        }
        if search.case_sensitive || needle.chars().count() < 3 {
            let text = if search.full_text {
                "a.title || char(10) || a.summary || char(10) || a.text || char(10) || COALESCE(a.author, '')"
            } else {
                "a.title || char(10) || a.summary || char(10) || COALESCE(a.author, '')"
            };
            if search.case_sensitive {
                clauses.push(format!("instr(fold_accent({text}), ?) > 0"));
                params.push(Value::Text(db::fold_accent(needle)));
            } else {
                clauses.push(format!("instr(fold_lower({text}), ?) > 0"));
                params.push(Value::Text(db::fold_lower(needle)));
            }
        } else if search.full_text {
            clauses.push(
                "a.rowid IN (SELECT rowid FROM articles_fts WHERE articles_fts MATCH ?)".into(),
            );
            params.push(Value::Text(quote_fts(needle)));
        } else {
            clauses.push(
                "instr(fold_lower(a.title || char(10) || a.summary || char(10) || COALESCE(a.author, '')), ?) > 0"
                    .into(),
            );
            params.push(Value::Text(db::fold_lower(needle)));
        }
    }

    if query.hide_duplicates.unwrap_or(false) {
        clauses.push(
            "(a.dupe_key IS NULL OR NOT EXISTS (
                SELECT 1 FROM articles b
                 WHERE b.dupe_key = a.dupe_key
                   AND (b.published_at > a.published_at
                        OR (b.published_at = a.published_at AND b.id < a.id))))"
                .into(),
        );
    }

    if clauses.is_empty() {
        Ok(("1 = 1".into(), params))
    } else {
        Ok((clauses.join(" AND "), params))
    }
}

fn quote_fts(needle: &str) -> String {
    format!("\"{}\"", needle.replace('"', "\"\""))
}

fn row_to_article(row: &Row<'_>) -> rusqlite::Result<Article> {
    Ok(Article {
        id: row.get(0)?,
        feed_id: row.get(1)?,
        title: row.get(2)?,
        link: row.get(3)?,
        summary: row.get(4)?,
        content_html: row.get(5)?,
        search_text: None,
        author: row.get(6)?,
        published_at: row.get(7)?,
        thumbnail: row.get(8)?,
        youtube_id: row.get(9)?,
        audio_url: row.get(10)?,
        audio_type: row.get(11)?,
    })
}

fn row_to_article_full(row: &Row<'_>) -> rusqlite::Result<Article> {
    Ok(Article {
        id: row.get(0)?,
        feed_id: row.get(1)?,
        title: row.get(2)?,
        link: row.get(3)?,
        summary: row.get(4)?,
        content_html: row.get(5)?,
        search_text: row.get(6)?,
        author: row.get(7)?,
        published_at: row.get(8)?,
        thumbnail: row.get(9)?,
        youtube_id: row.get(10)?,
        audio_url: row.get(11)?,
        audio_type: row.get(12)?,
    })
}

fn state_upsert(
    conn: &Connection,
    ids: &[String],
    column: &str,
    value: bool,
) -> Result<(), String> {
    let sql = format!(
        "INSERT INTO article_state(id, feed_id, {column})
         VALUES(?1, ?2, ?3)
         ON CONFLICT(id) DO UPDATE SET {column} = excluded.{column}"
    );
    let mut stmt = conn.prepare(&sql).map_err(|err| err.to_string())?;
    for id in ids {
        let feed_id = feed_id_of(id).ok_or_else(|| format!("Invalid article id: {id}"))?;
        stmt.execute(params![id, feed_id, if value { 1 } else { 0 }])
            .map_err(|err| err.to_string())?;
    }
    Ok(())
}

fn feed_id_of(article_id: &str) -> Option<&str> {
    article_id
        .split_once('-')
        .map(|(feed_id, _)| feed_id)
        .filter(|feed_id| !feed_id.is_empty())
}

static TAG: OnceLock<regex::Regex> = OnceLock::new();
static WHITESPACE: OnceLock<regex::Regex> = OnceLock::new();

fn tag_regex() -> &'static regex::Regex {
    TAG.get_or_init(|| regex::Regex::new(r"(?s)<[^>]*>").expect("valid tag regex"))
}

fn whitespace_regex() -> &'static regex::Regex {
    WHITESPACE.get_or_init(|| regex::Regex::new(r"\s+").expect("valid whitespace regex"))
}

pub(crate) fn plain_text(html: &str) -> String {
    let without_tags = tag_regex().replace_all(html, " ");
    let decoded = without_tags
        .replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'");
    whitespace_regex()
        .replace_all(&decoded, " ")
        .trim()
        .to_string()
}

fn normalise_link(link: &str) -> String {
    link.split(['?', '#'])
        .next()
        .unwrap_or("")
        .trim_end_matches('/')
        .to_lowercase()
}

pub(crate) fn dupe_key(title: &str, link: Option<&str>) -> String {
    let mut hasher = Sha256::new();
    hasher.update(title.trim().to_lowercase().as_bytes());
    hasher.update(b"\n");
    if let Some(link) = link {
        hasher.update(normalise_link(link).as_bytes());
    }
    format!("{:x}", hasher.finalize())
}

/* ------------------------------- commands -------------------------------- */

#[tauri::command]
pub async fn store_init(db: State<'_, Db>) -> Result<(), String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let conn = db.lock()?;
        db::migrate(&conn)
    })
    .await
    .map_err(|err| err.to_string())?
}

#[tauri::command]
pub async fn store_list(db: State<'_, Db>, query: ListQuery) -> Result<ArticlePage, String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || db.list(query))
        .await
        .map_err(|err| err.to_string())?
}

#[tauri::command]
pub async fn store_ids(db: State<'_, Db>, query: ListQuery) -> Result<Vec<String>, String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || db.ids(query))
        .await
        .map_err(|err| err.to_string())?
}

#[tauri::command]
pub async fn store_get(db: State<'_, Db>, id: String) -> Result<Option<Article>, String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || db.get(id))
        .await
        .map_err(|err| err.to_string())?
}

#[tauri::command]
pub async fn store_existing_ids(
    db: State<'_, Db>,
    feed_id: String,
    ids: Vec<String>,
) -> Result<Vec<String>, String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || db.existing_ids(feed_id, ids))
        .await
        .map_err(|err| err.to_string())?
}

#[tauri::command]
pub async fn store_counts(db: State<'_, Db>) -> Result<HashMap<String, FeedCount>, String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || db.counts())
        .await
        .map_err(|err| err.to_string())?
}

#[tauri::command]
pub async fn store_upsert(
    db: State<'_, Db>,
    feed_id: String,
    articles: Vec<Article>,
    mode: String,
) -> Result<(), String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || db.upsert(feed_id, articles, mode))
        .await
        .map_err(|err| err.to_string())?
}

#[tauri::command]
pub async fn store_set_read(db: State<'_, Db>, ids: Vec<String>, read: bool) -> Result<(), String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || db.set_read(ids, read))
        .await
        .map_err(|err| err.to_string())?
}

#[tauri::command]
pub async fn store_set_starred(
    db: State<'_, Db>,
    ids: Vec<String>,
    starred: bool,
) -> Result<(), String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || db.set_starred(ids, starred))
        .await
        .map_err(|err| err.to_string())?
}

#[tauri::command]
pub async fn store_replace_read_ids(
    db: State<'_, Db>,
    ids: HashMap<String, bool>,
) -> Result<(), String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || db.replace_read_ids(ids))
        .await
        .map_err(|err| err.to_string())?
}

#[tauri::command]
pub async fn store_replace_starred_ids(
    db: State<'_, Db>,
    ids: HashMap<String, bool>,
) -> Result<(), String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || db.replace_starred_ids(ids))
        .await
        .map_err(|err| err.to_string())?
}

#[tauri::command]
pub async fn store_remove_feed(db: State<'_, Db>, feed_id: String) -> Result<(), String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || db.remove_feed(feed_id))
        .await
        .map_err(|err| err.to_string())?
}

#[tauri::command]
pub async fn store_prune(
    db: State<'_, Db>,
    feed_id: String,
    keep: i64,
) -> Result<PruneResult, String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || db.prune(feed_id, keep))
        .await
        .map_err(|err| err.to_string())?
}

#[tauri::command]
pub async fn store_export_all(db: State<'_, Db>) -> Result<HashMap<String, Vec<Article>>, String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || db.export_all())
        .await
        .map_err(|err| err.to_string())?
}

#[tauri::command]
pub async fn store_import_all(
    db: State<'_, Db>,
    data: HashMap<String, Vec<Article>>,
) -> Result<(), String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || db.import_all(data))
        .await
        .map_err(|err| err.to_string())?
}

/// Stream a full backup ZIP from SQLite to the file chosen by the user.
#[tauri::command]
pub async fn store_export_full_backup(
    db: State<'_, Db>,
    meta: crate::backups::BackupMeta,
) -> Result<bool, String> {
    let db = db.inner().clone();
    crate::backups::export_full_backup(db, meta).await
}

/// Create the automatic gzip snapshot without sending articles over IPC.
#[tauri::command]
pub async fn store_create_auto_backup(
    app: tauri::AppHandle,
    db: State<'_, Db>,
    meta: crate::backups::BackupMeta,
) -> Result<crate::backups::AutoBackupInfo, String> {
    let db = db.inner().clone();
    crate::backups::create_auto_backup_from_store(&app, db, meta).await
}

#[tauri::command]
pub async fn store_restore_begin(db: State<'_, Db>) -> Result<(), String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || db.restore_begin())
        .await
        .map_err(|err| err.to_string())?
}

#[tauri::command]
pub async fn store_restore_feed(
    db: State<'_, Db>,
    feed_id: String,
    articles: Vec<Article>,
) -> Result<(), String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || db.restore_feed(feed_id, articles))
        .await
        .map_err(|err| err.to_string())?
}

#[tauri::command]
pub async fn store_restore_commit(db: State<'_, Db>) -> Result<i64, String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || db.restore_commit())
        .await
        .map_err(|err| err.to_string())?
}

#[tauri::command]
pub async fn store_restore_abort(db: State<'_, Db>) -> Result<(), String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || db.restore_abort())
        .await
        .map_err(|err| err.to_string())?
}

/// Parse an automatic snapshot straight into staging and return only metadata.
#[tauri::command]
pub async fn store_restore_auto_backup(
    app: tauri::AppHandle,
    db: State<'_, Db>,
    name: String,
) -> Result<String, String> {
    let db = db.inner().clone();
    crate::backups::restore_auto_backup(&app, db, name).await
}

#[tauri::command]
pub async fn store_clear(db: State<'_, Db>, keep_state: bool) -> Result<(), String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || db.clear(keep_state))
        .await
        .map_err(|err| err.to_string())?
}

#[tauri::command]
pub async fn store_read_ids(db: State<'_, Db>) -> Result<Vec<String>, String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || db.read_ids())
        .await
        .map_err(|err| err.to_string())?
}

#[tauri::command]
pub async fn store_starred_ids(db: State<'_, Db>) -> Result<Vec<String>, String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || db.starred_ids())
        .await
        .map_err(|err| err.to_string())?
}

#[tauri::command]
pub async fn store_meta_get(db: State<'_, Db>, key: String) -> Result<Option<String>, String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || db.meta_get(key))
        .await
        .map_err(|err| err.to_string())?
}

#[tauri::command]
pub async fn store_meta_set(db: State<'_, Db>, key: String, value: String) -> Result<(), String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || db.meta_set(key, value))
        .await
        .map_err(|err| err.to_string())?
}

#[tauri::command]
pub async fn store_stats(db: State<'_, Db>) -> Result<StoreStats, String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || db.stats())
        .await
        .map_err(|err| err.to_string())?
}

#[tauri::command]
pub async fn store_compact(db: State<'_, Db>) -> Result<StoreStats, String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || db.compact())
        .await
        .map_err(|err| err.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn article(id: &str, feed_id: &str, published_at: i64, title: &str, body: &str) -> Article {
        Article {
            id: id.into(),
            feed_id: feed_id.into(),
            title: title.into(),
            summary: format!("{title} summary"),
            content_html: format!("<p>{body}</p>"),
            search_text: Some(body.into()),
            published_at,
            ..Default::default()
        }
    }

    fn mem_db() -> Db {
        Db::in_memory().unwrap()
    }

    fn list(db: &Db, query: ListQuery) -> ArticlePage {
        db.list(query).unwrap()
    }

    #[test]
    fn upsert_twice_keeps_one_row() {
        let db = mem_db();
        db.upsert(
            "f1".into(),
            vec![article("f1-a", "f1", 1, "Old", "body")],
            "replace".into(),
        )
        .unwrap();
        db.upsert(
            "f1".into(),
            vec![article("f1-a", "f1", 1, "New", "body")],
            "replace".into(),
        )
        .unwrap();

        let page = list(&db, ListQuery::default());
        assert_eq!(page.total, 1);
        assert_eq!(page.items[0].title, "New");
    }

    #[test]
    fn backup_json_streams_articles_and_state_from_one_snapshot() {
        let db = mem_db();
        db.upsert(
            "f1".into(),
            vec![
                article("f1-a", "f1", 2, "First", "body"),
                article("f1-b", "f1", 1, "Second", "body"),
            ],
            "replace".into(),
        )
        .unwrap();
        db.upsert(
            "f2".into(),
            vec![article("f2-a", "f2", 1, "Third", "body")],
            "replace".into(),
        )
        .unwrap();
        db.set_read(vec!["f1-a".into()], true).unwrap();
        db.set_starred(vec!["f2-a".into()], true).unwrap();

        let meta = crate::backups::BackupMeta {
            feeds: serde_json::json!([
                { "id": "f1", "url": "https://example.com/feed", "title": "One" }
            ]),
            folders: serde_json::json!(["News"]),
            rules: serde_json::json!([]),
            preferences: serde_json::json!({ "theme": "dark" }),
        };
        let mut out = Vec::new();
        db.write_backup_json(&meta, &mut out).unwrap();

        let json: serde_json::Value = serde_json::from_slice(&out).unwrap();
        assert_eq!(json["app"], "rss-reader");
        assert_eq!(json["version"], 2);
        assert_eq!(json["feeds"][0]["id"], "f1");
        assert_eq!(json["folders"][0], "News");
        assert_eq!(json["rules"], serde_json::json!([]));
        assert_eq!(json["preferences"]["theme"], "dark");
        assert_eq!(json["readIds"], serde_json::json!(["f1-a"]));
        assert_eq!(json["starredIds"], serde_json::json!(["f2-a"]));
        assert_eq!(json["articles"]["f1"].as_array().unwrap().len(), 2);
        assert_eq!(json["articles"]["f2"][0]["title"], "Third");
        assert!(json["exportedAt"].as_str().unwrap().contains('T'));
    }

    #[test]
    fn staged_restore_replaces_only_on_commit() {
        let db = mem_db();
        db.upsert(
            "f1".into(),
            vec![article("f1-a", "f1", 1, "Old", "body")],
            "replace".into(),
        )
        .unwrap();

        db.restore_begin().unwrap();
        db.restore_feed("f2".into(), vec![article("f2-a", "f2", 2, "New", "body")])
            .unwrap();

        // Nothing changed in the live cache yet.
        let before = list(&db, ListQuery::default());
        assert_eq!(before.total, 1);
        assert_eq!(before.items[0].id, "f1-a");

        db.restore_commit().unwrap();
        let after = list(&db, ListQuery::default());
        assert_eq!(after.total, 1);
        assert_eq!(after.items[0].id, "f2-a");

        // A second restore starts clean.
        db.restore_begin().unwrap();
        db.restore_feed("f1".into(), vec![article("f1-b", "f1", 3, "Back", "body")])
            .unwrap();
        db.restore_commit().unwrap();
        let ids = db.ids(ListQuery::default()).unwrap();
        assert_eq!(ids, vec!["f1-b".to_string()]);
    }

    #[test]
    fn staged_restore_abort_keeps_the_old_cache() {
        let db = mem_db();
        db.upsert(
            "f1".into(),
            vec![article("f1-a", "f1", 1, "Old", "body")],
            "replace".into(),
        )
        .unwrap();

        db.restore_begin().unwrap();
        db.restore_feed("f2".into(), vec![article("f2-a", "f2", 2, "New", "body")])
            .unwrap();
        db.restore_abort().unwrap();

        let page = list(&db, ListQuery::default());
        assert_eq!(page.total, 1);
        assert_eq!(page.items[0].id, "f1-a");
    }

    #[test]
    fn compact_keeps_rows_and_does_not_grow_the_file() {
        let dir = std::env::temp_dir().join(format!(
            "rss-reader-compact-test-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_millis()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let db = Db::open(&dir.join("store.sqlite3")).unwrap();

        let big = "x".repeat(4096);
        let articles: Vec<Article> = (0..200)
            .map(|index| {
                article(
                    &format!("f1-{index}"),
                    "f1",
                    index,
                    &format!("Title {index}"),
                    &big,
                )
            })
            .collect();
        db.upsert("f1".into(), articles, "replace".into()).unwrap();
        let before = db.stats().unwrap();
        db.upsert(
            "f1".into(),
            vec![article("f1-199", "f1", 199, "Kept", &big)],
            "replace".into(),
        )
        .unwrap();

        let after = db.compact().unwrap();
        assert_eq!(after.article_count, 1);
        assert!(after.bytes <= before.bytes);
        assert_eq!(list(&db, ListQuery::default()).total, 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn existing_ids_checks_only_the_candidates() {
        let db = mem_db();
        db.upsert(
            "f1".into(),
            vec![
                article("f1-a", "f1", 2, "A", "body"),
                article("f1-b", "f1", 1, "B", "body"),
            ],
            "replace".into(),
        )
        .unwrap();
        db.upsert(
            "f2".into(),
            vec![article("f2-a", "f2", 1, "C", "body")],
            "replace".into(),
        )
        .unwrap();

        let found = db
            .existing_ids(
                "f1".into(),
                vec!["f1-a".into(), "f1-missing".into(), "f2-a".into()],
            )
            .unwrap();
        assert_eq!(found, vec!["f1-a".to_string()]);
        assert!(db.existing_ids("f1".into(), Vec::new()).unwrap().is_empty());
    }

    #[test]
    fn search_folds_accents_like_fts() {
        let db = mem_db();
        db.upsert(
            "f1".into(),
            vec![article("f1-a", "f1", 1, "Café naïve Αθήνα", "body")],
            "replace".into(),
        )
        .unwrap();

        let query = |text: &str, case_sensitive: bool, regex: bool| ListQuery {
            query: Some(text.into()),
            search: Some(SearchOptions {
                full_text: false,
                case_sensitive,
                regex,
            }),
            limit: Some(10),
            ..Default::default()
        };

        assert_eq!(list(&db, query("cafe", false, false)).total, 1);
        assert_eq!(list(&db, query("ΑΘΗΝΑ", false, false)).total, 1);
        assert_eq!(list(&db, query("naive", false, false)).total, 1);
        assert_eq!(list(&db, query("naïve", true, false)).total, 1);
        assert_eq!(list(&db, query("NAÏVE", true, false)).total, 0);
        assert_eq!(list(&db, query("cafe", false, true)).total, 1);
    }

    #[test]
    fn fts_finds_substrings_and_phrases() {
        let db = mem_db();
        db.upsert(
            "f1".into(),
            vec![
                article("f1-a", "f1", 2, "Trust in Rust", "sqlite wal"),
                article("f1-b", "f1", 1, "Unrelated", "nothing here"),
            ],
            "replace".into(),
        )
        .unwrap();

        let query = |text: &str| ListQuery {
            query: Some(text.into()),
            limit: Some(10),
            ..Default::default()
        };
        assert_eq!(list(&db, query("rust")).total, 1, "substring inside Trust");
        assert_eq!(list(&db, query("wal")).total, 1);
        assert_eq!(
            list(&db, query("wa")).total,
            1,
            "2 chars fall back to instr"
        );
        assert_eq!(list(&db, query("sqlite wal")).total, 1, "phrase match");
    }

    #[test]
    fn case_sensitive_and_regex_filters() {
        let db = mem_db();
        db.upsert(
            "f1".into(),
            vec![
                article("f1-a", "f1", 2, "Rust notes", "body"),
                article("f1-b", "f1", 1, "Lowercase", "rust in the body"),
            ],
            "replace".into(),
        )
        .unwrap();

        let query = |text: &str, case_sensitive: bool, regex: bool| ListQuery {
            query: Some(text.into()),
            search: Some(SearchOptions {
                case_sensitive,
                full_text: true,
                regex,
            }),
            limit: Some(10),
            ..Default::default()
        };

        assert_eq!(list(&db, query("Rust", true, false)).total, 1);
        assert_eq!(
            list(&db, query("rust", true, false)).total,
            1,
            "body has lowercase rust"
        );
        assert_eq!(list(&db, query("^Rust", true, true)).total, 1);
        assert_eq!(list(&db, query("[", false, true)).total, 0);
    }

    #[test]
    fn filters_read_and_starred_and_counts_them() {
        let db = mem_db();
        db.upsert(
            "f1".into(),
            vec![
                article("f1-a", "f1", 2, "One", "body"),
                article("f1-b", "f1", 1, "Two", "body"),
            ],
            "replace".into(),
        )
        .unwrap();
        db.upsert(
            "f2".into(),
            vec![article("f2-a", "f2", 3, "Three", "body")],
            "replace".into(),
        )
        .unwrap();

        db.set_read(vec!["f1-a".into()], true).unwrap();
        db.set_starred(vec!["f1-b".into()], true).unwrap();

        let unread = list(
            &db,
            ListQuery {
                feed_ids: Some(vec!["f1".into()]),
                filter: Some("unread".into()),
                ..Default::default()
            },
        );
        assert_eq!(unread.items.len(), 1);
        assert_eq!(unread.items[0].id, "f1-b");

        let unread_only = list(
            &db,
            ListQuery {
                unread: Some(true),
                limit: Some(10),
                ..Default::default()
            },
        );
        assert_eq!(unread_only.total, 2);

        let unread_starred = list(
            &db,
            ListQuery {
                feed_ids: Some(vec!["f1".into()]),
                filter: Some("starred".into()),
                unread: Some(true),
                limit: Some(1),
                ..Default::default()
            },
        );
        assert_eq!(unread_starred.total, 1);

        let starred = list(
            &db,
            ListQuery {
                feed_ids: Some(vec!["f1".into()]),
                filter: Some("starred".into()),
                ..Default::default()
            },
        );
        assert_eq!(starred.items[0].id, "f1-b");

        let counts = db.counts().unwrap();
        assert_eq!(
            counts["f1"],
            FeedCount {
                total: 2,
                unread: 1
            }
        );
        assert_eq!(
            counts["f2"],
            FeedCount {
                total: 1,
                unread: 1
            }
        );
    }

    #[test]
    fn prune_keeps_starred_and_newest() {
        let db = mem_db();
        db.upsert(
            "f1".into(),
            vec![
                article("f1-old", "f1", 1, "Old", "body"),
                article("f1-mid", "f1", 2, "Mid", "body"),
                article("f1-new", "f1", 3, "New", "body"),
            ],
            "replace".into(),
        )
        .unwrap();
        db.set_starred(vec!["f1-old".into()], true).unwrap();

        let result = db.prune("f1".into(), 1).unwrap();
        assert_eq!(result.removed, 1);
        assert_eq!(result.pruned_before, 2);
        let ids: Vec<String> = db.ids(ListQuery::default()).unwrap().into_iter().collect();
        assert_eq!(ids, vec!["f1-new".to_string(), "f1-old".to_string()]);

        let again = db.prune("f1".into(), 1).unwrap();
        assert_eq!(again.removed, 0);
        assert_eq!(again.pruned_before, 0);
    }

    #[test]
    fn clear_keeps_state_and_remove_feed_drops_it() {
        let db = mem_db();
        db.upsert(
            "f1".into(),
            vec![article("f1-a", "f1", 1, "One", "body")],
            "replace".into(),
        )
        .unwrap();
        db.upsert(
            "f2".into(),
            vec![article("f2-a", "f2", 2, "Two", "body")],
            "replace".into(),
        )
        .unwrap();
        db.set_read(vec!["f1-a".into(), "f2-a".into()], true)
            .unwrap();
        db.set_starred(vec!["f1-a".into()], true).unwrap();

        db.clear(true).unwrap();
        assert!(db.export_all().unwrap().is_empty());
        assert_eq!(db.read_ids().unwrap().len(), 2);

        db.remove_feed("f1".into()).unwrap();
        assert_eq!(db.read_ids().unwrap(), vec!["f2-a".to_string()]);
        assert!(db.starred_ids().unwrap().is_empty());
    }

    #[test]
    fn set_read_derives_feed_id() {
        let db = mem_db();
        db.set_read(vec!["f00000001-aaaaaaaa".into()], true)
            .unwrap();
        let feed: String = db
            .lock()
            .unwrap()
            .query_row(
                "SELECT feed_id FROM article_state WHERE id = 'f00000001-aaaaaaaa'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(feed, "f00000001");
    }

    #[test]
    fn replace_state_maps_resets_unknown_ids() {
        let db = mem_db();
        db.set_read(vec!["f1-a".into()], true).unwrap();
        db.set_starred(vec!["f1-a".into()], true).unwrap();

        let mut next = HashMap::new();
        next.insert("f1-b".to_string(), true);
        db.replace_read_ids(next).unwrap();

        assert_eq!(db.read_ids().unwrap(), vec!["f1-b".to_string()]);
        assert_eq!(db.starred_ids().unwrap(), vec!["f1-a".to_string()]);
    }

    #[test]
    fn hides_duplicate_links_but_keeps_the_starred_copy() {
        let db = mem_db();
        let mut older = article("f1-old", "f1", 1, "Story", "body");
        older.link = Some("https://example.com/story?utm_source=a".into());
        let mut newer = article("f2-new", "f2", 2, "Story", "body");
        newer.link = Some("https://example.com/story/".into());
        db.upsert("f1".into(), vec![older], "replace".into())
            .unwrap();
        db.upsert("f2".into(), vec![newer], "replace".into())
            .unwrap();

        let page = list(
            &db,
            ListQuery {
                hide_duplicates: Some(true),
                ..Default::default()
            },
        );
        assert_eq!(page.total, 1);
        assert_eq!(page.items[0].id, "f2-new");
    }

    #[test]
    fn ids_match_the_same_scope_as_list() {
        let db = mem_db();
        db.upsert(
            "f1".into(),
            vec![
                article("f1-a", "f1", 2, "One", "body"),
                article("f1-b", "f1", 1, "Two", "body"),
            ],
            "replace".into(),
        )
        .unwrap();
        db.upsert(
            "f2".into(),
            vec![article("f2-a", "f2", 3, "Three", "body")],
            "replace".into(),
        )
        .unwrap();

        let query = ListQuery {
            feed_ids: Some(vec!["f1".into()]),
            limit: Some(1),
            ..Default::default()
        };
        let paged = list(&db, query.clone());
        let ids = db.ids(query).unwrap();
        assert_eq!(paged.items[0].id, ids[0]);
        assert_eq!(ids.len(), 2);
    }

    #[test]
    fn rejects_out_of_range_limits() {
        let db = mem_db();
        assert!(db
            .list(ListQuery {
                limit: Some(0),
                ..Default::default()
            })
            .is_err());
        assert!(db
            .list(ListQuery {
                limit: Some(10_000),
                ..Default::default()
            })
            .is_err());
        assert!(db
            .list(ListQuery {
                offset: Some(-1),
                ..Default::default()
            })
            .is_err());
    }

    #[test]
    fn export_and_import_round_trip() {
        let db = mem_db();
        db.upsert(
            "f1".into(),
            vec![article("f1-a", "f1", 1, "One", "body")],
            "replace".into(),
        )
        .unwrap();
        let exported = db.export_all().unwrap();
        assert_eq!(exported["f1"][0].search_text.as_deref(), Some("body"));

        let other = mem_db();
        other.import_all(exported).unwrap();
        assert_eq!(list(&other, ListQuery::default()).total, 1);
    }

    #[test]
    fn get_returns_a_full_article_and_before_filters() {
        let db = mem_db();
        db.upsert(
            "f1".into(),
            vec![
                article("f1-new", "f1", 10, "New", "new body"),
                article("f1-old", "f1", 1, "Old", "old body"),
            ],
            "replace".into(),
        )
        .unwrap();

        let full = db.get("f1-old".into()).unwrap().unwrap();
        assert_eq!(full.search_text.as_deref(), Some("old body"));
        assert!(db.get("missing".into()).unwrap().is_none());

        let ids = db
            .ids(ListQuery {
                before: Some(5),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(ids, vec!["f1-old".to_string()]);
    }

    #[test]
    fn ids_with_regex_and_no_query_are_not_capped() {
        let db = mem_db();
        let items = (0..150)
            .map(|index| {
                article(
                    &format!("f1-{index:03}"),
                    "f1",
                    index as i64,
                    "Title",
                    "body",
                )
            })
            .collect();
        db.upsert("f1".into(), items, "replace".into()).unwrap();

        let ids = db
            .ids(ListQuery {
                search: Some(SearchOptions {
                    regex: true,
                    ..Default::default()
                }),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(ids.len(), 150);
    }

    #[test]
    fn meta_round_trips() {
        let db = mem_db();
        assert_eq!(db.meta_get("m".into()).unwrap(), None);
        db.meta_set("m".into(), "1".into()).unwrap();
        assert_eq!(db.meta_get("m".into()).unwrap(), Some("1".to_string()));
    }

    #[test]
    fn reopen_after_a_write() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!("rss-reader-store-{nanos}.sqlite3"));
        {
            let db = Db::open(&path).unwrap();
            db.upsert(
                "f1".into(),
                vec![article("f1-a", "f1", 1, "One", "body")],
                "replace".into(),
            )
            .unwrap();
        }
        {
            let db = Db::open(&path).unwrap();
            assert_eq!(list(&db, ListQuery::default()).total, 1);
        }
        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_file(path.with_extension("sqlite3-wal"));
        let _ = std::fs::remove_file(path.with_extension("sqlite3-shm"));
    }
}
