//! Paste delivery in X11 sessions (GNOME on Xorg, Cinnamon, MATE, Xfce, KDE
//! on X11), through the X server itself rather than xdotool: EWMH for the
//! focused window and for handing focus back, XKB for held modifiers and for
//! the key that types V in the active layout, and XTest for the paste keys.
//! Used only when the session is X11; under Wayland, XWayland sees X11 windows
//! alone and cannot target the rest.
use crate::linux_desktop::PasteKeys;
use std::sync::Mutex;
use x11rb::{
    connection::{Connection, RequestConnection as _},
    protocol::{
        xkb::{self, ConnectionExt as _},
        xproto::{self, AtomEnum, ClientMessageEvent, ConnectionExt as _, EventMask, GrabMode, GrabStatus, KeyButMask},
        xtest::ConnectionExt as _,
    },
    rust_connection::RustConnection,
};

const KEY_PRESS: u8 = 2;
const KEY_RELEASE: u8 = 3;
const XK_V_UPPER: u32 = 0x0056;
const XK_V: u32 = 0x0076;
const XK_NUM_LOCK: u32 = 0xff7f;
/// Core modifier bits, which XKB key types also use. Bit n is row n of the
/// core modifier map.
const SHIFT_MASK: u8 = 1 << 0;
const LOCK_MASK: u8 = 1 << 1;
const CONTROL_MASK: u8 = 1 << 2;
const MOD1_MASK: u8 = 1 << 3;
const MOD3_MASK: u8 = 1 << 5;
const MOD4_MASK: u8 = 1 << 6;
const MOD5_MASK: u8 = 1 << 7;
/// Rows of the core modifier map.
const SHIFT_ROW: usize = 0;
const CONTROL_ROW: usize = 2;
/// Held down, these make the paste another shortcut (Ctrl, Shift, Alt,
/// Super) or move V to another level (Mod3 for Level5, Mod5 for AltGr).
/// Without XKB this is all [`modifiers_pressed`] can check.
const HELD_MASK: u8 = SHIFT_MASK | CONTROL_MASK | MOD1_MASK | MOD3_MASK | MOD4_MASK | MOD5_MASK;

struct Session {
    conn: RustConnection,
    root: xproto::Window,
    active_window: xproto::Atom,
    wm_pid: xproto::Atom,
    /// The server accepted XKB, so the active layout can be read.
    xkb: bool,
}

impl Session {
    fn open() -> Option<Self> {
        let (conn, screen) = x11rb::connect(None).ok()?;
        let root = conn.setup().roots.get(screen)?.root;
        let atom = |name: &[u8]| conn.intern_atom(false, name).ok()?.reply().ok().map(|r| r.atom);
        let active_window = atom(b"_NET_ACTIVE_WINDOW")?;
        let wm_pid = atom(b"_NET_WM_PID")?;
        // XKB requests fail until the client has asked for the extension.
        let xkb = conn
            .xkb_use_extension(1, 0)
            .ok()
            .and_then(|cookie| cookie.reply().ok())
            .is_some_and(|reply| reply.supported);
        if xkb {
            // A keymap or modifier map change reaches this connection as an
            // event, so a paste can tell that the keys it resolved are stale.
            let events = xkb::EventType::NEW_KEYBOARD_NOTIFY | xkb::EventType::MAP_NOTIFY;
            let parts = xkb::MapPart::KEY_TYPES | xkb::MapPart::KEY_SYMS | xkb::MapPart::MODIFIER_MAP;
            let _ = conn.xkb_select_events(
                xkb::DeviceSpec::from(xkb::ID::USE_CORE_KBD),
                xkb::EventType::from(0u16),
                events,
                parts,
                parts,
                &xkb::SelectEventsAux::new(),
            );
        }
        Some(Self { conn, root, active_window, wm_pid, xkb })
    }

    fn cardinal(&self, window: xproto::Window, property: xproto::Atom, kind: AtomEnum) -> Option<u32> {
        let reply = self.conn.get_property(false, window, property, kind, 0, 1).ok()?.reply().ok()?;
        let value = reply.value32()?.next();
        value
    }

    fn class(&self, window: xproto::Window) -> String {
        // WM_CLASS is "instance\0class\0"; the class names the application.
        let Some(reply) = self
            .conn
            .get_property(false, window, AtomEnum::WM_CLASS, AtomEnum::STRING, 0, 256)
            .ok()
            .and_then(|cookie| cookie.reply().ok())
        else {
            return String::new();
        };
        let mut parts = reply.value.split(|b| *b == 0).filter(|p| !p.is_empty());
        let instance = parts.next().unwrap_or_default();
        let class = parts.next().unwrap_or(instance);
        String::from_utf8_lossy(class).into_owned()
    }

    fn exists(&self, id: xproto::Window) -> bool {
        self.conn.get_window_attributes(id).ok().and_then(|c| c.reply().ok()).is_some()
    }

    /// The window `id` with the client identity it reports now.
    fn window(&self, id: xproto::Window) -> Option<Window> {
        (id != 0 && self.exists(id)).then(|| Window {
            id,
            pid: self.cardinal(id, self.wm_pid, AtomEnum::CARDINAL).unwrap_or(0),
            class: self.class(id),
        })
    }

    fn active(&self) -> Option<Window> {
        // The property can outlive its window (XWayland under a Wayland
        // compositor leaves it stale); a missing window is no focus at all.
        self.window(self.cardinal(self.root, self.active_window, AtomEnum::WINDOW)?)
    }

    /// The window with keyboard focus, where the keys XTest sends arrive.
    fn input_focus(&self) -> Option<xproto::Window> {
        self.conn.get_input_focus().ok()?.reply().ok().map(|reply| reply.focus)
    }

    /// Keyboard focus window `focus` is `id` or a window inside it.
    fn focus_within(&self, focus: xproto::Window, id: xproto::Window) -> bool {
        focus_inside(focus, id, self.root, |window| {
            self.conn.query_tree(window).ok()?.reply().ok().map(|tree| tree.parent)
        })
    }

    fn keyboard_state(&self) -> Option<KeyboardState> {
        let state = self.conn.xkb_get_state(xkb::DeviceSpec::from(xkb::ID::USE_CORE_KBD)).ok()?.reply().ok()?;
        Some(KeyboardState::from(&state))
    }

    fn keymap(&self) -> Option<Keymap> {
        let reply = self
            .conn
            .xkb_get_map(
                xkb::DeviceSpec::from(xkb::ID::USE_CORE_KBD),
                xkb::MapPart::KEY_TYPES | xkb::MapPart::KEY_SYMS,
                xkb::MapPart::from(0u16),
                0, 0, 0, 0, 0, 0, 0, 0,
                xkb::VMod::from(0u16),
                0, 0, 0, 0, 0, 0,
            )
            .ok()?
            .reply()
            .ok()?;
        Some(Keymap {
            first_keycode: reply.first_key_sym,
            types: reply
                .map
                .types_rtrn?
                .iter()
                .map(|kind| KeyType {
                    mods_mask: real_mods(kind.mods_mask),
                    map: kind.map.iter().filter(|e| e.active).map(|e| (real_mods(e.mods_mask), e.level)).collect(),
                })
                .collect(),
            keys: reply
                .map
                .syms_rtrn?
                .into_iter()
                .map(|key| Key { types: key.kt_index, group_info: key.group_info, width: key.width, syms: key.syms })
                .collect(),
        })
    }

    /// Everything about the keyboard a paste needs, read before any check of
    /// the target so that no round trip separates that check from the keys.
    fn resolve(&self, chord: &[usize]) -> Result<Resolved, Paste> {
        if !self.xkb {
            return Err(Paste::KeysUnresolved);
        }
        // Map changes from before this point are already in the keys read now.
        while let Ok(Some(_)) = self.conn.poll_for_event() {}
        let map = self.conn.get_modifier_mapping().ok().and_then(|c| c.reply().ok()).ok_or(Paste::Rejected)?;
        let per_modifier = usize::from(map.keycodes_per_modifier());
        let state = self.keyboard_state().ok_or(Paste::Rejected)?;
        let keymap = self.keymap().ok_or(Paste::KeysUnresolved)?;
        // Modifiers are found by role, so remapped Ctrl or Shift keys still
        // work, and Num Lock is whichever modifier its key sets.
        let modifiers = first_modifier_keys(&map.keycodes, per_modifier);
        let num_lock = modifier_mask_of(&map.keycodes, per_modifier, &keymap.keycodes_typing(XK_NUM_LOCK));
        let keys = chord_keys(&keymap, &modifiers, num_lock, state, chord)?;
        Ok(Resolved { keys, state })
    }

    /// A keymap or modifier map change arrived since [`Session::resolve`].
    fn keyboard_changed(&self) -> bool {
        let mut changed = false;
        while let Ok(Some(event)) = self.conn.poll_for_event() {
            changed |= matches!(
                event,
                x11rb::protocol::Event::XkbMapNotify(_)
                    | x11rb::protocol::Event::XkbNewKeyboardNotify(_)
                    | x11rb::protocol::Event::MappingNotify(_)
            );
        }
        changed
    }

    fn paste(&self, target: &Window, keys: PasteKeys) -> Option<Paste> {
        let chord: &[usize] = match keys {
            PasteKeys::CtrlV => &[CONTROL_ROW],
            PasteKeys::CtrlShiftV => &[CONTROL_ROW, SHIFT_ROW],
            PasteKeys::ClipboardOnly => return Some(Paste::KeysUnresolved),
        };
        // The numeric window id alone is not the target: X11 reuses ids once
        // a client exits. Without the client's identity there is nothing to
        // tell the captured window from a reused id.
        if !target.verifiable() {
            return Some(Paste::Unverifiable);
        }
        // Everything that takes an open-ended number of round trips happens
        // before the server grab: the keys, the client identity and the walk
        // from the focus window up to the captured one.
        let resolved = match self.resolve(chord) {
            Ok(resolved) => resolved,
            Err(paste) => return Some(paste),
        };
        if self.active().as_ref() != Some(target) {
            return Some(Paste::FocusMoved);
        }
        let Some(focus) = self.input_focus() else { return Some(Paste::Rejected) };
        if !self.focus_within(focus, target.id) {
            return Some(Paste::FocusPending);
        }
        let pressed = {
            // No other client runs while the server is grabbed: the window
            // manager cannot move focus, and no client can change the keymap
            // or take the keyboard, between the checks below and the key
            // presses. The grab ends when this block does, on every path; if
            // the process dies, the server ends it with the connection.
            //
            // Worst case under the grab: one round trip. GetInputFocus,
            // XkbGetState and GrabKeyboard go out together and are answered
            // together; after them come only requests without replies
            // (UngrabKeyboard, at most three XTest presses, UngrabKeyboard,
            // UngrabServer).
            let Some(_grab) = ServerGrab::new(&self.conn) else { return Some(Paste::Rejected) };
            let core = xkb::DeviceSpec::from(xkb::ID::USE_CORE_KBD);
            // X11 cannot say who holds a keyboard grab, only whether someone
            // does: a launcher or menu that grabbed it would receive the keys
            // while the captured window keeps focus. A successful probe
            // sends the focused window one FocusOut (mode Grab) and one
            // FocusIn (mode Ungrab) before the keys; the protocol has no
            // grab without them, and a root grab sends fewer than a grab on
            // the focus window, which gets a pair at each end.
            let requests = (
                self.conn.get_input_focus(),
                self.conn.xkb_get_state(core),
                self.conn.grab_keyboard(false, self.root, x11rb::CURRENT_TIME, GrabMode::ASYNC, GrabMode::ASYNC),
            );
            let (Ok(focus_now), Ok(state_now), Ok(probe)) = requests else { return Some(Paste::Rejected) };
            let (Ok(focus_now), Ok(state_now), Ok(probe)) = (focus_now.reply(), state_now.reply(), probe.reply()) else {
                return Some(Paste::Rejected);
            };
            // The replies bring every event sent before them.
            if self.keyboard_changed() || KeyboardState::from(&state_now) != resolved.state {
                return Some(Paste::KeyboardChanged);
            }
            if focus_now.focus != focus {
                return Some(Paste::FocusPending);
            }
            // AlreadyGrabbed, Frozen, NotViewable or InvalidTime: another
            // client owns the keyboard, or the state is not safe to type into.
            if probe.status != GrabStatus::SUCCESS {
                return Some(Paste::KeyboardGrabbed);
            }
            // Released at once; the server grab keeps anyone else from taking
            // the keyboard before the presses.
            if self.conn.ungrab_keyboard(x11rb::CURRENT_TIME).is_err() {
                return Some(Paste::Rejected);
            }
            let mut pressed = Vec::new();
            for &key in &resolved.keys {
                if self.conn.xtest_fake_input(KEY_PRESS, key, 0, self.root, 0, 0, 0).is_err() {
                    break;
                }
                pressed.push(key);
            }
            // The server delivers each press to the focused window as it
            // processes the request, which is before UngrabServer.
            pressed
        };
        let mut ok = pressed.len() == resolved.keys.len();
        let _ = self.conn.flush();
        std::thread::sleep(std::time::Duration::from_millis(12));
        // Releases carry no text; they go out after the grab, wherever focus is.
        for &key in pressed.iter().rev() {
            ok &= self.conn.xtest_fake_input(KEY_RELEASE, key, 0, self.root, 0, 0, 0).is_ok();
        }
        ok &= self.conn.flush().is_ok();
        // A round trip proves the server processed the batch.
        ok &= self.conn.get_input_focus().ok().and_then(|c| c.reply().ok()).is_some();
        Some(if ok { Paste::Sent } else { Paste::Rejected })
    }
}

/// Holds the X server grabbed until dropped, including during a panic, and
/// releases the keyboard-grab probe with it (a no-op when this connection
/// holds no keyboard grab).
struct ServerGrab<'a>(&'a RustConnection);

impl<'a> ServerGrab<'a> {
    fn new(conn: &'a RustConnection) -> Option<Self> {
        conn.grab_server().ok()?;
        Some(Self(conn))
    }
}

impl Drop for ServerGrab<'_> {
    fn drop(&mut self) {
        let _ = self.0.ungrab_keyboard(x11rb::CURRENT_TIME);
        let _ = self.0.ungrab_server();
        let _ = self.0.flush();
    }
}

/// The keyboard state that decides what a key types.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct KeyboardState {
    /// Modifiers whose keys are physically down (XKB base modifiers).
    depressed: u8,
    /// Depressed, latched and locked together: what a key press sees.
    effective: u8,
    group: u8,
}

impl From<&xkb::GetStateReply> for KeyboardState {
    fn from(state: &xkb::GetStateReply) -> Self {
        Self { depressed: real_mods(state.base_mods), effective: real_mods(state.mods), group: u8::from(state.group) }
    }
}

/// The keys to press, in order, and the keyboard state they were found for.
struct Resolved {
    keys: Vec<u8>,
    state: KeyboardState,
}

/// The first nonzero keycode in each of the eight modifier map rows.
fn first_modifier_keys(keycodes: &[u8], per_modifier: usize) -> [Option<u8>; 8] {
    let mut rows = [None; 8];
    if per_modifier > 0 {
        for (row, keys) in keycodes.chunks(per_modifier).take(8).enumerate() {
            rows[row] = keys.iter().copied().find(|&key| key != 0);
        }
    }
    rows
}

/// The modifier bits whose rows of the modifier map hold any of `keys`.
fn modifier_mask_of(keycodes: &[u8], per_modifier: usize, keys: &[u8]) -> u8 {
    if per_modifier == 0 {
        return 0;
    }
    keycodes
        .chunks(per_modifier)
        .take(8)
        .enumerate()
        .filter(|(_, row)| row.iter().any(|key| *key != 0 && keys.contains(key)))
        .fold(0, |mask, (row, _)| mask | 1 << row)
}

/// The chord to press: the key for each modifier row in `chord`, then the
/// key that types V with them held, in the state the keyboard is in now.
///
/// Only Caps Lock and Num Lock (`num_lock`, found from the modifier map) may
/// be in effect: with them, Ctrl+V and Ctrl+Shift+V still arrive as the paste
/// shortcut, the key typing `V` or `v`. Any other modifier would turn the
/// chord into another shortcut (a sticky Alt makes it Ctrl+Alt+V) or move V
/// to another level (AltGr down on a German layout types „). Held down, it
/// postpones the paste until it comes up; latched or locked, it ends it.
fn chord_keys(keymap: &Keymap, modifiers: &[Option<u8>; 8], num_lock: u8, state: KeyboardState, chord: &[usize]) -> Result<Vec<u8>, Paste> {
    if state.depressed & !num_lock != 0 {
        return Err(Paste::ModifiersHeld);
    }
    if state.effective & !(LOCK_MASK | num_lock) != 0 {
        return Err(Paste::ModifiersLocked);
    }
    let mut keys = Vec::with_capacity(chord.len() + 1);
    let mut mods = state.effective;
    for &row in chord {
        keys.push(modifiers.get(row).copied().flatten().ok_or(Paste::KeysUnresolved)?);
        mods |= 1 << row;
    }
    keys.push(keymap.keycode(state.group, mods, &[XK_V, XK_V_UPPER]).ok_or(Paste::KeysUnresolved)?);
    Ok(keys)
}

fn real_mods(mask: impl Into<u16>) -> u8 {
    // The eight core modifiers; XKB keeps virtual modifiers elsewhere.
    (mask.into() & 0xff) as u8
}

/// Walk up from the focus window: true when it is `target` or inside it.
/// None (0) and PointerRoot (1) are not windows: keys would go nowhere, or to
/// whatever is under the pointer.
fn focus_inside(focus: u32, target: u32, root: u32, parent: impl Fn(u32) -> Option<u32>) -> bool {
    let mut window = focus;
    // Real window trees are shallow; the bound only guards a broken reply.
    for _ in 0..64 {
        if window == target {
            return true;
        }
        if window <= 1 || window == root {
            return false;
        }
        match parent(window) {
            Some(next) => window = next,
            None => return false,
        }
    }
    false
}

/// An XKB key type: which modifiers it looks at, and the level each
/// combination of them selects. Combinations not listed select level 1 (0).
#[derive(Clone, Debug)]
struct KeyType {
    mods_mask: u8,
    /// Active map entries: (modifiers, level).
    map: Vec<(u8, u8)>,
}

/// One key's symbols: `width` levels for each group, and a key type per group.
#[derive(Clone, Debug)]
struct Key {
    types: [u8; 4],
    group_info: u8,
    width: u8,
    syms: Vec<u32>,
}

/// The parts of the XKB keyboard map that decide which keysym a key types.
#[derive(Clone, Debug)]
struct Keymap {
    first_keycode: u8,
    types: Vec<KeyType>,
    keys: Vec<Key>,
}

impl Keymap {
    /// What `key` types in `group` with `mods` in effect, following the XKB
    /// rules for groups a key lacks (wrap, clamp or redirect).
    fn keysym(&self, key: &Key, group: u8, mods: u8) -> Option<u32> {
        let groups = key.group_info & 0x0f;
        if groups == 0 {
            return None;
        }
        let group = if group < groups {
            group
        } else {
            match key.group_info & 0xc0 {
                0x40 => groups - 1,
                0x80 => Some((key.group_info >> 4) & 0x03).filter(|g| *g < groups).unwrap_or(0),
                _ => group % groups,
            }
        };
        let kind = self.types.get(usize::from(*key.types.get(usize::from(group))?))?;
        let masked = mods & kind.mods_mask;
        let level = kind.map.iter().find(|(m, _)| *m == masked).map_or(0, |(_, level)| *level);
        if level >= key.width {
            return None;
        }
        let index = usize::from(group) * usize::from(key.width) + usize::from(level);
        key.syms.get(index).copied().filter(|&sym| sym != 0)
    }

    /// Every keycode with `sym` in any group or level.
    fn keycodes_typing(&self, sym: u32) -> Vec<u8> {
        self.keys
            .iter()
            .enumerate()
            .filter(|(_, key)| key.syms.contains(&sym))
            .filter_map(|(index, _)| u8::try_from(usize::from(self.first_keycode) + index).ok())
            .collect()
    }

    /// The lowest keycode that types one of `wanted` in `group` with `mods`
    /// in effect. Any other group is ignored: under US and Dvorak, the key
    /// that types V in US types K in Dvorak.
    fn keycode(&self, group: u8, mods: u8, wanted: &[u32]) -> Option<u8> {
        self.keys
            .iter()
            .position(|key| self.keysym(key, group, mods).is_some_and(|sym| wanted.contains(&sym)))
            .and_then(|index| u8::try_from(usize::from(self.first_keycode) + index).ok())
    }
}

/// One cached connection, reopened after the server goes away.
static SESSION: Mutex<Option<Session>> = Mutex::new(None);

fn with<T>(f: impl Fn(&Session) -> Option<T>) -> Option<T> {
    let mut slot = SESSION.lock().ok()?;
    if slot.is_none() {
        *slot = Session::open();
    }
    let result = f(slot.as_ref()?);
    if result.is_none() && slot.as_ref().is_some_and(|s| s.conn.get_input_focus().ok().and_then(|c| c.reply().ok()).is_none()) {
        // The connection broke; the next call reconnects.
        *slot = None;
    }
    result
}

/// A top-level window and the client identity it reported. Two values are
/// equal only when the window id, `_NET_WM_PID` and WM_CLASS all match, so a
/// reused id owned by another client is a different window.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Window {
    pub id: u32,
    /// `_NET_WM_PID`, or 0 when the client does not set it.
    pub pid: u32,
    pub class: String,
}

impl Window {
    /// The window reports enough identity (`_NET_WM_PID` and WM_CLASS) to
    /// tell it from another client's window under a reused id.
    pub fn verifiable(&self) -> bool {
        self.id != 0 && self.pid != 0 && !self.class.trim().is_empty()
    }
}

/// What became of a paste request. Only `Sent` pressed any key.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Paste {
    Sent,
    /// The active window is no longer the captured client.
    FocusMoved,
    /// The captured window is active, but keyboard focus is not inside it yet.
    FocusPending,
    /// No key types V in the active layout, or a modifier key is missing.
    KeysUnresolved,
    /// A modifier other than Caps Lock or Num Lock is physically held.
    ModifiersHeld,
    /// A modifier other than Caps Lock or Num Lock is latched or locked (a
    /// sticky Alt, a locked level), so the chord would be another shortcut.
    ModifiersLocked,
    /// Another client holds an active keyboard grab (an open launcher or
    /// menu), which would receive the keys instead of the focused window.
    KeyboardGrabbed,
    /// The keymap, modifier map or layout group changed after the keys were
    /// resolved.
    KeyboardChanged,
    /// The captured window lacks `_NET_WM_PID` or WM_CLASS, so a reused
    /// window id cannot be told from it.
    Unverifiable,
    /// The X server refused the request or the connection failed.
    Rejected,
}

/// The focused top-level window (`_NET_ACTIVE_WINDOW`), or None when nothing
/// has focus or the window manager does not publish it.
pub fn active_window() -> Option<Window> {
    with(Session::active)
}

/// Window `id` as it is now, with its current client identity.
pub fn window(id: u32) -> Option<Window> {
    with(|s| s.window(id))
}

/// Ask the window manager to focus `target`, as a pager would (EWMH source
/// 2), so focus-stealing prevention lets it through. Nothing is sent unless
/// the window still belongs to the captured client.
pub fn activate(target: &Window) -> bool {
    target.id != 0
        && with(|s| {
            if s.window(target.id).as_ref() != Some(target) {
                return None;
            }
            let event = ClientMessageEvent::new(32, target.id, s.active_window, [2u32, 0, 0, 0, 0]);
            s.conn
                .send_event(false, s.root, EventMask::SUBSTRUCTURE_REDIRECT | EventMask::SUBSTRUCTURE_NOTIFY, event)
                .ok()?;
            s.conn.flush().ok()
        })
        .is_some()
}

/// Ctrl, Shift, Alt, Super, AltGr (Mod5) or Level5 (Mod3) is held right now.
/// X11 reports this exactly, so paste waits for them to come up instead of
/// guessing. XKB tells keys held down from locked ones; without it, the core
/// state cannot, and a locked Mod3 or Mod5 also counts as held.
pub fn modifiers_pressed() -> bool {
    with(|s| {
        if s.xkb {
            return s.keyboard_state().map(|state| state.depressed & HELD_MASK != 0);
        }
        s.conn.query_pointer(s.root).ok()?.reply().ok().map(|r| held(r.mask))
    })
    .unwrap_or(false)
}

fn held(mask: KeyButMask) -> bool {
    u16::from(mask) & u16::from(HELD_MASK) != 0
}

/// The XTest extension is present, so paste keys can be sent.
pub fn available() -> bool {
    with(|s| {
        s.conn
            .extension_information(x11rb::protocol::xtest::X11_EXTENSION_NAME)
            .ok()
            .flatten()
            .map(|_| ())
    })
    .is_some()
}

/// Paste into `target` with `keys` (see [`PasteKeys`]). First the keys are
/// resolved in the active layout, with no modifier but Caps Lock and Num Lock
/// in effect; the active window must be the captured client, and keyboard
/// focus a window inside it. Then, with the server grabbed so nothing can
/// change in between, focus must still be on that same window, the keyboard
/// as it was when the keys were resolved, and no other client may hold a
/// keyboard grab. Every key pressed is released again, even after a failure.
pub fn send_paste(target: &Window, keys: PasteKeys) -> Paste {
    with(|s| s.paste(target, keys)).unwrap_or(Paste::Rejected)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    /// Against a live X server (`DISPLAY` set), reading only; it sends no keys:
    /// `cargo test --lib x11_live -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn x11_live_server_answers_every_query() {
        assert!(available(), "no X server with XTest on DISPLAY");
        let keys = with(|s| {
            let rows: [&[usize]; 2] = [&[CONTROL_ROW], &[CONTROL_ROW, SHIFT_ROW]];
            Some(rows.map(|rows| s.resolve(rows).map(|resolved| resolved.keys)))
        });
        eprintln!("Ctrl+V, Ctrl+Shift+V: {keys:?}");
        assert!(keys.is_some_and(|keys| keys.iter().all(Result::is_ok)));
        let active = active_window();
        eprintln!("active {active:?} modifiers_held {}", modifiers_pressed());
        if let Some(window) = active {
            assert_eq!(super::window(window.id), Some(window.clone()));
            let focus_inside = with(|s| Some(s.focus_within(s.input_focus()?, window.id)));
            eprintln!("keyboard focus inside the active window: {focus_inside:?}");
        }
        assert_eq!(super::window(0), None);
    }

    /// Against a private X server only, never a desktop: it sends keys.
    /// Start one with the German and US Dvorak layouts, then run
    /// `SONOJOT_TEST_PRIVATE_X=:87 DISPLAY=:87 cargo test --lib x11_private -- --ignored`:
    /// ```text
    /// Xvfb :87 -nolisten tcp -noreset & setxkbmap -display :87 -layout de,us -variant ,dvorak
    /// ```
    /// It refuses a display with a window manager. The test plays the window
    /// manager for two windows of its own.
    #[test]
    #[ignore]
    fn x11_private_server_delivers_only_to_the_captured_window() {
        use x11rb::protocol::{xproto::*, Event};
        use x11rb::wrapper::ConnectionExt as _;
        let display = std::env::var("SONOJOT_TEST_PRIVATE_X").expect("set SONOJOT_TEST_PRIVATE_X to the private display");
        assert_eq!(std::env::var("DISPLAY").ok().as_deref(), Some(display.as_str()), "DISPLAY must be the private display");
        assert!(std::env::var_os("WAYLAND_DISPLAY").is_none());
        let (conn, screen) = x11rb::connect(Some(&display)).unwrap();
        let root = conn.setup().roots[screen].root;
        let atom = |name: &[u8]| conn.intern_atom(false, name).unwrap().reply().unwrap().atom;
        let supporting = conn.get_property(false, root, atom(b"_NET_SUPPORTING_WM_CHECK"), AtomEnum::WINDOW, 0, 1).unwrap().reply().unwrap();
        assert!(supporting.value.is_empty(), "this display has a window manager; use a private X server");
        conn.xkb_use_extension(1, 0).unwrap().reply().unwrap();
        let (active_atom, pid_atom) = (atom(b"_NET_ACTIVE_WINDOW"), atom(b"_NET_WM_PID"));

        let make = |class: &[u8], pid: Option<u32>| {
            let id = conn.generate_id().unwrap();
            let aux = CreateWindowAux::new().event_mask(EventMask::KEY_PRESS | EventMask::KEY_RELEASE | EventMask::FOCUS_CHANGE);
            conn.create_window(0, id, root, 0, 0, 100, 100, 0, WindowClass::INPUT_OUTPUT, 0, &aux).unwrap();
            conn.change_property8(PropMode::REPLACE, id, AtomEnum::WM_CLASS, AtomEnum::STRING, class).unwrap();
            if let Some(pid) = pid {
                conn.change_property32(PropMode::REPLACE, id, pid_atom, AtomEnum::CARDINAL, &[pid]).unwrap();
            }
            conn.map_window(id).unwrap();
            id
        };
        let pid = std::process::id();
        let (a, b) = (make(b"editor\0Editor\0", Some(pid)), make(b"other\0Other\0", Some(pid + 1)));
        let anonymous = make(b"", None);
        let focus = |conn: &RustConnection, window: u32| {
            conn.set_input_focus(InputFocus::PARENT, window, x11rb::CURRENT_TIME).unwrap();
            conn.change_property32(PropMode::REPLACE, root, active_atom, AtomEnum::WINDOW, &[window]).unwrap();
            conn.flush().unwrap();
        };
        focus(&conn, a);
        conn.sync().unwrap();
        let target = active_window().expect("window A is active");
        assert_eq!(target, super::Window { id: a, pid, class: "Editor".into() });
        let core = xkb::DeviceSpec::from(xkb::ID::USE_CORE_KBD);
        let none = ModMask::from(0u16);
        let lock_group = |group: xkb::Group| {
            conn.xkb_latch_lock_state(core, none, none, true, group, none, false, 0).unwrap();
            conn.sync().unwrap();
        };
        let lock_mods = |mods: u8| {
            conn.xkb_latch_lock_state(core, ModMask::from(0xffu16), ModMask::from(u16::from(mods)), false, xkb::Group::M1, none, false, 0).unwrap();
            conn.sync().unwrap();
        };
        // x11rb sends LatchLockState with modLatches 0; this is the same
        // request with modLatches set, as sticky keys would latch a modifier.
        let latch_mods = |mods: u8| {
            let opcode = conn.extension_information(xkb::X11_EXTENSION_NAME).unwrap().unwrap().major_opcode;
            let spec = u16::from(core).to_ne_bytes();
            let request = [opcode, 5, 4, 0, spec[0], spec[1], 0, 0, 0, 0, 0xff, mods, 0, 0, 0, 0];
            conn.send_request_without_reply(&[std::io::IoSlice::new(&request)], Vec::new()).unwrap();
            conn.sync().unwrap();
        };
        // Key presses each window received (window, keycode, state), and
        // the focus changes A and B saw (FocusIn or not, window, mode).
        let events = |conn: &RustConnection| {
            conn.sync().unwrap();
            let (mut presses, mut focus_changes) = (Vec::new(), Vec::new());
            while let Some(event) = conn.poll_for_event().unwrap() {
                match event {
                    Event::KeyPress(press) => presses.push((press.event, press.detail, u16::from(press.state))),
                    Event::FocusIn(change) => focus_changes.push((true, change.event, change.mode)),
                    Event::FocusOut(change) => focus_changes.push((false, change.event, change.mode)),
                    _ => {}
                }
            }
            (presses, focus_changes)
        };
        let presses = |conn: &RustConnection| events(conn).0;
        let resolver = Session::open().unwrap();
        let typed = |keycode: u8, state: u16| {
            let keymap = resolver.keymap().unwrap();
            let group = ((state >> 13) & 3) as u8;
            keymap.keysym(&keymap.keys[usize::from(keycode - keymap.first_keycode)], group, (state & 0xff) as u8)
        };
        lock_group(xkb::Group::M1);
        lock_mods(0);
        let _ = presses(&conn);

        // German: Ctrl+V on keycode 55. The keyboard-grab probe costs A one
        // Grab/Ungrab focus pair before the keys, and A keeps focus.
        assert_eq!(send_paste(&target, PasteKeys::CtrlV), Paste::Sent);
        let (seen, focus_changes) = events(&conn);
        assert_eq!(seen.iter().map(|p| (p.0, p.1)).collect::<Vec<_>>(), vec![(a, 37), (a, 55)], "{seen:?}");
        assert_eq!(typed(55, seen[1].2), Some(XK_V));
        assert_eq!(focus_changes, vec![(false, a, NotifyMode::GRAB), (true, a, NotifyMode::UNGRAB)]);
        assert_eq!(conn.get_input_focus().unwrap().reply().unwrap().focus, a);

        // Caps Lock on: Ctrl+V types V, Ctrl+Shift+V types v (Shift cancels
        // Caps Lock), both with the chord's modifiers and Lock. Num Lock on
        // as well changes nothing.
        lock_mods(LOCK_MASK);
        assert_eq!(send_paste(&target, PasteKeys::CtrlV), Paste::Sent);
        let seen = presses(&conn);
        assert_eq!(seen.iter().map(|p| (p.0, p.1)).collect::<Vec<_>>(), vec![(a, 37), (a, 55)], "{seen:?}");
        assert_eq!(seen[1].2 & 0xff, u16::from(CONTROL_MASK | LOCK_MASK));
        assert_eq!(typed(55, seen[1].2), Some(XK_V_UPPER));
        lock_mods(LOCK_MASK | MOD2_MASK);
        assert_eq!(send_paste(&target, PasteKeys::CtrlShiftV), Paste::Sent);
        let seen = presses(&conn);
        assert_eq!(seen.iter().map(|p| (p.0, p.1)).collect::<Vec<_>>(), vec![(a, 37), (a, 50), (a, 55)], "{seen:?}");
        assert_eq!(seen[2].2 & 0xff, u16::from(CONTROL_MASK | SHIFT_MASK | LOCK_MASK | MOD2_MASK));
        assert_eq!(typed(55, seen[2].2), Some(XK_V));
        lock_mods(0);

        // Alt latched (sticky keys) or locked: the chord would be Ctrl+Alt+V,
        // so nothing is pressed and the text stays on the clipboard.
        latch_mods(MOD1_MASK);
        assert_eq!(resolver.keyboard_state().unwrap().effective & MOD1_MASK, MOD1_MASK, "Alt did not latch");
        assert_eq!(send_paste(&target, PasteKeys::CtrlV), Paste::ModifiersLocked);
        assert!(presses(&conn).is_empty());
        latch_mods(0);
        lock_mods(MOD1_MASK);
        assert_eq!(send_paste(&target, PasteKeys::CtrlShiftV), Paste::ModifiersLocked);
        assert!(presses(&conn).is_empty());
        lock_mods(0);
        assert_eq!(resolver.keyboard_state().unwrap().effective, 0);

        // AltGr held (Right Alt, ISO_Level3_Shift): nothing is pressed;
        // keycode 55 would type „ with AltGr.
        conn.xtest_fake_input(KEY_PRESS, 108, 0, root, 0, 0, 0).unwrap();
        conn.sync().unwrap();
        let _ = presses(&conn);
        assert!(modifiers_pressed());
        assert_eq!(send_paste(&target, PasteKeys::CtrlV), Paste::ModifiersHeld);
        assert_eq!(typed(55, u16::from(MOD5_MASK) | u16::from(CONTROL_MASK)), Some(XK_DOUBLELOWQUOTEMARK));
        assert!(presses(&conn).is_empty());
        conn.xtest_fake_input(KEY_RELEASE, 108, 0, root, 0, 0, 0).unwrap();
        conn.sync().unwrap();
        assert!(!modifiers_pressed());

        // Dvorak, the second group: V is keycode 60, and Ctrl+Shift+V.
        lock_group(xkb::Group::M2);
        assert_eq!(send_paste(&target, PasteKeys::CtrlShiftV), Paste::Sent);
        let seen = presses(&conn);
        assert_eq!(seen.iter().map(|p| (p.0, p.1)).collect::<Vec<_>>(), vec![(a, 37), (a, 50), (a, 60)], "{seen:?}");
        assert_eq!(typed(60, seen[2].2), Some(XK_V_UPPER));
        lock_group(xkb::Group::M1);

        // A window without _NET_WM_PID or WM_CLASS is not a verifiable target.
        focus(&conn, anonymous);
        let unverified = active_window().unwrap();
        assert_eq!(send_paste(&unverified, PasteKeys::CtrlV), Paste::Unverifiable);
        assert!(presses(&conn).is_empty());
        focus(&conn, a);

        // Another client holds the keyboard (a launcher) while A keeps focus
        // and stays the active window: nothing is pressed, to anyone.
        let (launcher, _) = x11rb::connect(Some(&display)).unwrap();
        let grab = launcher.grab_keyboard(false, root, x11rb::CURRENT_TIME, GrabMode::ASYNC, GrabMode::ASYNC).unwrap().reply().unwrap();
        assert_eq!(grab.status, GrabStatus::SUCCESS);
        let _ = events(&conn);
        assert_eq!(active_window().as_ref(), Some(&target));
        assert_eq!(send_paste(&target, PasteKeys::CtrlV), Paste::KeyboardGrabbed);
        assert_eq!(send_paste(&target, PasteKeys::CtrlShiftV), Paste::KeyboardGrabbed);
        assert!(presses(&conn).is_empty());
        launcher.sync().unwrap();
        while let Some(event) = launcher.poll_for_event().unwrap() {
            assert!(!matches!(event, Event::KeyPress(_)), "the launcher received a key: {event:?}");
        }
        launcher.ungrab_keyboard(x11rb::CURRENT_TIME).unwrap();
        launcher.sync().unwrap();
        let _ = events(&conn);
        assert_eq!(send_paste(&target, PasteKeys::CtrlV), Paste::Sent);
        assert_eq!(presses(&conn).iter().map(|p| (p.0, p.1)).collect::<Vec<_>>(), vec![(a, 37), (a, 55)]);
        drop(launcher);

        // Focus flips between A and B from another client while pastes to A
        // go out: B never receives a V press, and A receives one per Sent.
        let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let flipper = {
            let stop = stop.clone();
            let display = display.clone();
            std::thread::spawn(move || {
                let (wm, _) = x11rb::connect(Some(&display)).unwrap();
                let mut flips = 0u32;
                while !stop.load(std::sync::atomic::Ordering::Relaxed) {
                    for window in [b, a] {
                        wm.set_input_focus(InputFocus::PARENT, window, x11rb::CURRENT_TIME).unwrap();
                        wm.change_property32(PropMode::REPLACE, root, active_atom, AtomEnum::WINDOW, &[window]).unwrap();
                        wm.sync().unwrap();
                        flips += 1;
                    }
                }
                flips
            })
        };
        let mut outcomes = HashMap::new();
        let mut a_presses = 0;
        let mut b_presses = 0;
        for _ in 0..1000 {
            let outcome = send_paste(&target, PasteKeys::CtrlV);
            *outcomes.entry(format!("{outcome:?}")).or_insert(0u32) += 1;
            for (window, keycode, _) in presses(&conn) {
                if keycode == 55 {
                    if window == a { a_presses += 1 } else { b_presses += 1 }
                }
            }
            if outcome == Paste::Sent {
                assert_eq!(a_presses, outcomes["Sent"], "a Sent paste must reach window A");
            }
        }
        stop.store(true, std::sync::atomic::Ordering::Relaxed);
        let flips = flipper.join().unwrap();
        for (window, keycode, _) in presses(&conn) {
            if keycode == 55 {
                if window == a { a_presses += 1 } else { b_presses += 1 }
            }
        }
        eprintln!("outcomes {outcomes:?} flips {flips} V presses: A {a_presses}, B {b_presses}");
        assert_eq!(b_presses, 0, "a V press reached window B");
        assert_eq!(a_presses, outcomes.get("Sent").copied().unwrap_or(0));
        assert!(outcomes.get("Sent").copied().unwrap_or(0) > 0 && outcomes.len() > 1, "{outcomes:?}");
    }

    #[test]
    fn only_shortcut_modifiers_count_as_held() {
        assert!(!held(KeyButMask::default()));
        // Num Lock (Mod2) and Caps Lock stay on for hours.
        assert!(!held(KeyButMask::MOD2 | KeyButMask::LOCK));
        assert!(!held(KeyButMask::BUTTON1));
        for modifier in [KeyButMask::CONTROL, KeyButMask::SHIFT, KeyButMask::MOD1, KeyButMask::MOD4, KeyButMask::MOD3, KeyButMask::MOD5] {
            assert!(held(modifier | KeyButMask::MOD2));
        }
    }

    const XK_DOUBLELOWQUOTEMARK: u32 = 0x0afe;
    const XK_SINGLELOWQUOTEMARK: u32 = 0x0afd;

    /// `xkbcli compile-keymap --layout de`: keycode 55 (AB04) is
    /// FOUR_LEVEL_SEMIALPHABETIC, `v V „ ‚`, with AltGr (ISO_Level3_Shift)
    /// on Mod5. Type 3 is that key type.
    fn german() -> (Keymap, [Option<u8>; 8]) {
        let mut kinds = types();
        kinds.push(KeyType {
            mods_mask: SHIFT_MASK | LOCK_MASK | MOD5_MASK,
            map: vec![
                (SHIFT_MASK, 1),
                (LOCK_MASK, 1),
                (MOD5_MASK, 2),
                (SHIFT_MASK | MOD5_MASK, 3),
                (LOCK_MASK | MOD5_MASK, 2),
                (SHIFT_MASK | LOCK_MASK | MOD5_MASK, 3),
            ],
        });
        let key = Key {
            types: [3, 0, 0, 0],
            group_info: 1,
            width: 4,
            syms: vec![XK_V, XK_V_UPPER, XK_DOUBLELOWQUOTEMARK, XK_SINGLELOWQUOTEMARK],
        };
        let keymap = Keymap { first_keycode: 55, types: kinds, keys: vec![key] };
        // Shift 50, Lock 66, Control 37, Mod1 64, Mod2 77, Mod3 203, Mod4 133, Mod5 92.
        let modifiers = first_modifier_keys(&[50, 62, 66, 0, 37, 105, 64, 204, 77, 0, 203, 0, 133, 134, 92, 0], 2);
        (keymap, modifiers)
    }

    fn state(depressed: u8, locked: u8) -> KeyboardState {
        KeyboardState { depressed, effective: depressed | locked, group: 0 }
    }

    #[test]
    fn the_modifier_map_gives_one_key_per_role() {
        let (_, modifiers) = german();
        assert_eq!(modifiers, [Some(50), Some(66), Some(37), Some(64), Some(77), Some(203), Some(133), Some(92)]);
        assert_eq!(first_modifier_keys(&[], 0), [None; 8]);
        assert_eq!(first_modifier_keys(&[0, 0, 37, 0], 2), [None, Some(37), None, None, None, None, None, None]);
    }

    #[test]
    fn each_chord_presses_its_modifiers_then_v() {
        let (keymap, modifiers) = german();
        let idle = state(0, MOD2_MASK);
        assert_eq!(chord_keys(&keymap, &modifiers, MOD2_MASK, idle, &[CONTROL_ROW]), Ok(vec![37, 55]));
        assert_eq!(chord_keys(&keymap, &modifiers, MOD2_MASK, idle, &[CONTROL_ROW, SHIFT_ROW]), Ok(vec![37, 50, 55]));
        // No key on the Shift row: nothing is pressed.
        let mut no_shift = modifiers;
        no_shift[SHIFT_ROW] = None;
        assert_eq!(chord_keys(&keymap, &no_shift, MOD2_MASK, idle, &[CONTROL_ROW, SHIFT_ROW]), Err(Paste::KeysUnresolved));
    }

    #[test]
    fn a_held_modifier_postpones_the_paste() {
        let (keymap, modifiers) = german();
        // With AltGr down, keycode 55 types „.
        assert_eq!(keymap.keysym(&keymap.keys[0], 0, CONTROL_MASK | MOD5_MASK), Some(XK_DOUBLELOWQUOTEMARK));
        for held in [MOD5_MASK, MOD3_MASK, SHIFT_MASK, CONTROL_MASK, MOD1_MASK, MOD4_MASK, LOCK_MASK] {
            assert_eq!(chord_keys(&keymap, &modifiers, MOD2_MASK, state(held, MOD2_MASK), &[CONTROL_ROW]), Err(Paste::ModifiersHeld), "{held:#x}");
        }
        // Num Lock's own key held changes nothing.
        assert_eq!(chord_keys(&keymap, &modifiers, MOD2_MASK, state(MOD2_MASK, 0), &[CONTROL_ROW]), Ok(vec![37, 55]));
    }

    #[test]
    fn only_caps_lock_and_num_lock_may_be_latched_or_locked() {
        let (keymap, modifiers) = german();
        // Caps Lock and Num Lock locked: V's key still types V or v.
        assert_eq!(chord_keys(&keymap, &modifiers, MOD2_MASK, state(0, LOCK_MASK | MOD2_MASK), &[CONTROL_ROW]), Ok(vec![37, 55]));
        assert_eq!(keymap.keysym(&keymap.keys[0], 0, CONTROL_MASK | LOCK_MASK), Some(XK_V_UPPER));
        assert_eq!(
            chord_keys(&keymap, &modifiers, MOD2_MASK, state(0, LOCK_MASK), &[CONTROL_ROW, SHIFT_ROW]),
            Ok(vec![37, 50, 55])
        );
        // A sticky Alt (latched or locked), Shift, Ctrl, Super or a locked
        // level would make the chord another shortcut: clipboard only.
        for locked in [MOD1_MASK, SHIFT_MASK, CONTROL_MASK, MOD4_MASK, MOD3_MASK, MOD5_MASK] {
            assert_eq!(chord_keys(&keymap, &modifiers, MOD2_MASK, state(0, locked | MOD2_MASK), &[CONTROL_ROW]), Err(Paste::ModifiersLocked), "{locked:#x}");
        }
        // Num Lock is the modifier its key sets: where that is Mod3, a locked
        // Mod2 is something else and stops the paste, a locked Mod3 does not.
        assert_eq!(chord_keys(&keymap, &modifiers, MOD3_MASK, state(0, MOD2_MASK), &[CONTROL_ROW]), Err(Paste::ModifiersLocked));
        assert_eq!(chord_keys(&keymap, &modifiers, MOD3_MASK, state(0, MOD3_MASK), &[CONTROL_ROW]), Ok(vec![37, 55]));
        // No Num Lock key at all: a locked Mod2 stops the paste.
        assert_eq!(chord_keys(&keymap, &modifiers, 0, state(0, MOD2_MASK), &[CONTROL_ROW]), Err(Paste::ModifiersLocked));
    }

    #[test]
    fn num_lock_is_the_modifier_its_key_sets() {
        // Rows as in german(): Num_Lock (keycode 77) is on Mod2.
        let rows = [50, 62, 66, 0, 37, 105, 64, 204, 77, 0, 203, 0, 133, 134, 92, 0];
        assert_eq!(modifier_mask_of(&rows, 2, &[77]), MOD2_MASK);
        assert_eq!(modifier_mask_of(&rows, 2, &[]), 0);
        assert_eq!(modifier_mask_of(&rows, 0, &[77]), 0);
        // Moved to Mod3, and a key on no row.
        let moved = [50, 62, 66, 0, 37, 105, 64, 204, 0, 0, 77, 0, 133, 134, 92, 0];
        assert_eq!(modifier_mask_of(&moved, 2, &[77]), MOD3_MASK);
        assert_eq!(modifier_mask_of(&rows, 2, &[99]), 0);
        // Keycode 0 pads rows and never matches.
        assert_eq!(modifier_mask_of(&rows, 2, &[0]), 0);
        let mut keymap = us_dvorak();
        keymap.keys[3] = Key { types: [0; 4], group_info: 1, width: 1, syms: vec![XK_NUM_LOCK] };
        assert_eq!(keymap.keycodes_typing(XK_NUM_LOCK), vec![48]);
        assert_eq!(keymap.keycodes_typing(XK_V), vec![55, 60]);
    }

    #[test]
    fn a_window_without_identity_cannot_be_verified() {
        let window = Window { id: 0x40_0001, pid: 4242, class: "Gedit".into() };
        assert!(window.verifiable());
        assert!(!Window { pid: 0, ..window.clone() }.verifiable());
        assert!(!Window { class: String::new(), ..window.clone() }.verifiable());
        assert!(!Window { class: "  ".into(), ..window.clone() }.verifiable());
        assert!(!Window { id: 0, ..window }.verifiable());
    }

    const MOD2_MASK: u8 = 1 << 4;
    const XK_K: u32 = 0x006b;
    const XK_K_UPPER: u32 = 0x004b;
    const XK_T: u32 = 0x0074;
    const XK_T_UPPER: u32 = 0x0054;
    const XK_PERIOD: u32 = 0x002e;
    const XK_GREATER: u32 = 0x003e;
    const XK_CYRILLIC_EM: u32 = 0x06cd;
    const XK_CYRILLIC_EM_UPPER: u32 = 0x06ed;

    /// The standard types as `xkbcli compile-keymap` lists them: ONE_LEVEL,
    /// TWO_LEVEL (Shift) and ALPHABETIC (Shift or Caps Lock).
    fn types() -> Vec<KeyType> {
        vec![
            KeyType { mods_mask: 0, map: vec![] },
            KeyType { mods_mask: SHIFT_MASK, map: vec![(SHIFT_MASK, 1)] },
            KeyType { mods_mask: SHIFT_MASK | LOCK_MASK, map: vec![(SHIFT_MASK, 1), (LOCK_MASK, 1)] },
        ]
    }

    fn two_groups(first: [u8; 2], syms: [u32; 4]) -> Key {
        Key { types: [first[0], first[1], 0, 0], group_info: 2, width: 2, syms: syms.to_vec() }
    }

    /// Keycodes 45 (AC08), 55 (AB04) and 60 (AB09) of
    /// `xkbcli compile-keymap --layout us,us --variant ,dvorak`; every
    /// keycode between them types nothing here.
    fn us_dvorak() -> Keymap {
        let mut keys = vec![Key { types: [0; 4], group_info: 0, width: 0, syms: vec![] }; 16];
        keys[0] = two_groups([2, 2], [XK_K, XK_K_UPPER, XK_T, XK_T_UPPER]);
        keys[10] = two_groups([2, 2], [XK_V, XK_V_UPPER, XK_K, XK_K_UPPER]);
        keys[15] = two_groups([1, 2], [XK_PERIOD, XK_GREATER, XK_V, XK_V_UPPER]);
        Keymap { first_keycode: 45, types: types(), keys }
    }

    #[test]
    fn v_is_found_in_the_active_group_only() {
        let map = us_dvorak();
        let wanted = [XK_V, XK_V_UPPER];
        // US active: the key labelled V.
        assert_eq!(map.keycode(0, CONTROL_MASK, &wanted), Some(55));
        // Dvorak active: keycode 55 now types K (Ctrl+K cuts to the end of
        // the line in many apps); V is on keycode 60.
        assert_eq!(map.keysym(&map.keys[10], 1, CONTROL_MASK), Some(XK_K));
        assert_eq!(map.keycode(1, CONTROL_MASK, &wanted), Some(60));
        // Ctrl+Shift selects the second level, which is still V.
        assert_eq!(map.keycode(1, CONTROL_MASK | SHIFT_MASK, &wanted), Some(60));
        assert_eq!(map.keysym(&map.keys[15], 1, CONTROL_MASK | SHIFT_MASK), Some(XK_V_UPPER));
        // Caps Lock and Num Lock locked change nothing about which key it is.
        assert_eq!(map.keycode(1, CONTROL_MASK | LOCK_MASK | MOD2_MASK, &wanted), Some(60));
        // Ctrl with Shift on US's period key is '>', never V.
        assert_eq!(map.keysym(&map.keys[15], 0, CONTROL_MASK | SHIFT_MASK), Some(XK_GREATER));
    }

    #[test]
    fn a_layout_without_v_resolves_no_key() {
        // US and Russian, with Russian active: no key types V, so SonoJot
        // leaves the text on the clipboard rather than guess.
        let mut map = us_dvorak();
        map.keys = vec![two_groups([2, 2], [XK_V, XK_V_UPPER, XK_CYRILLIC_EM, XK_CYRILLIC_EM_UPPER])];
        map.first_keycode = 55;
        assert_eq!(map.keycode(0, CONTROL_MASK, &[XK_V, XK_V_UPPER]), Some(55));
        assert_eq!(map.keycode(1, CONTROL_MASK, &[XK_V, XK_V_UPPER]), None);
    }

    #[test]
    fn groups_a_key_lacks_follow_its_out_of_range_rule() {
        let map = Keymap { first_keycode: 8, types: types(), keys: vec![] };
        let one_group = |info: u8| Key { types: [2, 0, 0, 0], group_info: info, width: 2, syms: vec![XK_V, XK_V_UPPER] };
        // Wrap (the default), clamp and redirect to group 1 all reach the
        // key's only group.
        for info in [0x01, 0x41, 0x81] {
            assert_eq!(map.keysym(&one_group(info), 1, 0), Some(XK_V), "{info:#x}");
            assert_eq!(map.keysym(&one_group(info), 3, SHIFT_MASK), Some(XK_V_UPPER), "{info:#x}");
        }
        // A key with no groups types nothing.
        assert_eq!(map.keysym(&one_group(0), 0, 0), None);
        // A level beyond the key's width types nothing.
        let narrow = Key { types: [2, 0, 0, 0], group_info: 1, width: 1, syms: vec![XK_V] };
        assert_eq!(map.keysym(&narrow, 0, SHIFT_MASK), None);
    }

    #[test]
    fn focus_counts_only_inside_the_target_window() {
        const ROOT: u32 = 0x100;
        const TARGET: u32 = 0x40_0001;
        // root > frame 0x200 > target > child 0x40_0002; another client 0x50_0001.
        let parent = |window: u32| match window {
            0x40_0002 => Some(TARGET),
            TARGET => Some(0x200),
            0x200 | 0x50_0001 => Some(ROOT),
            _ => None,
        };
        assert!(focus_inside(TARGET, TARGET, ROOT, parent));
        assert!(focus_inside(0x40_0002, TARGET, ROOT, parent));
        assert!(!focus_inside(0x50_0001, TARGET, ROOT, parent));
        // The frame around the target is outside it.
        assert!(!focus_inside(0x200, TARGET, ROOT, parent));
        // None and PointerRoot focus are never the target.
        assert!(!focus_inside(0, TARGET, ROOT, parent));
        assert!(!focus_inside(1, TARGET, ROOT, parent));
        assert!(!focus_inside(ROOT, TARGET, ROOT, parent));
        // A window that vanished mid-walk is not the target.
        assert!(!focus_inside(0x60_0001, TARGET, ROOT, parent));
    }

    #[test]
    fn a_reused_window_id_is_another_window() {
        let captured = Window { id: 0x40_0001, pid: 4242, class: "Gedit".into() };
        assert_eq!(captured.clone(), captured);
        assert_ne!(Window { pid: 5151, ..captured.clone() }, captured);
        assert_ne!(Window { class: "Firefox".into(), ..captured.clone() }, captured);
    }
}
