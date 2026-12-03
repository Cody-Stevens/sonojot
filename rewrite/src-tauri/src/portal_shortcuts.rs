//! The dictation shortcut through the XDG GlobalShortcuts portal, for Wayland
//! desktops other than Hyprland that offer it (KDE Plasma 5.27+, GNOME 48+).
//! The desktop owns the key: it may ask the user to confirm the shortcut or
//! pick another, and it reports presses (`Activated`) and releases
//! (`Deactivated`), so hold mode works too.
//!
//! One D-Bus connection holds the portal session. Closing that connection ends
//! the session, so a new shortcut opens a fresh connection and closes the old
//! one. Failures leave the shortcut unavailable and the Settings copy points
//! to a desktop keybinding running `SonoJot --shortcut toggle`.
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicU64, AtomicU8, Ordering},
        mpsc, Mutex,
    },
    time::Duration,
};
use tauri::AppHandle;
use tauri_plugin_global_shortcut::ShortcutState;
use zbus::{
    blocking::{Connection, MessageIterator, Proxy},
    message::{Message, Type as MessageType},
    zvariant::{ObjectPath, OwnedObjectPath, OwnedValue, Value},
    DBusError as _, MatchRule,
};

const DESTINATION: &str = "org.freedesktop.portal.Desktop";
const PATH: &str = "/org/freedesktop/portal/desktop";
const INTERFACE: &str = "org.freedesktop.portal.GlobalShortcuts";
const SESSION_INTERFACE: &str = "org.freedesktop.portal.Session";
const BUS: &str = "org.freedesktop.DBus";
const SHORTCUT_ID: &str = "dictation";
/// How long one availability probe may wait for the portal.
const PROBE_TIMEOUT: Duration = Duration::from_secs(3);
/// Probes before binding gives up on a portal that does not answer: a portal
/// activated at login can take several seconds to appear.
const PROBE_ATTEMPTS: u32 = 4;
/// Fresh sessions after the portal process restarts, per bind.
const MAX_RESTARTS: u32 = 3;
/// How long a method call to the portal may take to return.
const CALL_TIMEOUT: Duration = Duration::from_secs(25);
/// How long CreateSession's Response may take: it involves no user, so a
/// portal this slow is stuck and gets a fresh session.
const CREATE_TIMEOUT: Duration = Duration::from_secs(20);
/// How long BindShortcuts' Response may take, while the desktop may be
/// asking the user to confirm the shortcut.
const BIND_TIMEOUT: Duration = Duration::from_secs(300);
/// The error a request that ran out of time returns.
const TIMED_OUT: &str = "timed out";

const IDLE: u8 = 0;
const BINDING: u8 = 1;
const BOUND: u8 = 2;
const FAILED: u8 = 3;
/// The desktop closed the session or the connection ended.
const ENDED: u8 = 4;

static STATE: AtomicU8 = AtomicU8::new(IDLE);
static GENERATION: AtomicU64 = AtomicU64::new(0);
/// The connection that owns the current portal session.
static SESSION: Mutex<Option<Connection>> = Mutex::new(None);
/// What the desktop says the shortcut is, for example "Ctrl+Space".
static TRIGGER: Mutex<Option<String>> = Mutex::new(None);

const UNKNOWN: u8 = 0;
const PROBING: u8 = 1;
const PRESENT: u8 = 2;
const ABSENT: u8 = 3;
/// What the last answered probe said. Only a definite answer is kept; a
/// probe that timed out or lost the bus leaves it unknown, to ask again.
static PROBE: AtomicU8 = AtomicU8::new(UNKNOWN);

/// The session bus has a portal with the GlobalShortcuts interface, as far as
/// is known now. Never blocks: until a probe has answered, this starts one in
/// the background and reports false.
pub fn available() -> bool {
    match PROBE.load(Ordering::Acquire) {
        PRESENT => true,
        ABSENT => false,
        _ => {
            if PROBE.compare_exchange(UNKNOWN, PROBING, Ordering::AcqRel, Ordering::Acquire).is_ok() {
                let spawned = std::thread::Builder::new().name("portal-probe".into()).spawn(|| {
                    if probe().is_none() {
                        let _ = PROBE.compare_exchange(PROBING, UNKNOWN, Ordering::AcqRel, Ordering::Acquire);
                    }
                });
                if spawned.is_err() {
                    let _ = PROBE.compare_exchange(PROBING, UNKNOWN, Ordering::AcqRel, Ordering::Acquire);
                }
            }
            false
        }
    }
}

/// Ask the portal whether it offers GlobalShortcuts, waiting at most
/// [`PROBE_TIMEOUT`]. Blocks, so it runs only on helper threads. None when
/// no answer came, which a later call retries.
fn probe() -> Option<bool> {
    if std::env::var_os("SONOJOT_DISABLE_SHORTCUT_PORTAL").is_some() {
        PROBE.store(ABSENT, Ordering::Release);
        return Some(false);
    }
    match PROBE.load(Ordering::Acquire) {
        PRESENT => return Some(true),
        ABSENT => return Some(false),
        _ => {}
    }
    let (sender, receiver) = mpsc::channel();
    std::thread::Builder::new()
        .name("portal-version".into())
        .spawn(move || {
            let version = Connection::session()
                .and_then(|conn| Proxy::new(&conn, DESTINATION, PATH, INTERFACE)?.get_property::<u32>("version"));
            let _ = sender.send(probe_answer(version.map_err(|e| error_name(&e))));
        })
        .ok()?;
    let answer = receiver.recv_timeout(PROBE_TIMEOUT).ok().flatten();
    if let Some(present) = answer {
        PROBE.store(if present { PRESENT } else { ABSENT }, Ordering::Release);
    }
    answer
}

/// The D-Bus error name in a failed call, or None for a local failure (no
/// bus, a broken connection).
fn error_name(error: &zbus::Error) -> Option<String> {
    match error {
        zbus::Error::MethodError(name, _, _) => Some(name.to_string()),
        zbus::Error::FDO(error) => Some(error.name().to_string()),
        _ => None,
    }
}

/// A probe's outcome: Some when the bus or the portal gave a definite answer,
/// None when it is worth asking again (a timeout, a portal still starting).
fn probe_answer(version: Result<u32, Option<String>>) -> Option<bool> {
    const ABSENT_ERRORS: &[&str] = &[
        "org.freedesktop.DBus.Error.ServiceUnknown",
        "org.freedesktop.DBus.Error.UnknownInterface",
        "org.freedesktop.DBus.Error.UnknownProperty",
        "org.freedesktop.DBus.Error.UnknownMethod",
        "org.freedesktop.DBus.Error.UnknownObject",
        "org.freedesktop.DBus.Error.InvalidArgs",
        "org.freedesktop.DBus.Error.AccessDenied",
    ];
    match version {
        Ok(version) => Some(version >= 1),
        Err(Some(name)) if ABSENT_ERRORS.contains(&name.as_str()) => Some(false),
        Err(_) => None,
    }
}

/// The shortcut is bound, or binding is in progress (the desktop may be
/// showing its confirmation dialog).
pub fn live() -> bool {
    matches!(STATE.load(Ordering::Acquire), BINDING | BOUND)
}

pub fn bound_trigger() -> Option<String> {
    (STATE.load(Ordering::Acquire) == BOUND).then(|| TRIGGER.lock().ok()?.clone()).flatten()
}

pub fn state_label() -> &'static str {
    match STATE.load(Ordering::Acquire) {
        BINDING => "binding",
        BOUND => "bound",
        FAILED => "failed",
        ENDED => "ended",
        _ if available() => "available",
        _ => "unavailable",
    }
}

/// End the current portal session, which frees the shortcut.
pub fn release() {
    GENERATION.fetch_add(1, Ordering::AcqRel);
    close_session();
    STATE.store(IDLE, Ordering::Release);
}

fn close_session() {
    if let Some(conn) = SESSION.lock().ok().and_then(|mut s| s.take()) {
        let _ = conn.close();
    }
    if let Ok(mut trigger) = TRIGGER.lock() {
        *trigger = None;
    }
}

/// Ask the desktop for `hotkey`. Returns at once; probing and binding finish
/// on a helper thread, which then delivers presses and releases for the life
/// of the session. Without the portal this succeeds and leaves the shortcut
/// unavailable, so Settings explains the keybinding instead of an error.
pub fn bind(app: &AppHandle, hotkey: &str, _hold: bool) -> Result<(), String> {
    release();
    if PROBE.load(Ordering::Acquire) == ABSENT {
        return Ok(());
    }
    let trigger = crate::hyprland::portal_trigger(hotkey)?;
    let generation = GENERATION.fetch_add(1, Ordering::AcqRel) + 1;
    if PROBE.load(Ordering::Acquire) == PRESENT {
        STATE.store(BINDING, Ordering::Release);
    }
    let app = app.clone();
    std::thread::Builder::new()
        .name("portal-shortcut".into())
        .spawn(move || serve(&app, &trigger, generation))
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// Probe, bind and listen until the session ends or a newer bind replaces
/// it. A portal that restarts loses every session, so a few fresh ones are
/// opened; any other end clears the bound state so Settings stops showing a
/// shortcut that no longer fires.
fn serve(app: &AppHandle, trigger: &str, generation: u64) {
    let current = || GENERATION.load(Ordering::Acquire) == generation;
    let (mut probes, mut restarts) = (0, 0);
    loop {
        match probe() {
            Some(true) => {}
            Some(false) => {
                if current() {
                    STATE.store(IDLE, Ordering::Release);
                    refresh_capability(app);
                }
                return;
            }
            None => {
                probes += 1;
                if !current() {
                    return;
                }
                if probes < PROBE_ATTEMPTS {
                    std::thread::sleep(Duration::from_secs(1 << probes.min(3)));
                    continue;
                }
                STATE.store(IDLE, Ordering::Release);
                crate::recognition_diagnostics::event("shortcut-portal-failed", "no-answer", std::process::id(), 0, 0, 0);
                refresh_capability(app);
                return;
            }
        }
        if !current() {
            return;
        }
        if STATE.swap(BINDING, Ordering::AcqRel) != BINDING {
            // Settings: the desktop may ask the user to confirm.
            refresh_capability(app);
        }
        let result = run(app, trigger, generation);
        if !current() {
            return;
        }
        close_session();
        match result {
            Ok(Ended::PortalRestarted | Ended::TimedOut) if restarts < MAX_RESTARTS => {
                restarts += 1;
                crate::recognition_diagnostics::event("shortcut-portal-restarted", "rebind", std::process::id(), 0, 0, 0);
                std::thread::sleep(Duration::from_secs(1));
                continue;
            }
            Ok(ended) => {
                STATE.store(ENDED, Ordering::Release);
                crate::recognition_diagnostics::event("shortcut-portal-ended", ended.label(), std::process::id(), 0, 0, 0);
            }
            Err(error) => {
                STATE.store(FAILED, Ordering::Release);
                // A label only: D-Bus errors can carry paths and names.
                let label = match error.as_str() {
                    "cancelled" => "cancelled",
                    TIMED_OUT => "timed-out",
                    _ => "error",
                };
                crate::recognition_diagnostics::event("shortcut-portal-failed", label, std::process::id(), 0, 0, 0);
            }
        }
        // Bound, failed or ended: Settings shows the outcome.
        refresh_capability(app);
        return;
    }
}

fn refresh_capability(app: &AppHandle) {
    use tauri::Manager;
    let Some(runtime) = app.try_state::<std::sync::Arc<crate::app::Runtime>>() else { return };
    if let Ok(mut snapshot) = runtime.snapshot.lock() {
        snapshot.capabilities.global_shortcut = crate::app::global_shortcut_live();
        snapshot.capabilities.shortcut_help = crate::app::shortcut_help();
    }
    runtime.emit(app);
}

/// The request path the portal will use for `token` (the portal spec's
/// `handle_token` rule), so the Response match is in place before the call.
fn request_path(conn: &Connection, token: &str) -> Result<OwnedObjectPath, String> {
    let sender = conn.unique_name().ok_or("No D-Bus name")?.trim_start_matches(':').replace('.', "_");
    OwnedObjectPath::try_from(format!("{PATH}/request/{sender}/{token}")).map_err(|e| e.to_string())
}

/// Call a portal method that answers through a Request object and wait for
/// its Response, at most `timeout`. `call` receives the handle token to put
/// in the options. The wait also ends when the connection closes, which the
/// owner watch does as soon as the portal process exits or is replaced.
fn request<F>(conn: &Connection, token: &str, timeout: Duration, call: F) -> Result<HashMap<String, OwnedValue>, String>
where
    F: FnOnce(&Proxy<'_>, &str) -> zbus::Result<OwnedObjectPath>,
{
    let path = request_path(conn, token)?;
    let request = Proxy::new(conn, DESTINATION, path.clone(), "org.freedesktop.portal.Request").map_err(|e| e.to_string())?;
    let mut responses = request.receive_signal("Response").map_err(|e| e.to_string())?;
    let portal = Proxy::new(conn, DESTINATION, PATH, INTERFACE).map_err(|e| e.to_string())?;
    let returned = call(&portal, token).map_err(|e| e.to_string())?;
    if returned != path {
        // Portals before 0.9 ignored handle_token; listen on the path given.
        let request = Proxy::new(conn, DESTINATION, returned, "org.freedesktop.portal.Request").map_err(|e| e.to_string())?;
        responses = request.receive_signal("Response").map_err(|e| e.to_string())?;
    }
    let (sender, response) = mpsc::channel();
    std::thread::Builder::new()
        .name("portal-response".into())
        .spawn(move || {
            let _ = sender.send(responses.next());
        })
        .map_err(|e| e.to_string())?;
    let message = match response.recv_timeout(timeout) {
        Ok(Some(message)) => message,
        Ok(None) | Err(mpsc::RecvTimeoutError::Disconnected) => return Err("The portal closed the request.".into()),
        Err(mpsc::RecvTimeoutError::Timeout) => {
            // Ends the waiting thread too.
            let _ = conn.clone().close();
            return Err(TIMED_OUT.into());
        }
    };
    let (code, results): (u32, HashMap<String, OwnedValue>) =
        message.body().deserialize().map_err(|e| e.to_string())?;
    match code {
        0 => Ok(results),
        1 => Err("cancelled".into()),
        _ => Err(format!("portal response {code}")),
    }
}

/// The application ID the portal knows SonoJot by: the desktop entry the
/// .deb, .rpm and pacman packages install (`SonoJot.desktop`).
#[cfg(test)]
const APP_ID: &str = "SonoJot";

/// The portal accepts an app ID only when a desktop entry of that name is
/// installed: the package's `SonoJot.desktop`, or the `SonoJot-handler.desktop`
/// an AppImage writes into `~/.local/share/applications` for its links.
fn app_id() -> Option<String> {
    let mut dirs = vec![std::env::var_os("XDG_DATA_HOME")
        .filter(|v| !v.is_empty())
        .map(std::path::PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|home| std::path::Path::new(&home).join(".local/share")))];
    let system = std::env::var("XDG_DATA_DIRS").ok().filter(|v| !v.is_empty())
        .unwrap_or_else(|| "/usr/local/share:/usr/share".into());
    dirs.extend(system.split(':').filter(|d| !d.is_empty()).map(|d| Some(std::path::PathBuf::from(d))));
    let dirs: Vec<_> = dirs.into_iter().flatten().map(|d| d.join("applications")).collect();
    pick_app_id(&dirs)
}

fn pick_app_id(dirs: &[std::path::PathBuf]) -> Option<String> {
    let name = crate::flavor::NAME;
    [name.to_string(), format!("{name}-handler")]
        .into_iter()
        .find(|id| dirs.iter().any(|dir| dir.join(format!("{id}.desktop")).is_file()))
}

/// Tell the portal which app this unsandboxed process is. xdg-desktop-portal
/// 1.19 and later refuse GlobalShortcuts to host apps without an app ID, and
/// the call must come first on the connection. Older portals lack the
/// registry and derive the ID themselves.
fn register_app_id(conn: &Connection, app_id: &str) -> Result<(), String> {
    let registry = Proxy::new(conn, DESTINATION, PATH, "org.freedesktop.host.portal.Registry").map_err(|e| e.to_string())?;
    let options: HashMap<&str, Value<'_>> = HashMap::new();
    registry.call::<_, _, ()>("Register", &(app_id, options)).map_err(|e| e.to_string())
}

/// Why a bound session stopped delivering shortcut events.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Ended {
    /// A newer bind or `release` replaced it.
    Released,
    /// The desktop closed the session.
    Closed,
    /// The portal process exited or was replaced; its sessions are gone.
    PortalRestarted,
    /// The bus connection or a signal subscription ended.
    StreamEnded,
    /// The portal did not answer CreateSession in time.
    TimedOut,
}

impl Ended {
    fn label(self) -> &'static str {
        match self {
            Self::Released => "released",
            Self::Closed => "closed",
            Self::PortalRestarted => "portal-restarted",
            Self::StreamEnded => "stream-ended",
            Self::TimedOut => "timed-out",
        }
    }
}

/// A message that matters to the bound session.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Incoming {
    Shortcut(ShortcutState),
    Ended(Ended),
}

/// Sort a signal from one of the session's subscriptions. Only the portal
/// process the session was created with (`owner`, a unique bus name) may
/// press the shortcut or close the session: any other client on the session
/// bus can send a signal with the portal's path and interface. Owner changes
/// count only from the bus itself.
fn classify(message: &Message, owner: &str, session: &str) -> Option<Incoming> {
    let header = message.header();
    if header.message_type() != MessageType::Signal {
        return None;
    }
    let sender = header.sender().map(|s| s.as_str())?;
    let path = header.path().map(|p| p.as_str());
    let interface = header.interface().map(|i| i.as_str());
    let member = header.member().map(|m| m.as_str());
    if sender == BUS {
        if interface != Some(BUS) || member != Some("NameOwnerChanged") {
            return None;
        }
        let (name, _, new_owner): (String, String, String) = message.body().deserialize().ok()?;
        // The portal starting under the owner already bound is no change.
        return (name == DESTINATION && new_owner != owner).then_some(Incoming::Ended(Ended::PortalRestarted));
    }
    if sender != owner {
        return None;
    }
    if path == Some(session) && interface == Some(SESSION_INTERFACE) && member == Some("Closed") {
        return Some(Incoming::Ended(Ended::Closed));
    }
    if path != Some(PATH) || interface != Some(INTERFACE) {
        return None;
    }
    let state = match member {
        Some("Activated") => ShortcutState::Pressed,
        Some("Deactivated") => ShortcutState::Released,
        _ => return None,
    };
    let (from, id, _, _): (OwnedObjectPath, String, u64, HashMap<String, OwnedValue>) = message.body().deserialize().ok()?;
    (from.as_str() == session && id == SHORTCUT_ID).then_some(Incoming::Shortcut(state))
}

/// Drain one subscription on its own thread, so no queue fills up and stalls
/// the connection while another waits. When the session ends, or this
/// subscription does, the connection closes, which also ends a portal
/// request still waiting for its answer.
fn forward(
    events: MessageIterator,
    conn: Connection,
    owner: String,
    session: String,
    sender: mpsc::Sender<Incoming>,
) -> Result<(), String> {
    std::thread::Builder::new()
        .name("portal-signals".into())
        .spawn(move || {
            for message in events {
                let Ok(message) = message else { break };
                let Some(incoming) = classify(&message, &owner, &session) else { continue };
                if sender.send(incoming).is_err() {
                    return;
                }
                if matches!(incoming, Incoming::Ended(_)) {
                    let _ = conn.close();
                    return;
                }
            }
            let _ = sender.send(Incoming::Ended(Ended::StreamEnded));
            let _ = conn.close();
        })
        .map(|_| ())
        .map_err(|e| e.to_string())
}

fn signal_rule<'m>(
    sender: &'m str,
    path: Option<&'m str>,
    interface: &'m str,
    member: Option<&'m str>,
) -> Result<MatchRule<'m>, String> {
    let mut rule = MatchRule::builder()
        .msg_type(MessageType::Signal)
        .sender(sender)
        .map_err(|e| e.to_string())?
        .interface(interface)
        .map_err(|e| e.to_string())?;
    if let Some(path) = path {
        rule = rule.path(path).map_err(|e| e.to_string())?;
    }
    if let Some(member) = member {
        rule = rule.member(member).map_err(|e| e.to_string())?;
    }
    Ok(rule.build())
}

/// Changes of owner of the portal's bus name, as the bus reports them.
fn watch_owner(conn: &Connection) -> Result<MessageIterator, String> {
    let rule = MatchRule::builder()
        .msg_type(MessageType::Signal)
        .sender(BUS)
        .and_then(|b| b.path("/org/freedesktop/DBus"))
        .and_then(|b| b.interface(BUS))
        .and_then(|b| b.member("NameOwnerChanged"))
        .and_then(|b| b.arg(0, DESTINATION))
        .map_err(|e| e.to_string())?
        .build();
    MessageIterator::for_match_rule(rule, conn, Some(16)).map_err(|e| e.to_string())
}

/// The unique bus name of the portal process running now, starting it first
/// when the bus has to activate it.
fn running_portal_owner(conn: &Connection) -> Result<String, String> {
    portal_owner(conn).or_else(|_| {
        // Any call to the portal's name starts it.
        let _ = Proxy::new(conn, DESTINATION, PATH, INTERFACE).and_then(|p| p.get_property::<u32>("version"));
        portal_owner(conn)
    })
}

/// The unique bus name of the portal process running now.
fn portal_owner(conn: &Connection) -> Result<String, String> {
    zbus::blocking::fdo::DBusProxy::new(conn)
        .and_then(|bus| bus.get_name_owner(DESTINATION.try_into()?).map_err(zbus::Error::from))
        .map(|owner| owner.to_string())
        .map_err(|e| e.to_string())
}

/// Shortcut presses and the end of the session, from the portal process
/// `owner` only: the bus delivers only its signals, and [`classify`] checks
/// the sender again. They join the owner changes on `sender`.
fn subscribe(conn: &Connection, owner: &str, session: &str, sender: &mpsc::Sender<Incoming>) -> Result<(), String> {
    let shortcuts = MessageIterator::for_match_rule(signal_rule(owner, Some(PATH), INTERFACE, None)?, conn, Some(64))
        .map_err(|e| e.to_string())?;
    let closed = MessageIterator::for_match_rule(
        signal_rule(owner, Some(session), SESSION_INTERFACE, Some("Closed"))?,
        conn,
        Some(4),
    )
    .map_err(|e| e.to_string())?;
    for events in [shortcuts, closed] {
        forward(events, conn.clone(), owner.to_string(), session.to_string(), sender.clone())?;
    }
    Ok(())
}

/// A session the portal created, with the portal process that holds it.
struct Opened {
    owner: String,
    session: OwnedObjectPath,
    sender: mpsc::Sender<Incoming>,
    incoming: mpsc::Receiver<Incoming>,
}

/// Why a request failed: the session ended under it (the portal exited or
/// closed it), or the request's own error.
fn ended_or(incoming: &mpsc::Receiver<Incoming>, error: String) -> Result<Ended, String> {
    match incoming.try_iter().find_map(|i| match i {
        Incoming::Ended(ended) => Some(ended),
        Incoming::Shortcut(_) => None,
    }) {
        Some(ended @ (Ended::PortalRestarted | Ended::Closed)) => Ok(ended),
        _ => Err(error),
    }
}

/// Create a portal session. The portal's owner is watched before the
/// request goes out, so the portal exiting at any point, even after
/// CreateSession returned and before its Response, ends the wait.
fn open_session(conn: &Connection, suffix: &str, timeout: Duration) -> Result<Result<Opened, Ended>, String> {
    let owner_changes = watch_owner(conn)?;
    // Read after the watch is in place: a restart in between is still seen.
    let owner = running_portal_owner(conn)?;
    let (sender, incoming) = mpsc::channel();
    forward(owner_changes, conn.clone(), owner.clone(), String::new(), sender.clone())?;
    let created = request(conn, &format!("sonojot_create_{suffix}"), timeout, |portal, token| {
        let options: HashMap<&str, Value<'_>> = HashMap::from([
            ("handle_token", Value::from(token)),
            ("session_handle_token", Value::from(format!("sonojot_{suffix}"))),
        ]);
        portal.call("CreateSession", &(options,))
    });
    let created = match created {
        Ok(created) => created,
        Err(error) => {
            return match ended_or(&incoming, error) {
                Ok(ended) => Ok(Err(ended)),
                Err(error) if error == TIMED_OUT => Ok(Err(Ended::TimedOut)),
                Err(error) => Err(error),
            };
        }
    };
    // A string in the specification, an object path in some portals.
    let session = created
        .get("session_handle")
        .and_then(|value| {
            <&str>::try_from(&**value).map(str::to_owned).ok()
                .or_else(|| ObjectPath::try_from(&**value).map(|p| p.to_string()).ok())
        })
        .ok_or("The portal returned no session.")?;
    let session = OwnedObjectPath::try_from(session).map_err(|e| e.to_string())?;
    Ok(Ok(Opened { owner, session, sender, incoming }))
}

fn run(app: &AppHandle, trigger: &str, generation: u64) -> Result<Ended, String> {
    let conn = zbus::blocking::connection::Builder::session()
        .and_then(|builder| builder.method_timeout(CALL_TIMEOUT).build())
        .map_err(|e| e.to_string())?;
    // First on the connection. Without a desktop entry, or on a portal that
    // predates the registry, CreateSession decides whether it may continue.
    if let Some(id) = app_id() {
        let _ = register_app_id(&conn, &id);
    }
    if let Ok(mut session) = SESSION.lock() {
        if GENERATION.load(Ordering::Acquire) != generation {
            return Ok(Ended::Released);
        }
        *session = Some(conn.clone());
    }
    let suffix = format!("{}_{generation}", std::process::id());
    let Opened { owner, session, sender, incoming } = match open_session(&conn, &suffix, CREATE_TIMEOUT)? {
        Ok(opened) => opened,
        Err(ended) => return Ok(ended),
    };
    // Listen before binding, so a press right after confirmation arrives.
    // The session's unique owner name ends with its process, so a new
    // process can never speak for this session.
    subscribe(&conn, &owner, session.as_str(), &sender)?;
    drop(sender);

    let bound = request(&conn, &format!("sonojot_bind_{suffix}"), BIND_TIMEOUT, |portal, token| {
        let shortcut: HashMap<&str, Value<'_>> = HashMap::from([
            ("description", Value::from(format!("Start or stop {} dictation", crate::flavor::NAME))),
            ("preferred_trigger", Value::from(trigger)),
        ]);
        let options: HashMap<&str, Value<'_>> = HashMap::from([("handle_token", Value::from(token))]);
        portal.call("BindShortcuts", &(&session, vec![(SHORTCUT_ID, shortcut)], "", options))
    });
    let bound = match bound {
        Ok(bound) => bound,
        // The portal went away while the desktop was asking the user.
        Err(error) => return ended_or(&incoming, error),
    };
    let described = bound_description(&bound).ok_or("The desktop did not bind the shortcut.")?;
    if GENERATION.load(Ordering::Acquire) != generation {
        return Ok(Ended::Released);
    }
    if let Ok(mut slot) = TRIGGER.lock() {
        *slot = Some(described);
    }
    STATE.store(BOUND, Ordering::Release);
    refresh_capability(app);

    for message in incoming {
        if GENERATION.load(Ordering::Acquire) != generation {
            return Ok(Ended::Released);
        }
        match message {
            Incoming::Shortcut(state) => crate::app::shortcut_event(app, state),
            Incoming::Ended(ended) => return Ok(ended),
        }
    }
    Ok(Ended::StreamEnded)
}

/// The bound dictation shortcut's description from BindShortcuts' results
/// (`trigger_description`, which may be empty), or None when the desktop
/// did not bind it.
fn bound_description(results: &HashMap<String, OwnedValue>) -> Option<String> {
    let shortcuts = results.get("shortcuts")?;
    let list: Vec<(String, HashMap<String, OwnedValue>)> = shortcuts.try_clone().ok()?.try_into().ok()?;
    list.into_iter().find(|(id, _)| id == SHORTCUT_ID).map(|(_, details)| {
        details
            .get("trigger_description")
            .and_then(|v| <&str>::try_from(&**v).ok().map(str::to_owned))
            .unwrap_or_default()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn triggers_use_the_xdg_shortcut_notation() {
        assert_eq!(crate::hyprland::portal_trigger("Ctrl+Space").unwrap(), "CTRL+space");
        assert_eq!(crate::hyprland::portal_trigger("Super+Shift+D").unwrap(), "LOGO+SHIFT+d");
        assert_eq!(crate::hyprland::portal_trigger("Alt+F9").unwrap(), "ALT+F9");
    }

    #[test]
    fn app_ids_need_an_installed_desktop_entry() {
        let root = std::env::temp_dir().join(format!("sonojot-appid-{}", uuid::Uuid::new_v4().simple()));
        let (user, system) = (root.join("user"), root.join("system"));
        std::fs::create_dir_all(&user).unwrap();
        std::fs::create_dir_all(&system).unwrap();
        let dirs = [user.clone(), system.clone()];
        assert_eq!(pick_app_id(&dirs), None);
        std::fs::write(user.join(format!("{}-handler.desktop", crate::flavor::NAME)), "").unwrap();
        assert_eq!(pick_app_id(&dirs), Some(format!("{}-handler", crate::flavor::NAME)));
        // The package's own entry wins over the AppImage's link handler.
        std::fs::write(system.join(format!("{}.desktop", crate::flavor::NAME)), "").unwrap();
        assert_eq!(pick_app_id(&dirs).as_deref(), Some(crate::flavor::NAME));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn bound_results_name_the_dictation_shortcut() {
        let details: HashMap<String, OwnedValue> =
            HashMap::from([("trigger_description".to_string(), OwnedValue::try_from(Value::from("Ctrl+Space")).unwrap())]);
        let list = vec![(SHORTCUT_ID.to_string(), details)];
        let results = HashMap::from([("shortcuts".to_string(), OwnedValue::try_from(Value::from(list)).unwrap())]);
        assert_eq!(bound_description(&results).as_deref(), Some("Ctrl+Space"));
        let other: Vec<(String, HashMap<String, OwnedValue>)> = vec![("other".into(), HashMap::new())];
        let results = HashMap::from([("shortcuts".to_string(), OwnedValue::try_from(Value::from(other)).unwrap())]);
        assert_eq!(bound_description(&results), None);
        assert_eq!(bound_description(&HashMap::new()), None);
    }

    const OWNER: &str = ":1.42";
    const SESSION_PATH: &str = "/org/freedesktop/portal/desktop/session/1_7/sonojot_5_1";

    fn shortcut(sender: &str, member: &str, session: &str, id: &str) -> Message {
        let from = ObjectPath::try_from(session).unwrap();
        Message::signal(PATH, INTERFACE, member)
            .unwrap()
            .sender(sender)
            .unwrap()
            .build(&(from, id, 1u64, HashMap::<String, Value<'_>>::new()))
            .unwrap()
    }

    fn owner_changed(sender: &str, name: &str, old: &str, new: &str) -> Message {
        Message::signal("/org/freedesktop/DBus", BUS, "NameOwnerChanged")
            .unwrap()
            .sender(sender)
            .unwrap()
            .build(&(name, old, new))
            .unwrap()
    }

    #[test]
    fn only_the_portal_that_holds_the_session_presses_the_shortcut() {
        let press = shortcut(OWNER, "Activated", SESSION_PATH, SHORTCUT_ID);
        assert_eq!(classify(&press, OWNER, SESSION_PATH), Some(Incoming::Shortcut(ShortcutState::Pressed)));
        let release = shortcut(OWNER, "Deactivated", SESSION_PATH, SHORTCUT_ID);
        assert_eq!(classify(&release, OWNER, SESSION_PATH), Some(Incoming::Shortcut(ShortcutState::Released)));
        // Another client on the session bus, with the portal's path,
        // interface and a guessed session handle.
        let forged = shortcut(":1.99", "Activated", SESSION_PATH, SHORTCUT_ID);
        assert_eq!(classify(&forged, OWNER, SESSION_PATH), None);
        // Another app's session or shortcut on the same portal.
        let other_session = shortcut(OWNER, "Activated", "/org/freedesktop/portal/desktop/session/1_8/other", SHORTCUT_ID);
        assert_eq!(classify(&other_session, OWNER, SESSION_PATH), None);
        assert_eq!(classify(&shortcut(OWNER, "Activated", SESSION_PATH, "other"), OWNER, SESSION_PATH), None);
        assert_eq!(classify(&shortcut(OWNER, "ShortcutsChanged", SESSION_PATH, SHORTCUT_ID), OWNER, SESSION_PATH), None);
    }

    #[test]
    fn the_session_ends_when_the_portal_closes_it_or_restarts() {
        let closed = |sender: &str| {
            Message::signal(SESSION_PATH, SESSION_INTERFACE, "Closed").unwrap().sender(sender).unwrap().build(&()).unwrap()
        };
        assert_eq!(classify(&closed(OWNER), OWNER, SESSION_PATH), Some(Incoming::Ended(Ended::Closed)));
        assert_eq!(classify(&closed(":1.99"), OWNER, SESSION_PATH), None);

        let restarted = owner_changed(BUS, DESTINATION, OWNER, ":1.77");
        assert_eq!(classify(&restarted, OWNER, SESSION_PATH), Some(Incoming::Ended(Ended::PortalRestarted)));
        let exited = owner_changed(BUS, DESTINATION, OWNER, "");
        assert_eq!(classify(&exited, OWNER, SESSION_PATH), Some(Incoming::Ended(Ended::PortalRestarted)));
        // The portal starting under the owner the session was made with.
        let started = owner_changed(BUS, DESTINATION, "", OWNER);
        assert_eq!(classify(&started, OWNER, SESSION_PATH), None);
        // Other names, and owner changes that do not come from the bus.
        assert_eq!(classify(&owner_changed(BUS, "org.example.Other", OWNER, ""), OWNER, SESSION_PATH), None);
        assert_eq!(classify(&owner_changed(":1.99", DESTINATION, OWNER, ""), OWNER, SESSION_PATH), None);
    }

    #[test]
    fn only_a_definite_answer_settles_portal_availability() {
        assert_eq!(probe_answer(Ok(1)), Some(true));
        assert_eq!(probe_answer(Ok(0)), Some(false));
        for absent in ["org.freedesktop.DBus.Error.ServiceUnknown", "org.freedesktop.DBus.Error.UnknownInterface", "org.freedesktop.DBus.Error.InvalidArgs"] {
            assert_eq!(probe_answer(Err(Some(absent.into()))), Some(false), "{absent}");
        }
        // Worth asking again: no bus yet, a portal still starting, a timeout.
        assert_eq!(probe_answer(Err(None)), None);
        for transient in ["org.freedesktop.DBus.Error.NoReply", "org.freedesktop.DBus.Error.TimedOut", "org.freedesktop.DBus.Error.Spawn.ChildExited"] {
            assert_eq!(probe_answer(Err(Some(transient.into()))), None, "{transient}");
        }
    }

    /// The private-bus tests each own the portal's name in turn.
    static PRIVATE_BUS: Mutex<()> = Mutex::new(());

    fn private_bus() -> std::sync::MutexGuard<'static, ()> {
        assert!(std::env::var_os("SONOJOT_TEST_PRIVATE_BUS").is_some(), "run under dbus-run-session with SONOJOT_TEST_PRIVATE_BUS=1");
        PRIVATE_BUS.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// A stand-in portal: CreateSession returns its request handle and
    /// reports the caller and that handle, and never answers on its own.
    struct StandIn {
        calls: mpsc::Sender<(String, String)>,
    }

    #[zbus::interface(name = "org.freedesktop.portal.GlobalShortcuts")]
    impl StandIn {
        fn create_session(
            &self,
            #[zbus(header)] header: zbus::message::Header<'_>,
            options: HashMap<String, OwnedValue>,
        ) -> OwnedObjectPath {
            let caller = header.sender().map(|s| s.to_string()).unwrap_or_default();
            let token = options.get("handle_token").and_then(|v| <&str>::try_from(&**v).ok().map(str::to_owned)).unwrap_or_default();
            let path = format!("{PATH}/request/{}/{token}", caller.trim_start_matches(':').replace('.', "_"));
            let _ = self.calls.send((caller, path.clone()));
            OwnedObjectPath::try_from(path).unwrap()
        }

        #[zbus(property)]
        fn version(&self) -> u32 {
            1
        }
    }

    fn stand_in() -> (Connection, mpsc::Receiver<(String, String)>) {
        let (calls, called) = mpsc::channel();
        let portal = zbus::blocking::connection::Builder::session()
            .unwrap()
            .name(DESTINATION)
            .unwrap()
            .serve_at(PATH, StandIn { calls })
            .unwrap()
            .build()
            .unwrap();
        (portal, called)
    }

    /// Open a session on a fresh app connection, in the background.
    fn opening(suffix: &'static str, timeout: Duration) -> std::thread::JoinHandle<Result<Result<(String, String), Ended>, String>> {
        std::thread::spawn(move || {
            let app = Connection::session().unwrap();
            open_session(&app, suffix, timeout)
                .map(|opened| opened.map(|opened| (opened.owner, opened.session.to_string())))
        })
    }

    /// `SONOJOT_TEST_PRIVATE_BUS=1 dbus-run-session -- cargo test --lib portal_private_bus -- --ignored`.
    /// CreateSession returns its handle, then the portal exits before its
    /// Response, or never sends one: the wait ends either way, so the bind
    /// can start a fresh session instead of reporting a bind in progress.
    #[test]
    #[ignore]
    fn portal_private_bus_create_session_ends_without_a_response() {
        let _bus = private_bus();
        let wait = Duration::from_secs(2);

        // A portal that answers: the session and the process holding it.
        let (portal, called) = stand_in();
        let answering = opening("answers", Duration::from_secs(10));
        let (caller, path) = called.recv_timeout(wait).unwrap();
        let results = HashMap::from([("session_handle", Value::from(SESSION_PATH))]);
        portal
            .emit_signal(Some(caller.as_str()), path.as_str(), "org.freedesktop.portal.Request", "Response", &(0u32, results))
            .unwrap();
        let owner = portal.unique_name().unwrap().to_string();
        assert_eq!(answering.join().unwrap(), Ok(Ok((owner, SESSION_PATH.to_string()))));
        portal.close().unwrap();

        // The portal exits after CreateSession returned, before the Response.
        let (portal, called) = stand_in();
        let started = std::time::Instant::now();
        let exiting = opening("exits", Duration::from_secs(30));
        called.recv_timeout(wait).unwrap();
        std::thread::sleep(Duration::from_millis(200));
        portal.close().unwrap();
        assert_eq!(exiting.join().unwrap(), Ok(Err(Ended::PortalRestarted)));
        assert!(started.elapsed() < Duration::from_secs(5), "{:?}", started.elapsed());

        // The portal stays but never answers: the timeout ends the wait.
        let (portal, called) = stand_in();
        let started = std::time::Instant::now();
        let silent = opening("silent", Duration::from_millis(600));
        called.recv_timeout(wait).unwrap();
        assert_eq!(silent.join().unwrap(), Ok(Err(Ended::TimedOut)));
        assert!(started.elapsed() < Duration::from_secs(3), "{:?}", started.elapsed());
        portal.close().unwrap();
    }

    /// On a private bus, never the desktop's:
    /// `SONOJOT_TEST_PRIVATE_BUS=1 dbus-run-session -- cargo test --lib portal_private_bus -- --ignored`.
    /// A stand-in portal owns the portal's name; a second client forges its
    /// signals. Only the stand-in's reach SonoJot, and its exit ends the session.
    #[test]
    #[ignore]
    fn portal_private_bus_accepts_only_the_session_owner() {
        let _bus = private_bus();
        let portal = Connection::session().unwrap();
        portal.request_name(DESTINATION).unwrap();
        let app = Connection::session().unwrap();
        let owner_changes = watch_owner(&app).unwrap();
        let owner = running_portal_owner(&app).unwrap();
        assert_eq!(owner, portal.unique_name().unwrap().as_str());
        let (sender, incoming) = mpsc::channel();
        forward(owner_changes, app.clone(), owner.clone(), String::new(), sender.clone()).unwrap();
        subscribe(&app, &owner, SESSION_PATH, &sender).unwrap();
        drop(sender);

        let emit = |conn: &Connection, member: &str| {
            let from = ObjectPath::try_from(SESSION_PATH).unwrap();
            conn.emit_signal(None::<&str>, PATH, INTERFACE, member, &(from, SHORTCUT_ID, 1u64, HashMap::<String, Value<'_>>::new()))
                .unwrap();
        };
        let intruder = Connection::session().unwrap();
        emit(&intruder, "Activated");
        emit(&portal, "Deactivated");
        let wait = Duration::from_secs(2);
        assert_eq!(incoming.recv_timeout(wait), Ok(Incoming::Shortcut(ShortcutState::Released)));
        // The intruder's Activated never arrives, before or after.
        emit(&intruder, "Activated");
        assert!(incoming.recv_timeout(Duration::from_millis(300)).is_err());

        // The portal process exits: the session is gone.
        portal.close().unwrap();
        assert_eq!(incoming.recv_timeout(wait), Ok(Incoming::Ended(Ended::PortalRestarted)));
        // And every subscription ends with the connection.
        let rest: Vec<_> = incoming.iter().collect();
        assert!(rest.iter().all(|i| matches!(i, Incoming::Ended(_))), "{rest:?}");
    }

    /// Against the session's real portal: `cargo test --lib portal_live -- --ignored`.
    /// Creates and binds a session, then releases it.
    #[test]
    #[ignore]
    fn portal_live_session_binds_and_releases() {
        assert_eq!(probe(), Some(true), "no GlobalShortcuts portal on this session bus");
        let conn = Connection::session().unwrap();
        let id = std::env::var("SONOJOT_TEST_APP_ID").unwrap_or_else(|_| APP_ID.into());
        eprintln!("register {id}: {:?}", register_app_id(&conn, &id));
        let created = request(&conn, "sonojot_test_create", CREATE_TIMEOUT, |portal, token| {
            let options: HashMap<&str, Value<'_>> = HashMap::from([
                ("handle_token", Value::from(token)),
                ("session_handle_token", Value::from("sonojot_test")),
            ]);
            portal.call("CreateSession", &(options,))
        })
        .unwrap();
        let session: String = created
            .get("session_handle")
            .and_then(|v| <&str>::try_from(&**v).map(str::to_owned).ok().or_else(|| ObjectPath::try_from(&**v).map(|p| p.to_string()).ok()))
            .unwrap();
        let session = OwnedObjectPath::try_from(session).unwrap();
        let bound = request(&conn, "sonojot_test_bind", BIND_TIMEOUT, |portal, token| {
            let shortcut: HashMap<&str, Value<'_>> = HashMap::from([
                ("description", Value::from("SonoJot portal test")),
                ("preferred_trigger", Value::from("CTRL+ALT+F12")),
            ]);
            let options: HashMap<&str, Value<'_>> = HashMap::from([("handle_token", Value::from(token))]);
            portal.call("BindShortcuts", &(&session, vec![(SHORTCUT_ID, shortcut)], "", options))
        })
        .unwrap();
        eprintln!("bound: {:?}", bound_description(&bound));
        assert!(bound_description(&bound).is_some());
        // SONOJOT_TEST_PORTAL_WAIT=20: trigger the shortcut by hand meanwhile.
        if let Some(seconds) = std::env::var("SONOJOT_TEST_PORTAL_WAIT").ok().and_then(|v| v.parse::<u64>().ok()) {
            let rule = MatchRule::builder().msg_type(MessageType::Signal).interface(INTERFACE).unwrap().path(PATH).unwrap().build();
            let events = MessageIterator::for_match_rule(rule, &conn, Some(16)).unwrap();
            let (sender, receiver) = mpsc::channel();
            std::thread::spawn(move || {
                for message in events.flatten() {
                    let member = message.header().member().map(|m| m.to_string()).unwrap_or_default();
                    let _ = sender.send(member);
                }
            });
            eprintln!("ready for {seconds}s");
            let deadline = std::time::Instant::now() + Duration::from_secs(seconds);
            while let Some(left) = deadline.checked_duration_since(std::time::Instant::now()) {
                match receiver.recv_timeout(left) {
                    Ok(member) => eprintln!("signal: {member}"),
                    Err(_) => break,
                }
            }
        }
        conn.close().unwrap();
    }
}
