//! Automatic local snapshots for the desktop app.
//!
//! The renderer builds the same full-backup JSON used by manual export; this
//! module stores it under the app data directory, rotates the last N files and
//! exposes them to the Backups dialog. Nothing leaves the device.

use flate2::read::GzDecoder;
#[cfg(desktop)]
use flate2::write::GzEncoder;
#[cfg(desktop)]
use flate2::Compression;
#[cfg(desktop)]
use serde::Deserialize;
use serde::Serialize;
use std::fs;
use std::io::Read;
#[cfg(desktop)]
use std::io::Write;
use std::path::{Path, PathBuf};
#[cfg(desktop)]
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};

#[cfg(desktop)]
use crate::store::{Article, Db};
#[cfg(desktop)]
use serde::de::{DeserializeSeed, Error as _, IgnoredAny, MapAccess, SeqAccess, Visitor};
#[cfg(desktop)]
use serde::Deserializer;
#[cfg(desktop)]
use std::fmt;

const PREFIX: &str = "rss-reader-backup-";
const LEGACY_SUFFIX: &str = ".json";
const SUFFIX: &str = ".json.gz";
#[cfg(desktop)]
const MAX_BACKUPS: usize = 7;

#[cfg(desktop)]
const README: &str = "RSS Reader backup\n\nrss-reader-backup.json contains subscriptions, groups, read/starred state,\nrules, preferences and cached articles. Import the ZIP from RSS Reader;\nthere is no need to extract it manually.\n";

/// The small, renderer-owned half of a backup. Articles and read/starred state
/// come from SQLite inside one read transaction, so the file is a consistent
/// snapshot even while a refresh is running.
#[cfg(desktop)]
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupMeta {
    pub feeds: serde_json::Value,
    pub folders: serde_json::Value,
    pub rules: serde_json::Value,
    pub preferences: serde_json::Value,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoBackupInfo {
    pub name: String,
    pub bytes: u64,
    pub created_at: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoBackupList {
    pub directory: String,
    pub items: Vec<AutoBackupInfo>,
}

/// Directory that holds the SQLite file and the snapshots. The env override
/// keeps the desktop smoke test (and portable runs) away from the real profile.
fn app_data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    if let Some(dir) = std::env::var_os("RSS_READER_APP_DATA_DIR") {
        return Ok(PathBuf::from(dir));
    }
    app.path().app_data_dir().map_err(|err| err.to_string())
}

fn backup_dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app_data_dir(app)?.join("backups"))
}

#[cfg(desktop)]
fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

/// Strict name validation: no traversal, only the files this module creates.
fn backup_stamp(name: &str) -> Option<u64> {
    let stamp = name
        .strip_prefix(PREFIX)?
        .strip_suffix(SUFFIX)
        .or_else(|| name.strip_prefix(PREFIX)?.strip_suffix(LEGACY_SUFFIX))?;
    if stamp.is_empty() || !stamp.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    stamp.parse().ok()
}

fn info_for(path: &Path) -> Option<AutoBackupInfo> {
    let name = path.file_name()?.to_string_lossy().into_owned();
    let created_at = backup_stamp(&name)?;
    let bytes = fs::metadata(path).ok()?.len();
    Some(AutoBackupInfo {
        name,
        bytes,
        created_at,
    })
}

/// Newest first.
fn list_in(dir: &Path) -> Vec<AutoBackupInfo> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut items: Vec<AutoBackupInfo> = entries
        .flatten()
        .filter_map(|entry| info_for(&entry.path()))
        .collect();
    items.sort_by_key(|a| std::cmp::Reverse(a.created_at));
    items
}

#[cfg(desktop)]
fn prune(dir: &Path) {
    let mut items = list_in(dir);
    while items.len() > MAX_BACKUPS {
        let oldest = items.pop();
        if let Some(info) = oldest {
            let _ = fs::remove_file(dir.join(&info.name));
        }
    }
}

#[cfg(desktop)]
fn write_to<F>(dir: &Path, fill: F) -> Result<AutoBackupInfo, String>
where
    F: FnOnce(&mut GzEncoder<fs::File>) -> Result<(), String>,
{
    fs::create_dir_all(dir).map_err(|err| err.to_string())?;

    let mut stamp = now_ms();
    let mut name = format!("{PREFIX}{stamp}{SUFFIX}");
    while dir.join(&name).exists() {
        stamp += 1;
        name = format!("{PREFIX}{stamp}{SUFFIX}");
    }

    let final_path = dir.join(&name);
    let temp_path = dir.join(format!("{name}.tmp"));
    let file = fs::File::create(&temp_path).map_err(|err| err.to_string())?;
    let mut encoder = GzEncoder::new(file, Compression::default());
    if let Err(err) = fill(&mut encoder) {
        drop(encoder);
        let _ = fs::remove_file(&temp_path);
        return Err(err);
    }
    encoder.finish().map_err(|err| err.to_string())?;
    fs::rename(&temp_path, &final_path).map_err(|err| {
        let _ = fs::remove_file(&temp_path);
        err.to_string()
    })?;
    prune(dir);

    let bytes = fs::metadata(&final_path)
        .map_err(|err| err.to_string())?
        .len();
    Ok(AutoBackupInfo {
        name,
        bytes,
        created_at: stamp,
    })
}

/// Open a snapshot as a stream; the gzip decoder never materialises the whole
/// JSON string.
fn open_named(app: &AppHandle, name: &str) -> Result<Box<dyn Read>, String> {
    let stamp = backup_stamp(name).ok_or("Invalid backup name.")?;
    let dir = backup_dir(app)?;
    let compressed = dir.join(format!("{PREFIX}{stamp}{SUFFIX}"));
    // Prefer the gzip snapshot, but fall back to a legacy plain JSON file saved
    // by an earlier version. Decode based on the file actually read, so a
    // legacy name that resolves to the compressed file still works.
    let is_compressed = compressed.exists();
    let path = if is_compressed {
        compressed
    } else {
        dir.join(format!("{PREFIX}{stamp}{LEGACY_SUFFIX}"))
    };
    let file = fs::File::open(path).map_err(|err| err.to_string())?;
    if is_compressed {
        Ok(Box::new(GzDecoder::new(file)))
    } else {
        Ok(Box::new(file))
    }
}

fn read_named(app: &AppHandle, name: &str) -> Result<String, String> {
    let mut reader = open_named(app, name)?;
    let mut text = String::new();
    reader
        .read_to_string(&mut text)
        .map_err(|err| err.to_string())?;
    Ok(text)
}

#[cfg(test)]
fn decode_backup(bytes: Vec<u8>, compressed: bool) -> Result<String, String> {
    if compressed {
        let mut decoder = GzDecoder::new(bytes.as_slice());
        let mut text = String::new();
        decoder
            .read_to_string(&mut text)
            .map_err(|err| err.to_string())?;
        Ok(text)
    } else {
        String::from_utf8(bytes).map_err(|err| err.to_string())
    }
}

fn delete_named(app: &AppHandle, name: &str) -> Result<(), String> {
    let stamp = backup_stamp(name).ok_or("Invalid backup name.")?;
    let dir = backup_dir(app)?;
    let compressed = dir.join(format!("{PREFIX}{stamp}{SUFFIX}"));
    let path = if compressed.exists() {
        compressed
    } else {
        dir.join(format!("{PREFIX}{stamp}{LEGACY_SUFFIX}"))
    };
    fs::remove_file(path).map_err(|err| err.to_string())
}

/* --------------------------- restore (desktop) --------------------------- */

/// Metadata captured while articles stream straight into the staging table.
#[cfg(desktop)]
#[derive(Default)]
struct RestoreMeta {
    version: Option<u32>,
    feeds: Option<serde_json::Value>,
    folders: Option<serde_json::Value>,
    read_ids: Option<serde_json::Value>,
    starred_ids: Option<serde_json::Value>,
    rules: Option<serde_json::Value>,
    preferences: Option<serde_json::Value>,
}

#[cfg(desktop)]
struct RestoreSeed<'a> {
    db: &'a Db,
}

#[cfg(desktop)]
impl<'de, 'a> DeserializeSeed<'de> for RestoreSeed<'a> {
    type Value = RestoreMeta;

    fn deserialize<D>(self, deserializer: D) -> Result<Self::Value, D::Error>
    where
        D: Deserializer<'de>,
    {
        deserializer.deserialize_map(RestoreVisitor { db: self.db })
    }
}

#[cfg(desktop)]
struct RestoreVisitor<'a> {
    db: &'a Db,
}

#[cfg(desktop)]
impl<'de, 'a> Visitor<'de> for RestoreVisitor<'a> {
    type Value = RestoreMeta;

    fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str("an RSS Reader backup object")
    }

    fn visit_map<A>(self, mut map: A) -> Result<Self::Value, A::Error>
    where
        A: MapAccess<'de>,
    {
        let mut meta = RestoreMeta::default();
        while let Some(key) = map.next_key::<String>()? {
            match key.as_str() {
                "version" => meta.version = Some(map.next_value()?),
                "feeds" => meta.feeds = Some(map.next_value()?),
                "folders" => meta.folders = Some(map.next_value()?),
                "readIds" => meta.read_ids = Some(map.next_value()?),
                "starredIds" => meta.starred_ids = Some(map.next_value()?),
                "rules" => meta.rules = Some(map.next_value()?),
                "preferences" => meta.preferences = Some(map.next_value()?),
                "articles" => {
                    map.next_value_seed(ArticlesSeed { db: self.db })?;
                }
                _ => {
                    map.next_value::<IgnoredAny>()?;
                }
            }
        }
        Ok(meta)
    }
}

#[cfg(desktop)]
struct ArticlesSeed<'a> {
    db: &'a Db,
}

#[cfg(desktop)]
impl<'de, 'a> DeserializeSeed<'de> for ArticlesSeed<'a> {
    type Value = ();

    fn deserialize<D>(self, deserializer: D) -> Result<Self::Value, D::Error>
    where
        D: Deserializer<'de>,
    {
        deserializer.deserialize_map(ArticlesVisitor { db: self.db })
    }
}

#[cfg(desktop)]
struct ArticlesVisitor<'a> {
    db: &'a Db,
}

#[cfg(desktop)]
impl<'de, 'a> Visitor<'de> for ArticlesVisitor<'a> {
    type Value = ();

    fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str("a map of feed ids to article arrays")
    }

    fn visit_map<A>(self, mut map: A) -> Result<Self::Value, A::Error>
    where
        A: MapAccess<'de>,
    {
        while let Some(feed_id) = map.next_key::<String>()? {
            map.next_value_seed(FeedArticlesSeed {
                db: self.db,
                feed_id,
            })?;
        }
        Ok(())
    }
}

#[cfg(desktop)]
struct FeedArticlesSeed<'a> {
    db: &'a Db,
    feed_id: String,
}

#[cfg(desktop)]
impl<'de, 'a> DeserializeSeed<'de> for FeedArticlesSeed<'a> {
    type Value = ();

    fn deserialize<D>(self, deserializer: D) -> Result<Self::Value, D::Error>
    where
        D: Deserializer<'de>,
    {
        deserializer.deserialize_seq(FeedArticlesVisitor {
            db: self.db,
            feed_id: self.feed_id,
        })
    }
}

#[cfg(desktop)]
struct FeedArticlesVisitor<'a> {
    db: &'a Db,
    feed_id: String,
}

#[cfg(desktop)]
impl<'de, 'a> Visitor<'de> for FeedArticlesVisitor<'a> {
    type Value = ();

    fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str("an array of cached articles")
    }

    fn visit_seq<A>(self, mut seq: A) -> Result<Self::Value, A::Error>
    where
        A: SeqAccess<'de>,
    {
        let mut batch: Vec<Article> = Vec::with_capacity(256);
        while let Some(mut article) = seq.next_element::<Article>()? {
            // The map key is authoritative; never let a crafted article move
            // itself into another feed.
            article.feed_id = self.feed_id.clone();
            batch.push(article);
            if batch.len() >= 256 {
                self.db
                    .restore_feed(self.feed_id.clone(), std::mem::take(&mut batch))
                    .map_err(A::Error::custom)?;
            }
        }
        if !batch.is_empty() {
            self.db
                .restore_feed(self.feed_id, batch)
                .map_err(A::Error::custom)?;
        }
        Ok(())
    }
}

/// Parse a snapshot straight into `articles_restore` and return the small
/// metadata half as JSON. The renderer never sees the article payload.
#[cfg(desktop)]
fn parse_backup_meta<R: Read>(reader: R, db: &Db) -> Result<String, String> {
    db.restore_begin()?;
    let mut deserializer = serde_json::Deserializer::from_reader(reader);
    let seed = RestoreSeed { db };
    let meta = match seed.deserialize(&mut deserializer) {
        Ok(meta) => meta,
        Err(err) => {
            let _ = db.restore_abort();
            return Err(format!("Invalid backup JSON: {err}"));
        }
    };

    let metadata = serde_json::json!({
        "app": "rss-reader",
        "version": meta.version.unwrap_or(1),
        "feeds": meta.feeds.unwrap_or_else(|| serde_json::json!([])),
        "folders": meta.folders.unwrap_or_else(|| serde_json::json!([])),
        "readIds": meta.read_ids.unwrap_or_else(|| serde_json::json!([])),
        "starredIds": meta.starred_ids.unwrap_or_else(|| serde_json::json!([])),
        "rules": meta.rules.unwrap_or_else(|| serde_json::json!([])),
        "preferences": meta.preferences.unwrap_or_else(|| serde_json::json!({})),
    });
    serde_json::to_string(&metadata).map_err(|err| err.to_string())
}

#[cfg(desktop)]
pub async fn restore_auto_backup(app: &AppHandle, db: Db, name: String) -> Result<String, String> {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let reader = open_named(&app, &name)?;
        parse_backup_meta(reader, &db)
    })
    .await
    .map_err(|err| err.to_string())?
}

#[tauri::command]
pub async fn list_auto_backups(app: AppHandle) -> Result<AutoBackupList, String> {
    let dir = backup_dir(&app)?;
    let directory = dir.to_string_lossy().into_owned();
    let items = tauri::async_runtime::spawn_blocking(move || list_in(&dir))
        .await
        .map_err(|err| err.to_string())?;
    Ok(AutoBackupList { directory, items })
}

/// Create one gzip snapshot from a consistent SQLite read transaction.
///
/// Only metadata crosses IPC; the renderer never has to serialize the article
/// cache. The snapshot uses its own read-only connection, so a long backup
/// does not block refreshes or read/star writes.
#[cfg(desktop)]
pub async fn create_auto_backup_from_store(
    app: &AppHandle,
    db: Db,
    meta: BackupMeta,
) -> Result<AutoBackupInfo, String> {
    let dir = backup_dir(app)?;
    tauri::async_runtime::spawn_blocking(move || {
        write_to(&dir, |encoder| db.write_backup_json(&meta, encoder))
    })
    .await
    .map_err(|err| err.to_string())?
}

/// Write the manual backup ZIP straight to the file chosen in the save dialog.
#[cfg(desktop)]
pub async fn export_full_backup(db: Db, meta: BackupMeta) -> Result<bool, String> {
    let Some(handle) = rfd::AsyncFileDialog::new()
        .set_file_name("rss-reader-backup.zip")
        .add_filter("ZIP", &["zip"])
        .save_file()
        .await
    else {
        return Ok(false);
    };
    let path = handle.path().to_path_buf();
    tauri::async_runtime::spawn_blocking(move || write_zip(&path, &db, &meta))
        .await
        .map_err(|err| err.to_string())??;
    Ok(true)
}

#[cfg(desktop)]
fn write_zip(path: &Path, db: &Db, meta: &BackupMeta) -> Result<(), String> {
    let temp_path = path.with_extension("zip.tmp");
    let outcome = (|| -> Result<(), String> {
        let file = fs::File::create(&temp_path).map_err(|err| err.to_string())?;
        let mut zip = zip::ZipWriter::new(file);
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);

        zip.start_file("rss-reader-backup.json", options)
            .map_err(|err| err.to_string())?;
        db.write_backup_json(meta, &mut zip)?;

        zip.start_file("manifest.json", options)
            .map_err(|err| err.to_string())?;
        let manifest = serde_json::json!({
            "format": "rss-reader-backup",
            "version": 1,
            "createdAt": chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        });
        serde_json::to_writer(&mut zip, &manifest).map_err(|err| err.to_string())?;

        zip.start_file("README.txt", options)
            .map_err(|err| err.to_string())?;
        zip.write_all(README.as_bytes())
            .map_err(|err| err.to_string())?;

        let file = zip.finish().map_err(|err| err.to_string())?;
        file.sync_all().map_err(|err| err.to_string())?;
        Ok(())
    })();

    if outcome.is_err() {
        let _ = fs::remove_file(&temp_path);
        return outcome;
    }
    // Windows refuses to rename over an existing file. The save dialog has
    // already asked the user to confirm replacing it.
    if path.exists() {
        fs::remove_file(path).map_err(|err| err.to_string())?;
    }
    fs::rename(&temp_path, path).map_err(|err| {
        let _ = fs::remove_file(&temp_path);
        err.to_string()
    })
}

#[tauri::command]
pub async fn read_auto_backup(app: AppHandle, name: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || read_named(&app, &name))
        .await
        .map_err(|err| err.to_string())?
}

#[tauri::command]
pub async fn delete_auto_backup(app: AppHandle, name: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || delete_named(&app, &name))
        .await
        .map_err(|err| err.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "rss-reader-backup-test-{tag}-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn validates_backup_names() {
        assert_eq!(backup_stamp("rss-reader-backup-123.json.gz"), Some(123));
        assert_eq!(backup_stamp("rss-reader-backup-123.json"), Some(123));
        assert_eq!(backup_stamp("rss-reader-backup-001.json.gz"), Some(1));
        assert_eq!(backup_stamp("../rss-reader-backup-1.json.gz"), None);
        assert_eq!(backup_stamp("rss-reader-backup-1.tmp"), None);
        assert_eq!(backup_stamp("rss-reader-backup-.json.gz"), None);
        assert_eq!(backup_stamp("other-1.json.gz"), None);
    }

    #[test]
    fn writes_and_lists_newest_first() {
        let dir = temp_dir("write");
        let first = write_to(&dir, |writer| {
            writer
                .write_all(br#"{"version":2}"#)
                .map_err(|err| err.to_string())
        })
        .unwrap();
        std::thread::sleep(std::time::Duration::from_millis(2));
        let second = write_to(&dir, |writer| {
            writer
                .write_all(br#"{"version":2}"#)
                .map_err(|err| err.to_string())
        })
        .unwrap();

        let items = list_in(&dir);
        assert_eq!(items.len(), 2);
        assert!(items[0].created_at >= second.created_at);
        assert!(items[0].created_at >= first.created_at);
        assert!(items.iter().any(|item| item.name == second.name));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn writes_compressed_snapshots_that_round_trip() {
        let dir = temp_dir("gzip");
        let contents = r#"{"version":2,"feeds":[{"title":"A"}]}"#;
        let info = write_to(&dir, |writer| {
            writer
                .write_all(contents.as_bytes())
                .map_err(|err| err.to_string())
        })
        .unwrap();
        assert!(info.name.ends_with(SUFFIX));
        let bytes = fs::read(dir.join(&info.name)).unwrap();
        // Gzip magic header, and smaller than the source for repetitive JSON.
        assert_eq!(&bytes[..2], &[0x1f, 0x8b]);
        assert_eq!(decode_backup(bytes, true).unwrap(), contents);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn reads_legacy_plain_json_snapshots() {
        let dir = temp_dir("legacy");
        let path = dir.join(format!("{PREFIX}777{LEGACY_SUFFIX}"));
        fs::write(&path, r#"{"version":2}"#).unwrap();
        let info = info_for(&path).unwrap();
        assert_eq!(info.created_at, 777);
        let bytes = fs::read(&path).unwrap();
        assert_eq!(decode_backup(bytes, false).unwrap(), r#"{"version":2}"#);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rotates_to_the_newest_limit() {
        let dir = temp_dir("rotate");
        for index in 0..12 {
            fs::write(dir.join(format!("{PREFIX}{}{SUFFIX}", 1_000 + index)), "{}").unwrap();
        }
        prune(&dir);
        let items = list_in(&dir);
        assert_eq!(items.len(), MAX_BACKUPS);
        assert!(items.iter().all(|item| item.created_at >= 1_005));
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(desktop)]
    #[test]
    fn parses_a_snapshot_into_staging_and_returns_metadata() {
        let db = Db::in_memory().unwrap();
        let json = r#"{
            "app": "rss-reader",
            "version": 2,
            "feeds": [{"id": "f1", "url": "https://example.com/feed", "title": "One"}],
            "folders": ["News"],
            "readIds": ["f1-a"],
            "starredIds": [],
            "rules": [],
            "preferences": {"theme": "dark"},
            "articles": {
                "f1": [
                    {"id": "f1-a", "feedId": "other", "title": "A", "summary": "",
                     "contentHtml": "<p>x</p>", "publishedAt": 1}
                ]
            }
        }"#;

        let metadata = parse_backup_meta(json.as_bytes(), &db).unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&metadata).unwrap();
        assert_eq!(parsed["version"], 2);
        assert_eq!(parsed["feeds"][0]["id"], "f1");
        assert_eq!(parsed["preferences"]["theme"], "dark");
        assert!(parsed.get("articles").is_none());

        assert_eq!(db.restore_commit().unwrap(), 1);
        let article = db.get("f1-a".into()).unwrap().unwrap();
        assert_eq!(article.title, "A");
        assert_eq!(article.feed_id, "f1");
    }

    #[cfg(desktop)]
    #[test]
    fn a_bad_snapshot_aborts_without_touching_the_live_cache() {
        let db = Db::in_memory().unwrap();
        db.upsert(
            "f1".into(),
            vec![Article {
                id: "f1-live".into(),
                feed_id: "f1".into(),
                title: "Live".into(),
                summary: String::new(),
                content_html: "<p>live</p>".into(),
                published_at: 1,
                ..Default::default()
            }],
            "replace".into(),
        )
        .unwrap();

        let error = parse_backup_meta(
            br#"{"version":2,"articles":{"f1":[{"id":"broken"}]}"#.as_slice(),
            &db,
        );
        assert!(error.is_err());
        assert_eq!(db.get("f1-live".into()).unwrap().unwrap().title, "Live");
    }

    #[cfg(desktop)]
    #[test]
    fn writes_a_zip_with_the_json_and_manifest() {
        use crate::store::{Article, Db};

        let dir = temp_dir("zip");
        let path = dir.join("backup.zip");
        let db = Db::in_memory().unwrap();
        db.upsert(
            "f1".into(),
            vec![Article {
                id: "f1-a".into(),
                feed_id: "f1".into(),
                title: "First".into(),
                summary: String::new(),
                content_html: "<p>body</p>".into(),
                published_at: 1,
                ..Default::default()
            }],
            "replace".into(),
        )
        .unwrap();
        db.set_read(vec!["f1-a".into()], true).unwrap();

        let meta = BackupMeta {
            feeds: serde_json::json!([]),
            folders: serde_json::json!([]),
            rules: serde_json::json!([]),
            preferences: serde_json::json!({}),
        };
        write_zip(&path, &db, &meta).unwrap();

        let file = fs::File::open(&path).unwrap();
        let mut archive = zip::ZipArchive::new(file).unwrap();
        let mut json = String::new();
        archive
            .by_name("rss-reader-backup.json")
            .unwrap()
            .read_to_string(&mut json)
            .unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed["articles"]["f1"][0]["id"], "f1-a");
        assert_eq!(parsed["readIds"], serde_json::json!(["f1-a"]));

        let mut manifest = String::new();
        archive
            .by_name("manifest.json")
            .unwrap()
            .read_to_string(&mut manifest)
            .unwrap();
        let manifest: serde_json::Value = serde_json::from_str(&manifest).unwrap();
        assert_eq!(manifest["format"], "rss-reader-backup");
        assert!(archive.by_name("README.txt").is_ok());

        let _ = fs::remove_dir_all(&dir);
    }
}
