// Lifecycle checks for the landing page "Try your mic" control.
// Runs the real inline script from src/components/Hero.astro inside node:vm
// against minimal mocked DOM/Web Audio/getUserMedia primitives.
//   node --test live-mic.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const hero = readFileSync(
  new URL("./src/components/Hero.astro", import.meta.url),
  "utf8",
);
const scriptMatch = hero.match(
  /<script is:inline define:vars=\{\{\s*scenarios,\s*platformTargets\s*\}\}>([\s\S]*?)<\/script>/,
);
assert.ok(scriptMatch?.[1], "Hero inline script not found");
const heroScript = scriptMatch[1];

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function fakeStream(label = "mic") {
  const listeners = new Map();
  const track = {
    label,
    readyState: "live",
    stopCount: 0,
    stop() {
      this.stopCount += 1;
      this.readyState = "ended";
    },
    addEventListener(type, fn) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
    emit(type) {
      for (const fn of listeners.get(type) ?? []) fn();
    },
  };
  return {
    track,
    getTracks() {
      return [track];
    },
  };
}

function fakeElement(initial = {}) {
  const listeners = new Map();
  const attrs = new Map(Object.entries(initial.attrs ?? {}));
  const classes = new Set();
  const el = {
    dataset: { ...(initial.dataset ?? {}) },
    style: { setProperty() {} },
    textContent: initial.textContent ?? "",
    innerHTML: "",
    hidden: initial.hidden ?? false,
    disabled: false,
    className: "",
    offsetHeight: 200,
    offsetWidth: 300,
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      toggle: (c, force) => (force === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : force ? classes.add(c) : classes.delete(c)),
      contains: (c) => classes.has(c),
    },
    getAttribute: (k) => attrs.get(k) ?? null,
    setAttribute: (k, v) => attrs.set(k, String(v)),
    addEventListener(type, fn) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
    dispatch(type, event = {}) {
      const results = [];
      for (const fn of listeners.get(type) ?? []) results.push(fn(event));
      return results;
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    appendChild() {},
    contains: () => false,
    getBoundingClientRect: () => ({ top: 0, bottom: 500, left: 0, right: 800, width: 800, height: 500 }),
    getContext: () => null,
  };
  return el;
}

function mountHero({ getUserMedia, reducedMotion = true, audioContextCtor } = {}) {
  const desk = fakeElement({ dataset: { state: "idle" } });
  const statusEl = fakeElement({ textContent: "Ready" });
  const interimEl = fakeElement();
  const proseEl = fakeElement();
  const titleEl = fakeElement();
  const metaEl = fakeElement();
  const hintEl = fakeElement();
  const hostWindow = fakeElement();
  const hostChrome = fakeElement();
  const popover = fakeElement({ hidden: true });
  const tpHeard = fakeElement();
  const tpWave = fakeElement();
  const tpPlayhead = fakeElement();
  const tpDur = fakeElement();
  const tpChoices = fakeElement();
  const tpPlay = fakeElement();
  const tpClose = fakeElement();
  const tpNext = fakeElement();
  const liveMicBtn = fakeElement({ attrs: { "aria-pressed": "false" } });
  const liveMicLabel = fakeElement({ textContent: "Try your mic" });
  const canvas = fakeElement();

  const deskMap = {
    "[data-tab-status]": statusEl,
    "[data-tab-interim]": interimEl,
    "[data-host-prose]": proseEl,
    "[data-host-title]": titleEl,
    "[data-host-meta]": metaEl,
    "[data-host-hint]": hintEl,
    "[data-host-window]": hostWindow,
    ".host-chrome": hostChrome,
    "[data-trust-popover]": popover,
    "[data-tp-heard]": tpHeard,
    "[data-tp-wave]": tpWave,
    "[data-tp-playhead]": tpPlayhead,
    "[data-tp-dur]": tpDur,
    "[data-tp-choices]": tpChoices,
    "[data-tp-play]": tpPlay,
    "[data-tp-close]": tpClose,
    "[data-tp-next]": tpNext,
    "[data-live-mic]": liveMicBtn,
    "[data-live-mic-label]": liveMicLabel,
    "[data-acoustic-canvas]": canvas,
  };
  desk.querySelector = (sel) => deskMap[sel] ?? null;
  desk.querySelectorAll = () => [];

  const windowListeners = new Map();
  let sourceDisconnects = 0;
  class DefaultAudioContext {
    state = "running";
    resume() {}
    createMediaStreamSource() {
      return {
        connect() {},
        disconnect() {
          sourceDisconnects += 1;
        },
      };
    }
    createAnalyser() {
      return {
        fftSize: 64,
        frequencyBinCount: 32,
        getByteFrequencyData() {},
      };
    }
  }

  const scheduledTimers = [];
  const win = {
    innerHeight: 900,
    devicePixelRatio: 1,
    AudioContext: audioContextCtor === undefined ? DefaultAudioContext : audioContextCtor,
    matchMedia: (q) => ({ matches: q.includes("reduced-motion") ? reducedMotion : false }),
    addEventListener(type, fn) {
      const list = windowListeners.get(type) ?? [];
      list.push(fn);
      windowListeners.set(type, list);
    },
    emit(type, event = {}) {
      for (const fn of windowListeners.get(type) ?? []) fn(event);
    },
  };

  const scenarios = [
    {
      id: "email",
      label: "Priya",
      appTitle: "Reply",
      meta: "priya@example.com",
      heardStream: "hello world",
      segments: ["Hello ", { doubtId: "kestrel" }, "."],
      doubts: {
        kestrel: {
          id: "kestrel",
          heard: "Castrel",
          kind: "word",
          audio: "/audio/kestrel.mp3",
          durSec: 2.0,
          w0: 0.5,
          w1: 1.0,
          duration: "2.0 s",
          wave: [20, 40, 60],
          choices: [{ text: "Kestrel", source: "Your words" }],
        },
      },
    },
  ];
  const platformTargets = [
    { id: "desktop", name: "Desktop", detail: "", badge: "live", icon: "monitor", ctaLabel: "Download", note: "" },
  ];

  const context = {
    scenarios,
    platformTargets,
    window: win,
    document: {
      documentElement: { dataset: {} },
      activeElement: null,
      querySelector: (sel) => (sel === "[data-hero-desk]" ? desk : null),
      querySelectorAll: () => [],
      createElement: () => fakeElement(),
      createTextNode: (t) => ({ textContent: t }),
    },
    navigator: {
      userAgent: "Linux",
      mediaDevices: getUserMedia ? { getUserMedia } : undefined,
    },
    Uint8Array,
    setTimeout: (fn, ms) => {
      const entry = { fn, ms, cleared: false };
      scheduledTimers.push(entry);
      return entry;
    },
    clearTimeout: (entry) => {
      if (entry) entry.cleared = true;
    },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    performance: { now: () => 0 },
  };

  vm.runInNewContext(heroScript, context);
  // Run initial scenario startup timer when reducedMotion is true so desk reaches delivered state.
  for (const t of scheduledTimers) {
    if (!t.cleared && t.ms === 0) t.fn();
  }

  return {
    desk,
    statusEl,
    liveMicBtn,
    liveMicLabel,
    window: win,
    clickMic: async () => {
      await Promise.all(liveMicBtn.dispatch("click"));
    },
    runTimersUpTo(maxMs) {
      let ran = true;
      while (ran) {
        ran = false;
        for (const t of [...scheduledTimers]) {
          if (!t.cleared && !t.done && t.ms <= maxMs) {
            t.done = true;
            t.fn();
            ran = true;
          }
        }
      }
    },
    sourceDisconnects: () => sourceDisconnects,
  };
}

test("double-clicking Try your mic while getUserMedia is pending starts only one stream and Stop ends it cleanly", async () => {
  const requests = [];
  const ui = mountHero({
    getUserMedia: () => {
      const d = deferred();
      requests.push(d);
      return d.promise;
    },
  });
  assert.equal(ui.desk.dataset.state, "delivered");
  assert.equal(ui.statusEl.textContent, "Pasted · 1 to check");

  const firstClick = ui.clickMic();
  assert.equal(requests.length, 1);
  assert.equal(ui.liveMicBtn.disabled, true);

  // Second click while pending is ignored even if dispatched directly.
  const secondClick = ui.clickMic();
  assert.equal(requests.length, 1);

  const stream = fakeStream("first");
  requests[0].resolve(stream);
  await Promise.all([firstClick, secondClick]);

  assert.equal(ui.liveMicBtn.disabled, false);
  assert.equal(ui.liveMicBtn.getAttribute("aria-pressed"), "true");
  assert.equal(ui.liveMicLabel.textContent, "Listening to your mic");
  assert.equal(ui.desk.dataset.state, "listening");
  assert.equal(ui.statusEl.textContent, "Live mic");
  assert.equal(stream.track.readyState, "live");

  // Stop stops the track, disconnects audio, and restores desk status.
  await ui.clickMic();
  assert.equal(stream.track.readyState, "ended");
  assert.equal(stream.track.stopCount, 1);
  assert.equal(ui.sourceDisconnects(), 1);
  assert.equal(ui.liveMicBtn.getAttribute("aria-pressed"), "false");
  assert.equal(ui.liveMicLabel.textContent, "Try your mic");
  assert.equal(ui.desk.dataset.state, "delivered");
  assert.equal(ui.statusEl.textContent, "Pasted · 1 to check");
});

test("a stream that resolves after pagehide or is superseded by a newer request is stopped immediately", async () => {
  const requests = [];
  const ui = mountHero({
    getUserMedia: () => {
      const d = deferred();
      requests.push(d);
      return d.promise;
    },
  });

  const firstClick = ui.clickMic();
  assert.equal(requests.length, 1);

  // Page hides while first request is still pending.
  ui.window.emit("pagehide");
  assert.equal(ui.liveMicBtn.disabled, false);
  assert.equal(ui.liveMicBtn.getAttribute("aria-pressed"), "false");

  // User starts a new request before the first promise settles.
  const secondClick = ui.clickMic();
  assert.equal(requests.length, 2);
  assert.equal(ui.liveMicBtn.disabled, true);

  const lateFirst = fakeStream("stale-1");
  requests[0].resolve(lateFirst);
  await firstClick;
  assert.equal(lateFirst.track.readyState, "ended");
  assert.equal(lateFirst.track.stopCount, 1);
  // Stale request must not clear pending state for the second request.
  assert.equal(ui.liveMicBtn.disabled, true);
  assert.equal(ui.liveMicBtn.getAttribute("aria-pressed"), "false");

  const activeSecond = fakeStream("active-2");
  requests[1].resolve(activeSecond);
  await secondClick;
  assert.equal(activeSecond.track.readyState, "live");
  assert.equal(ui.liveMicBtn.getAttribute("aria-pressed"), "true");

  // Unload stops the active stream and resets the desk.
  ui.window.emit("beforeunload");
  assert.equal(activeSecond.track.readyState, "ended");
  assert.equal(ui.liveMicBtn.getAttribute("aria-pressed"), "false");
  assert.equal(ui.liveMicLabel.textContent, "Try your mic");
  assert.equal(ui.desk.dataset.state, "delivered");
});

test("permission denied, missing device, and unavailable mediaDevices reset the button and desk status", async () => {
  for (const err of [
    Object.assign(new Error("Permission denied"), { name: "NotAllowedError" }),
    Object.assign(new Error("Requested device not found"), { name: "NotFoundError" }),
  ]) {
    const ui = mountHero({
      reducedMotion: false,
      getUserMedia: () => Promise.reject(err),
    });
    ui.desk.dataset.state = "listening";
    ui.statusEl.textContent = "Live mic";

    await ui.clickMic();
    assert.equal(ui.liveMicBtn.disabled, false);
    assert.equal(ui.liveMicBtn.getAttribute("aria-pressed"), "false");
    assert.equal(ui.liveMicLabel.textContent, "Mic access declined");
    assert.equal(ui.desk.dataset.state, "idle");
    assert.equal(ui.statusEl.textContent, "Ready");
  }

  const noDevices = mountHero({ reducedMotion: false, getUserMedia: null });
  noDevices.desk.dataset.state = "listening";
  noDevices.statusEl.textContent = "Live mic";
  await noDevices.clickMic();
  assert.equal(noDevices.liveMicBtn.getAttribute("aria-pressed"), "false");
  assert.equal(noDevices.liveMicLabel.textContent, "Mic unavailable here");
  assert.equal(noDevices.desk.dataset.state, "idle");
  assert.equal(noDevices.statusEl.textContent, "Ready");
});

test("if AudioContext setup fails after getUserMedia resolves, the acquired track is still stopped", async () => {
  const stream = fakeStream("leaked-on-ctx-error");
  const ui = mountHero({
    getUserMedia: async () => stream,
    audioContextCtor: null,
  });

  await ui.clickMic();
  assert.equal(stream.track.readyState, "ended");
  assert.equal(stream.track.stopCount, 1);
  assert.equal(ui.liveMicBtn.disabled, false);
  assert.equal(ui.liveMicBtn.getAttribute("aria-pressed"), "false");
  assert.equal(ui.liveMicLabel.textContent, "Mic access declined");
  assert.equal(ui.desk.dataset.state, "delivered");
});

test("ending the track externally resets the button and desk status", async () => {
  const stream = fakeStream("revoked");
  const ui = mountHero({ getUserMedia: async () => stream });

  await ui.clickMic();
  assert.equal(ui.liveMicBtn.getAttribute("aria-pressed"), "true");
  assert.equal(ui.desk.dataset.state, "listening");

  stream.track.readyState = "ended";
  stream.track.emit("ended");
  assert.equal(ui.liveMicBtn.getAttribute("aria-pressed"), "false");
  assert.equal(ui.liveMicLabel.textContent, "Try your mic");
  assert.equal(ui.desk.dataset.state, "delivered");
  assert.equal(ui.statusEl.textContent, "Pasted · 1 to check");
});

test("permission denied or unavailable mediaDevices during sample dictation preserves sample Listening status", async () => {
  const denied = mountHero({
    reducedMotion: false,
    getUserMedia: () => Promise.reject(Object.assign(new Error("Permission denied"), { name: "NotAllowedError" })),
  });
  // Advance past the 280ms startup delay and 260ms Listening transition without delivering the scenario.
  denied.runTimersUpTo(280);
  assert.equal(denied.desk.dataset.state, "listening");
  assert.equal(denied.statusEl.textContent, "Listening");

  await denied.clickMic();
  assert.equal(denied.liveMicBtn.disabled, false);
  assert.equal(denied.liveMicBtn.getAttribute("aria-pressed"), "false");
  assert.equal(denied.liveMicLabel.textContent, "Mic access declined");
  assert.equal(denied.desk.dataset.state, "listening");
  assert.equal(denied.statusEl.textContent, "Listening");

  const unavailable = mountHero({ reducedMotion: false, getUserMedia: null });
  unavailable.runTimersUpTo(280);
  assert.equal(unavailable.desk.dataset.state, "listening");
  assert.equal(unavailable.statusEl.textContent, "Listening");

  await unavailable.clickMic();
  assert.equal(unavailable.liveMicBtn.disabled, false);
  assert.equal(unavailable.liveMicBtn.getAttribute("aria-pressed"), "false");
  assert.equal(unavailable.liveMicLabel.textContent, "Mic unavailable here");
  assert.equal(unavailable.desk.dataset.state, "listening");
  assert.equal(unavailable.statusEl.textContent, "Listening");
});
