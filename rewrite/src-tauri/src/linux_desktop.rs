//! Which Linux desktop SonoJot runs under and what it can do there. Every
//! Linux-specific integration asks here instead of assuming Hyprland:
//!
//! - **Hyprland**: compositor binds, IPC paste and window placement
//!   (`hyprland.rs`).
//! - **X11** (GNOME on Xorg, Cinnamon, MATE, Xfce, KDE on X11): key grabs,
//!   XTest paste and self-positioned windows (`x11_input.rs`).
//! - **Other Wayland** (GNOME, KDE Plasma, Sway and others): the clipboard,
//!   the GlobalShortcuts portal where the desktop offers it, and the
//!   `--shortcut` command for a desktop keybinding. These compositors give
//!   ordinary apps no synthetic input, focus queries or window placement.
use std::path::PathBuf;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Session {
    Hyprland,
    X11,
    /// A Wayland compositor other than Hyprland.
    Wayland,
    /// No graphical session variables (ssh, a service, CI).
    Headless,
}

/// The session this process can reach right now. Hyprland wins whenever its
/// IPC socket answers, even when SonoJot itself was started under XWayland.
pub fn session() -> Session {
    if crate::hyprland::active() {
        return Session::Hyprland;
    }
    classify(&Env::current())
}

/// The session variables that decide [`session`], separated for tests.
#[derive(Default)]
struct Env {
    wayland_display: bool,
    display: bool,
    session_type: Option<String>,
}

impl Env {
    fn current() -> Self {
        let set = |name: &str| std::env::var_os(name).is_some_and(|value| !value.is_empty());
        Self {
            wayland_display: set("WAYLAND_DISPLAY"),
            display: set("DISPLAY"),
            session_type: std::env::var("XDG_SESSION_TYPE").ok().map(|v| v.to_ascii_lowercase()),
        }
    }
}

fn classify(env: &Env) -> Session {
    if env.wayland_display || env.session_type.as_deref() == Some("wayland") {
        Session::Wayland
    } else if env.display {
        Session::X11
    } else {
        Session::Headless
    }
}

/// SonoJot's own GTK windows are native Wayland surfaces: they cannot move
/// themselves or read the global pointer. `GDK_BACKEND=x11` puts them on
/// XWayland instead, where both work (for X11 windows only).
pub fn gtk_on_wayland() -> bool {
    let backend = std::env::var("GDK_BACKEND").unwrap_or_default();
    gtk_backend_is_wayland(
        std::env::var_os("WAYLAND_DISPLAY").is_some_and(|v| !v.is_empty()),
        &backend,
    )
}

fn gtk_backend_is_wayland(wayland_display: bool, gdk_backend: &str) -> bool {
    // GDK_BACKEND is a comma-separated preference list; the first entry wins.
    match gdk_backend.split(',').map(str::trim).find(|b| !b.is_empty()) {
        Some(first) if first.starts_with("x11") => false,
        Some(first) if first.starts_with("wayland") => true,
        _ => wayland_display,
    }
}

/// SonoJot can place its overlays and knows where the pointer is: through
/// Hyprland IPC, or because its windows are X11 windows.
pub fn can_place_windows() -> bool {
    crate::hyprland::active() || !gtk_on_wayland()
}

/// The desktop's display name for user-facing copy, from
/// `XDG_CURRENT_DESKTOP` (for example `ubuntu:GNOME` or `KDE`).
pub fn desktop_name() -> String {
    desktop_label(&std::env::var("XDG_CURRENT_DESKTOP").unwrap_or_default())
}

fn desktop_label(current: &str) -> String {
    let parts: Vec<String> = current.split(':').map(|p| p.trim().to_ascii_lowercase()).collect();
    let has = |name: &str| parts.iter().any(|p| p == name);
    let label = if has("hyprland") {
        "Hyprland"
    } else if has("kde") {
        "KDE Plasma"
    } else if has("gnome") || has("ubuntu") || has("unity") {
        "GNOME"
    } else if has("x-cinnamon") || has("cinnamon") {
        "Cinnamon"
    } else if has("mate") {
        "MATE"
    } else if has("xfce") {
        "Xfce"
    } else if has("sway") {
        "Sway"
    } else if has("cosmic") {
        "COSMIC"
    } else if has("lxqt") {
        "LXQt"
    } else if has("budgie") || has("budgie-desktop") {
        "Budgie"
    } else {
        "your desktop"
    };
    label.to_string()
}

/// The tray panel is light, so the tray needs the black mark. GNOME and
/// Cinnamon draw their panels dark whatever the app style. KDE Plasma's panel
/// follows its color scheme, which the portal reports. Elsewhere the white
/// mark stays unless the GNOME setting asks for light (Omarchy's light themes).
pub fn light_panel() -> bool {
    let current = std::env::var("XDG_CURRENT_DESKTOP").unwrap_or_default();
    match panel_family(&current) {
        PanelFamily::AlwaysDark => false,
        PanelFamily::Plasma => portal_color_scheme() == Some(2),
        PanelFamily::Other => gsettings_prefers_light(),
    }
}

#[derive(Debug, PartialEq, Eq)]
enum PanelFamily {
    AlwaysDark,
    Plasma,
    Other,
}

fn panel_family(current: &str) -> PanelFamily {
    let current = current.to_ascii_lowercase();
    let parts: Vec<&str> = current.split(':').collect();
    if parts.iter().any(|p| matches!(*p, "gnome" | "ubuntu" | "unity" | "pop" | "x-cinnamon" | "cinnamon")) {
        PanelFamily::AlwaysDark
    } else if parts.contains(&"kde") {
        PanelFamily::Plasma
    } else {
        PanelFamily::Other
    }
}

fn gsettings_prefers_light() -> bool {
    std::process::Command::new("gsettings")
        .args(["get", "org.gnome.desktop.interface", "color-scheme"])
        .stderr(std::process::Stdio::null())
        .output()
        .is_ok_and(|output| String::from_utf8_lossy(&output.stdout).contains("prefer-light"))
}

/// The portal's `org.freedesktop.appearance color-scheme`: 0 no preference,
/// 1 dark, 2 light. Bounded, because a portal can take seconds to start.
fn portal_color_scheme() -> Option<u32> {
    let (sender, receiver) = std::sync::mpsc::channel();
    std::thread::Builder::new()
        .name("portal-color-scheme".into())
        .spawn(move || {
            let read = || -> Option<u32> {
                let conn = zbus::blocking::Connection::session().ok()?;
                let proxy = zbus::blocking::Proxy::new(
                    &conn,
                    "org.freedesktop.portal.Desktop",
                    "/org/freedesktop/portal/desktop",
                    "org.freedesktop.portal.Settings",
                )
                .ok()?;
                let value: zbus::zvariant::OwnedValue =
                    proxy.call("ReadOne", &("org.freedesktop.appearance", "color-scheme")).ok()?;
                u32::try_from(&*value).ok()
            };
            let _ = sender.send(read());
        })
        .ok()?;
    receiver.recv_timeout(std::time::Duration::from_millis(700)).ok().flatten()
}

/// WebKitGTK renderer settings for SonoJot's own process, decided before
/// any window exists. An explicit setting of either variable always wins.
/// - NVIDIA's driver draws WebKitGTK's DMA-BUF frames blank or flickering,
///   and turning the renderer off blanks transparent windows (RTX 5070,
///   WebKitGTK 2.54), so frames go through shared memory.
/// - Without a GPU render node (most VMs, software Mesa) there is no device
///   to share DMA-BUFs with; shared memory avoids blank windows there too.
/// AMD and Intel on Mesa keep WebKitGTK's defaults.
pub fn webkit_renderer_override(user_set: bool, nvidia: bool, render_node: bool) -> Option<(&'static str, &'static str)> {
    (!user_set && (nvidia || !render_node)).then_some(("WEBKIT_DMABUF_RENDERER_FORCE_SHM", "1"))
}

/// Apply [`webkit_renderer_override`] to this process.
pub fn configure_webkit_renderer() {
    let user_set = std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_some()
        || std::env::var_os("WEBKIT_DMABUF_RENDERER_FORCE_SHM").is_some();
    let nvidia = std::path::Path::new("/proc/driver/nvidia/version").exists();
    let render_node = std::fs::read_dir("/dev/dri").is_ok_and(|entries| {
        entries.flatten().any(|e| e.file_name().to_string_lossy().starts_with("renderD"))
    });
    if let Some((name, value)) = webkit_renderer_override(user_set, nvidia, render_node) {
        std::env::set_var(name, value);
    }
}

/// The keys that paste the CLIPBOARD selection into a window. SonoJot checks
/// the clipboard, not the primary selection, just before pressing them, so a
/// chord that pastes the primary selection (Shift+Insert in VTE, Alacritty,
/// kitty, foot, WezTerm, Konsole, xterm and most other terminals) would paste
/// whatever the user last selected instead of the dictation.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PasteKeys {
    /// Ctrl+V: ordinary apps, never a terminal.
    CtrlV,
    /// Ctrl+Shift+V: the terminals listed in [`paste_keys_for_class`], whose
    /// default Ctrl+Shift+V pastes the clipboard with Caps Lock or Num Lock on.
    CtrlShiftV,
    /// No key is known to paste the clipboard there, so the text stays on the
    /// clipboard and nothing is pressed.
    ClipboardOnly,
}

/// The paste keys for a window class (Wayland app id or X11 WM_CLASS).
///
/// A terminal gets Ctrl+Shift+V only when its own defaults bind that chord to
/// clipboard paste in a way Caps Lock and Num Lock do not change. With Caps
/// Lock on, X11 reports Ctrl+Shift+V as Ctrl+Shift+Lock with the keysym `v`,
/// not `V`; a terminal that matches the chord on the keysym `V` with an exact
/// modifier mask (st, xst) then writes a literal Ctrl+V (0x16) to the shell.
/// Every other terminal, listed or recognised by name, is clipboard-only:
/// in a terminal, Ctrl+V is a control character, never a paste.
pub fn paste_keys_for_class(class: &str) -> PasteKeys {
    // Checked in each terminal's source:
    // - Alacritty lowercases the key before matching, and winit's modifier
    //   state has no lock bits (alacritty/src/input/keyboard.rs).
    // - kitty matches the unmodified keysym and masks out Caps and Num Lock
    //   (kitty/keys.py, glfw/xkb_glfw.c).
    // - foot drops locked modifiers and matches the untranslated keysym
    //   (input.c); it runs on Wayland only.
    // - Ghostty drops lock modifiers from bindings and falls back to the
    //   unshifted codepoint (input/key_mods.zig, input/Binding.zig).
    // - WezTerm keeps Caps and Num Lock out of its modifiers and normalises
    //   Shift+v and Shift+V alike (wezterm-input-types, inputmap.rs).
    // - Konsole and Yakuake (Konsole's part), QTerminal: Qt maps both cases to
    //   Key_V and has no lock modifiers (qxkbcommon.cpp).
    // - GNOME Terminal, Console, Ptyxis, Tilix, Xfce Terminal, MATE Terminal,
    //   LXTerminal: GTK accelerators and shortcut triggers, which match by
    //   keycode and ignore Caps and Num Lock (checked on a private X server
    //   with GTK 3.24 and GTK 4).
    // - Terminator strips Lock before translating the key (keybindings.py).
    // - elementary Terminal matches V by keycode (TerminalWidget.vala).
    const CTRL_SHIFT_V: &[&str] = &[
        "alacritty", "kitty", "foot", "footclient", "org.codeberg.dnkl.foot", "com.mitchellh.ghostty",
        "ghostty", "org.wezfurlong.wezterm", "wezterm", "org.gnome.console", "kgx", "org.gnome.terminal",
        "gnome-terminal", "gnome-terminal-server", "org.gnome.ptyxis", "app.devsuite.ptyxis", "ptyxis",
        "konsole", "org.kde.konsole", "yakuake", "org.kde.yakuake", "qterminal", "tilix", "com.gexperts.tilix",
        "terminator", "xfce4-terminal", "org.xfce.terminal", "mate-terminal", "lxterminal",
        "io.elementary.terminal",
    ];
    // Terminals without a verified chord: xterm and the rxvt family paste only
    // the primary selection by default; rxvt-unicode's Ctrl+Meta+V turns into
    // Escape and Ctrl+V with Caps Lock on; st and xst (st-256color,
    // xst-256color) match Ctrl+Shift+V only without Caps Lock. The rest have
    // not been checked with Caps Lock on, and some have names that
    // [`looks_like_terminal`] would miss.
    const CLIPBOARD_ONLY: &[&str] = CLIPBOARD_ONLY_CLASSES;
    let class = class.trim().to_ascii_lowercase();
    if CTRL_SHIFT_V.contains(&class.as_str()) {
        PasteKeys::CtrlShiftV
    } else if CLIPBOARD_ONLY.contains(&class.as_str()) || looks_like_terminal(&class) {
        PasteKeys::ClipboardOnly
    } else {
        PasteKeys::CtrlV
    }
}

/// Terminal classes with no clipboard paste key SonoJot can rely on.
const CLIPBOARD_ONLY_CLASSES: &[&str] = &[
        "xterm", "uxterm", "rxvt", "urxvt", "rxvt-unicode", "aterm", "eterm", "mrxvt", "st", "xst", "guake",
        "tilda", "sakura", "roxterm", "termite", "blackbox", "com.raggesilver.blackbox", "deepin-terminal",
        "terminology", "cool-retro-term", "contour", "org.contourterminal.contour", "rio", "wave", "waveterm",
        "tabby", "hyper", "warp", "dev.warp.warp", "com.system76.cosmicterm", "zutty", "kermit", "evilvte",
        "tym", "putty", "kitty-putty", "pterm",
    ];

/// Whether `class` is one of the terminals listed as having no clipboard
/// paste key (not merely an unrecognised terminal-like name).
pub fn listed_clipboard_only(class: &str) -> bool {
    CLIPBOARD_ONLY_CLASSES.contains(&class.trim().to_ascii_lowercase().as_str())
}

/// A class that names a terminal emulator no list above covers, such as a
/// build of st under another name (`*-256color`, from its TERM) or a new
/// terminal. A false match costs a manual paste, so the name has to say
/// terminal: "terminal" or "rxvt" anywhere, or a word that ends in "term"
/// (xterm, kterm, wezterm). "mattermost-desktop" has "term" inside a word and
/// is not one.
fn looks_like_terminal(class: &str) -> bool {
    class.ends_with("-256color")
        || class.contains("terminal")
        || class.contains("rxvt")
        || class.split(|c: char| !c.is_ascii_alphanumeric()).any(|word| word.ends_with("term"))
}

/// A helper program, preferring the system's copy on `PATH` and otherwise one
/// bundled inside the AppImage (`$APPDIR/usr/bin`). Returns the bare name when
/// neither exists, so spawning reports "not found" as before.
pub fn helper(name: &str) -> PathBuf {
    let on_path = std::env::var_os("PATH").is_some_and(|path| {
        std::env::split_paths(&path).any(|dir| is_executable(&dir.join(name)))
    });
    if !on_path {
        if let Some(appdir) = std::env::var_os("APPDIR").filter(|v| !v.is_empty()) {
            let bundled = PathBuf::from(appdir).join("usr/bin").join(name);
            if is_executable(&bundled) {
                return bundled;
            }
        }
    }
    PathBuf::from(name)
}

fn is_executable(path: &std::path::Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    path.metadata().is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

/// One line for diagnostics: no titles, paths or user data.
pub fn diagnostics() -> String {
    format!(
        "session={:?} desktop={} gtk_wayland={} portal_shortcuts={}",
        session(),
        desktop_name().replace(' ', "_"),
        gtk_on_wayland(),
        crate::portal_shortcuts::state_label(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(wayland: bool, display: bool, kind: Option<&str>) -> Env {
        Env { wayland_display: wayland, display, session_type: kind.map(str::to_string) }
    }

    #[test]
    fn sessions_follow_the_display_variables() {
        assert_eq!(classify(&env(true, true, Some("wayland"))), Session::Wayland);
        // XWayland sets DISPLAY too; Wayland still decides.
        assert_eq!(classify(&env(true, true, None)), Session::Wayland);
        assert_eq!(classify(&env(false, true, Some("x11"))), Session::X11);
        assert_eq!(classify(&env(false, true, None)), Session::X11);
        assert_eq!(classify(&env(false, false, Some("tty"))), Session::Headless);
        assert_eq!(classify(&Env::default()), Session::Headless);
    }

    #[test]
    fn gdk_backend_overrides_the_wayland_display() {
        assert!(gtk_backend_is_wayland(true, ""));
        assert!(!gtk_backend_is_wayland(true, "x11"));
        assert!(!gtk_backend_is_wayland(true, "x11,wayland"));
        assert!(gtk_backend_is_wayland(true, "wayland,x11"));
        assert!(!gtk_backend_is_wayland(false, ""));
        assert!(!gtk_backend_is_wayland(false, "*"));
    }

    #[test]
    fn desktop_labels_cover_the_major_distributions() {
        assert_eq!(desktop_label("ubuntu:GNOME"), "GNOME");
        assert_eq!(desktop_label("GNOME"), "GNOME");
        assert_eq!(desktop_label("KDE"), "KDE Plasma");
        assert_eq!(desktop_label("X-Cinnamon"), "Cinnamon");
        assert_eq!(desktop_label("XFCE"), "Xfce");
        assert_eq!(desktop_label("MATE"), "MATE");
        assert_eq!(desktop_label("Hyprland"), "Hyprland");
        assert_eq!(desktop_label(""), "your desktop");
    }

    #[test]
    fn terminals_get_a_chord_that_pastes_the_clipboard() {
        for class in [
            "Gnome-terminal", "org.gnome.Ptyxis", "konsole", "Xfce4-terminal", "kitty", "Alacritty",
            "com.mitchellh.ghostty", "foot", "org.wezfurlong.wezterm", "Tilix", "Mate-terminal", "Lxterminal",
            "QTerminal", "Terminator", "app.devsuite.Ptyxis", "org.gnome.Console", "io.elementary.terminal",
        ] {
            assert_eq!(paste_keys_for_class(class), PasteKeys::CtrlShiftV, "{class}");
        }
        for class in [
            // Primary selection only.
            "XTerm", "UXTerm", "rxvt", "Eterm", "aterm",
            // Ctrl+Meta+V becomes Escape, Ctrl+V with Caps Lock on.
            "URxvt", "urxvt", "rxvt-unicode", "urxvt-256color",
            // Ctrl+Shift+V becomes Ctrl+V with Caps Lock on (WM_CLASS is TERM).
            "st-256color", "xst-256color", "st",
            // Ctrl+Shift+V by default, Caps Lock behaviour unchecked.
            "Wave", "Tabby", "Hyper", "Sakura", "Roxterm", "com.system76.CosmicTerm", "Guake", "Tilda",
            "Zutty", "Kermit",
            // Unlisted terminals.
            "mlterm", "Kterm", "foo-256color", "SomeNewTerminal", "Mrxvt-unicode",
            // PuTTY writes Ctrl+V to the session as a control byte.
            "Putty", "pterm",
        ] {
            assert_eq!(paste_keys_for_class(class), PasteKeys::ClipboardOnly, "{class}");
        }
        // "term" inside a word is not a terminal: Mattermost pasted with Ctrl+V in 0.28.10.
        for class in [
            "firefox", "Google-chrome", "org.gnome.TextEditor", "libreoffice-writer", "code", "Gimp", "",
            "mattermost-desktop", "Mattermost", "determinate", "terminus-font-viewer",
        ] {
            assert_eq!(paste_keys_for_class(class), PasteKeys::CtrlV, "{class}");
        }
    }

    #[test]
    fn tray_marks_follow_each_desktop_panel() {
        assert_eq!(panel_family("ubuntu:GNOME"), PanelFamily::AlwaysDark);
        assert_eq!(panel_family("X-Cinnamon"), PanelFamily::AlwaysDark);
        assert_eq!(panel_family("KDE"), PanelFamily::Plasma);
        assert_eq!(panel_family("Hyprland"), PanelFamily::Other);
        assert_eq!(panel_family("XFCE"), PanelFamily::Other);
    }

    #[test]
    fn webkit_uses_shared_memory_on_nvidia_and_without_a_gpu() {
        let shm = Some(("WEBKIT_DMABUF_RENDERER_FORCE_SHM", "1"));
        assert_eq!(webkit_renderer_override(false, true, true), shm);
        assert_eq!(webkit_renderer_override(false, false, false), shm);
        // AMD/Intel Mesa with a render node keep WebKitGTK's defaults.
        assert_eq!(webkit_renderer_override(false, false, true), None);
        // The user's own setting always wins.
        assert_eq!(webkit_renderer_override(true, true, false), None);
    }

    #[test]
    fn helpers_fall_back_to_the_bare_name() {
        assert_eq!(helper("sonojot-helper-that-does-not-exist"), PathBuf::from("sonojot-helper-that-does-not-exist"));
    }
}
