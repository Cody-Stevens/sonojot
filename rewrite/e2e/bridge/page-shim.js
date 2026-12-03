// In-page halves of the Layer 1 bridge. These functions are serialised into
// the page with addInitScript, so they must not close over module scope.

/**
 * App windows (main window and screen tab). Runs after the desktop fixture
 * has installed window.__TAURI_INTERNALS__: commands the simulated backend
 * owns are forwarded to Node through the exposed __sonojotBridge binding and
 * everything else stays with the fixture. The configured dictation shortcut
 * pressed in the page is delivered like the OS global shortcut.
 */
export function appShim({ core }) {
  const internals = window.__TAURI_INTERNALS__;
  if (!internals || internals.__simWrapped) return;
  const base = internals.invoke;
  const owned = new Set(core);
  const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
  const context = () => {
    const snapshot = window.__testSnapshot?.() ?? {};
    return { settings: snapshot.settings ?? {}, capabilities: snapshot.capabilities ?? {} };
  };
  internals.__simWrapped = true;
  internals.invoke = async (command, args = {}) => {
    if (!owned.has(command)) return base(command, args);
    window.__testCalls?.push({ command, args: clone(args) });
    const reply = await window.__sonojotBridge({ command, args: clone(args), context: context() });
    if (reply.error) throw new Error(reply.error);
    if (reply.patch && Object.keys(reply.patch).length) window.__testPushSnapshot(reply.patch);
    return reply.snapshot ? window.__testSnapshot() : reply.result;
  };

  // Global shortcut: the OS delivers the configured keys to SonoJot even
  // when another window has focus; here the page stands in for the OS.
  const matches = (event) => {
    const hotkey = context().settings.hotkey;
    if (!hotkey) return false;
    const parts = hotkey.split("+").map((p) => p.trim().toLowerCase());
    const key = parts.at(-1);
    const want = (name) => parts.includes(name);
    const pressed = event.key.length === 1 ? event.key.toLowerCase() : event.key.toLowerCase();
    const keyName = key === "space" ? " " : key;
    return (
      (pressed === keyName || event.code.toLowerCase() === `key${key}`) &&
      event.ctrlKey === want("ctrl") &&
      event.shiftKey === want("shift") &&
      event.altKey === want("alt") &&
      event.metaKey === (want("cmd") || want("super") || want("meta"))
    );
  };
  let held = null;
  window.addEventListener(
    "keydown",
    (event) => {
      if (event.repeat || !matches(event)) return;
      event.preventDefault();
      held = event.code;
      void window.__sonojotBridge({ shortcut: "press", context: context() });
    },
    true,
  );
  window.addEventListener(
    "keyup",
    (event) => {
      if (held === null || event.code !== held) return;
      held = null;
      void window.__sonojotBridge({ shortcut: "release", context: context() });
    },
    true,
  );
}

/**
 * The doubtful-words overlay window. It has no app shell, so this provides a
 * small Tauri surface: trust_ui and trust_snippet go to Node, "trust-view"
 * events arrive from Node. The overlay normally floats over another app; a
 * simulated host editor is drawn underneath and each mark's rectangle is
 * measured over the matching word in it. Audio playback is captured
 * (buffer lengths and sample energy) instead of being heard.
 */
export function trustShim() {
  window.isTauri = true;
  const callbacks = new Map();
  const listeners = new Map();
  let next = 1;
  let last = null;
  window.__simPlayed = [];
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: (_, id) => callbacks.delete(id) };
  window.__TAURI_INTERNALS__ = {
    metadata: {
      currentWindow: { label: "trust" },
      currentWebview: { label: "trust", windowLabel: "trust" },
    },
    transformCallback: (callback) => {
      callbacks.set(next, callback);
      return next++;
    },
    invoke: async (command, args = {}) => {
      if (command === "plugin:event|listen") {
        listeners.set(args.event, args.handler);
        return args.handler;
      }
      if (command === "plugin:event|unlisten") return null;
      if (command === "trust_ui" || command === "trust_snippet") {
        const reply = await window.__sonojotBridge({ command, args: JSON.parse(JSON.stringify(args)) });
        if (reply.error) throw new Error(reply.error);
        return reply.result;
      }
      return null;
    },
  };

  const host = () => {
    let element = document.getElementById("sim-host-editor");
    if (!element) {
      element = document.createElement("div");
      element.id = "sim-host-editor";
      element.setAttribute("aria-label", "Simulated host editor");
      element.style.cssText = [
        "position:fixed", "left:120px", "top:180px", "width:760px", "padding:18px 22px",
        "font:20px/1.6 'DejaVu Sans Mono', Menlo, Consolas, monospace", "color:#1d2430",
        "background:#fbfbf8", "border:1px solid #c9ccd2", "border-radius:6px", "z-index:0",
        "pointer-events:none", "white-space:pre-wrap",
      ].join(";");
      const title = document.createElement("div");
      title.id = "sim-host-title";
      title.style.cssText = "font:12px system-ui, sans-serif;color:#667;margin-bottom:8px";
      const text = document.createElement("div");
      text.id = "sim-host-text";
      element.append(title, text);
      (document.body ?? document.documentElement).prepend(element);
    }
    return element;
  };

  const measure = (view) => {
    const element = host();
    element.querySelector("#sim-host-title").textContent = view.host?.app ?? "Text editor";
    const textNode = element.querySelector("#sim-host-text");
    textNode.textContent = view.host?.text ?? "";
    const node = textNode.firstChild;
    return {
      ...view,
      marks: view.marks.map((mark) => {
        if (!node || mark.position == null) return mark;
        const range = document.createRange();
        range.setStart(node, mark.position);
        range.setEnd(node, Math.min(node.length, mark.position + mark.heard.length));
        const rects = [...range.getClientRects()].map((r) => ({
          x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height),
        }));
        return { ...mark, rects };
      }),
    };
  };

  window.__simEmit = (event, payload) => {
    if (event === "trust-view") {
      if (!payload) {
        if (!last) return;
        payload = { ...last, marks: [] };
      } else payload = measure(payload);
      last = payload;
    }
    callbacks.get(listeners.get(event))?.({ event, id: 1, payload });
  };

  class CapturingContext {
    state = "running";
    currentTime = 0;
    destination = {};
    createBuffer(channels, length, sampleRate) {
      const data = new Float32Array(length);
      return { length, sampleRate, duration: length / sampleRate, copyToChannel: (samples) => data.set(samples), data };
    }
    createBufferSource() {
      const source = {
        buffer: null,
        connect() {},
        start() {
          const data = source.buffer?.data ?? new Float32Array(0);
          let sum = 0;
          for (const v of data) sum += v * v;
          window.__simPlayed.push({
            seconds: source.buffer ? source.buffer.length / source.buffer.sampleRate : 0,
            rms: data.length ? Math.sqrt(sum / data.length) : 0,
          });
        },
        stop() {},
        disconnect() {},
        addEventListener() {},
        set onended(_) {},
      };
      return source;
    }
    createGain() {
      return { gain: { value: 1, setValueAtTime() {}, linearRampToValueAtTime() {} }, connect() {}, disconnect() {} };
    }
    resume() {
      return Promise.resolve();
    }
    close() {
      return Promise.resolve();
    }
  }
  window.AudioContext = CapturingContext;
  window.webkitAudioContext = CapturingContext;
}
