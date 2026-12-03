//! Live benchmark feed for Compare models and Speech model details.
//!
//! Fetches the public SonoJot Open ASR Research dataset (`research-data.json`)
//! over plain HTTPS with strict size and schema validation, caches it atomically
//! on disk for offline use, and always falls back to the bundled copy compiled
//! into the app.
use crate::app::Runtime;
use serde::{Deserialize, Serialize};
use std::{
    fs::File,
    io::Read,
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::State;

pub const PRIMARY_URL: &str = "https://sonojot.com/research/research-data.json";
pub const FALLBACK_URL: &str = "https://cody-stevens.github.io/sonojot-research/research-data.json";

const BUNDLED: &str = include_str!("../../src/lib/research-data.json");
const CACHE_FILE: &str = "research-benchmarks-cache.json";
const MAX_FILE_BYTES: usize = 512 * 1024;
const MAX_MODELS: usize = 100;
const REFRESH_TTL_SECS: i64 = 6 * 3600;
const FETCH_TIMEOUT_SECS: u64 = 8;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResearchMeta {
    #[serde(default)]
    pub schema_version: u32,
    #[serde(default)]
    pub updated_at: String,
    #[serde(default)]
    pub pages_url: String,
    #[serde(default)]
    pub repo_url: String,
    #[serde(default)]
    pub provenance_note: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnglishBenchmark {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub short_name: Option<String>,
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub license: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device: Option<String>,
    #[serde(default)]
    pub app_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chart_primary: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size_mb: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ram_mb: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub oa7: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fast5: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub edacc: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ami_sdm: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fleurs: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub speed: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub src: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResearchBenchmarks {
    pub english: Vec<EnglishBenchmark>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResearchData {
    pub meta: ResearchMeta,
    pub benchmarks: ResearchBenchmarks,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResearchBenchmarksResponse {
    pub data: ResearchData,
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fetched_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_url: Option<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DiskCache {
    fetched_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    source_url: Option<String>,
    data: ResearchData,
}

fn now_unix() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn clean_text(value: &str, max_len: usize) -> Option<String> {
    let trimmed = value.trim();
    if trimmed.len() > max_len
        || trimmed.contains('<')
        || trimmed.contains('>')
        || trimmed.chars().any(char::is_control)
    {
        return None;
    }
    Some(trimmed.to_owned())
}

fn clean_optional_text(
    value: Option<&serde_json::Value>,
    max_len: usize,
) -> Result<Option<String>, String> {
    match value {
        None | Some(serde_json::Value::Null) => Ok(None),
        Some(serde_json::Value::String(s)) => {
            let cleaned = clean_text(s, max_len).ok_or("Invalid text field in research data.")?;
            Ok((!cleaned.is_empty()).then_some(cleaned))
        }
        _ => Err("Expected string in research data.".into()),
    }
}

fn clean_https_url(value: Option<&serde_json::Value>) -> String {
    let Some(raw) = value.and_then(serde_json::Value::as_str) else {
        return String::new();
    };
    let trimmed = raw.trim();
    if trimmed.len() > 256 || trimmed.chars().any(char::is_control) {
        return String::new();
    }
    match reqwest::Url::parse(trimmed) {
        Ok(parsed)
            if parsed.scheme() == "https"
                && parsed.host_str().is_some()
                && parsed.username().is_empty()
                && parsed.password().is_none() =>
        {
            trimmed.to_owned()
        }
        _ => String::new(),
    }
}

fn clean_optional_number(
    value: Option<&serde_json::Value>,
    max: f64,
) -> Result<Option<f64>, String> {
    match value {
        None | Some(serde_json::Value::Null) => Ok(None),
        Some(v) => {
            let num = v.as_f64().ok_or("Expected number in research data.")?;
            if !num.is_finite() || num < 0.0 || num > max {
                return Err("Out-of-range number in research data.".into());
            }
            Ok(Some(num))
        }
    }
}

fn valid_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 96
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

pub fn parse(raw: &str) -> Result<ResearchData, String> {
    if raw.len() > MAX_FILE_BYTES {
        return Err("Research benchmark data exceeds size limit.".into());
    }
    let root: serde_json::Value =
        serde_json::from_str(raw).map_err(|_| "Research benchmark data is not valid JSON.")?;
    let meta_obj = root
        .get("meta")
        .and_then(serde_json::Value::as_object)
        .ok_or("Research data is missing meta.")?;
    let updated_at = clean_optional_text(meta_obj.get("updatedAt"), 64)?.unwrap_or_default();
    let provenance_note =
        clean_optional_text(meta_obj.get("provenanceNote"), 1024)?.unwrap_or_default();
    let schema_version = meta_obj
        .get("schemaVersion")
        .and_then(serde_json::Value::as_u64)
        .map(|v| v.min(u32::MAX as u64) as u32)
        .unwrap_or(1);
    let meta = ResearchMeta {
        schema_version,
        updated_at,
        pages_url: clean_https_url(meta_obj.get("pagesUrl")),
        repo_url: clean_https_url(meta_obj.get("repoUrl")),
        provenance_note,
    };

    let english_raw = root
        .get("benchmarks")
        .and_then(|b| b.get("english"))
        .and_then(serde_json::Value::as_array)
        .ok_or("Research data is missing benchmarks.english.")?;
    if english_raw.is_empty() || english_raw.len() > MAX_MODELS {
        return Err("Research data benchmark count is out of bounds.".into());
    }

    let mut english = Vec::with_capacity(english_raw.len());
    for item in english_raw {
        let obj = item
            .as_object()
            .ok_or("Research benchmark entry must be an object.")?;
        let name = clean_optional_text(obj.get("name"), 160)?
            .ok_or("Research benchmark entry is missing name.")?;
        let kind = clean_optional_text(obj.get("kind"), 32)?
            .ok_or("Research benchmark entry is missing kind.")?;
        let id = match clean_optional_text(obj.get("id"), 96)? {
            Some(v) if valid_id(&v) => Some(v),
            Some(_) => return Err("Invalid benchmark id.".into()),
            None => None,
        };
        let app_ids = match obj.get("appIds") {
            None | Some(serde_json::Value::Null) => Vec::new(),
            Some(serde_json::Value::Array(items)) => {
                let mut ids = Vec::with_capacity(items.len().min(16));
                for entry in items.iter().take(16) {
                    let s = entry.as_str().ok_or("appIds entries must be strings.")?;
                    if !valid_id(s) {
                        return Err("Invalid appId in research data.".into());
                    }
                    ids.push(s.to_owned());
                }
                ids
            }
            _ => return Err("appIds must be an array.".into()),
        };
        let device = match clean_optional_text(obj.get("device"), 16)? {
            Some(v) if matches!(v.as_str(), "cpu" | "gpu") => Some(v),
            Some(_) => None,
            None => None,
        };
        let chart_primary = match obj.get("chartPrimary") {
            None | Some(serde_json::Value::Null) => None,
            Some(serde_json::Value::Bool(b)) => Some(*b),
            _ => return Err("chartPrimary must be a boolean.".into()),
        };
        english.push(EnglishBenchmark {
            id,
            name,
            short_name: clean_optional_text(obj.get("shortName"), 64)?,
            kind,
            license: clean_optional_text(obj.get("license"), 64)?,
            version: clean_optional_text(obj.get("version"), 32)?,
            device,
            app_ids,
            chart_primary,
            size_mb: clean_optional_number(obj.get("sizeMb"), 1_000_000.0)?,
            ram_mb: clean_optional_number(obj.get("ramMb"), 1_000_000.0)?,
            oa7: clean_optional_number(obj.get("oa7"), 200.0)?,
            fast5: clean_optional_number(obj.get("fast5"), 200.0)?,
            edacc: clean_optional_number(obj.get("edacc"), 200.0)?,
            ami_sdm: clean_optional_number(obj.get("amiSdm"), 200.0)?,
            fleurs: clean_optional_number(obj.get("fleurs"), 200.0)?,
            speed: clean_optional_text(obj.get("speed"), 64)?,
            src: clean_optional_text(obj.get("src"), 128)?,
        });
    }

    Ok(ResearchData {
        meta,
        benchmarks: ResearchBenchmarks { english },
    })
}

pub fn bundled() -> ResearchData {
    parse(BUNDLED).expect("bundled research-data.json must be valid")
}

/// Prefer the newer dataset by ISO-8601 `updatedAt`; when timestamps match,
/// prefer the higher `schemaVersion` so enriched feeds win over older mirrors.
fn is_fresher(candidate: &ResearchData, baseline: &ResearchData) -> bool {
    match candidate.meta.updated_at.cmp(&baseline.meta.updated_at) {
        std::cmp::Ordering::Greater => true,
        std::cmp::Ordering::Less => false,
        std::cmp::Ordering::Equal => candidate.meta.schema_version >= baseline.meta.schema_version,
    }
}

fn cache_path(root: &Path) -> PathBuf {
    root.join(CACHE_FILE)
}

fn read_cache(root: &Path) -> Option<DiskCache> {
    let mut text = String::new();
    File::open(cache_path(root))
        .ok()?
        .take((MAX_FILE_BYTES + 1) as u64)
        .read_to_string(&mut text)
        .ok()?;
    if text.len() > MAX_FILE_BYTES {
        return None;
    }
    let cached: DiskCache = serde_json::from_str(&text).ok()?;
    if cached.data.benchmarks.english.is_empty()
        || cached.data.benchmarks.english.len() > MAX_MODELS
    {
        return None;
    }
    Some(cached)
}

fn write_cache(root: &Path, cache: &DiskCache) {
    if let Ok(bytes) = serde_json::to_vec(cache) {
        let _ = crate::store::atomic_write(&cache_path(root), &bytes);
    }
}

fn fetch_url(url: &str) -> Result<ResearchData, ()> {
    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(FETCH_TIMEOUT_SECS))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| ())?;
    let response = client
        .get(url)
        .send()
        .and_then(|r| r.error_for_status())
        .map_err(|_| ())?;
    let mut bytes = Vec::new();
    response
        .take((MAX_FILE_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|_| ())?;
    if bytes.len() > MAX_FILE_BYTES {
        return Err(());
    }
    let text = std::str::from_utf8(&bytes).map_err(|_| ())?;
    parse(text).map_err(|_| ())
}

fn fetch_best_remote() -> Option<(ResearchData, &'static str)> {
    let primary = fetch_url(PRIMARY_URL).ok();
    // If primary succeeded with the enriched schema (v2+), avoid a second network hop.
    if let Some(ref data) = primary {
        if data.meta.schema_version >= 2 {
            return Some((data.clone(), PRIMARY_URL));
        }
    }
    let fallback = fetch_url(FALLBACK_URL).ok();
    match (primary, fallback) {
        (Some(p), Some(f)) => {
            if is_fresher(&f, &p)
                && (f.meta.updated_at > p.meta.updated_at
                    || f.meta.schema_version > p.meta.schema_version)
            {
                Some((f, FALLBACK_URL))
            } else {
                Some((p, PRIMARY_URL))
            }
        }
        (Some(p), None) => Some((p, PRIMARY_URL)),
        (None, Some(f)) => Some((f, FALLBACK_URL)),
        (None, None) => None,
    }
}

pub fn load(root: &Path, force_refresh: bool) -> ResearchBenchmarksResponse {
    let bundled_data = bundled();
    let now = now_unix();
    let cached = read_cache(root);

    if !force_refresh {
        if let Some(ref entry) = cached {
            if now.saturating_sub(entry.fetched_at) < REFRESH_TTL_SECS
                && is_fresher(&entry.data, &bundled_data)
            {
                return ResearchBenchmarksResponse {
                    data: entry.data.clone(),
                    source: "cache".into(),
                    fetched_at: Some(entry.fetched_at),
                    source_url: entry.source_url.clone(),
                };
            }
        }
    }

    if let Some((remote, url)) = fetch_best_remote() {
        if is_fresher(&remote, &bundled_data) {
            let entry = DiskCache {
                fetched_at: now,
                source_url: Some(url.to_owned()),
                data: remote.clone(),
            };
            write_cache(root, &entry);
            return ResearchBenchmarksResponse {
                data: remote,
                source: "live".into(),
                fetched_at: Some(now),
                source_url: Some(url.to_owned()),
            };
        }
    }

    if let Some(entry) = cached {
        if is_fresher(&entry.data, &bundled_data) {
            return ResearchBenchmarksResponse {
                data: entry.data,
                source: "cache".into(),
                fetched_at: Some(entry.fetched_at),
                source_url: entry.source_url,
            };
        }
    }

    ResearchBenchmarksResponse {
        data: bundled_data,
        source: "bundled".into(),
        fetched_at: None,
        source_url: None,
    }
}

#[tauri::command]
pub async fn get_research_benchmarks(
    state: State<'_, Arc<Runtime>>,
    refresh: Option<bool>,
) -> Result<ResearchBenchmarksResponse, String> {
    let root = state.store.root().to_path_buf();
    let force = refresh.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || load(&root, force))
        .await
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bundled_research_data_parses_and_maps_sonojot_v1_models() {
        let data = bundled();
        assert_eq!(data.meta.schema_version, 2);
        assert!(!data.meta.updated_at.is_empty());
        assert!(data.benchmarks.english.len() >= 10);
        let desktop = data
            .benchmarks
            .english
            .iter()
            .find(|m| m.app_ids.iter().any(|id| id == "sonojot-desktop-en-v1"))
            .expect("Desktop Live should be mapped");
        assert_eq!(desktop.fast5, Some(5.33));
        assert_eq!(desktop.oa7, Some(5.54));
        assert_eq!(desktop.edacc, Some(14.71));
        assert_eq!(desktop.ami_sdm, Some(21.99));
        let ultra = data
            .benchmarks
            .english
            .iter()
            .find(|m| m.app_ids.iter().any(|id| id == "sonojot-ultra-en-v1"))
            .expect("Ultra should be present for unreleased display");
        assert_eq!(ultra.kind, "sonojot");
    }

    #[test]
    fn parser_rejects_html_injection_and_out_of_range_values() {
        let html = r#"{"meta":{"updatedAt":"2026-12-02T00:00:00Z"},"benchmarks":{"english":[{"name":"<b>bad</b>","kind":"sonojot","fast5":5.0}]}}"#;
        assert!(parse(html).is_err());

        let negative = r#"{"meta":{"updatedAt":"2026-12-02T00:00:00Z"},"benchmarks":{"english":[{"name":"ok","kind":"sonojot","fast5":-1.0}]}}"#;
        assert!(parse(negative).is_err());

        let bad_id = r#"{"meta":{"updatedAt":"2026-12-02T00:00:00Z"},"benchmarks":{"english":[{"name":"ok","kind":"sonojot","appIds":["../evil"]}]}}"#;
        assert!(parse(bad_id).is_err());

        let empty = r#"{"meta":{},"benchmarks":{"english":[]}}"#;
        assert!(parse(empty).is_err());
    }

    #[test]
    fn fresher_comparison_prefers_newer_timestamp_then_schema_version() {
        let base = bundled();
        let mut newer = base.clone();
        newer.meta.updated_at = "2027-01-01T00:00:00Z".into();
        newer.meta.schema_version = 1;
        assert!(is_fresher(&newer, &base));
        assert!(!is_fresher(&base, &newer));

        let mut older_schema = base.clone();
        older_schema.meta.schema_version = 1;
        assert!(!is_fresher(&older_schema, &base));
        assert!(is_fresher(&base, &older_schema));
    }

    #[test]
    fn cache_round_trips_atomically() {
        let dir =
            std::env::temp_dir().join(format!("sonojot-research-cache-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut data = bundled();
        data.meta.updated_at = "2027-02-01T00:00:00Z".into();
        let cache = DiskCache {
            fetched_at: now_unix(),
            source_url: Some(PRIMARY_URL.into()),
            data: data.clone(),
        };
        write_cache(&dir, &cache);
        let loaded = load(&dir, false);
        assert_eq!(loaded.source, "cache");
        assert_eq!(loaded.data.meta.updated_at, "2027-02-01T00:00:00Z");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
