//! SQLite storage for the desktop article cache.
//!
//! Articles, the full-text index and read/starred state live here; feed
//! metadata and preferences stay in `localStorage` for now (they are small and
//! keeping them in one place avoids two sources of truth during the migration).
//!
//! Read/starred state is a separate table on purpose: clearing the article
//! cache must not lose what you have already read, and an id can be marked
//! before its article is cached again.

use rusqlite::functions::FunctionFlags;
use rusqlite::Connection;
use std::path::Path;
use unicode_normalization::char::is_combining_mark;
use unicode_normalization::UnicodeNormalization;

/// Bump when `SCHEMA` changes. Migrations run once per database.
pub const SCHEMA_VERSION: i32 = 1;

const PRAGMAS: &str = r#"
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
PRAGMA journal_size_limit = 8388608;
"#;

const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS articles (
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

CREATE TABLE IF NOT EXISTS article_state (
    id      TEXT    PRIMARY KEY,
    feed_id TEXT    NOT NULL,
    read    INTEGER NOT NULL DEFAULT 0,
    starred INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_articles_feed_date ON articles(feed_id, published_at DESC);
CREATE INDEX IF NOT EXISTS idx_articles_date      ON articles(published_at DESC);
CREATE INDEX IF NOT EXISTS idx_articles_dupe      ON articles(dupe_key);
CREATE INDEX IF NOT EXISTS idx_state_feed         ON article_state(feed_id, read);
CREATE INDEX IF NOT EXISTS idx_state_read         ON article_state(read);
CREATE INDEX IF NOT EXISTS idx_state_starred      ON article_state(starred);

CREATE VIRTUAL TABLE IF NOT EXISTS articles_fts USING fts5(
    title, summary, text, author,
    content='articles', content_rowid='rowid',
    tokenize='trigram case_sensitive 0 remove_diacritics 1'
);

CREATE TRIGGER IF NOT EXISTS articles_ai AFTER INSERT ON articles BEGIN
    INSERT INTO articles_fts(rowid, title, summary, text, author)
    VALUES (new.rowid, new.title, new.summary, new.text, new.author);
END;

CREATE TRIGGER IF NOT EXISTS articles_ad AFTER DELETE ON articles BEGIN
    INSERT INTO articles_fts(articles_fts, rowid, title, summary, text, author)
    VALUES ('delete', old.rowid, old.title, old.summary, old.text, old.author);
END;

CREATE TRIGGER IF NOT EXISTS articles_au AFTER UPDATE ON articles BEGIN
    INSERT INTO articles_fts(articles_fts, rowid, title, summary, text, author)
    VALUES ('delete', old.rowid, old.title, old.summary, old.text, old.author);
    INSERT INTO articles_fts(rowid, title, summary, text, author)
    VALUES (new.rowid, new.title, new.summary, new.text, new.author);
END;

CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
"#;

pub fn open(path: &Path) -> Result<Connection, String> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|err| err.to_string())?;
    }
    let conn = Connection::open(path).map_err(|err| err.to_string())?;
    configure(&conn)?;
    migrate(&conn)?;
    Ok(conn)
}

#[cfg(test)]
pub fn open_in_memory() -> Result<Connection, String> {
    let conn = Connection::open_in_memory().map_err(|err| err.to_string())?;
    configure(&conn)?;
    migrate(&conn)?;
    Ok(conn)
}

fn configure(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(PRAGMAS).map_err(|err| err.to_string())?;
    register_fold(conn, "fold_lower", true)?;
    register_fold(conn, "fold_accent", false)?;
    Ok(())
}

/// Diacritic-insensitive text, optionally lower-cased. Used by the SQL search
/// path so short queries behave like the trigram FTS index, which ignores
/// accents and case.
#[allow(dead_code)] // Called from SQL (`fold_lower(...)`), not from Rust.
pub fn fold_lower(value: &str) -> String {
    fold(value, true)
}

pub fn fold_accent(value: &str) -> String {
    fold(value, false)
}

fn fold(value: &str, lower: bool) -> String {
    // Most titles and summaries are ASCII; skip the normalisation pass there.
    if value.is_ascii() {
        return if lower {
            value.to_ascii_lowercase()
        } else {
            value.to_string()
        };
    }
    let stripped: String = value
        .nfd()
        .filter(|character| !is_combining_mark(*character))
        .collect();
    if lower {
        stripped.to_lowercase()
    } else {
        stripped
    }
}

fn register_fold(conn: &Connection, name: &str, lower: bool) -> Result<(), String> {
    conn.create_scalar_function(
        name,
        1,
        FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC,
        move |ctx| {
            let value: String = ctx.get(0)?;
            Ok(fold(&value, lower))
        },
    )
    .map_err(|err| err.to_string())
}

/// Idempotent: every object is `IF NOT EXISTS`, so a crash halfway through is
/// repaired by the next launch rather than blocking it.
pub fn migrate(conn: &Connection) -> Result<(), String> {
    let current: i32 = conn
        .pragma_query_value(None, "user_version", |row| row.get(0))
        .map_err(|err| err.to_string())?;
    if current >= SCHEMA_VERSION {
        return Ok(());
    }

    conn.execute_batch(SCHEMA).map_err(|err| err.to_string())?;
    conn.pragma_update(None, "user_version", SCHEMA_VERSION)
        .map_err(|err| err.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn folds_accents_case_and_greek_marks() {
        assert_eq!(fold_lower("Café"), "cafe");
        assert_eq!(fold_accent("Café"), "Cafe");
        assert_eq!(fold_lower("Αθήνα"), "αθηνα");
        assert_eq!(fold_accent("Αθήνα"), "Αθηνα");
        assert_eq!(fold_lower("emoji 🚀 stays"), "emoji 🚀 stays");
    }

    #[test]
    fn creates_the_schema_and_is_idempotent() {
        let conn = open_in_memory().unwrap();
        let version: i32 = conn
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .unwrap();
        assert_eq!(version, SCHEMA_VERSION);

        migrate(&conn).unwrap();

        let articles: i64 = conn
            .query_row("SELECT COUNT(*) FROM articles", [], |row| row.get(0))
            .unwrap();
        let state: i64 = conn
            .query_row("SELECT COUNT(*) FROM article_state", [], |row| row.get(0))
            .unwrap();
        assert_eq!(articles, 0);
        assert_eq!(state, 0);
    }

    #[test]
    fn fts_uses_substring_matching() {
        let conn = open_in_memory().unwrap();
        conn.execute(
            "INSERT INTO articles
                (id, feed_id, title, summary, content_html, text, author, published_at, fetched_at)
             VALUES
                ('f00000001-aaaaaaaa', 'f00000001', 'Trust in Rust', 'Summary', '<p>body</p>', 'sqlite wal', 'Author', 1, 1),
                ('f00000001-bbbbbbbb', 'f00000001', 'Unrelated', 'Summary', '<p>body</p>', 'nothing here', 'Author', 2, 2)",
            [],
        )
        .unwrap();

        let hits: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM articles_fts WHERE articles_fts MATCH '\"rust\"'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(hits, 1, "trigram must match rust inside Trust");

        let hits: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM articles_fts WHERE articles_fts MATCH '\"wal\"'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(hits, 1);
    }

    #[test]
    fn updating_an_article_keeps_one_fts_row() {
        let conn = open_in_memory().unwrap();
        conn.execute(
            "INSERT INTO articles
                (id, feed_id, title, summary, content_html, text, author, published_at, fetched_at)
             VALUES ('f00000001-aaaaaaaa', 'f00000001', 'Old title', 'S', '<p>b</p>', 'old body', 'A', 1, 1)",
            [],
        )
        .unwrap();
        conn.execute(
            "UPDATE articles SET title = 'New title', text = 'new body' WHERE id = 'f00000001-aaaaaaaa'",
            [],
        )
        .unwrap();

        let old: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM articles_fts WHERE articles_fts MATCH '\"old\"'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let new: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM articles_fts WHERE articles_fts MATCH '\"new\"'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(old, 0);
        assert_eq!(new, 1);
    }
}
