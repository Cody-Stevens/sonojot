// The Layer 1 simulated native side of SonoJot.
//
// One SimBackend stands in for one computer's Rust process. Every window of
// that computer (main window, screen tab, doubtful-words overlay) talks to the
// same instance through the IPC shim, so state is shared across windows and
// survives a page reload, as it does in the real app. It owns the capture
// pipeline the specs exercise end to end: audio frames streamed in real time
// from the synthetic WAVs, levels published at the app's cadence, interim and
// live-preview text, cleanup with your vocabulary, delivery (paste, clipboard,
// focus-change safety), history, doubtful words with their audio clips,
// meetings and encrypted sync. Commands it does not own (models, setup,
// updates…) fall through to the existing desktop fixture in the page.
import { writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { readWav, rms, SAMPLE_RATE, VAD_RMS } from "../lib/audio.mjs";
import { scripts } from "../fixtures/scripts.mjs";
import { audioDir } from "../fixtures/paths.mjs";
import { MeetingDomain } from "./meetings.mjs";
import { SyncClient } from "./sync.mjs";

/** Commands answered here instead of by the in-page desktop fixture. */
export const CORE_COMMANDS = [
  "get_snapshot", "get_diagnostics",
  "start_dictation", "stop_dictation", "cancel_dictation", "stop_cleanup", "test_microphone", "screen_tab_record",
  "onboarding_microphone",
  "copy_text", "copy_last_dictation", "copy_history",
  "list_dictations", "count_dictations", "delete_dictation", "export_dictation", "save_dictation_correction",
  "get_vocabulary", "save_vocabulary", "get_words_overview", "learn_correction",
  "list_meetings", "get_meeting", "save_meeting", "search_meetings", "delete_meeting",
  "start_meeting", "screen_tab_meeting", "stop_meeting", "discard_meeting",
  "transcribe_meeting", "cancel_meeting", "generate_notes", "clean_meeting",
  "meeting_speakers", "rename_meeting_speaker", "reassign_meeting_passage", "set_meeting_speaker_labels",
  "get_timed_transcript", "export_meeting_audio", "export_meeting",
  "trust_ui", "trust_snippet",
  "sync_command",
];

const loadFixture = (script) => ({ script, ...readWav(join(audioDir, script.file)) });

const titleCase = (text) => (text ? text.charAt(0).toUpperCase() + text.slice(1) : text);

function levenshtein(a, b) {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let previous = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const current = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1));
      previous = current;
    }
  }
  return row[b.length];
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Vocabulary replacements as Clean and Format apply them (whole words). */
export function applyVocabulary(text, vocabulary) {
  let out = text;
  for (const entry of vocabulary) {
    if (!entry.enabled || entry.kind === "hint") continue;
    // Explicit replacements also carry the heard form in aliases. Match all
    // forms together so an expansion such as launch → Launch Day runs once.
    const forms = [...new Set([entry.heard, ...(entry.aliases ?? [])]
      .filter(Boolean).map((heard) => heard.toLowerCase()))]
      .sort((a, b) => b.length - a.length);
    if (forms.length)
      out = out.replace(new RegExp(`\\b(?:${forms.map(escapeRegExp).join("|")})\\b`, "gi"), entry.written);
  }
  return out;
}

export function cleanupText(raw, mode, vocabulary) {
  if (mode === "original") return raw;
  let text = applyVocabulary(raw, vocabulary).replace(/\s+/g, " ").trim();
  text = titleCase(text);
  if (mode === "clean" && text && !/[.!?]$/.test(text)) text += ".";
  return text;
}

export class SimBackend {
  constructor({ name = "device-a", outputDir, relay = null, platform = "linux", email, vocabulary = [] } = {}) {
    this.name = name;
    this.outputDir = outputDir;
    this.pages = new Map();
    this.snapshotPatch = {};
    this.meetingsRevision = 100;
    this.sessionCounter = 40;
    this.clipboard = null;
    this.pasted = [];
    this.focusedApp = "Text editor";
    this.focusedPaste = "ctrl-v";
    this.deliveries = [];
    this.lastDelivery = null;
    this.lastPublished = "";
    this.calls = [];
    this.vocabulary = structuredClone(vocabulary);
    this.history = [
      { id: "dictation-one", createdAt: "2026-09-10T20:00:00Z", raw: "first keep grock 4.6", published: "First, keep Grok 4.6.", recognitionCompleteness: "complete", recognitionWarnings: [], targetApp: null },
    ];
    this.audio = {
      dictation: loadFixture(scripts.dictation),
      silence: loadFixture(scripts.silence),
      microphone: loadFixture(scripts.meetingMicrophone),
      system: loadFixture(scripts.meetingSystem),
    };
    this.nextAudio = "dictation";
    this.holdCleanup = false;
    this.dictation = { active: false, session: null };
    this.trust = null;
    this.meetingDomain = new MeetingDomain(this, { microphone: this.audio.microphone, system: this.audio.system });
    this.sync = relay ? new SyncClient({ relay, device: name, platform, email, backend: this }) : null;
    this.micMonitor = null;
    this.currentMeetingId = null;
  }

  // ----- windows ----------------------------------------------------------
  attach(page, kind = "main") {
    if (this.pages.has(page)) return;
    this.pages.set(page, kind);
    page.on("close", () => this.pages.delete(page));
  }

  pageOfKind(kind = "main") {
    for (const [page, k] of this.pages) if (k === kind && !page.isClosed()) return page;
    return null;
  }

  /** Merge Node-owned snapshot fields and push them to every app window. */
  patch(fields) {
    Object.assign(this.snapshotPatch, structuredClone(fields));
    for (const [page, kind] of this.pages) {
      if (kind === "trust" || page.isClosed()) continue;
      page.evaluate((p) => window.__testPushSnapshot?.(p), structuredClone(fields)).catch(() => {});
    }
  }

  emitTo(kind, event, payload) {
    for (const [page, k] of this.pages) {
      if (k !== kind || page.isClosed()) continue;
      page.evaluate(([e, p]) => window.__simEmit?.(e, p), [event, structuredClone(payload)]).catch(() => {});
    }
  }

  syncChanged() {
    for (const [page, kind] of this.pages) {
      if (kind === "trust" || page.isClosed()) continue;
      page.evaluate(() => window.__testSyncChange?.({})).catch(() => {});
    }
  }

  async readContext() {
    const page = this.pageOfKind("main") ?? this.pageOfKind("overlay");
    if (!page) return { settings: {}, capabilities: {} };
    return page.evaluate(() => {
      const snapshot = window.__testSnapshot?.() ?? {};
      return { settings: snapshot.settings ?? {}, capabilities: snapshot.capabilities ?? {}, state: snapshot.state };
    });
  }

  // ----- test controls ------------------------------------------------------
  useAudio(name) {
    if (!this.audio[name]) throw new Error(`Unknown audio fixture ${name}.`);
    this.nextAudio = name;
  }
  /**
   * Set the focused window that capture sees. `paste` mirrors
   * linux_desktop::PasteKeys ("ctrl-v" | "ctrl-shift-v" | "clipboard-only"),
   * passed as data by tests rather than duplicating the desktop's class table.
   */
  setFocus(app, { paste = "ctrl-v" } = {}) {
    if (!["ctrl-v", "ctrl-shift-v", "clipboard-only"].includes(paste)) {
      throw new Error(`Unknown target paste capability: ${paste}`);
    }
    this.focusedApp = app;
    this.focusedPaste = paste;
  }

  // ----- IPC ----------------------------------------------------------------
  async handle(page, message) {
    const { command, args = {}, context = {} } = message;
    this.calls.push({ command, args, window: this.pages.get(page) });
    try {
      const reply = await this.dispatch(command, args, context, page);
      return reply ?? { result: null };
    } catch (error) {
      return { error: error?.message ?? String(error) };
    }
  }

  async shortcut(action, context) {
    context ??= await this.readContext();
    // control.rs: `--shortcut toggle` always presses in Toggle mode, regardless of hotkeyMode.
    const mode = action === "toggle" ? "toggle" : (context.settings?.hotkeyMode ?? "toggle");
    const key = action === "toggle" ? "press" : action;
    const state = this.snapshotPatch.state ?? "idle";
    // app.rs shortcut_action / shortcut_toggle
    let act = 0;
    if (state === "cleaning") act = key === "press" ? 3 : 0;
    else if (mode === "toggle" && key === "press") act = ["loading", "listening"].includes(state) ? 2 : state === "finishing" ? 0 : 1;
    else if (mode === "hold" && key === "press") act = ["idle", "error"].includes(state) ? 1 : 0;
    else if (mode === "hold" && key === "release") act = 2;
    // Like control.rs/app.rs, reply at once and let the pipeline run on.
    if (act === 1) await this.startDictation("shortcut", context);
    else if (act === 2) void this.stopDictation();
    else if (act === 3) this.stopCleanup();
    return act;
  }

  async dispatch(command, args, context, page) {
    const meetings = this.meetingDomain;
    switch (command) {
      case "get_snapshot":
        return { patch: this.snapshotPatch, snapshot: true };
      case "get_diagnostics":
        return { result: JSON.stringify(this.diagnostics(context)) };
      case "start_dictation":
      case "screen_tab_record":
        if (context.settings?.setupProfile === null) throw new Error("SETUP_INCOMPLETE: Finish setup to start dictating.");
        await this.startDictation(command === "screen_tab_record" ? "screen-tab" : "ui", context);
        return { patch: this.snapshotPatch, snapshot: true };
      case "test_microphone":
        // The app's microphone test is a real dictation: it pastes and saves
        // history like any other ("The test uses your dictation settings").
        await this.startDictation("microphone-test", context);
        return { patch: this.snapshotPatch, snapshot: true };
      case "stop_dictation":
        // Returns once Finishing is published; recognition and delivery continue.
        void this.stopDictation();
        return { patch: this.snapshotPatch, snapshot: true };
      case "cancel_dictation":
        this.cancelDictation();
        return { patch: this.snapshotPatch, snapshot: true };
      case "stop_cleanup":
        this.stopCleanup();
        return { patch: this.snapshotPatch, snapshot: true };
      case "onboarding_microphone":
        return { result: this.microphoneMonitor(args.action) };
      case "copy_text":
        this.clipboard = args.original ? this.snapshotPatch.originalText ?? "" : this.snapshotPatch.outputText ?? "";
        return { result: null };
      case "copy_last_dictation":
        if (!this.lastPublished) throw new Error("There is no dictation to copy yet.");
        this.clipboard = this.lastPublished;
        return { result: null };
      case "copy_history": {
        const entry = this.history.find((e) => e.id === args.id);
        if (!entry) throw new Error("This dictation is no longer saved.");
        this.clipboard = args.original ? entry.raw : entry.published;
        return { result: null };
      }
      case "list_dictations":
        return { result: [...this.history].reverse() };
      case "count_dictations":
        return { result: this.history.length };
      case "delete_dictation":
        if (!args.confirmed) throw new Error("Deletion needs a confirmed choice.");
        this.history = this.history.filter((e) => e.id !== args.id);
        return { snapshot: true };
      case "export_dictation": {
        const entry = this.history.find((e) => e.id === args.id);
        if (!entry) throw new Error("This dictation is no longer saved.");
        const file = join(this.outputDir, basename(String(args.path).replace(/\\/g, "/")) || "dictation.md");
        writeFileSync(file, `${entry.published}\n`);
        this.deliveries.push({ kind: "export", file, text: entry.published });
        return { result: null };
      }
      case "save_dictation_correction": {
        const entry = this.history.find((e) => e.id === args.id);
        if (!entry) throw new Error("That dictation is no longer in history.");
        entry.published = args.text;
        return { result: { record: entry, learnedCount: 0 } };
      }
      case "get_words_overview":
        // Words now loads one overview, including the same confirmed entries
        // that cleanup, CLI edits and sync own on this simulated computer.
        return { result: {
          words: this.vocabulary,
          wordMeta: Object.fromEntries(this.vocabulary.map((word) => [word.id, {
            id: word.id,
            inertLegacy: word.kind === "replace" && !word.aliases.length
              && word.heard.toLowerCase() !== word.written.toLowerCase()
              && !word.context.length && !word.scope,
          }])),
          activeLearned: [], reviewItems: [], clusters: [],
          suppressedCount: 0, lexiconRevision: 0,
        } };
      case "get_vocabulary":
        return { result: this.vocabulary };
      case "save_vocabulary":
        this.vocabulary = structuredClone(args.entries);
        return { result: this.vocabulary };
      case "learn_correction":
        this.vocabulary.push({ kind: "replace", aliases: [], context: [], id: `learned-${Date.now()}`, heard: args.heard, written: args.written, enabled: true, scope: null });
        return { result: this.vocabulary };
      case "list_meetings":
        return { result: meetings.meetings };
      case "get_meeting":
        this.currentMeetingId = args.id;
        return { result: meetings.find(args.id) };
      case "save_meeting": {
        const meeting = meetings.find(args.id);
        for (const key of ["title", "transcript", "notes", "cleanedTranscript"]) if (key in args) meeting[key] = args[key];
        meetings.touch();
        return { result: meeting };
      }
      case "search_meetings":
        return { result: meetings.search(args.query) };
      case "delete_meeting":
        this.removeMeeting(args.id);
        return { result: null };
      case "start_meeting":
      case "screen_tab_meeting":
        return { result: meetings.start(command, args, context) };
      case "stop_meeting":
        return { result: meetings.stop() };
      case "discard_meeting":
        return { result: meetings.discard(args) };
      case "transcribe_meeting":
        return { result: await meetings.transcribe(args) };
      case "cancel_meeting":
        return { result: meetings.cancel() };
      case "generate_notes":
        return { result: meetings.generateNotes(args.id) };
      case "clean_meeting":
        return { result: meetings.clean(args.id) };
      case "meeting_speakers":
        return { result: meetings.speakers(args.id) };
      case "rename_meeting_speaker":
        return { result: meetings.renameSpeaker(args) };
      case "reassign_meeting_passage":
        return { result: meetings.reassign(args) };
      case "set_meeting_speaker_labels":
        return { result: await meetings.setSpeakerLabels(args) };
      case "get_timed_transcript":
        return { result: { rawTranscript: meetings.find(args.id).rawTranscript ?? meetings.find(args.id).transcript } };
      case "export_meeting_audio":
        return { result: meetings.exportAudio(args, this.outputDir) };
      case "export_meeting": {
        const meeting = meetings.find(args.id);
        const file = join(this.outputDir, basename(String(args.path ?? "meeting.md").replace(/\\/g, "/")));
        writeFileSync(file, `# ${meeting.title}\n\n${meeting.notes ?? ""}\n\n${meeting.transcript ?? ""}\n`);
        meetings.exports.push({ id: args.id, requested: args.path, file, format: args.format ?? null });
        return { result: null };
      }
      case "trust_ui":
        return { result: this.trustEvent(args.event ?? {}) };
      case "trust_snippet":
        return { result: this.trustSnippet(args.mark) };
      case "sync_command": {
        if (!this.sync) throw new Error("Sync requires a prerelease or Sync Test build.");
        const result = await this.sync.command(args.operation, { id: args.id ?? this.currentMeetingId, ...args.args });
        if (["now", "meeting_field_resolve", "meeting_delete_resolve", "meeting_missing_resolve", "use_local"].includes(args.operation)) {
          this.meetingDomain.touch();
        }
        return { result };
      }
      default:
        throw new Error(`The simulated backend does not own ${command}.`);
    }
  }

  // ----- dictation ----------------------------------------------------------
  async startDictation(origin, context, { test = false } = {}) {
    if (this.dictation.active) return;
    if (this.meetingDomain.capture) throw new Error("A meeting is recording. Stop it before dictating.");
    const fixture = this.audio[this.nextAudio];
    const settings = structuredClone(context.settings ?? {});
    const session = {
      id: ++this.sessionCounter,
      origin,
      test,
      settings,
      autoPasteSupported: context.capabilities?.autoPaste !== false,
      target: this.focusedApp,
      targetPaste: this.focusedPaste,
      fixture,
      committed: [],
      preview: "",
      position: 0,
      lastLevelAt: 0,
      startedAt: null,
      timer: null,
      phase: "loading",
      levels: [],
    };
    this.dictation = { active: true, session };
    this.trust = null;
    this.emitTo("trust", "trust-view", null);
    this.patch({
      state: "loading",
      sessionId: session.id,
      resultSessionId: null,
      audioLevel: 0,
      interimText: "",
      previewText: "",
      deliveryNotice: null,
      error: null,
      recognitionCompleteness: "complete",
      recognitionWarnings: [],
    });
    // A warm model takes a moment before capture reports Listening.
    session.warm = setTimeout(() => {
      if (this.dictation.session !== session) return;
      session.phase = "listening";
      session.startedAt = performance.now();
      this.patch({ state: "listening" });
      session.timer = setInterval(() => this.captureTick(session), 20);
    }, 250);
  }

  /**
   * Pause the simulated audio clock (like pausing playback) so a meter can be
   * read from the DOM and from pixels at the same audio instant.
   */
  freeze() {
    if (this.frozen) return;
    this.frozen = true;
    this.frozenAt = performance.now();
  }
  thaw() {
    if (!this.frozen) return;
    const paused = performance.now() - this.frozenAt;
    this.frozen = false;
    const session = this.dictation.session;
    if (session?.startedAt) session.startedAt += paused;
    if (this.meetingDomain.capture) this.meetingDomain.capture.startedAt += paused;
    if (this.micMonitor) this.micMonitor.startedAt += paused;
  }
  /** Seconds of audio captured so far in the current dictation or meeting. */
  capturedSeconds() {
    const session = this.dictation.session;
    if (session?.startedAt) return ((this.frozen ? this.frozenAt : performance.now()) - session.startedAt) / 1000;
    const capture = this.meetingDomain.capture;
    if (capture) return capture.position / SAMPLE_RATE;
    if (this.micMonitor) return ((this.frozen ? this.frozenAt : performance.now()) - this.micMonitor.startedAt) / 1000;
    return 0;
  }

  captureTick(session) {
    if (this.frozen) return;
    if (this.dictation.session !== session || session.phase !== "listening") return;
    const { samples } = session.fixture;
    const now = performance.now();
    const target = Math.floor(((now - session.startedAt) / 1000) * SAMPLE_RATE);
    session.position = target;
    const block = Math.ceil(SAMPLE_RATE / 100);
    const available = Math.min(target, samples.length);
    const level = target >= samples.length ? 0 : rms(samples, Math.max(0, available - block), available);
    const changes = {};
    if (now - session.lastLevelAt >= 100) {
      session.lastLevelAt = now;
      changes.audioLevel = Math.min(1, level);
      session.levels.push(+level.toFixed(5));
    }
    // Recognition: a word is committed once fully captured and voiced.
    const words = session.fixture.script.words;
    let preview = "";
    for (const word of words) {
      if (session.committed.includes(word)) continue;
      const start = Math.round(word.start * SAMPLE_RATE);
      const end = Math.round(word.end * SAMPLE_RATE);
      if (end <= target) {
        if (rms(samples, start, end) >= VAD_RMS) session.committed.push(word);
      } else if (start < target && rms(samples, start, Math.min(target, end)) >= VAD_RMS) {
        const fraction = (target - start) / (end - start);
        preview = word.text.slice(0, Math.max(1, Math.round(word.text.length * fraction)));
      }
    }
    const interim = session.committed.map((w) => w.text).join(" ");
    const livePreview = session.settings.livePreview !== false;
    if (interim !== (this.snapshotPatch.interimText ?? "")) changes.interimText = interim;
    const nextPreview = livePreview ? preview : "";
    if (nextPreview !== (this.snapshotPatch.previewText ?? "")) changes.previewText = nextPreview;
    if (Object.keys(changes).length) this.patch(changes);
  }

  async stopDictation() {
    const session = this.dictation.session;
    if (!session || !this.dictation.active) return;
    clearTimeout(session.warm);
    clearInterval(session.timer);
    if (session.phase === "listening") this.captureTick(session);
    session.phase = "finishing";
    this.patch({ state: "finishing", audioLevel: 0, previewText: "" });
    await new Promise((resolve) => setTimeout(resolve, 250));
    if (this.dictation.session !== session) return;
    const raw = session.committed.map((w) => w.text).join(" ");
    const mode = session.settings.cleanupMode ?? "clean";
    if (mode !== "original" && raw) {
      session.phase = "cleaning";
      this.patch({ state: "cleaning", interimText: raw });
      await new Promise((resolve) => {
        session.cleanupDone = resolve;
        // `holdCleanup` keeps the phase open until Stop cleanup (or release).
        if (!this.holdCleanup) session.cleanupTimer = setTimeout(resolve, 600);
      });
      if (this.dictation.session !== session) return;
      this.publish(session, raw, session.stopCleanup ? "original" : mode);
    } else this.publish(session, raw, mode);
  }

  /** Let a held cleanup phase finish normally. */
  releaseCleanup() {
    this.dictation.session?.cleanupDone?.();
  }

  stopCleanup() {
    const session = this.dictation.session;
    if (!session || session.phase !== "cleaning") return;
    session.stopCleanup = true;
    clearTimeout(session.cleanupTimer);
    session.cleanupDone?.();
  }

  cancelDictation() {
    const session = this.dictation.session;
    if (!session) return;
    clearTimeout(session.warm);
    clearInterval(session.timer);
    clearTimeout(session.cleanupTimer);
    this.dictation = { active: false, session: null };
    this.deliveries.push({ kind: "cancelled", session: session.id });
    this.patch({ state: "idle", sessionId: null, audioLevel: 0, interimText: "", previewText: "" });
  }

  doubtfulMarks(session, text) {
    const marks = [];
    let id = 1;
    for (const word of session.committed) {
      if (!word.doubtful) continue;
      const position = text.toLowerCase().indexOf(word.text.toLowerCase());
      if (position < 0) continue;
      const alternatives = word.doubtful.alternatives.map((alt) => ({ text: alt, label: "Similar sound" }));
      for (const entry of this.vocabulary) {
        if (!entry.enabled) continue;
        if (levenshtein(entry.written.toLowerCase(), word.text.toLowerCase()) <= 3) {
          const existing = alternatives.find((a) => a.text.toLowerCase() === entry.written.toLowerCase());
          if (existing) existing.label = "Your words";
          else alternatives.unshift({ text: entry.written, label: "Your words" });
        }
      }
      marks.push({ id: id++, kind: "word", heard: text.slice(position, position + word.text.length), alternatives, hasAudio: true, position, word });
    }
    return marks;
  }

  publish(session, raw, mode) {
    const text = cleanupText(raw, mode, this.vocabulary);
    const settings = session.settings;
    const historyId = `dictation-${session.id}`;
    let delivery;
    if (session.test) delivery = { kind: "test", detail: "microphone_test" };
    else if (!text) delivery = { kind: "empty", detail: "nothing_recognized" };
    else {
      // platform::deliver_text copies to the clipboard first and leaves the dictation there.
      this.clipboard = text;
      if (settings.autoPaste && session.autoPasteSupported) {
        if (this.focusedApp === session.target) {
          if (session.targetPaste === "clipboard-only") {
            // platform.rs paste_if_current: PasteKeys::ClipboardOnly leaves the
            // dictation on the clipboard without sending paste keys.
            delivery = { kind: "copied", detail: "terminal_paste_unsupported", app: this.focusedApp };
          } else {
            this.pasted.push({ app: this.focusedApp, text, session: session.id });
            delivery = { kind: "pasted", detail: "pasted", app: this.focusedApp };
          }
        } else {
          // Focus moved to another app: never paste into it; text stays on the clipboard.
          delivery = { kind: "held", detail: "external_focus_changed", app: this.focusedApp, intended: session.target };
        }
      } else {
        delivery = { kind: "copied", detail: "clipboard" };
      }
    }
    this.lastDelivery = { session: session.id, ...delivery, text };
    this.deliveries.push(this.lastDelivery);
    if (text && !session.test && settings.doNotSaveDictations !== true) {
      this.history.push({
        id: historyId,
        createdAt: new Date().toISOString(),
        raw,
        published: text,
        recognitionCompleteness: "complete",
        recognitionWarnings: [],
        targetApp: delivery.kind === "pasted" ? delivery.app : null,
        publicationStage: mode === "original" ? null : "cleanup",
      });
      this.lastPublished = text;
    }
    const marks = delivery.kind === "pasted" && settings.trust?.enabled !== false ? this.doubtfulMarks(session, text) : [];
    let notice = null;
    if (delivery.kind === "held" || delivery.detail === "terminal_paste_unsupported") {
      notice = "Text ready. Copy it to paste in your editor.";
    } else if (delivery.kind === "copied") notice = "Text ready";
    else if (delivery.kind === "pasted" && marks.length) notice = `Pasted · ${marks.length} to check`;
    this.dictation = { active: false, session: null };
    this.patch({
      state: "idle",
      sessionId: null,
      resultSessionId: session.id,
      audioLevel: 0,
      interimText: "",
      previewText: "",
      originalText: raw,
      outputText: text,
      canCopyLast: !!this.lastPublished,
      deliveryNotice: notice,
      publicationStage: mode === "original" ? null : "cleanup",
    });
    if (marks.length) {
      this.trust = { session: session.id, text, settings: settings.trust ?? {}, marks, fixture: session.fixture, historyId, seq: 0 };
      this.emitTrustView();
    }
  }

  microphoneMonitor(action) {
    if (action === "start" && !this.micMonitor) {
      const fixture = this.audio[this.nextAudio];
      this.micMonitor = { fixture, startedAt: performance.now() };
    }
    if (action === "stop") this.micMonitor = null;
    if (!this.micMonitor) return { level: 0, active: false };
    const { samples } = this.micMonitor.fixture;
    const now = this.frozen ? this.frozenAt : performance.now();
    const position = Math.floor(((now - this.micMonitor.startedAt) / 1000) * SAMPLE_RATE) % samples.length;
    const block = Math.ceil(SAMPLE_RATE / 100);
    return { level: Math.min(1, rms(samples, Math.max(0, position - block), position)), active: true };
  }

  // ----- doubtful words -----------------------------------------------------
  trustView() {
    const trust = this.trust;
    if (!trust) return null;
    return {
      session: trust.session,
      scale: 1,
      area: { x: 0, y: 0, w: 1220, h: 860 },
      hostDark: false,
      markStyle: trust.settings.markStyle ?? "band",
      popoverStyle: trust.settings.popoverStyle ?? "card",
      playOn: trust.settings.playOn ?? "hover",
      dictationKey: "Ctrl+Space",
      hold: false,
      // The shim measures each mark over the simulated host editor's text.
      host: { app: this.focusedApp, text: trust.text },
      marks: trust.marks.map(({ id, kind, heard, alternatives, hasAudio, position }) => ({ id, kind, heard, alternatives, hasAudio, position, rects: [] })),
      focus: null,
      voice: null,
      message: null,
      announce: null,
      busy: !!this.dictation.active || !!this.meetingDomain.capture,
    };
  }

  emitTrustView() {
    this.emitTo("trust", "trust-view", this.trustView());
  }

  trustEvent(event) {
    const trust = this.trust;
    this.trustEvents ??= [];
    this.trustEvents.push(event);
    if (event.type === "ready") {
      this.emitTrustView();
      return null;
    }
    if (!trust) return null;
    const mark = trust.marks.find((m) => m.id === event.mark);
    if (event.type === "choose" && mark) {
      const before = trust.text;
      trust.text = before.slice(0, mark.position) + event.text + before.slice(mark.position + mark.heard.length);
      const shift = event.text.length - mark.heard.length;
      for (const other of trust.marks) if (other.position > mark.position) other.position += shift;
      trust.marks = trust.marks.filter((m) => m !== mark);
      const entry = this.history.find((e) => e.id === trust.historyId);
      if (entry) entry.published = trust.text;
      const paste = this.pasted.findLast((p) => p.session === trust.session);
      if (paste) paste.text = trust.text;
      this.lastPublished = trust.text;
      this.patch({ outputText: trust.text });
    } else if (event.type === "keep" && mark) {
      trust.marks = trust.marks.filter((m) => m !== mark);
    } else if (event.type === "keepAll") {
      trust.marks = [];
    }
    if (["choose", "keep", "keepAll"].includes(event.type)) {
      const left = trust.marks.length;
      this.patch({ deliveryNotice: left ? `Pasted · ${left} to check` : null });
      this.emitTrustView();
    }
    return null;
  }

  /** The clip around a doubtful word, cut from the audio that was captured. */
  trustSnippet(markId) {
    const mark = this.trust?.marks.find((m) => m.id === markId);
    if (!mark) return null;
    const { samples } = this.trust.fixture;
    const pad = 0.3;
    const from = Math.max(0, Math.round((mark.word.start - pad) * SAMPLE_RATE));
    const to = Math.min(samples.length, Math.round((mark.word.end + pad) * SAMPLE_RATE));
    const clip = samples.subarray(from, to);
    const pcm = Buffer.alloc(clip.length * 2);
    for (let i = 0; i < clip.length; i++) pcm.writeInt16LE(Math.round(Math.max(-1, Math.min(1, clip[i])) * 32767), i * 2);
    const peaks = Array.from({ length: 110 }, (_, i) => {
      const a = Math.floor((i * clip.length) / 110);
      const b = Math.floor(((i + 1) * clip.length) / 110);
      let peak = 0;
      for (let j = a; j < b; j++) peak = Math.max(peak, Math.abs(clip[j]));
      return +peak.toFixed(3);
    });
    const seconds = clip.length / SAMPLE_RATE;
    this.lastSnippet = { mark: markId, seconds, rms: rms(clip), word: mark.word.text };
    return {
      pcm: pcm.toString("base64"),
      sampleRate: SAMPLE_RATE,
      markStart: (mark.word.start * SAMPLE_RATE - from) / SAMPLE_RATE,
      markEnd: (mark.word.end * SAMPLE_RATE - from) / SAMPLE_RATE,
      seconds,
      peaks,
    };
  }

  // ----- meetings helpers used by sync -------------------------------------
  get meetings() {
    return this.meetingDomain.meetings;
  }
  patchMeeting(id, fields) {
    const meeting = this.meetingDomain.meetings.find((m) => m.id === id);
    if (meeting) Object.assign(meeting, structuredClone(fields));
    this.meetingDomain.touch();
  }
  removeMeeting(id) {
    this.meetingDomain.meetings = this.meetingDomain.meetings.filter((m) => m.id !== id);
    this.meetingDomain.touch();
  }
  addSyncedMeeting(meeting) {
    this.meetingDomain.meetings.push({
      status: "transcribed", hasAudio: false, hasTranscript: !!meeting.transcript, audioOutages: [], missingSeconds: 0,
      transcriptionStoppedAtSeconds: null, audioPath: null, error: null, speakerLabels: true, cleanedTranscript: null,
      ...structuredClone(meeting),
    });
    this.meetingDomain.touch();
  }
  replaceVocabulary(entries) {
    this.vocabulary = structuredClone(entries);
  }

  diagnostics(context = {}) {
    return {
      version: "e2e-sim",
      runtime: "Layer 1 simulated backend",
      platform: context.capabilities ?? {},
      state: this.snapshotPatch.state ?? "idle",
      asrModel: context.settings?.asrModel ?? null,
      cleanupModel: context.settings?.cleanupModel ?? null,
      resultSessionId: this.snapshotPatch.resultSessionId ?? null,
      recognitionCompleteness: "complete",
      meetingCount: this.meetingDomain.meetings.length,
      lastDelivery: this.lastDelivery ? { detail: this.lastDelivery.detail, kind: this.lastDelivery.kind } : null,
      testAudio: this.audio[this.nextAudio].script.file,
    };
  }

  dispose() {
    const session = this.dictation.session;
    if (session) {
      clearTimeout(session.warm);
      clearInterval(session.timer);
      clearTimeout(session.cleanupTimer);
    }
    if (this.meetingDomain.capture) clearInterval(this.meetingDomain.capture.timer);
    this.meetingDomain.cancel();
  }
}
