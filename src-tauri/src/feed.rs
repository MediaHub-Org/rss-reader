//! Parse and sanitise a feed in Rust before its HTML reaches the webview.
//!
//! Desktop feeds use this path; the web/PWA and Android builds keep the
//! JavaScript parser because they have no Rust process. The output is the same
//! `Article` shape the store already accepts, so the renderer never sees raw
//! feed markup on desktop.

use crate::store::{plain_text, Article};
use ammonia::{Builder as Sanitizer, UrlRelative};
use feed_rs::model::{Entry, Link};
use feed_rs::parser::Builder;
use regex::Regex;
use serde::Serialize;
use std::collections::HashSet;
use std::sync::OnceLock;
use url::Url;

/// feed-rs invents an id when the source has none. The sentinel tells us to use
/// the same identity the JavaScript parser uses (link, then title#published).
const AUTO_ID: &str = "__feed_rs_auto__";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedMeta {
    pub url: String,
    pub title: String,
    pub site_url: Option<String>,
    pub description: Option<String>,
    pub icon_url: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedFeed {
    pub feed: FeedMeta,
    pub articles: Vec<Article>,
}

const ALLOWED_TAGS: &[&str] = &[
    "a",
    "abbr",
    "article",
    "aside",
    "b",
    "blockquote",
    "br",
    "caption",
    "cite",
    "code",
    "col",
    "colgroup",
    "dd",
    "del",
    "details",
    "dfn",
    "div",
    "dl",
    "dt",
    "em",
    "figcaption",
    "figure",
    "font",
    "footer",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "header",
    "hr",
    "i",
    "img",
    "kbd",
    "li",
    "main",
    "mark",
    "ol",
    "p",
    "pre",
    "q",
    "rp",
    "rt",
    "ruby",
    "s",
    "samp",
    "section",
    "small",
    "source",
    "span",
    "strong",
    "sub",
    "summary",
    "sup",
    "table",
    "tbody",
    "td",
    "tfoot",
    "th",
    "thead",
    "time",
    "tr",
    "u",
    "ul",
    "var",
    "video",
    "track",
];

const ALLOWED_ATTR: &[&str] = &[
    "href",
    "src",
    "srcset",
    "sizes",
    "alt",
    "title",
    "width",
    "height",
    "loading",
    "decoding",
    "datetime",
    "colspan",
    "rowspan",
    "span",
    "start",
    "type",
    "value",
    "style",
    "class",
    "id",
    "dir",
    "lang",
    "align",
    "controls",
    "poster",
    "preload",
    "media",
    "cite",
    "target",
    "aria-label",
    "aria-hidden",
    "role",
];

static IMG_SRC: OnceLock<Regex> = OnceLock::new();
static QUOTE_ENTITY: OnceLock<Regex> = OnceLock::new();
static YOUTUBE: OnceLock<Regex> = OnceLock::new();

fn img_src() -> &'static Regex {
    IMG_SRC.get_or_init(|| {
        Regex::new(r#"(?i)<img[^>]+src\s*=\s*["']([^"']+)["']"#).expect("valid img regex")
    })
}

fn quote_entity() -> &'static Regex {
    QUOTE_ENTITY
        .get_or_init(|| Regex::new(r"(?i)&quot;|&#0*34;|&#x0*22;").expect("valid entity regex"))
}

fn youtube() -> &'static Regex {
    YOUTUBE.get_or_init(|| {
        Regex::new(
            r"(?i)(?:youtube\.com/watch\?(?:[^&\s]*&)*v=|youtu\.be/|youtube\.com/embed/|youtube\.com/shorts/|youtube\.com/live/|youtube-nocookie\.com/embed/|music\.youtube\.com/watch\?(?:[^&\s]*&)*v=)([A-Za-z0-9_-]{11})",
        )
        .expect("valid youtube regex")
    })
}

/// Desktop command: parse one feed body. CPU work runs off the UI thread.
#[tauri::command]
pub async fn parse_feed(
    xml: String,
    feed_id: String,
    base_url: Option<String>,
) -> Result<ParsedFeed, String> {
    tauri::async_runtime::spawn_blocking(move || {
        parse_document(&xml, &feed_id, base_url.as_deref())
    })
    .await
    .map_err(|err| err.to_string())?
}

pub fn parse_document(
    xml: &str,
    feed_id: &str,
    base_url: Option<&str>,
) -> Result<ParsedFeed, String> {
    let parser = Builder::new()
        .base_uri(base_url)
        .sanitize_content(false)
        .id_generator(|_, _, _| AUTO_ID.to_string())
        .build();

    let feed = parser.parse(xml.as_bytes()).map_err(|_| {
        "That URL returned something that is not a valid RSS/Atom feed.".to_string()
    })?;

    let site_url = feed
        .links
        .iter()
        .find(|link| is_alternate(link))
        .or_else(|| feed.links.first())
        .map(|link| link.href.clone());
    let base = base_url
        .and_then(|url| Url::parse(url).ok())
        .or_else(|| site_url.as_deref().and_then(|url| Url::parse(url).ok()));
    let sanitizer = sanitizer(base.as_ref());
    let now = chrono::Utc::now().timestamp_millis();

    let title = feed
        .title
        .as_ref()
        .map(|text| clean_title(&text.content))
        .unwrap_or_default();

    let mut articles: Vec<Article> = feed
        .entries
        .iter()
        .filter_map(|entry| normalise_entry(entry, feed_id, base_url, &sanitizer, now))
        .collect();

    let mut seen = HashSet::new();
    articles.retain(|article| seen.insert(article.id.clone()));
    articles.sort_by_key(|a| std::cmp::Reverse(a.published_at));

    if articles.is_empty() && title.is_empty() {
        return Err("The feed contains no readable entries.".to_string());
    }

    Ok(ParsedFeed {
        feed: FeedMeta {
            url: base_url.unwrap_or_default().to_string(),
            title,
            site_url,
            description: feed.description.map(|text| text.content),
            icon_url: feed
                .icon
                .map(|image| image.uri)
                .or_else(|| feed.logo.map(|image| image.uri)),
        },
        articles,
    })
}

fn normalise_entry(
    entry: &Entry,
    feed_id: &str,
    base_url: Option<&str>,
    sanitizer: &Sanitizer<'_>,
    now: i64,
) -> Option<Article> {
    let title = entry
        .title
        .as_ref()
        .map(|text| clean_title(&text.content))
        .filter(|text| !text.is_empty())
        .unwrap_or_else(|| "(untitled)".to_string());

    let link = entry
        .links
        .iter()
        .find(|link| is_alternate(link))
        .or_else(|| entry.links.first())
        .map(|link| resolve_url(base_url, &link.href))
        .filter(|url| !url.is_empty());

    let body = entry
        .content
        .as_ref()
        .and_then(|content| content.body.clone())
        .or_else(|| entry.summary.as_ref().map(|text| text.content.clone()))
        .or_else(|| {
            entry
                .media
                .iter()
                .find_map(|media| media.description.as_ref())
                .map(|text| format!("<p>{}</p>", escape_html(&text.content)))
        })
        .unwrap_or_default();

    let html = sanitizer.clean(&body).to_string();
    let author = entry
        .authors
        .first()
        .map(|person| person.name.trim().to_string())
        .filter(|name| !name.is_empty())
        .or_else(|| {
            entry
                .contributors
                .first()
                .map(|person| person.name.trim().to_string())
                .filter(|name| !name.is_empty())
        });

    let youtube_id = youtube_id(&[link.as_deref(), Some(html.as_str()), Some(title.as_str())]);
    let image = media_image(entry)
        .or_else(|| image_from_html(&html, base_url, link.as_deref()))
        .or_else(|| youtube_id.as_deref().map(youtube_thumbnail));
    let audio = media_audio(entry);

    let published_at = entry
        .published
        .or(entry.updated)
        .map(|date| date.timestamp_millis())
        .unwrap_or(now)
        .min(now);

    let guid = if entry.id == AUTO_ID {
        None
    } else {
        Some(entry.id.as_str())
    };
    let key = youtube_id
        .as_deref()
        .or(guid)
        .or(link.as_deref())
        .map(str::to_string)
        .unwrap_or_else(|| format!("{title}#{published_at}"));
    let id = format!("{feed_id}-{:08x}", fnv1a(&key));

    let summary = excerpt(&html, &title);
    let search_text = format!(
        "{}\n{}\n{}",
        title,
        plain_text(&html),
        author.as_deref().unwrap_or("")
    )
    .to_lowercase()
    .chars()
    .take(60_000)
    .collect();

    Some(Article {
        id,
        feed_id: feed_id.to_string(),
        title: title.clone(),
        link: link.clone(),
        summary,
        content_html: html,
        search_text: Some(search_text),
        author,
        published_at,
        thumbnail: image,
        youtube_id,
        audio_url: audio.as_ref().map(|(url, _)| url.clone()),
        audio_type: audio.map(|(_, media_type)| media_type),
    })
}

fn is_alternate(link: &Link) -> bool {
    link.rel
        .as_deref()
        .map_or(true, |rel| rel.eq_ignore_ascii_case("alternate"))
}

fn sanitizer(base: Option<&Url>) -> Sanitizer<'static> {
    let mut builder = Sanitizer::default();
    builder
        .tags(ALLOWED_TAGS.iter().copied().collect())
        .generic_attributes(ALLOWED_ATTR.iter().copied().collect())
        .link_rel(Some("noopener noreferrer"));
    if let Some(base) = base {
        builder.url_relative(UrlRelative::RewriteWithBase(base.clone()));
    } else {
        builder.url_relative(UrlRelative::PassThrough);
    }
    builder
}

fn clean_title(value: &str) -> String {
    let decoded = quote_entity().replace_all(value, "\"");
    decoded.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn excerpt(html: &str, fallback: &str) -> String {
    let text = plain_text(html);
    let text = if text.is_empty() {
        fallback.to_string()
    } else {
        text
    };
    let mut chars = text.chars();
    let short: String = chars.by_ref().take(239).collect();
    if chars.next().is_some() {
        format!("{short}.")
    } else {
        short
    }
}

fn escape_html(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

fn resolve_url(base: Option<&str>, value: &str) -> String {
    let value = value.trim();
    if value.is_empty() || value.starts_with("http://") || value.starts_with("https://") {
        return value.to_string();
    }
    base.and_then(|base| Url::parse(base).ok())
        .and_then(|base| base.join(value).ok())
        .map(|url| url.to_string())
        .unwrap_or_else(|| value.to_string())
}

fn image_from_html(html: &str, base: Option<&str>, link: Option<&str>) -> Option<String> {
    let src = img_src().captures(html)?.get(1)?.as_str();
    let resolved = resolve_url(link.or(base), src);
    if resolved.is_empty() {
        None
    } else {
        Some(resolved)
    }
}

fn media_image(entry: &Entry) -> Option<String> {
    for media in &entry.media {
        if let Some(thumbnail) = media.thumbnails.first() {
            return Some(thumbnail.image.uri.clone());
        }
        for content in &media.content {
            if content
                .content_type
                .as_ref()
                .is_some_and(|kind| kind.as_str().starts_with("image/"))
            {
                if let Some(url) = &content.url {
                    return Some(url.to_string());
                }
            }
        }
    }
    for link in &entry.links {
        if link.rel.as_deref() == Some("enclosure")
            && link
                .media_type
                .as_deref()
                .is_some_and(|kind| kind.starts_with("image/"))
        {
            return Some(link.href.clone());
        }
    }
    None
}

fn media_audio(entry: &Entry) -> Option<(String, String)> {
    for media in &entry.media {
        for content in &media.content {
            if let Some(kind) = content.content_type.as_ref() {
                if kind.as_str().starts_with("audio/") {
                    if let Some(url) = &content.url {
                        return Some((url.to_string(), kind.as_str().to_string()));
                    }
                }
            }
        }
    }
    for link in &entry.links {
        if link.rel.as_deref() == Some("enclosure") {
            if let Some(kind) = link.media_type.as_deref() {
                if kind.starts_with("audio/") {
                    return Some((link.href.clone(), kind.to_string()));
                }
            }
        }
    }
    None
}

fn youtube_id(candidates: &[Option<&str>]) -> Option<String> {
    for text in candidates.iter().flatten() {
        if let Some(captures) = youtube().captures(text) {
            if let Some(id) = captures.get(1) {
                return Some(id.as_str().to_string());
            }
        }
    }
    None
}

fn youtube_thumbnail(id: &str) -> String {
    format!("https://i.ytimg.com/vi/{id}/hqdefault.jpg")
}

/// FNV-1a over UTF-16 code units, matching the web parser's `charCodeAt`.
fn fnv1a(value: &str) -> u32 {
    let mut hash: u32 = 0x811c9dc5;
    for unit in value.encode_utf16() {
        hash ^= u32::from(unit);
        hash = hash.wrapping_mul(0x01000193);
    }
    hash
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;

    fn fixture(name: &str) -> String {
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("public")
            .join("fixtures")
            .join(name);
        fs::read_to_string(&path).unwrap_or_else(|err| panic!("{}: {err}", path.display()))
    }

    fn ids(feed: &ParsedFeed) -> Vec<String> {
        feed.articles
            .iter()
            .map(|article| article.id.clone())
            .collect()
    }

    #[test]
    fn parses_rss_and_keeps_link_image_and_audio() {
        let parsed = parse_document(
            &fixture("media.xml"),
            "f1",
            Some("https://example.com/feed.xml"),
        )
        .unwrap();
        assert!(!parsed.articles.is_empty());
        assert!(parsed
            .articles
            .iter()
            .any(|article| article.thumbnail.is_some()));
        assert!(parsed
            .articles
            .iter()
            .any(|article| article.audio_url.is_some()));
        assert!(parsed
            .articles
            .iter()
            .all(|article| article.feed_id == "f1"));
    }

    #[test]
    fn parses_atom_and_resolves_relative_urls() {
        let parsed = parse_document(
            &fixture("alpha.xml"),
            "f1",
            Some("https://example.com/blog/feed"),
        )
        .unwrap();
        assert_eq!(parsed.feed.title, "Alpha Feed");
        assert!(!parsed.articles.is_empty());
        assert!(parsed
            .articles
            .iter()
            .all(|article| article.content_html.is_empty()
                || !article.content_html.contains("src=\"/")));
    }

    #[test]
    fn strips_dangerous_markup() {
        let hostile = r#"<rss version="2.0"><channel><title>Hostile</title><item>
            <title>Bad</title><link>https://example.com/bad</link>
            <guid>bad-1</guid>
            <description><![CDATA[
                <p>safe</p><script>alert(1)</script><iframe src="https://evil.test"></iframe>
                <form><input></form><img src="/image.png" onerror="alert(2)">
                <geolocation>boom</geolocation><a href="javascript:alert(3)">link</a>
            ]]></description>
        </item></channel></rss>"#;
        let parsed = parse_document(hostile, "f1", Some("https://example.com/feed.xml")).unwrap();
        let article = &parsed.articles[0];
        assert!(article.content_html.contains("<p>safe</p>"));
        assert!(article
            .content_html
            .contains("https://example.com/image.png"));
        for bad in [
            "<script",
            "<iframe",
            "<form",
            "<input",
            "onerror",
            "<geolocation",
            "javascript:",
        ] {
            assert!(
                !article.content_html.to_lowercase().contains(bad),
                "{bad} survived: {}",
                article.content_html
            );
        }
    }

    #[test]
    fn article_ids_are_stable_and_deduplicated() {
        let xml = r#"<rss version="2.0"><channel><title>One</title>
            <item><title>Same</title><link>https://example.com/a</link></item>
            <item><title>Same</title><link>https://example.com/a</link></item>
            <item><title>Other</title><guid>guid-2</guid></item>
        </channel></rss>"#;
        let first = parse_document(xml, "f1", Some("https://example.com/feed.xml")).unwrap();
        let second = parse_document(xml, "f1", Some("https://example.com/feed.xml")).unwrap();
        assert_eq!(ids(&first), ids(&second));
        assert_eq!(first.articles.len(), 2);
        assert!(first
            .articles
            .iter()
            .all(|article| article.id.starts_with("f1-")));
    }

    #[test]
    fn empty_feed_is_an_error() {
        let xml = r#"<rss version="2.0"><channel></channel></rss>"#;
        assert!(parse_document(xml, "f1", None).is_err());
    }
}
