//! Signed remote speech-model update manifest.
//!
//! Fetches `https://releases.sonojot.com/models/latest.json` and its minisign
//! signature (`latest.json.sig`), verifies the signature against the same
//! compiled-in public key used by the app updater (`tauri.conf.json`), and
//! validates every entry strictly against the compiled-in speech model catalog.
//! Unsigned, tampered, mismatched-repo, or path-altering manifests are
//! rejected and ignored.

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::Read,
    path::{Component, Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
};

pub(crate) const MANIFEST_URL: &str = "https://releases.sonojot.com/models/latest.json";
pub(crate) const SIGNATURE_URL: &str = "https://releases.sonojot.com/models/latest.json.sig";

pub(crate) const CACHE_FILE: &str = ".sonojot-remote-models.json";
pub(crate) const CACHE_SIG_FILE: &str = ".sonojot-remote-models.json.sig";
const MAX_MANIFEST_BYTES: usize = 256 * 1024;
const MAX_SIG_BYTES: usize = 8 * 1024;
const FETCH_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FilePin<'a> {
    pub relative: &'a str,
    pub bytes: u64,
    pub sha256: &'a str,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct OwnedFile {
    pub relative: String,
    pub bytes: u64,
    pub sha256: String,
}

impl OwnedFile {
    pub(crate) fn from_pinned(file: &crate::optional_asr::PinnedFile) -> Self {
        Self {
            relative: file.relative.to_owned(),
            bytes: file.bytes,
            sha256: file.sha256.to_owned(),
        }
    }

    pub(crate) fn as_pin(&self) -> FilePin<'_> {
        FilePin {
            relative: &self.relative,
            bytes: self.bytes,
            sha256: &self.sha256,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct OwnedRelease {
    pub revision: String,
    pub files: Vec<OwnedFile>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct RemoteSpeechRelease {
    pub id: &'static str,
    pub repo: &'static str,
    pub revision: String,
    pub note: String,
    pub files: Vec<OwnedFile>,
    pub previous: Vec<OwnedRelease>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireManifest {
    schema: u32,
    #[serde(default)]
    #[allow(dead_code)]
    published_at: String,
    models: HashMap<String, WireModelEntry>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireModelEntry {
    repo: String,
    revision: String,
    note: String,
    #[serde(default)]
    min_app_version: Option<String>,
    files: Vec<OwnedFile>,
    #[serde(default)]
    previous: Vec<OwnedRelease>,
}

type VerifiedMap = HashMap<String, RemoteSpeechRelease>;

fn cache() -> &'static Mutex<HashMap<PathBuf, Arc<VerifiedMap>>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, Arc<VerifiedMap>>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// The release minisign public key compiled into `tauri.conf.json`.
pub(crate) fn configured_pubkey() -> Result<&'static str, String> {
    static KEY: OnceLock<Result<String, String>> = OnceLock::new();
    let result = KEY.get_or_init(|| {
        let config: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json"))
            .map_err(|e| format!("Invalid tauri.conf.json: {e}"))?;
        let key = config
            .pointer("/plugins/updater/pubkey")
            .and_then(serde_json::Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| "Missing plugins.updater.pubkey in tauri.conf.json".to_string())?;
        Ok(key.to_owned())
    });
    match result {
        Ok(value) => Ok(value.as_str()),
        Err(err) => Err(err.clone()),
    }
}

fn decode_minisign_text(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Empty minisign text.".into());
    }
    if trimmed.starts_with("untrusted comment:") {
        return Ok(trimmed.to_owned());
    }
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(trimmed)
        .map_err(|_| "Invalid base64 minisign wrapper.".to_string())?;
    String::from_utf8(decoded).map_err(|_| "Minisign text is not valid UTF-8.".to_string())
}

/// Cryptographically verify raw manifest bytes against a minisign signature
/// using a compiled-in public key. Legacy (non-prehashed) signatures are rejected.
pub(crate) fn verify_signature(bytes: &[u8], signature_raw: &str, pubkey_raw: &str) -> Result<(), String> {
    let pubkey_text = decode_minisign_text(pubkey_raw)?;
    let sig_text = decode_minisign_text(signature_raw)?;
    let public_key = minisign_verify::PublicKey::decode(&pubkey_text)
        .map_err(|e| format!("Invalid minisign public key: {e}"))?;
    let signature = minisign_verify::Signature::decode(&sig_text)
        .map_err(|e| format!("Invalid minisign signature: {e}"))?;
    public_key
        .verify(bytes, &signature, false)
        .map_err(|e| format!("Manifest signature verification failed: {e}"))
}

fn is_hex(value: &str, min_len: usize, max_len: usize) -> bool {
    value.len() >= min_len
        && value.len() <= max_len
        && value.bytes().all(|b| b.is_ascii_hexdigit())
}

pub(crate) fn is_safe_relative(relative: &str) -> bool {
    if relative.is_empty() || relative.starts_with('/') || relative.starts_with('\\') || relative.contains('\\') {
        return false;
    }
    let mut saw_normal = false;
    for component in Path::new(relative).components() {
        match component {
            Component::Normal(_) => saw_normal = true,
            _ => return false,
        }
    }
    saw_normal
}

pub(crate) fn allowed_model_filename(relative: &str) -> bool {
    let lower = relative.to_ascii_lowercase();
    let base = Path::new(relative)
        .file_name()
        .and_then(|n| n.to_str())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    lower.ends_with(".onnx")
        || lower.ends_with(".json")
        || lower.ends_with(".txt")
        || lower.ends_with(".gz")
        || lower.ends_with(".npy")
        || lower.ends_with(".bin")
        || matches!(base.as_str(), "license" | "readme.md" | "sha256sums")
}

fn files_valid_for_layout(files: &[OwnedFile], expected: &[crate::optional_asr::PinnedFile]) -> bool {
    if files.is_empty() || files.len() > 64 {
        return false;
    }
    let mut seen: HashSet<&str> = HashSet::with_capacity(files.len());
    for file in files {
        if file.bytes == 0
            || !is_safe_relative(&file.relative)
            || !allowed_model_filename(&file.relative)
            || !is_hex(&file.sha256, 64, 64)
            || !seen.insert(file.relative.as_str())
        {
            return false;
        }
    }
    // Preserve each runtime's required anchor file while allowing format-head
    // upgrades (such as Phase 10 -> FHv2-T) to add, rename, or remove files.
    let expected_has = |path: &str| expected.iter().any(|f| f.relative == path);
    if expected_has("frontend_assets/config.json") && !seen.contains("frontend_assets/config.json") {
        return false;
    }
    if expected_has("tokens.txt") && !seen.contains("tokens.txt") {
        return false;
    }
    if expected_has("format_head_desktop_int8.onnx")
        && !(seen.contains("format_head_desktop_int8.onnx")
            || seen.contains(crate::punctuation::format_head::FHV2_GRAPH_FILE))
    {
        return false;
    }
    true
}

fn same_pin_set(files: &[OwnedFile], pinned: &[crate::optional_asr::PinnedFile]) -> bool {
    if files.len() != pinned.len() {
        return false;
    }
    pinned.iter().all(|pin| {
        files.iter().any(|f| {
            f.relative == pin.relative
                && f.bytes == pin.bytes
                && f.sha256.eq_ignore_ascii_case(pin.sha256)
        })
    })
}

fn app_meets_min_version(app_version: &str, min_version: &str) -> bool {
    let (Ok(cur), Ok(min)) = (semver::Version::parse(app_version), semver::Version::parse(min_version)) else {
        return false;
    };
    if !min.pre.is_empty() {
        return cur >= min;
    }
    // Prereleases of X.Y.Z (such as 0.28.12-nightly.*) satisfy minAppVersion "0.28.12".
    (cur.major, cur.minor, cur.patch) >= (min.major, min.minor, min.patch)
}

fn clean_note(note: &str) -> Option<String> {
    let trimmed = note.trim();
    if trimmed.is_empty() || trimmed.chars().count() > 280 || trimmed.chars().any(|c| c.is_control()) {
        return None;
    }
    Some(trimmed.to_owned())
}

fn parse_manifest_entries(bytes: &[u8], app_version: &str) -> Result<VerifiedMap, String> {
    let manifest: WireManifest =
        serde_json::from_slice(bytes).map_err(|e| format!("Invalid model manifest JSON: {e}"))?;
    if manifest.schema != 1 {
        return Err(format!("Unsupported model manifest schema {}", manifest.schema));
    }
    let mut out = HashMap::new();
    for (id, entry) in manifest.models {
        let (canonical_id, expected_repo, expected_files, compiled_previous): (
            &'static str,
            &'static str,
            &'static [crate::optional_asr::PinnedFile],
            &'static [crate::optional_asr::Release],
        ) = if let Some(model) = crate::optional_asr::find(&id) {
            (model.id, model.repo, model.files, model.previous)
        } else if id == crate::punctuation_model::FORMAT_HEAD_ID {
            (
                crate::punctuation_model::FORMAT_HEAD_ID,
                "SonoJot/sonojot-format-head-en-v1",
                crate::punctuation_model::FORMAT_HEAD_PINS,
                &[],
            )
        } else {
            continue;
        };
        if let Some(min) = entry.min_app_version.as_deref() {
            if !app_meets_min_version(app_version, min) {
                continue;
            }
        }
        if entry.repo != expected_repo || !is_hex(&entry.revision, 7, 64) {
            continue;
        }
        let Some(note) = clean_note(&entry.note) else {
            continue;
        };
        if !files_valid_for_layout(&entry.files, expected_files) {
            continue;
        }
        // Reject downgrades to an older compiled-in release.
        if compiled_previous.iter().any(|prev| same_pin_set(&entry.files, prev.files)) {
            continue;
        }
        let previous: Vec<OwnedRelease> = entry
            .previous
            .into_iter()
            .filter(|prev| {
                is_hex(&prev.revision, 7, 64)
                    && files_valid_for_layout(&prev.files, expected_files)
                    && !same_pin_set(&prev.files, expected_files)
            })
            .map(|mut prev| {
                prev.revision = prev.revision.to_ascii_lowercase();
                for f in &mut prev.files {
                    f.sha256 = f.sha256.to_ascii_lowercase();
                }
                prev
            })
            .collect();
        // Identical files to compiled-in release with no extra previous history
        // are a no-op; if `previous` carries interim remote releases, retain
        // the entry so users who took an interim remote update before upgrading
        // the app still update cleanly instead of disappearing as not-installed.
        if same_pin_set(&entry.files, expected_files) && previous.is_empty() {
            continue;
        }
        let files = entry
            .files
            .into_iter()
            .map(|mut f| {
                f.sha256 = f.sha256.to_ascii_lowercase();
                f
            })
            .collect();
        out.insert(
            canonical_id.to_owned(),
            RemoteSpeechRelease {
                id: canonical_id,
                repo: expected_repo,
                revision: entry.revision.to_ascii_lowercase(),
                note,
                files,
                previous,
            },
        );
    }
    Ok(out)
}

pub(crate) fn verify_and_parse(
    bytes: &[u8],
    signature_raw: &str,
    pubkey_raw: &str,
    app_version: &str,
) -> Result<VerifiedMap, String> {
    if bytes.len() > MAX_MANIFEST_BYTES {
        return Err("Model manifest exceeds size limit.".into());
    }
    verify_signature(bytes, signature_raw, pubkey_raw)?;
    parse_manifest_entries(bytes, app_version)
}

fn load_verified_from_disk(root: &Path, pubkey_raw: &str, app_version: &str) -> VerifiedMap {
    let manifest_path = root.join(CACHE_FILE);
    let sig_path = root.join(CACHE_SIG_FILE);
    let (Ok(bytes), Ok(sig)) = (fs::read(&manifest_path), fs::read_to_string(&sig_path)) else {
        return HashMap::new();
    };
    verify_and_parse(&bytes, &sig, pubkey_raw, app_version).unwrap_or_default()
}

fn cached_map(root: &Path) -> Arc<VerifiedMap> {
    if let Ok(guard) = cache().lock() {
        if let Some(existing) = guard.get(root) {
            return existing.clone();
        }
    }
    let loaded = configured_pubkey()
        .map(|pubkey| load_verified_from_disk(root, pubkey, env!("CARGO_PKG_VERSION")))
        .unwrap_or_default();
    let arc = Arc::new(loaded);
    if let Ok(mut guard) = cache().lock() {
        if guard.len() >= 32 && !cfg!(test) {
            guard.clear();
        }
        guard.insert(root.to_path_buf(), arc.clone());
    }
    arc
}

/// Active verified remote speech-model update for `id`, if any.
pub(crate) fn active_release(root: &Path, id: &str) -> Option<RemoteSpeechRelease> {
    cached_map(root).get(id).cloned()
}

/// Verify and persist a signed remote model manifest under `root`.
pub(crate) fn install_verified(root: &Path, bytes: &[u8], signature_raw: &str) -> Result<bool, String> {
    let pubkey = configured_pubkey()?;
    install_verified_with(root, bytes, signature_raw, pubkey, env!("CARGO_PKG_VERSION"))
}

fn install_verified_with(
    root: &Path,
    bytes: &[u8],
    signature_raw: &str,
    pubkey_raw: &str,
    app_version: &str,
) -> Result<bool, String> {
    let parsed = verify_and_parse(bytes, signature_raw, pubkey_raw, app_version)?;
    fs::create_dir_all(root).map_err(|e| format!("Cannot create models root: {e}"))?;
    crate::store::atomic_write(&root.join(CACHE_SIG_FILE), signature_raw.trim().as_bytes())?;
    crate::store::atomic_write(&root.join(CACHE_FILE), bytes)?;
    let changed = if let Ok(mut guard) = cache().lock() {
        let same = guard.get(root).is_some_and(|prev| **prev == parsed);
        guard.insert(root.to_path_buf(), Arc::new(parsed));
        !same
    } else {
        true
    };
    Ok(changed)
}

#[cfg(test)]
pub(crate) fn install_test_override(root: &Path, releases: HashMap<String, RemoteSpeechRelease>) {
    if let Ok(mut guard) = cache().lock() {
        guard.insert(root.to_path_buf(), Arc::new(releases));
    }
}

fn fetch_bounded(client: &reqwest::blocking::Client, url: &str, limit: usize) -> Option<Vec<u8>> {
    let response = client.get(url).send().ok()?;
    if !response.status().is_success() {
        return None;
    }
    let mut out = Vec::new();
    let mut limited = response.take((limit + 1) as u64);
    limited.read_to_end(&mut out).ok()?;
    if out.len() > limit {
        return None;
    }
    Some(out)
}

/// Fetch and verify `models/latest.json` (+ `.sig`) from `releases.sonojot.com`.
/// Network errors, 404s, and signature failures fail silently and keep the
/// previously verified cache (or the compiled-in catalog).
pub(crate) fn refresh(root: &Path) -> bool {
    if cfg!(test) || std::env::var_os("SONOJOT_OFFLINE").is_some() {
        return false;
    }
    let Ok(client) = reqwest::blocking::Client::builder()
        .timeout(FETCH_TIMEOUT)
        .redirect(reqwest::redirect::Policy::limited(5))
        .user_agent(format!("SonoJot/{}", env!("CARGO_PKG_VERSION")))
        .build()
    else {
        return false;
    };
    let Some(bytes) = fetch_bounded(&client, MANIFEST_URL, MAX_MANIFEST_BYTES) else {
        return false;
    };
    let Some(sig_bytes) = fetch_bounded(&client, SIGNATURE_URL, MAX_SIG_BYTES) else {
        return false;
    };
    let Ok(sig_text) = String::from_utf8(sig_bytes) else {
        return false;
    };
    install_verified(root, &bytes, &sig_text).unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    // Public verification vector from rust-minisign-verify (no private key).
    const VECTOR_PUBKEY_TEXT: &str = "untrusted comment: minisign public key E7620F1842B4E81F\nRWQf6LRCGA9i53mlYecO4IzT51TGPpvWucNSCh1CBM0QTaLn73Y7GFO3\n";
    const VECTOR_SIG_TEXT: &str = "untrusted comment: signature from minisign secret key\nRUQf6LRCGA9i559r3g7V1qNyJDApGip8MfqcadIgT9CuhV3EMhHoN1mGTkUidF/z7SrlQgXdy8ofjb7bNJJylDOocrCo8KLzZwo=\ntrusted comment: timestamp:1556193335\tfile:test\ny/rUw2y8/hOUYjZU71eHp/Wo1KZ40fGy2VJEDl34XMJM+TX48Ss/17u3IvIfbVR1FkZZSNCisQbuQY+bHwhEBg==\n";

    fn b64(s: &str) -> String {
        base64::engine::general_purpose::STANDARD.encode(s.as_bytes())
    }

    #[test]
    fn configured_pubkey_decodes_from_tauri_config() {
        let key = configured_pubkey().expect("tauri.conf.json pubkey");
        let text = decode_minisign_text(key).expect("decode wrapper");
        minisign_verify::PublicKey::decode(&text).expect("valid minisign public key");
    }

    #[test]
    fn minisign_verification_accepts_valid_and_rejects_tampering() {
        // Both base64-wrapped (Tauri format) and plain minisign text verify.
        verify_signature(b"test", &b64(VECTOR_SIG_TEXT), &b64(VECTOR_PUBKEY_TEXT)).unwrap();
        verify_signature(b"test", VECTOR_SIG_TEXT, VECTOR_PUBKEY_TEXT).unwrap();

        // Payload tampering fails.
        assert!(verify_signature(b"Test", &b64(VECTOR_SIG_TEXT), &b64(VECTOR_PUBKEY_TEXT)).is_err());

        // Wrong public key fails (production key vs test vector signature).
        let prod_key = configured_pubkey().unwrap();
        assert!(verify_signature(b"test", &b64(VECTOR_SIG_TEXT), prod_key).is_err());
    }

    fn desktop_files_with(head_sha: &str, head_bytes: u64) -> serde_json::Value {
        let desktop = crate::optional_asr::find("sonojot-desktop-en-v1").unwrap();
        let entries: Vec<serde_json::Value> = desktop
            .files
            .iter()
            .map(|f| {
                let is_head = f.relative.contains("format_head_desktop");
                serde_json::json!({
                    "relative": f.relative,
                    "bytes": if is_head { head_bytes } else { f.bytes },
                    "sha256": if is_head { head_sha } else { f.sha256 },
                })
            })
            .collect();
        serde_json::Value::Array(entries)
    }

    #[test]
    fn manifest_validation_enforces_repo_layout_version_and_no_downgrade() {
        let desktop = crate::optional_asr::find("sonojot-desktop-en-v1").unwrap();
        let new_sha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        let manifest = serde_json::json!({
            "schema": 1,
            "publishedAt": "2026-12-03T06:00:00Z",
            "models": {
                "sonojot-desktop-en-v1": {
                    "repo": desktop.repo,
                    "revision": "abcdef1234567890abcdef1234567890abcdef12",
                    "note": "Improved number formatting.",
                    "minAppVersion": "0.28.12",
                    "files": desktop_files_with(new_sha, 6_300_000),
                },
                "unknown-future-model": {
                    "repo": "SonoJot/future",
                    "revision": "abcdef1234567890abcdef1234567890abcdef12",
                    "note": "Ignored safely.",
                    "files": [],
                }
            }
        });
        let bytes = serde_json::to_vec(&manifest).unwrap();

        // Older app version skips minAppVersion 0.28.12.
        let older = parse_manifest_entries(&bytes, "0.28.11").unwrap();
        assert!(older.is_empty());

        // Nightly prerelease of 0.28.12 and Stable 0.28.12 both accept it.
        let nightly = parse_manifest_entries(&bytes, "0.28.12-nightly.202612030210").unwrap();
        assert_eq!(nightly.len(), 1);
        assert_eq!(nightly["sonojot-desktop-en-v1"].note, "Improved number formatting.");

        // Repo hijack is rejected.
        let hijacked = serde_json::json!({
            "schema": 1,
            "models": {
                "sonojot-desktop-en-v1": {
                    "repo": "evil/sonojot-desktop-live-en-v1",
                    "revision": "abcdef1234567890abcdef1234567890abcdef12",
                    "note": "Bad repo.",
                    "files": desktop_files_with(new_sha, 6_300_000),
                }
            }
        });
        assert!(parse_manifest_entries(&serde_json::to_vec(&hijacked).unwrap(), "0.28.12").unwrap().is_empty());

        // Path traversal or extra file is rejected.
        let mut bad_files = desktop_files_with(new_sha, 6_300_000);
        bad_files.as_array_mut().unwrap()[0]["relative"] = serde_json::json!("../escape.onnx");
        let traversal = serde_json::json!({
            "schema": 1,
            "models": {
                "sonojot-desktop-en-v1": {
                    "repo": desktop.repo,
                    "revision": "abcdef1234567890abcdef1234567890abcdef12",
                    "note": "Bad path.",
                    "files": bad_files,
                }
            }
        });
        assert!(parse_manifest_entries(&serde_json::to_vec(&traversal).unwrap(), "0.28.12").unwrap().is_empty());

        // Identical files to compiled-in model are a no-op (never re-offered).
        let same = serde_json::json!({
            "schema": 1,
            "models": {
                "sonojot-desktop-en-v1": {
                    "repo": desktop.repo,
                    "revision": desktop.revision,
                    "note": "Same files.",
                    "files": desktop.files.iter().map(|f| serde_json::json!({
                        "relative": f.relative, "bytes": f.bytes, "sha256": f.sha256
                    })).collect::<Vec<_>>(),
                }
            }
        });
        assert!(parse_manifest_entries(&serde_json::to_vec(&same).unwrap(), "0.28.12").unwrap().is_empty());

        // Layout upgrade (e.g. Phase 10 -> FHv2-T adding/renaming files) is accepted
        // while keeping the runtime anchor file intact.
        let mut fhv2_files: Vec<serde_json::Value> = desktop
            .files
            .iter()
            .filter(|f| !f.relative.starts_with("format_head/"))
            .map(|f| serde_json::json!({ "relative": f.relative, "bytes": f.bytes, "sha256": f.sha256 }))
            .collect();
        fhv2_files.push(serde_json::json!({
            "relative": "format_head/fhv2_text_dyn_int8.onnx",
            "bytes": 2_900_000,
            "sha256": new_sha,
        }));
        fhv2_files.push(serde_json::json!({
            "relative": "format_head/inference_recipe.json",
            "bytes": 4_200,
            "sha256": new_sha,
        }));
        let layout_upgrade = serde_json::json!({
            "schema": 1,
            "models": {
                "sonojot-desktop-en-v1": {
                    "repo": desktop.repo,
                    "revision": "abcdef1234567890abcdef1234567890abcdef12",
                    "note": "Upgrades bundled formatting to FHv2-T.",
                    "files": fhv2_files,
                },
                "sonojot-format-head-en-v1": {
                    "repo": "SonoJot/sonojot-format-head-en-v1",
                    "revision": "abcdef1234567890abcdef1234567890abcdef12",
                    "note": "Sharper punctuation.",
                    "files": [
                        { "relative": "fhv2_text_dyn_int8.onnx", "bytes": 2_900_000, "sha256": new_sha },
                        { "relative": "inference_recipe.json", "bytes": 4_200, "sha256": new_sha }
                    ],
                }
            }
        });
        let upgraded = parse_manifest_entries(&serde_json::to_vec(&layout_upgrade).unwrap(), "0.28.14").unwrap();
        assert!(upgraded.contains_key("sonojot-desktop-en-v1"));
        assert!(upgraded.contains_key("sonojot-format-head-en-v1"));
    }

    #[test]
    fn disk_cache_rejects_tampered_manifest() {
        let root = std::env::temp_dir().join(format!("remote-models-tamper-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join(CACHE_FILE), b"{\"schema\":1,\"models\":{}}").unwrap();
        fs::write(root.join(CACHE_SIG_FILE), b64(VECTOR_SIG_TEXT)).unwrap();
        let loaded = load_verified_from_disk(&root, &b64(VECTOR_PUBKEY_TEXT), "0.28.12");
        assert!(loaded.is_empty());
        let _ = fs::remove_dir_all(&root);
    }
}
