//! In-place model updates. A model keeps its id (the family the user chose,
//! which settings and assignments point to) while the files underneath move to
//! a newer release. Nothing is re-chosen or re-assigned.
//!
//! - Speech models (`optional_asr`) list their earlier releases. Files from an
//!   earlier release stay "installed" and keep working; the update downloads
//!   only the files that changed into a staging folder (resuming after a
//!   failed connection), verifies them by hash, waits until SonoJot is idle,
//!   test-loads them in the speech runtime, and then swaps folders. The old
//!   files are deleted after the swap. Large downloads ask first.
//! - Cleanup (`punctuation_model`) packages are versioned folders and the
//!   newest verified one is used automatically. The newest published package
//!   downloads in the background when an older one is installed, is test-loaded
//!   in the cleanup helper when idle, and only then are the older published
//!   packages removed. If it cannot load, it is removed and the old one stays.
//!
//! Models the user added themselves, local test packages and catalogs without
//! an earlier release are never touched.

use crate::model_verification::Check;
use crate::optional_asr::{self, InstalledRelease, OptionalModel, Release, SpeechRelease, SpeechTarget};
use crate::punctuation_model::Package;
use crate::remote_models::{FilePin, OwnedFile};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Condvar, Mutex, OnceLock,
    },
    time::Duration,
};

const STATE_FILE: &str = ".sonojot-model-updates.json";
const FIRST_CHECK: Duration = Duration::from_secs(45);
const CHECK_EVERY: Duration = Duration::from_secs(30 * 60);
const IDLE_POLL: Duration = Duration::from_secs(5);

pub(crate) const DOWNLOAD_STOPPED: &str = "The download stopped. SonoJot will try again later.";
pub(crate) const NOT_LOADED: &str = "The update did not load on this computer. SonoJot kept the current version.";

/// One update the user can see (or that runs by itself).
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelUpdate {
    /// The model id after the update: the same id for speech models.
    pub id: String,
    /// Installed model ids this update replaces (rows that show it).
    pub replaces: Vec<String>,
    pub name: String,
    pub note: String,
    pub download_bytes: u64,
    /// Runs without asking (small built-in models).
    pub automatic: bool,
    /// available | queued | downloading | waiting | installing | failed
    pub state: String,
    pub downloaded_bytes: u64,
    pub error: Option<String>,
}

#[derive(Clone)]
pub(crate) enum Plan {
    Speech { target: SpeechTarget, from: SpeechRelease },
    Cleanup { to: Package, from: Vec<Package> },
}

impl Plan {
    pub(crate) fn id(&self) -> &'static str {
        match self {
            Plan::Speech { target, .. } => target.id,
            Plan::Cleanup { to, .. } => to.id(),
        }
    }

    fn automatic(&self) -> bool {
        matches!(self, Plan::Cleanup { .. })
    }

    /// What a failure is remembered against: the target files.
    fn key(&self, root: &Path) -> String {
        match self {
            Plan::Speech { target, .. } => {
                let tag = if !target.revision.is_empty() {
                    &target.revision[..target.revision.len().min(16)]
                } else {
                    target.files.first().map_or("", |file| &file.sha256[..file.sha256.len().min(16)])
                };
                format!("{}@{tag}", target.id)
            }
            Plan::Cleanup { to, .. } => {
                if let Some(remote) = (*to == Package::FormatHead)
                    .then(|| crate::remote_models::active_release(root, crate::punctuation_model::FORMAT_HEAD_ID))
                    .flatten()
                {
                    let tag = &remote.revision[..remote.revision.len().min(16)];
                    format!("{}@{tag}", to.id())
                } else {
                    to.id().into()
                }
            }
        }
    }

    fn replaces(&self) -> Vec<String> {
        match self {
            Plan::Speech { target, .. } => vec![target.id.into()],
            Plan::Cleanup { to, from } => {
                if from.is_empty() {
                    vec![to.id().into()]
                } else {
                    from.iter().map(|package| package.id().into()).collect()
                }
            }
        }
    }

    fn name(&self) -> &'static str {
        match self {
            Plan::Speech { target, .. } => target.name,
            Plan::Cleanup { to, .. } => to.name(),
        }
    }

    #[cfg(test)]
    fn note(&self) -> &str {
        match self {
            Plan::Speech { target, .. } => &target.update_note,
            Plan::Cleanup { to, .. } => to.update_note(),
        }
    }

    fn note_for(&self, root: &Path) -> String {
        match self {
            Plan::Speech { target, .. } => target.update_note.clone(),
            Plan::Cleanup { to, .. } => to.effective_update_note(root),
        }
    }

    fn download_bytes(&self, root: &Path, check: Check) -> u64 {
        match self {
            Plan::Speech { target, from } => changed_target_files(target, from).map(|file| file.bytes).sum(),
            Plan::Cleanup { to, .. } => {
                if to.model_status(root, check).ready() && !to.needs_remote_update(root, check) {
                    0
                } else {
                    to.effective_download_bytes(root, check)
                }
            }
        }
    }
}

/// Files of the target release that the installed one does not already have.
fn changed_target_files<'a>(target: &'a SpeechTarget, from: &'a SpeechRelease) -> impl Iterator<Item = &'a OwnedFile> + 'a {
    target.files.iter().filter(move |file| reusable_owned(from, file).is_none())
}

fn reusable_owned<'a>(from: &'a SpeechRelease, file: &OwnedFile) -> Option<&'a OwnedFile> {
    from.files.iter().find(|old| {
        old.relative == file.relative
            && old.sha256.eq_ignore_ascii_case(&file.sha256)
            && old.bytes == file.bytes
    })
}

#[cfg(test)]
fn changed_files<'a>(model: &'a OptionalModel, from: &'a Release) -> impl Iterator<Item = &'a crate::optional_asr::PinnedFile> + 'a {
    model.files.iter().filter(move |file| {
        !from.files.iter().any(|old| {
            old.relative == file.relative
                && old.sha256.eq_ignore_ascii_case(file.sha256)
                && old.bytes == file.bytes
        })
    })
}

/// Every update that applies to what is installed under `root` right now.
pub(crate) fn plans(root: &Path, check: Check) -> Vec<Plan> {
    let mut out = Vec::new();
    for model in optional_asr::catalog() {
        let target = optional_asr::effective_target(root, model);
        if model.previous.is_empty() && target.revision == model.revision {
            continue;
        }
        if !optional_asr::target_obtainable(&target) {
            continue;
        }
        if let InstalledRelease::Previous(from) = optional_asr::installed_release(root, model, check) {
            out.push(Plan::Speech { target, from });
        }
    }
    if let Some(plan) = cleanup_plan(root, check) {
        out.push(plan);
    }
    out
}

fn cleanup_plan(root: &Path, check: Check) -> Option<Plan> {
    if !crate::diarization_model::AVAILABLE {
        return None;
    }
    if let Some(plan) = cleanup_plan_with(&|package| package.model_status(root, check).ready()) {
        return Some(plan);
    }
    let to = Package::offered();
    if to.needs_remote_update(root, check) {
        return Some(Plan::Cleanup { to, from: Vec::new() });
    }
    None
}

fn cleanup_plan_with(ready: &dyn Fn(Package) -> bool) -> Option<Plan> {
    let to = Package::offered();
    if !to.released() {
        return None;
    }
    // Only SonoJot's own published packages older than the offered one; local
    // test packages and anything unpublished are left alone.
    let older = Package::NEWEST_FIRST.into_iter().skip_while(|package| *package != to).skip(1);
    let from: Vec<Package> = older.filter(|package| package.released() && ready(*package)).collect();
    (!from.is_empty()).then_some(Plan::Cleanup { to, from })
}

// ---------------------------------------------------------------------------
// Running an update. The hooks are the outside world, so tests can drive it.
// ---------------------------------------------------------------------------

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Failure {
    /// Connection or disk trouble: keep the old version, try again later.
    Retry(String),
    /// The new files did not verify or load: keep the old version for good.
    Rejected(String),
    Cancelled,
}

pub(crate) struct Hooks<'a> {
    /// SonoJot is not recording, processing or installing, and this model is not running.
    pub idle: &'a dyn Fn(&str) -> bool,
    /// Make sure no recognizer holds this model's files. False: try again shortly.
    pub release_speech: &'a dyn Fn(&str) -> bool,
    /// Load and run the staged model. The path is a models root of its own
    /// (`optional/<id>/` holds the verified new files), so the real recognition
    /// worker can open it exactly as it opens an installed model.
    pub probe_speech: &'a dyn Fn(&str, &Path) -> Result<(), String>,
    pub probe_cleanup: &'a dyn Fn(Package) -> Result<(), String>,
    pub fetch: &'a dyn Fn(&str, &Path, FilePin<'_>, &AtomicBool, &dyn Fn(u64, u64)) -> Result<(), String>,
    pub install_cleanup: &'a dyn Fn(Package, &AtomicBool, &dyn Fn(u64, u64)) -> Result<(), String>,
    pub cleanup_ready: &'a dyn Fn(Package) -> bool,
    /// Pause between idle checks. False when cancelled.
    pub pause: &'a dyn Fn(&AtomicBool) -> bool,
    pub phase: &'a dyn Fn(&'static str),
}

/// A throwaway models root for one update; the new files sit in
/// `optional/<id>/` inside it.
fn staging_dir_for(root: &Path, target: &SpeechTarget) -> PathBuf {
    let tag = if target.revision.is_empty() {
        target.files.first().map_or("dev", |file| &file.sha256[..file.sha256.len().min(12)])
    } else {
        &target.revision[..target.revision.len().min(12)]
    };
    optional_asr::optional_root(root).join(format!(".update-{}-{tag}", target.id))
}

#[cfg(test)]
fn staging_dir(root: &Path, model: &'static OptionalModel) -> PathBuf {
    staging_dir_for(root, &SpeechTarget::from_model(model))
}

fn remove_stale_staging(root: &Path, keep: &[PathBuf]) {
    let Ok(entries) = fs::read_dir(optional_asr::optional_root(root)) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name();
        if name.to_string_lossy().starts_with(".update-") && !keep.contains(&path) && path.is_dir() {
            if optional_asr::ensure_within(root, &path).is_ok() {
                let _ = fs::remove_dir_all(&path);
            }
        }
    }
}

#[cfg(test)]
pub(crate) fn update_speech(
    root: &Path,
    model: &'static OptionalModel,
    from: &'static Release,
    cancel: &AtomicBool,
    progress: &dyn Fn(u64, u64),
    hooks: &Hooks<'_>,
) -> Result<(), Failure> {
    update_speech_target(
        root,
        &SpeechTarget::from_model(model),
        &SpeechRelease::from_release(from),
        cancel,
        progress,
        hooks,
    )
}

pub(crate) fn update_speech_target(
    root: &Path,
    target_model: &SpeechTarget,
    from: &SpeechRelease,
    cancel: &AtomicBool,
    progress: &dyn Fn(u64, u64),
    hooks: &Hooks<'_>,
) -> Result<(), Failure> {
    let dest = optional_asr::model_dir(root, target_model.id);
    let probe_root = staging_dir_for(root, target_model);
    let staging = optional_asr::model_dir(&probe_root, target_model.id);
    let retry = |e: String| Failure::Retry(e);
    fs::create_dir_all(&staging).map_err(|e| retry(format!("Cannot prepare the update folder: {e}")))?;
    optional_asr::ensure_within(root, &staging).map_err(retry)?;
    let total: u64 = changed_target_files(target_model, from).map(|file| file.bytes).sum();
    let mut done = 0u64;
    progress(0, total);
    (hooks.phase)("downloading");
    for file in &target_model.files {
        if cancel.load(Ordering::Acquire) {
            return Err(Failure::Cancelled);
        }
        let target = staging.join(&file.relative);
        let pin = file.as_pin();
        if optional_asr::pin_matches(&target, pin).unwrap_or(false) {
            if reusable_owned(from, file).is_none() {
                done += file.bytes;
            }
            continue;
        }
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| retry(format!("Cannot prepare {}: {e}", file.relative)))?;
        }
        if reusable_owned(from, file).is_some() {
            // Unchanged between releases: copy it from the installed folder.
            fs::copy(dest.join(&file.relative), &target)
                .map_err(|e| retry(format!("Cannot copy {}: {e}", file.relative)))?;
            if !optional_asr::pin_matches(&target, pin).unwrap_or(false) {
                let _ = fs::remove_file(&target);
                return Err(retry(format!("The installed {} changed. Try again later.", file.relative)));
            }
            continue;
        }
        let url = optional_asr::download_url_for(
            target_model.repo,
            &target_model.revision,
            target_model.id,
            &file.relative,
        )
        .ok_or_else(|| retry(optional_asr::UNPUBLISHED.into()))?;
        let part = staging.join(format!("{}.part", file.relative));
        let base = done;
        (hooks.fetch)(&url, &part, pin, cancel, &|got, _| progress(base + got.min(file.bytes), total)).map_err(
            |e| {
                if cancel.load(Ordering::Acquire) {
                    Failure::Cancelled
                } else if e.contains("checksum") {
                    Failure::Rejected(e)
                } else {
                    Failure::Retry(e)
                }
            },
        )?;
        fs::rename(&part, &target).map_err(|e| retry(format!("Cannot stage {}: {e}", file.relative)))?;
        done += file.bytes;
        progress(done, total);
    }
    // Every staged file is checked against the new pins before anything else.
    for file in &target_model.files {
        if !optional_asr::pin_matches(&staging.join(&file.relative), file.as_pin()).unwrap_or(false) {
            let _ = fs::remove_dir_all(&probe_root);
            return Err(Failure::Rejected(format!("The downloaded {} did not match its pinned checksum.", file.relative)));
        }
    }
    loop {
        (hooks.phase)("waiting");
        if !dest.is_dir() {
            // Removed meanwhile: nothing to update.
            let _ = fs::remove_dir_all(&probe_root);
            return Err(Failure::Cancelled);
        }
        if (hooks.idle)(target_model.id) && (hooks.release_speech)(target_model.id) {
            (hooks.phase)("installing");
            if let Err(error) = (hooks.probe_speech)(target_model.id, &probe_root) {
                let _ = fs::remove_dir_all(&probe_root);
                return Err(Failure::Rejected(format!("{NOT_LOADED} ({error})")));
            }
            // Same guard as installs and removals; busy means try again shortly.
            if let Ok(_gate) = optional_asr::try_install_gate() {
                if (hooks.idle)(target_model.id) && (hooks.release_speech)(target_model.id) {
                    let _activity = crate::resource_manager::begin_update_activity(
                        crate::resource_manager::UpdateActivity::Models,
                    )
                    .map_err(retry)?;
                    optional_asr::transactional_activate(root, &staging, &dest, "speech model").map_err(retry)?;
                    let _ = fs::remove_dir_all(&probe_root);
                    // Verify at the final path now, so the next dictation does not hash.
                    Check::Blocking.owned_files(root, &dest, &target_model.files);
                    crate::model_manager::invalidate_sizes();
                    return Ok(());
                }
            }
        }
        if !(hooks.pause)(cancel) {
            return Err(Failure::Cancelled);
        }
    }
}

pub(crate) fn update_cleanup(
    root: &Path,
    to: Package,
    from: &[Package],
    cancel: &AtomicBool,
    progress: &dyn Fn(u64, u64),
    hooks: &Hooks<'_>,
) -> Result<(), Failure> {
    let in_place = to.needs_remote_update(root, Check::Blocking);
    if in_place {
        // Wait for idle before replacing an installed standalone format head,
        // backing up the working copy so a failed download or probe restores it.
        loop {
            (hooks.phase)("waiting");
            if (hooks.idle)(to.id()) {
                if let Ok(_gate) = optional_asr::try_install_gate() {
                    if (hooks.idle)(to.id()) {
                        let _activity = crate::resource_manager::begin_update_activity(
                            crate::resource_manager::UpdateActivity::Models,
                        )
                        .map_err(Failure::Retry)?;
                        crate::punctuation::release_cached();
                        let dest = to.path(root);
                        let parent = dest.parent().ok_or_else(|| Failure::Retry("Invalid punctuation folder.".into()))?;
                        let backup = parent.join(format!(".backup-{}-{}", to.id(), crate::store::new_id()));
                        let had_existing = dest.is_dir();
                        if had_existing {
                            fs::rename(&dest, &backup)
                                .map_err(|e| Failure::Retry(format!("Cannot back up formatting package: {e}")))?;
                        }
                        (hooks.phase)("downloading");
                        if let Err(e) = (hooks.install_cleanup)(to, cancel, progress) {
                            remove_package(root, to);
                            if had_existing {
                                let _ = fs::rename(&backup, &dest);
                            }
                            return Err(if cancel.load(Ordering::Acquire) {
                                Failure::Cancelled
                            } else if e.contains("checksum") {
                                Failure::Rejected(e)
                            } else {
                                Failure::Retry(e)
                            });
                        }
                        (hooks.phase)("installing");
                        if let Err(error) = (hooks.probe_cleanup)(to) {
                            crate::punctuation::release_cached();
                            remove_package(root, to);
                            if had_existing {
                                let _ = fs::rename(&backup, &dest);
                            }
                            return Err(Failure::Rejected(format!("{NOT_LOADED} ({error})")));
                        }
                        if had_existing && backup.is_dir() {
                            let _ = fs::remove_dir_all(&backup);
                        }
                        for package in from {
                            remove_package(root, *package);
                        }
                        crate::model_manager::invalidate_sizes();
                        return Ok(());
                    }
                }
            }
            if !(hooks.pause)(cancel) {
                return Err(Failure::Cancelled);
            }
        }
    }
    let fresh = !(hooks.cleanup_ready)(to);
    if fresh {
        (hooks.phase)("downloading");
        (hooks.install_cleanup)(to, cancel, progress).map_err(|e| {
            if cancel.load(Ordering::Acquire) {
                Failure::Cancelled
            } else if e.contains("checksum") {
                Failure::Rejected(e)
            } else {
                Failure::Retry(e)
            }
        })?;
    }
    loop {
        (hooks.phase)("waiting");
        if (hooks.idle)(to.id()) {
            (hooks.phase)("installing");
            if let Err(error) = (hooks.probe_cleanup)(to) {
                // A package this update brought in goes; the old one keeps working.
                if fresh {
                    crate::punctuation::release_cached();
                    remove_package(root, to);
                }
                return Err(Failure::Rejected(format!("{NOT_LOADED} ({error})")));
            }
            if let Ok(_gate) = optional_asr::try_install_gate() {
                if (hooks.idle)(to.id()) {
                    let _activity = crate::resource_manager::begin_update_activity(
                        crate::resource_manager::UpdateActivity::Models,
                    )
                    .map_err(|e| Failure::Retry(e))?;
                    crate::punctuation::release_cached();
                    for package in from {
                        remove_package(root, *package);
                    }
                    crate::model_manager::invalidate_sizes();
                    return Ok(());
                }
            }
        }
        if !(hooks.pause)(cancel) {
            return Err(Failure::Cancelled);
        }
    }
}

fn remove_package(root: &Path, package: Package) {
    let dest = package.path(root);
    let parent = root.join("punctuation");
    if dest.is_dir()
        && optional_asr::ensure_within(root, &parent).is_ok()
        && optional_asr::ensure_within(&parent, &dest).is_ok()
    {
        let _ = fs::remove_dir_all(&dest);
    }
    crate::resource_manager::note_model_removed(package.id());
}

// ---------------------------------------------------------------------------
// Remembered rejections, so a build that cannot load here is not fetched again
// on every start. A new app version tries again.
// ---------------------------------------------------------------------------

#[derive(Default, Serialize, Deserialize)]
struct Remembered {
    #[serde(default)]
    rejected: Vec<String>,
    #[serde(default)]
    notified: Vec<String>,
}

fn remembered_key(root: &Path, plan: &Plan) -> String {
    format!("{}@{}", plan.key(root), env!("CARGO_PKG_VERSION"))
}

fn load_remembered(root: &Path) -> Remembered {
    fs::read(root.join(STATE_FILE))
        .ok()
        .filter(|bytes| bytes.len() < 64 * 1024)
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

fn save_remembered(root: &Path, state: &Remembered) {
    if let Ok(bytes) = serde_json::to_vec(state) {
        let _ = crate::store::atomic_write(&root.join(STATE_FILE), &bytes);
    }
}

fn remember_rejection(root: &Path, plan: &Plan) {
    let mut state = load_remembered(root);
    let key = remembered_key(root, plan);
    if !state.rejected.contains(&key) {
        state.rejected.push(key);
        state.rejected.retain(|item| item.ends_with(env!("CARGO_PKG_VERSION")));
        save_remembered(root, &state);
    }
}

fn rejected(root: &Path, plan: &Plan) -> bool {
    load_remembered(root).rejected.contains(&remembered_key(root, plan))
}

/// Deliver one native OS notification per newly discovered non-automatic speech
/// model update (keyed by target release hash so relaunches never repeat).
fn notify_available_model_updates_with(
    root: &Path,
    available: &[(String, String, String)],
    sync_test: bool,
    send: impl FnOnce(&str, &str) -> Result<(), String>,
) -> bool {
    if sync_test || available.is_empty() {
        return false;
    }
    let mut state = load_remembered(root);
    let unseen: Vec<&(String, String, String)> = available
        .iter()
        .filter(|(key, _, _)| !state.notified.contains(key))
        .collect();
    if unseen.is_empty() {
        return false;
    }
    let (title, body) = if unseen.len() == 1 {
        let (_, name, note) = unseen[0];
        let body = if note.trim().is_empty() {
            format!("{name} has an update ready in SonoJot.")
        } else {
            format!("{name} has an update. {}", note.trim())
        };
        ("Model update available".to_string(), body)
    } else {
        let names: Vec<&str> = unseen.iter().map(|(_, name, _)| name.as_str()).collect();
        (
            "Model updates available".to_string(),
            format!("Updates are ready for {}. Open SonoJot to update.", names.join(", ")),
        )
    };
    if send(&title, &body).is_err() {
        return false;
    }
    for (key, _, _) in unseen {
        if !state.notified.contains(key) {
            state.notified.push(key.clone());
        }
    }
    if state.notified.len() > 64 {
        let drain = state.notified.len() - 64;
        state.notified.drain(..drain);
    }
    save_remembered(root, &state);
    true
}

fn notify_available_model_updates(app: &tauri::AppHandle, root: &Path, all: &[Plan]) {
    let available: Vec<(String, String, String)> = all
        .iter()
        .filter(|plan| !plan.automatic() && plan.download_bytes(root, Check::Background) > 0)
        .map(|plan| (plan.key(root), plan.name().to_string(), plan.note_for(root)))
        .collect();
    let _ = notify_available_model_updates_with(root, &available, crate::flavor::SYNC_TEST, |title, body| {
        use tauri_plugin_notification::NotificationExt;
        app.notification()
            .builder()
            .title(title)
            .body(body)
            .show()
            .map_err(|_| "System notification is unavailable.".to_string())
    });
}

fn emit_updates_changed(app: &tauri::AppHandle) {
    use tauri::Emitter;
    let _ = app.emit("model-updates-changed", ());
}

/// Count of user-visible model updates currently waiting or needing attention.
pub(crate) fn pending_user_count(root: &Path) -> usize {
    list(root)
        .into_iter()
        .filter(|update| !update.automatic || update.state == "failed")
        .count()
}

// ---------------------------------------------------------------------------
// Background worker and the job table the UI reads.
// ---------------------------------------------------------------------------

struct Job {
    state: &'static str,
    downloaded: u64,
    total: u64,
    error: Option<String>,
    cancel: Arc<AtomicBool>,
}

fn jobs() -> &'static Mutex<HashMap<String, Job>> {
    static JOBS: OnceLock<Mutex<HashMap<String, Job>>> = OnceLock::new();
    JOBS.get_or_init(Default::default)
}

fn approved() -> &'static Mutex<HashSet<String>> {
    static APPROVED: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    APPROVED.get_or_init(Default::default)
}

fn wake() -> &'static (Mutex<bool>, Condvar) {
    static WAKE: OnceLock<(Mutex<bool>, Condvar)> = OnceLock::new();
    WAKE.get_or_init(|| (Mutex::new(false), Condvar::new()))
}

fn signal() {
    let (flag, condvar) = wake();
    if let Ok(mut flag) = flag.lock() {
        *flag = true;
        condvar.notify_all();
    }
}

/// Wake the background model-update loop immediately (for example after an
/// explicit Check now in Settings > Updates).
pub(crate) fn trigger_check() {
    signal();
}

/// Sleep up to `limit`, returning early when an update was requested.
fn sleep_or_wake(limit: Duration) {
    let (flag, condvar) = wake();
    let Ok(guard) = flag.lock() else { return };
    let (mut guard, _) = condvar
        .wait_timeout_while(guard, limit, |woken| !*woken)
        .unwrap_or_else(|e| e.into_inner());
    *guard = false;
}

fn set_job(id: &str, update: impl FnOnce(&mut Job)) {
    if let Ok(mut jobs) = jobs().lock() {
        if let Some(job) = jobs.get_mut(id) {
            update(job);
        }
    }
}

/// What the UI shows: every applicable update with its job state. Plans that
/// only tidy up (nothing to download) are not listed.
pub(crate) fn list(root: &Path) -> Vec<ModelUpdate> {
    let jobs = jobs().lock().ok();
    let approved = approved().lock().ok();
    plans(root, Check::Background)
        .into_iter()
        .filter_map(|plan| {
            let bytes = plan.download_bytes(root, Check::Background);
            let job = jobs.as_ref().and_then(|jobs| jobs.get(plan.id()));
            if bytes == 0 && job.is_none() {
                return None;
            }
            let queued = approved.as_ref().is_some_and(|set| set.contains(plan.id()));
            let (state, downloaded, error) = match job {
                Some(job) => (job.state, job.downloaded, job.error.clone()),
                None if queued => ("queued", 0, None),
                None => ("available", 0, None),
            };
            Some(ModelUpdate {
                id: plan.id().into(),
                replaces: plan.replaces(),
                name: plan.name().into(),
                note: plan.note_for(root),
                download_bytes: bytes,
                automatic: plan.automatic(),
                state: state.into(),
                downloaded_bytes: downloaded,
                error,
            })
        })
        .collect()
}

pub(crate) fn approve(root: &Path, id: Option<&str>) {
    if let Ok(mut set) = approved().lock() {
        for plan in plans(root, Check::Background) {
            if id.is_none_or(|id| id == plan.id()) {
                set.insert(plan.id().into());
            }
        }
    }
    if let Ok(mut jobs) = jobs().lock() {
        // "Try again" clears a shown failure.
        jobs.retain(|key, job| !(job.state == "failed" && id.is_none_or(|id| id == key)));
    }
    signal();
}

pub(crate) fn cancel(id: &str) {
    if let Ok(mut set) = approved().lock() {
        set.remove(id);
    }
    if let Ok(jobs) = jobs().lock() {
        if let Some(job) = jobs.get(id) {
            job.cancel.store(true, Ordering::Release);
        }
    }
    signal();
}

pub(crate) fn start(runtime: &Arc<crate::app::Runtime>, app: &tauri::AppHandle) {
    let weak = Arc::downgrade(runtime);
    let app = app.clone();
    let _ = std::thread::Builder::new().name("model-updates".into()).spawn(move || {
        sleep_or_wake(FIRST_CHECK);
        loop {
            let Some(runtime) = weak.upgrade() else { break };
            let ready = !crate::onboarding::needs_setup(&runtime)
                && runtime.snapshot().is_ok_and(|s| crate::onboarding::terms_accepted(&s.settings));
            if ready {
                tick(&runtime, &app);
            }
            drop(runtime);
            sleep_or_wake(CHECK_EVERY);
        }
    });
}

fn tick(runtime: &Arc<crate::app::Runtime>, app: &tauri::AppHandle) {
    let root = runtime.models_root.clone();
    let _ = crate::remote_models::refresh(&root);
    let all = plans(&root, Check::Blocking);
    let keep: Vec<PathBuf> = all
        .iter()
        .filter_map(|plan| match plan {
            Plan::Speech { target, .. } => Some(staging_dir_for(&root, target)),
            Plan::Cleanup { .. } => None,
        })
        .collect();
    remove_stale_staging(&root, &keep);
    notify_available_model_updates(app, &root, &all);
    emit_updates_changed(app);
    crate::refresh_tray_updates(app, runtime);
    for plan in all {
        let id = plan.id();
        let asked = approved().lock().is_ok_and(|set| set.contains(id));
        let silent_tidy = plan.automatic() && plan.download_bytes(&root, Check::Blocking) == 0;
        if !(asked || (plan.automatic() && (silent_tidy || !rejected(&root, &plan)))) {
            continue;
        }
        let cancel = Arc::new(AtomicBool::new(false));
        if let Ok(mut jobs) = jobs().lock() {
            jobs.insert(
                id.into(),
                Job { state: "downloading", downloaded: 0, total: 0, error: None, cancel: cancel.clone() },
            );
        }
        let progress_id = id.to_owned();
        let progress = move |done: u64, total: u64| {
            set_job(&progress_id, |job| {
                job.downloaded = done;
                job.total = total;
            });
        };
        let phase_id = id.to_owned();
        let phase_app = app.clone();
        let phase = move |state: &'static str| {
            set_job(&phase_id, |job| job.state = state);
            emit_updates_changed(&phase_app);
        };
        let models_root = root.clone();
        let snapshot_runtime = runtime.clone();
        let idle = move |id: &str| {
            snapshot_runtime.snapshot().is_ok_and(|s| crate::model_manager::require_idle_snapshot(&s).is_ok())
                && !crate::model_manager::install_in_progress()
                && !crate::resource_manager::is_model_active(id)
        };
        let release_speech = |id: &str| {
            let (active, loaded) = crate::resource_manager::model_state_blocking(id);
            if active {
                return false;
            }
            // Release any warm punctuation worker so open handles to a bundled
            // format head do not block transactional folder swaps on Windows.
            crate::punctuation::release_cached();
            if !loaded || !crate::resource_manager::request_asr_release() {
                return true;
            }
            crate::resource_manager::await_asr_release(&AtomicBool::new(false), Duration::from_secs(10)).is_ok()
        };
        let runtime_root = root.clone();
        let probe_speech = move |id: &str, staged: &Path| probe_speech_in_worker(&runtime_root, id, staged);
        let cleanup_root = root.clone();
        let probe_cleanup = move |to: Package| probe_cleanup(&cleanup_root, to);
        let fetch = |url: &str, dest: &Path, file: FilePin<'_>, cancel: &AtomicBool, progress: &dyn Fn(u64, u64)| {
            optional_asr::download_resumable(url, dest, file.bytes, file.sha256, "speech model", cancel, progress)
        };
        let install_root = root.clone();
        let install_cleanup = move |to: Package, cancel: &AtomicBool, progress: &dyn Fn(u64, u64)| {
            crate::punctuation_model::install_package(&install_root, to, cancel, progress, &|| {})
        };
        let ready_root = root.clone();
        let cleanup_ready = move |package: Package| package.model_status(&ready_root, Check::Blocking).ready();
        let pause = |cancel: &AtomicBool| {
            sleep_or_wake(IDLE_POLL);
            !cancel.load(Ordering::Acquire)
        };
        let hooks = Hooks {
            idle: &idle,
            release_speech: &release_speech,
            probe_speech: &probe_speech,
            probe_cleanup: &probe_cleanup,
            fetch: &fetch,
            install_cleanup: &install_cleanup,
            cleanup_ready: &cleanup_ready,
            pause: &pause,
            phase: &phase,
        };
        let result = match &plan {
            Plan::Speech { target, from } => update_speech_target(&models_root, target, from, &cancel, &progress, &hooks),
            Plan::Cleanup { to, from } => update_cleanup(&models_root, *to, from, &cancel, &progress, &hooks),
        };
        let mut drop_job = true;
        match result {
            Ok(()) => {
                if let Ok(mut set) = approved().lock() {
                    set.remove(id);
                }
                crate::recognition_diagnostics::event("model-update-installed", id, 0, 0, 0, 0);
            }
            Err(Failure::Cancelled) => {
                if let Plan::Speech { target, .. } = &plan {
                    let _ = fs::remove_dir_all(staging_dir_for(&root, target));
                }
            }
            Err(Failure::Retry(error)) => {
                // Automatic updates stay quiet offline; asked-for ones say so and retry later.
                crate::recognition_diagnostics::event("model-update-retry", id, 0, 0, 0, 0);
                if asked {
                    drop_job = false;
                    let _ = error;
                    set_job(id, |job| {
                        job.state = "failed";
                        job.error = Some(DOWNLOAD_STOPPED.into());
                    });
                }
            }
            Err(Failure::Rejected(error)) => {
                crate::recognition_diagnostics::event("model-update-rejected", id, 0, 0, 0, 0);
                remember_rejection(&root, &plan);
                if let Ok(mut set) = approved().lock() {
                    set.remove(id);
                }
                drop_job = false;
                let message = error.split(" (").next().unwrap_or(NOT_LOADED).to_owned();
                set_job(id, |job| {
                    job.state = "failed";
                    job.error = Some(if message.contains("checksum") {
                        "The update did not download correctly. SonoJot kept the current version.".into()
                    } else {
                        message
                    });
                });
            }
        }
        if drop_job {
            if let Ok(mut jobs) = jobs().lock() {
                jobs.remove(id);
            }
        }
        let _ = optional_asr::refresh_snapshot(app, runtime);
        emit_updates_changed(app);
        crate::refresh_tray_updates(app, runtime);
    }
    // If another model was approved while an update was running (and its WAKE
    // signal was consumed by IDLE_POLL), schedule an immediate follow-up pass.
    if approved().lock().is_ok_and(|set| !set.is_empty()) {
        signal();
    }
}

fn link_or_copy(source: &Path, target: &Path) -> Result<(), String> {
    if target.exists() {
        return Ok(());
    }
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Cannot prepare the test runtime: {e}"))?;
    }
    if fs::hard_link(source, target).is_err() {
        fs::copy(source, target).map_err(|e| format!("Cannot prepare the test runtime: {e}"))?;
    }
    Ok(())
}

/// Borrow the installed speech runtimes into the throwaway probe root.
/// On macOS, Granite CTC speech models load ONNX Runtime from the shared
/// `optional_asr::runtime_dir` (separate from `sherpa_runtime_dir` on Mac) or
/// from the speaker-diarization package folder when present.
pub(crate) fn stage_probe_runtimes(root: &Path, staged: &Path, macos: bool) -> Result<(), String> {
    let from = optional_asr::sherpa_runtime_dir(root);
    let to = optional_asr::sherpa_runtime_dir(staged);
    fs::create_dir_all(&to).map_err(|e| format!("Cannot prepare the test runtime: {e}"))?;
    for file in optional_asr::RUNTIME_FILES {
        link_or_copy(&from.join(file.relative), &to.join(file.relative))?;
    }
    if macos {
        for (src_dir, dst_dir) in [
            (optional_asr::runtime_dir(root), optional_asr::runtime_dir(staged)),
            (crate::diarization_model::path(root), crate::diarization_model::path(staged)),
        ] {
            let has_members = crate::diarization_model::MAC_RUNTIME_MEMBERS
                .iter()
                .all(|(_, pin)| src_dir.join(pin.relative).is_file());
            if has_members {
                for (_, pin) in &crate::diarization_model::MAC_RUNTIME_MEMBERS {
                    link_or_copy(&src_dir.join(pin.relative), &dst_dir.join(pin.relative))?;
                }
            }
        }
    }
    // Carry the verified remote model manifest into the probe root so the child
    // recognition and punctuation workers recognize staged remote pins.
    for manifest_file in [crate::remote_models::CACHE_FILE, crate::remote_models::CACHE_SIG_FILE] {
        let src = root.join(manifest_file);
        if src.is_file() {
            link_or_copy(&src, &staged.join(manifest_file))?;
        }
    }
    Ok(())
}

/// Load the staged speech model in the real recognition worker (its own
/// process, as for dictation) and transcribe a second of quiet audio. For
/// SonoJot models, also verify their bundled formatting head loads cleanly in
/// the punctuation helper. The staged root borrows the installed speech
/// runtime by link or copy.
pub(crate) fn probe_speech_in_worker(root: &Path, id: &str, staged: &Path) -> Result<(), String> {
    stage_probe_runtimes(root, staged, crate::diarization_model::MAC)?;
    let wav = staged.join("probe.wav");
    let spec = hound::WavSpec {
        channels: 1,
        sample_rate: 16_000,
        bits_per_sample: 16,
        sample_format: hound::SampleFormat::Int,
    };
    let mut writer = hound::WavWriter::create(&wav, spec).map_err(|e| e.to_string())?;
    for i in 0..16_000u32 {
        writer.write_sample(((i as f32 * 0.05).sin() * 30.0) as i16).map_err(|e| e.to_string())?;
    }
    writer.finalize().map_err(|e| e.to_string())?;
    let cancel = AtomicBool::new(false);
    let mut recognizer = crate::asr::Recognizer::load_interruptible(staged, id, &cancel)?;
    let result = crate::asr::transcribe_file_with(&mut recognizer, &wav, &cancel).map(drop);
    drop(recognizer);
    result?;
    if crate::sonojot_models::is_sonojot(id) {
        // Record verification receipts in the throwaway root so Selection::for_speech
        // sees the staged model as ready and actually probes its bundled formatter.
        let _ = optional_asr::model_status(staged, id, Check::Blocking);
        let selection = crate::punctuation::Selection::for_speech(staged, None, id);
        if selection.has_head() {
            crate::punctuation_worker::wait_ready(&selection, &cancel)
                .map(drop)
                .map_err(|failure| format!("bundled formatting failed probe: {failure:?}"))?;
        }
    }
    Ok(())
}

/// Load the newly installed cleanup package in the real helper process.
fn probe_cleanup(root: &Path, to: Package) -> Result<(), String> {
    // The standalone package, as a third-party speech model would load it,
    // whichever speech model is selected right now.
    let selection = crate::punctuation::Selection::for_speech(root, None, "");
    if selection.package_directory() != Some(to.path(root).as_path())
        && selection.label() != to.id()
    {
        return Err(format!("{} is not the package SonoJot would use", to.id()));
    }
    crate::punctuation_worker::wait_ready(&selection, &AtomicBool::new(false))
        .map(drop)
        .map_err(|failure| format!("{failure:?}"))
}

#[tauri::command]
pub async fn get_model_updates(
    state: tauri::State<'_, Arc<crate::app::Runtime>>,
) -> Result<Vec<ModelUpdate>, String> {
    let runtime = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || list(&runtime.models_root))
        .await
        .map_err(|e| e.to_string())
}

/// Start one update (`id`) or every waiting one (no `id`).
#[tauri::command]
pub async fn start_model_update(
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<crate::app::Runtime>>,
    id: Option<String>,
) -> Result<Vec<ModelUpdate>, String> {
    let runtime = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        approve(&runtime.models_root, id.as_deref());
        let updates = list(&runtime.models_root);
        emit_updates_changed(&app);
        crate::refresh_tray_updates(&app, &runtime);
        updates
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn cancel_model_update(
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<crate::app::Runtime>>,
    id: String,
) -> Result<Vec<ModelUpdate>, String> {
    let runtime = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        cancel(&id);
        let updates = list(&runtime.models_root);
        emit_updates_changed(&app);
        crate::refresh_tray_updates(&app, &runtime);
        updates
    })
    .await
    .map_err(|e| e.to_string())
}

#[cfg(test)]
#[path = "model_updates_tests.rs"]
mod tests;
