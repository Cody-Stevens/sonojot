pub mod executable;
pub mod flavor;
pub mod lexicon;
mod confidence;
pub mod trust;
pub mod acceleration;
mod permissions;
mod ai;
mod ai_catalog;
mod ai_commands;
pub mod agent_integration;
mod app;
pub mod app_context;
pub mod cli_protocol;
mod cli_server;
pub mod asr;
mod asr_filter;
pub mod audio;
mod audio_backlog;
pub mod cleanup;
mod commands;
mod detector_level;
mod download_consent;
mod diarization;
mod diarization_model;
pub mod diarization_process;
pub mod domain;
mod environment;
mod granite_ctc;
mod granite_model;
mod granite_speech;
pub mod granite_worker;
mod llama_asr;
mod live_preview;
mod parakeet_preview;
mod media_support;
pub mod meeting_ai;
mod meeting_pieces;
mod meeting_leak;
pub mod meeting_audio_export;
mod meeting_speech;
mod meeting_trash;
pub mod meetings;
mod model_manager;
mod model_updates;
mod remote_models;
mod model_licenses;
mod legal_links;
mod model_verification;
mod mac_speech;
#[cfg(target_os = "macos")]
mod mac_paste;
mod optional_asr;
mod optional_llm;
pub mod recognition;
mod recognition_diagnostics;
mod reports;
mod research_benchmarks;
mod changelog;
mod system_language;
#[cfg(feature = "fidelity-eval")]
pub mod resource_manager;
#[cfg(not(feature = "fidelity-eval"))]
mod resource_manager;
mod whisper_catalog;
// GPU-ASR worker delivered gpu_asr.rs + asr.rs routing (concurrent land).
// Parent-owned declaration only; implementation stays GPU-worker owned.
mod gpu_asr;
// Compatibility alias for the resource coordinator, which was written against
// a top-level `cleanup_resource` path. The canonical implementation lives in
// `cleanup::resource` (cleanup-owned, single SERVER instance). This re-export
// keeps one instance; do NOT add a duplicate `mod cleanup_resource;`.
pub use crate::cleanup::resource as cleanup_resource;
pub mod platform;
mod profiles;
mod proofreader;
mod onboarding;
pub mod punctuation;
pub mod written_form;
mod punctuation_worker;
mod punctuation_model;
mod qwen_guard;
mod qwen_window;
pub mod recording;
pub mod setup;
mod setup_commands;
mod sherpa;
mod sonojot_models;
pub mod speech;
pub mod store;
pub mod sync_crypto;
mod sync_account;
mod sync_cutovers;
mod sync_client;
mod sync_engine;
mod meeting_layers;
mod meeting_sync;
mod meeting_sync_audio;
mod secret_store;
pub mod structured_clean;
pub mod system_audio;
pub mod system_audio_commands;
mod menu_panel;
mod child_lifetime;
#[cfg(target_os = "linux")]
mod control;
#[cfg(target_os = "linux")]
mod hyprland;
#[cfg(target_os = "linux")]
mod linux_desktop;
#[cfg(target_os = "linux")]
mod portal_shortcuts;
#[cfg(target_os = "linux")]
mod x11_input;
#[cfg(target_os = "linux")]
mod omarchy;
mod windows;
/// The macOS focus probe builds its window the way the cursor indicator does.
#[cfg(feature = "fidelity-eval")]
pub use windows::build_quiet;
mod updater;
#[cfg(target_os = "linux")]
mod package_update;

use app::Runtime;
use std::sync::Arc;
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{TrayIconBuilder, TrayIconEvent},
    Manager,
};

fn tray_icon() -> Result<tauri::image::Image<'static>, tauri::Error> {
    #[cfg(windows)]
    let light = winreg::RegKey::predef(winreg::enums::HKEY_CURRENT_USER)
        .open_subkey("Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize")
        .and_then(|key| key.get_value::<u32, _>("SystemUsesLightTheme"))
        .unwrap_or(0)
        != 0;
    // Linux bars are dark unless the desktop asks for light (Omarchy, GNOME's
    // top bar and most tiling setups), so the white mark is the default.
    #[cfg(target_os = "linux")]
    let light = linux_desktop::light_panel();
    #[cfg(not(any(windows, target_os = "linux")))]
    let light = true;
    let bytes: &[u8] = if light {
        include_bytes!("../../src/brand/marks/tray-black.png")
    } else {
        include_bytes!("../../src/brand/marks/tray-white.png")
    };
    tauri::image::Image::from_bytes(bytes)
}

struct TrayUpdatesItem(MenuItem<tauri::Wry>);

/// Reflect app and model update availability in the tray tooltip and menu item.
pub(crate) fn refresh_tray_updates(app: &tauri::AppHandle, runtime: &Runtime) {
    if flavor::SYNC_TEST {
        return;
    }
    let app_state = runtime.updater.snapshot().ok().map(|u| u.status);
    let model_count = model_updates::pending_user_count(&runtime.models_root);
    let (label, tooltip) = match app_state {
        Some(updater::UpdateStatus::Ready { .. }) => (
            "Restart to update…",
            "SonoJot · Update ready to install",
        ),
        Some(updater::UpdateStatus::Available { .. } | updater::UpdateStatus::Manual { .. }) => (
            "App update available…",
            "SonoJot · App update available",
        ),
        _ if model_count > 0 => (
            "Model update available…",
            "SonoJot · Model update available",
        ),
        _ => ("Updates", "SonoJot · local dictation"),
    };
    if let Some(item) = app.try_state::<TrayUpdatesItem>() {
        let _ = item.0.set_text(label);
    }
    if let Some(tray) = app.tray_by_id("sonojot") {
        let _ = tray.set_tooltip(Some(tooltip));
    }
}

/// Quits the way the tray's Quit item does: stop capture and jobs, save an
/// active meeting recording, release models, then exit.
pub(crate) fn quit_app(app: tauri::AppHandle, runtime: Arc<Runtime>) {
    if let Some(reports) = app.try_state::<reports::CrashReports>() {
        reports.clean_exit();
    }
    tauri::async_runtime::spawn(async move {
        if let Err(error) = onboarding::close_early(&app, &runtime).await {
            if let Some(reports) = app.try_state::<reports::CrashReports>() {
                reports.cancel_clean_exit();
            }
            runtime.report(&app, error);
            return;
        }
        runtime.engine.cancel();
        runtime.meetings.cancel_all();
        crate::ai_commands::cancel_optional_jobs();
        let r = runtime.clone();
        let a = app.clone();
        let _ = tauri::async_runtime::spawn_blocking(move || {
            let _ = r.engine.shutdown(std::time::Duration::from_secs(5));
            if r.snapshot().is_ok_and(|s| s.meeting_recording) {
                let _ = commands::finish_recording(&a, &r);
            }
        })
        .await;
        cleanup::shutdown();
        resource_manager::release_all_for_exit();
        app.exit(0);
    });
}

pub fn run() {
    #[cfg(target_os = "linux")]
    if let Some(code) = control::forward_from_args() {
        std::process::exit(code);
    }
    recognition::dispatch_worker();
    punctuation::dispatch_worker();
    diarization_process::dispatch_worker();
    granite_worker::dispatch_worker();
    // Diagnostics start in setup, after the single-instance check: the first
    // data-folder lookup moves the pre-SonoJot folder, which must not happen
    // while another instance is still using it.
    let desktop_started = std::time::Instant::now();
    if std::env::args().any(|arg| arg == "--register-startup") {
        let result = crate::executable::installed()
            .map_err(|e| e.to_string())
            .and_then(|exe| platform::set_startup_enabled(true, &exe));
        std::process::exit(if result == Ok(true) { 0 } else { 1 });
    }
    std::env::set_var("MOONSHINE_ORT_SINGLE_THREAD", "1");
    // On the NVIDIA driver under Wayland, sharing WebKitGTK's frames as
    // DMA-BUFs can draw blank or flickering windows, and turning the DMA-BUF
    // renderer off is worse for SonoJot's transparent windows: WebKitGTK 2.54
    // then presents only the damaged region, so whole sections vanish and
    // only a hovered button stays (RTX 5070, driver 615, 2026-11-17). Keep the
    // renderer and pass frames through shared memory instead; VMs and other
    // machines without a GPU render node do the same. Only this process is
    // affected; an explicit setting of either variable wins.
    #[cfg(target_os = "linux")]
    linux_desktop::configure_webkit_renderer();
    let context = tauri::generate_context!();
    if flavor::SYNC_TEST {
        assert_eq!(context.config().identifier, flavor::IDENTIFIER, "Build Sync Test with tauri.synctest.conf.json");
    }
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            let app = app.clone();
            tauri::async_runtime::spawn_blocking(move || {
                let _ = windows::show_settings(&app);
            });
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init());
    let builder = if flavor::SYNC_TEST { builder } else {
        builder.plugin(tauri_plugin_deep_link::init())
            .plugin(tauri_plugin_updater::Builder::new().build())
    };
    let application = builder
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            sync_account::sync_command,
            reports::get_pending_crash,
            commands::reveal_main_window,
            changelog::get_whats_new,
            changelog::dismiss_whats_new,
            changelog::get_update_changelog,
            reports::prepare_report,
            reports::send_report,
            reports::dismiss_crash,
            reports::copy_report,
            reports::open_report_issues,
            onboarding::begin_onboarding,
            onboarding::confirm_onboarding_profile,
            onboarding::queue_onboarding_download,
            onboarding::finish_onboarding,
            onboarding::onboarding_microphone,
            onboarding::open_permission_settings,
            onboarding::onboarding_paste_permission,
            updater::check_for_updates,
            updater::download_update,
            updater::restart_to_update,
            updater::dismiss_update_notice,
            updater::open_download_page,
            commands::get_model_acceleration,
            ai_commands::get_ai_settings,
            ai_commands::save_ai_settings,
            ai_commands::connect_openrouter,
            ai_commands::connect_openrouter_key,
            ai_commands::open_openrouter_privacy,
            ai_commands::cancel_ai_connect,
            ai_commands::disconnect_openrouter,
            ai_commands::list_ai_models,
            ai_commands::list_ai_catalog,
            ai_commands::check_ai_model,
            ai_commands::suggest_vocabulary,
            ai_commands::cancel_vocabulary_suggestions,
            setup_commands::get_setup,
            setup_commands::get_hardware_profile,
            research_benchmarks::get_research_benchmarks,
            setup_commands::apply_setup_profile,
            setup_commands::locate_models,
            setup_commands::locate_converter,
            setup_commands::complete_setup,
            media_support::install_media_support,
            download_consent::consent_install_asr_model,
            // Retired: Setup deletes only via the guarded `model_manager::remove_model
            // { confirmed:true }` path, which re-reads current selections inside
            // the shared guard. The legacy unconfirmed uninstalls fail closed
            // and are no longer exposed to the UI.
            download_consent::consent_install_text_model,
            download_consent::get_download_requirements,
            download_consent::acknowledge_download_terms,
            download_consent::open_download_license,
            model_manager::get_model_library,
            model_licenses::open_model_license,
            legal_links::open_legal_link,
            model_manager::start_model_install,
            model_manager::cancel_model_install,
            model_updates::get_model_updates,
            model_updates::start_model_update,
            model_updates::cancel_model_update,
            model_manager::remove_model,
            commands::get_snapshot,
            commands::save_settings,
            commands::start_dictation,
            commands::test_microphone,
            commands::stop_dictation,
            commands::cancel_dictation,
            commands::stop_cleanup,
            commands::set_screen_tab,
            commands::screen_tab_record,
            commands::copy_last_dictation,
            commands::copy_smart_original,
            commands::copy_history_pre_model,
            commands::export_dictation,
            commands::copy_shortcut_command,
            commands::screen_tab_meeting,
            system_audio_commands::system_audio_status,
            commands::show_page,
            commands::copy_text,
            commands::list_meetings,
            commands::list_meeting_trash,
            commands::restore_meeting_trash,
            commands::delete_meeting_trash,
            commands::search_meetings,
            commands::get_meeting,
            commands::start_meeting,
            commands::stop_meeting,
            commands::discard_meeting,
            commands::import_media,
            commands::transcribe_meeting,
            commands::get_timed_transcript,
            windows::drag_screen_tab,
            windows::end_screen_tab_drag,
            commands::cancel_meeting,
            commands::save_meeting,
            commands::clean_meeting,
            commands::set_meeting_speaker_labels,
            commands::rediarize_meeting,
            commands::generate_meeting_title,
            commands::delete_meeting,
            commands::join_meetings,
            commands::meeting_speakers,
            commands::rename_meeting_speaker,
            commands::reassign_meeting_passage,
            commands::generate_notes,
            commands::export_meeting,
            commands::export_meeting_audio,
            commands::get_vocabulary,
            commands::save_vocabulary,
            commands::get_words_overview,
            commands::confirm_learned_word,
            commands::ignore_learned_word,
            commands::confirm_spelling_cluster,
            commands::ignore_spelling_cluster,
            commands::undo_lexicon_action,
            commands::list_dictations,
            commands::count_dictations,
            commands::delete_dictation,
            commands::get_dictation_audio_usage,
            commands::delete_dictation_audio,
            commands::delete_all_dictations,
            commands::save_dictation_correction,
            commands::get_learning,
            commands::save_learning,
            commands::reset_learning,
            commands::learn_correction,
            commands::copy_history,
            commands::open_path,
            commands::open_punctuation_model_page,
            commands::get_diagnostics,
            commands::get_cli_path,
            commands::copy_cli_path,
            commands::trust_ui,
            commands::trust_snippet,
            commands::trust_recent_apps,
            commands::trust_debug_inject,
            permissions::permission_status,
            permissions::permission_assistant,
            permissions::permission_drag,
            permissions::permission_reset
        ])
        .setup(move |app| {
            recognition_diagnostics::initialize();
            let report_root = crate::environment::var_os("DATA_DIR")
                .map(std::path::PathBuf::from).map(Ok)
                .unwrap_or_else(crate::store::default_root).map_err(std::io::Error::other)?;
            let reports = reports::CrashReports::start(&report_root).map_err(std::io::Error::other)?;
            reports.install_hook();
            if let Err(error) = reports.install_termination_hooks() {
                eprintln!("Shutdown notification setup: {error}");
            }
            let previous_version = reports.previous_version();
            app.manage(reports);
            recognition_diagnostics::event("desktop-start", "", std::process::id(), 0, 0, 0);
            let runtime = Runtime::create(app.handle()).map_err(std::io::Error::other)?;
            // Settings lifecycle: keep the shared resource coordinator on the
            // current overlap/retention choices from startup. Dictation starts
            // re-apply it via speech::StartOptions; commands::save_settings
            // must also call resource_manager::configure (hook in result doc)
            // so later jobs see the new mode without a restart.
            if let Ok(snapshot) = runtime.snapshot() {
                resource_manager::configure(&snapshot.settings);
            }
            if let Err(error) = runtime.meetings.recover_interrupted() {
                runtime.report(app.handle(), error);
            }
            app.manage(runtime.clone());
            app.manage(sync_account::SyncService::default());
            sync_account::start_scheduler(app.handle());
            sync_account::start_pairing(app.handle());
            if flavor::sync_enabled() && !flavor::SYNC_TEST {
                use tauri_plugin_deep_link::DeepLinkExt;
                let handle = app.handle().clone();
                app.deep_link().on_open_url(move |event| {
                    for url in event.urls() { sync_account::callback(&handle, url.to_string()); }
                });
                if let Ok(Some(urls)) = app.deep_link().get_current() {
                    for url in urls { sync_account::callback(app.handle(), url.to_string()); }
                }
                // Installed Linux builds repair AppImage registration; debug builds do not
                // replace the user's installed handler.
                #[cfg(all(target_os="linux",not(debug_assertions)))]
                let _ = app.deep_link().register_all();
            }
            // Needs the update channel from settings, so it starts after the runtime.
            // A failure only loses What's new; it never stops SonoJot starting.
            if let Ok(changelog) = changelog::Changelog::start(
                &report_root,
                env!("CARGO_PKG_VERSION"),
                previous_version,
                runtime.snapshot().map(|s| s.settings.update_channel).unwrap_or_default(),
            ) {
                app.manage(changelog);
            }
            // Agents and scripts drive the app through `sonojot-cli` (see cli_protocol).
            cli_server::start(app.handle());
            // Doubtful-word marks after a paste; idle (no thread work) until then.
            if let Ok(snapshot) = runtime.snapshot() {
                trust::init(app.handle(), &snapshot.settings.trust, runtime.store.clone());
            }
            // Once per install location: sonojot-cli on PATH, agents pointed at it.
            let data_dir = runtime.store.root().to_path_buf();
            std::thread::spawn(move || agent_integration::ensure_once(&data_dir));
            // macOS: remember the app in use before a menu bar click activates SonoJot.
            platform::observe_app_activations();
            meeting_ai::start_automatic_titles(&runtime, app.handle());
            updater::start_scheduler(&runtime, app.handle());
            model_updates::start(&runtime, app.handle());
            let verification_runtime = Arc::downgrade(&runtime);
            let verification_app = app.handle().clone();
            model_verification::on_completion(move || {
                if let Some(runtime) = verification_runtime.upgrade() {
                    // Catalog checks only enqueue work. No snapshot/store lock
                    // is held across a hash, and completion reuses app-state.
                    let models = app::model_catalog(&runtime.models_root);
                    if let Ok(mut snapshot) = runtime.snapshot.lock() {
                        snapshot.models = models;
                    }
                    runtime.emit(&verification_app);
                }
            });
            let prewarm_runtime = runtime.clone();
            tauri::async_runtime::spawn_blocking(move || {
                if !onboarding::needs_setup(&prewarm_runtime)
                    && prewarm_runtime.snapshot().is_ok_and(|s| onboarding::terms_accepted(&s.settings)) {
                    prewarm_runtime.prewarm_selected_models();
                }
            });
            let settings = runtime.snapshot().map_err(std::io::Error::other)?.settings;
            #[cfg(target_os = "linux")]
            if let Err(error) = control::serve(app.handle()) {
                runtime.report(app.handle(), error);
            }
            match app::register_shortcut(app.handle(), &settings.hotkey, settings.hotkey_mode) {
                Ok(()) => {
                    if let Ok(mut snapshot) = runtime.snapshot.lock() {
                        snapshot.capabilities.global_shortcut = app::global_shortcut_live();
                        snapshot.capabilities.shortcut_help = app::shortcut_help();
                    }
                }
                Err(error) => runtime.report(app.handle(), error),
            }
            let settings = MenuItem::with_id(app, "settings", format!("Open {}", flavor::NAME), true, None::<&str>)?;
            let dictation = MenuItem::with_id(
                app,
                "dictation",
                "Start / stop dictation",
                true,
                None::<&str>,
            )?;
            let copy = MenuItem::with_id(
                app,
                "original",
                "Copy original dictation",
                true,
                None::<&str>,
            )?;
            let check = MenuItem::with_id(
                app,
                "trust-next",
                "Check doubtful words",
                true,
                None::<&str>,
            )?;
            let separator = PredefinedMenuItem::separator(app)?;
            let screen_tab = MenuItem::with_id(
                app,
                "screen-tab",
                if cfg!(any(target_os = "macos", target_os = "linux")) {
                    "Dictation controls"
                } else {
                    "Show screen tab"
                },
                true,
                None::<&str>,
            )?;
            let updates = MenuItem::with_id(app, "updates", "Updates", true, None::<&str>)?;
            app.manage(TrayUpdatesItem(updates.clone()));
            let quit = MenuItem::with_id(app, "quit", format!("Quit {}", flavor::NAME), true, None::<&str>)?;
            let menu = Menu::with_items(
                app,
                &[&settings, &screen_tab, &dictation, &copy, &check, &updates, &separator, &quit],
            )?;
            // AppKit opens a status item's attached menu on the click itself.
            // The paper sheet needs that click, so the menu is shown only on right click.
            #[cfg(target_os = "macos")]
            let status_menu = menu.clone();
            TrayIconBuilder::with_id("sonojot")
                .icon(tray_icon()?)
                .icon_as_template(cfg!(target_os = "macos"))
                .tooltip(if flavor::SYNC_TEST { flavor::NAME } else { "SonoJot · local dictation" })
                .menu(&menu)
                .show_menu_on_left_click(cfg!(not(target_os = "macos")))
                .on_menu_event(|app, event| {
                    let runtime = app.state::<Arc<Runtime>>().inner().clone();
                    match event.id.as_ref() {
                        "trust-next" => trust::next(),
                        "screen-tab" => {
                            let app = app.clone();
                            tauri::async_runtime::spawn_blocking(move || {
                                if cfg!(target_os = "linux") {
                                    let open = runtime
                                        .snapshot()
                                        .map(|snapshot| snapshot.tab_visible)
                                        .unwrap_or(false);
                                    if let Err(error) =
                                        runtime.apply_tab(&app, !open, Some(!open), false, !open)
                                    {
                                        runtime.report(&app, error);
                                    }
                                    return;
                                }
                                if let Err(error) =
                                    runtime.apply_tab(&app, true, Some(true), true, true)
                                {
                                    runtime.report(&app, error);
                                }
                            });
                        }
                        "settings" => {
                            let app = app.clone();
                            tauri::async_runtime::spawn_blocking(move || {
                                if let Err(error) = windows::show_settings(&app) {
                                    runtime.report(&app, error);
                                }
                            });
                        }
                        "updates" => {
                            let app = app.clone();
                            tauri::async_runtime::spawn_blocking(move || {
                                use tauri::Emitter;
                                let app_waiting = runtime.updater.snapshot().is_ok_and(|u| {
                                    matches!(
                                        u.status,
                                        updater::UpdateStatus::Available { .. }
                                            | updater::UpdateStatus::Ready { .. }
                                            | updater::UpdateStatus::Manual { .. }
                                    )
                                });
                                let page = if !app_waiting
                                    && model_updates::pending_user_count(&runtime.models_root) > 0
                                {
                                    "disk"
                                } else {
                                    "updates"
                                };
                                if let Err(error) = windows::show_settings_page(&app, page) {
                                    runtime.report(&app, error);
                                    return;
                                }
                                if let Some(window) = app.get_webview_window("main") {
                                    let _ = window.emit("navigate-page", page);
                                }
                            });
                        }
                        "dictation" => {
                            let app = app.clone();
                            let action = runtime.snapshot().map(|s| s.state);
                            let generation = runtime
                                .command_generation
                                .load(std::sync::atomic::Ordering::Acquire);
                            let target = platform::capture_paste_target();
                            let ticket = if matches!(
                                action,
                                Ok(domain::AppState::Listening | domain::AppState::Loading)
                            ) {
                                runtime.stop_ticket().ok()
                            } else {
                                None
                            };
                            tauri::async_runtime::spawn_blocking(move || {
                                let result = match action {
                                    Ok(domain::AppState::Listening | domain::AppState::Loading) => {
                                        let Some(ticket) = ticket else { return };
                                        runtime.stop_at(&app, ticket)
                                    }
                                    Ok(
                                        domain::AppState::Finishing | domain::AppState::Cleaning,
                                    ) => return,
                                    _ => runtime.start_at_generation(&app, target, generation),
                                };
                                if let Err(error) = result {
                                    runtime.report(&app, error);
                                }
                            });
                        }
                        "original" => {
                            let app = app.clone();
                            tauri::async_runtime::spawn(async move {
                                if let Ok(snapshot) = runtime.snapshot() {
                                    let result = if snapshot.recognition_completeness
                                        == Some(domain::RecognitionCompleteness::Incomplete)
                                    {
                                        Err("Open Dictation to review incomplete recognition before copying it.".into())
                                    } else {
                                        commands::copy_current_text(
                                            &runtime,
                                            true,
                                            snapshot.result_session_id,
                                        )
                                        .await
                                    };
                                    if let Err(error) = result {
                                        runtime.report(&app, error);
                                    }
                                }
                            });
                        }
                        "quit" => {
                            recognition_diagnostics::event("tray-quit-requested", "", std::process::id(), 0, 0, 0);
                            quit_app(app.clone(), runtime);
                        }
                        _ => {}
                    }
                })
                .on_tray_icon_event(move |tray, event| {
                    #[cfg(target_os = "macos")]
                    {
                        menu_panel::observe_tray(tray.app_handle(), &event);
                        if let TrayIconEvent::Click {
                            button: tauri::tray::MouseButton::Right,
                            button_state: tauri::tray::MouseButtonState::Down,
                            ..
                        } = &event
                        {
                            let app = tray.app_handle().clone();
                            let menu = status_menu.clone();
                            tauri::async_runtime::spawn_blocking(move || {
                                if let Some(runtime) = app.try_state::<Arc<Runtime>>() {
                                    let runtime = runtime.inner().clone();
                                    let _ = runtime.set_tab(&app, false, Some(false), false);
                                }
                                if let Some(window) = menu_panel::menu_host(&app) {
                                    let _ = window.popup_menu(&menu);
                                }
                            });
                            return;
                        }
                        if let TrayIconEvent::Click {
                            button: tauri::tray::MouseButton::Left,
                            button_state: tauri::tray::MouseButtonState::Up,
                            ..
                        } = &event
                        {
                            if menu_panel::toggle_allowed() {
                                let app = tray.app_handle().clone();
                                tauri::async_runtime::spawn_blocking(move || {
                                    if let Some(runtime) = app.try_state::<Arc<Runtime>>() {
                                        let runtime = runtime.inner().clone();
                                        let open = runtime
                                            .snapshot()
                                            .map(|snapshot| snapshot.tab_visible)
                                            .unwrap_or(false);
                                        if let Err(error) =
                                            runtime.set_tab(&app, !open, Some(true), false)
                                        {
                                            runtime.report(&app, error);
                                        }
                                    }
                                });
                            }
                        }
                        return;
                    }
                    #[cfg(not(target_os = "macos"))]
                    if matches!(event, TrayIconEvent::DoubleClick { .. }) {
                        let app = tray.app_handle().clone();
                        tauri::async_runtime::spawn_blocking(move || {
                            let _ = windows::show_settings(&app);
                        });
                    }
                })
                .build(app)?;
            #[cfg(all(target_os = "linux", not(feature = "synctest")))]
            {
                let data = runtime.store.root().to_path_buf();
                std::thread::spawn(move || omarchy::pin_tray_once(&data));
            }
            #[cfg(target_os = "linux")]
            hyprland::watch_own_windows();
            #[cfg(target_os = "macos")]
            {
                let handle = app.handle().clone();
                tauri::async_runtime::spawn_blocking(move || {
                    if let Some(tray) = handle.tray_by_id("sonojot") {
                        let _ = tray.set_menu(None::<Menu<tauri::Wry>>);
                    }
                });
            }
            runtime
                .refresh_tab(app.handle())
                .map_err(std::io::Error::other)?;
            runtime.emit(app.handle());
            let setup_app = app.handle().clone();
            let setup_runtime = runtime.clone();
            tauri::async_runtime::spawn(async move {
                if let Err(error) = onboarding::recover(&setup_app, &setup_runtime).await {
                    setup_runtime.report(&setup_app, error);
                }
                let result = if flavor::SYNC_TEST {
                    windows::show_settings_page(&setup_app, "sync")
                } else if setup_commands::needs_first_setup(&setup_runtime) {
                    windows::show_settings_page(&setup_app, "setup")
                } else if setup_app.state::<reports::CrashReports>().pending().ok().flatten().is_some() {
                    // Crash evidence also opens the app when login used --startup.
                    // The frontend waits for onboarding/terms before showing it.
                    windows::show_settings_page(&setup_app, "report")
                } else if setup_app
                    .try_state::<changelog::Changelog>()
                    .and_then(|c| c.get().ok())
                    .is_some_and(|state| state.pending.is_some())
                {
                    // After an update, What's new shows over the page the window opens on.
                    windows::show_settings(&setup_app)
                } else if !std::env::args().any(|arg| arg == "--startup") {
                    windows::show_settings(&setup_app)
                } else { Ok(()) };
                if let Err(error) = result { setup_runtime.report(&setup_app, error); }
            });
            recognition_diagnostics::event("desktop-windows-created", "", std::process::id(), 0, desktop_started.elapsed().as_millis() as u64, 0);
            let handle = app.handle().clone();
            let weak = Arc::downgrade(&runtime);
            tauri::async_runtime::spawn(async move {
                let mut shown_problem: Option<recording::SystemProblem> = None;
                let mut audio_purge = std::time::Instant::now();
                loop {
                    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
                    let Some(runtime) = weak.upgrade() else { break };
                    if audio_purge.elapsed() >= std::time::Duration::from_secs(3600) {
                        let store = runtime.store.clone();
                        let result = tauri::async_runtime::spawn_blocking(move || store.purge_dictation_audio()).await;
                        if let Ok(Err(error)) = result { runtime.report(&handle, error); }
                        audio_purge = std::time::Instant::now();
                    }
                    let recording = runtime.recorder.lock().ok().and_then(|r| {
                        r.as_ref().map(|(id, capture)| {
                            (
                                id.clone(),
                                capture.error(),
                                capture.level(),
                                capture.stem_levels(),
                                capture.source_status(),
                                capture.system_problem(),
                            )
                        })
                    });
                    if recording.is_none() {
                        shown_problem = None;
                    }
                    if let Some((_, Some(_), _, _, _, _)) = recording {
                        let r = runtime.clone();
                        let a = handle.clone();
                        let _ = tauri::async_runtime::spawn_blocking(move || {
                            if let Err(error) = commands::finish_recording(&a, &r) {
                                r.report(&a, error);
                            }
                        })
                        .await;
                    } else if let Some((id, None, level, stems, source_status, problem)) = recording {
                        if let Ok(mut snapshot) = runtime.snapshot.lock() {
                            if !snapshot.meeting_recording
                                || snapshot.active_meeting_id.as_deref() != Some(id.as_str())
                            {
                                continue;
                            }
                            snapshot.audio_level = level;
                            snapshot.meeting_source_status = source_status;
                            snapshot.meeting_system_audio =
                                problem.map(|problem| problem.as_str().to_owned());
                            snapshot.meeting_levels = stems.map(|(microphone, system)| {
                                domain::MeetingLevels {
                                    microphone: microphone.clamp(0.0, 1.0),
                                    system: system.clamp(0.0, 1.0),
                                }
                            });
                        }
                        // The other side going missing is never a quiet status
                        // line: reveal the screen tab or menu bar sheet at once.
                        if problem.is_some() && problem != shown_problem {
                            let r = runtime.clone();
                            let a = handle.clone();
                            tauri::async_runtime::spawn_blocking(move || {
                                let _ = r.apply_tab(&a, true, Some(true), false, true);
                            });
                        }
                        shown_problem = problem;
                        runtime.emit(&handle);
                    }
                }
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "main" {
                if let tauri::WindowEvent::Focused(true) = event {
                    sync_account::wake();
                    updater::window_focused(window.app_handle());
                }
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let window = window.clone();
                    let app = window.app_handle().clone();
                    let runtime = app.state::<Arc<Runtime>>().inner().clone();
                    tauri::async_runtime::spawn(async move {
                        match onboarding::close_early(&app, &runtime).await {
                            Ok(()) => { let _ = window.destroy(); }
                            Err(error) => runtime.report(&app, error),
                        }
                    });
                }
            }
        })
        .build(context)
        .expect("SonoJot could not start");
    application.run(|_app, event| {
        if matches!(event, tauri::RunEvent::Exit) {
            if let Some(reports) = _app.try_state::<reports::CrashReports>() {
                reports.clean_exit();
            }
        }
        #[cfg(target_os = "linux")]
        if matches!(event, tauri::RunEvent::Exit) && hyprland::active() {
            hyprland::release_shortcut();
        }
        #[cfg(target_os = "macos")]
        if matches!(event, tauri::RunEvent::Reopen { .. }) {
            let app = _app.clone();
            tauri::async_runtime::spawn_blocking(move || {
                let _ = windows::show_settings(&app);
            });
        }
        if let tauri::RunEvent::ExitRequested { api, code, .. } = event {
            if code.is_none() {
                // Tauri emits None after the last window is destroyed. Native
                // macOS Quit uses Cocoa termination notifications, not this path.
                if !reports::native_termination_requested() {
                    api.prevent_exit();
                }
            } else {
                // Explicit exit requests, including tray Quit and update restarts.
                static SETUP_EXIT_READY: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
                static SETUP_EXIT_PENDING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
                // Clear synchronously: the OS may end the process before the
                // asynchronous setup cleanup reaches RunEvent::Exit.
                if let Some(reports) = _app.try_state::<reports::CrashReports>() {
                    reports.clean_exit();
                }
                if !SETUP_EXIT_READY.load(std::sync::atomic::Ordering::Acquire) {
                    api.prevent_exit();
                    if SETUP_EXIT_PENDING.swap(true, std::sync::atomic::Ordering::AcqRel) {
                        return;
                    }
                    let app = _app.clone();
                    let runtime = app.state::<Arc<Runtime>>().inner().clone();
                    tauri::async_runtime::spawn(async move {
                        match onboarding::close_early(&app, &runtime).await {
                            Ok(()) => {
                                SETUP_EXIT_READY.store(true, std::sync::atomic::Ordering::Release);
                                app.exit(code.unwrap_or(0));
                            }
                            Err(error) => {
                                if let Some(reports) = app.try_state::<reports::CrashReports>() {
                                    reports.cancel_clean_exit();
                                }
                                SETUP_EXIT_PENDING.store(false, std::sync::atomic::Ordering::Release);
                                runtime.report(&app, error);
                            }
                        }
                    });
                }
            }
        }
    });
}
