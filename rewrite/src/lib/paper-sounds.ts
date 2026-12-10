/**
 * Real recorded CC0 cotton paper, cardstock, and fountain-pen foley for people
 * moving quietly between dictation and notes.
 *
 * Call preparePaperSounds from pointerdown/keydown to unlock Web Audio and
 * pre-decode the bundled mono MP3 clips early, then playPaperSound on a
 * committed interaction (never hover or initial render). If decodeAudioData is
 * absent or fails on a host, a strictly high-passed cellulose-friction buffer
 * serves as a quiet fallback with zero low-frequency thump.
 */
import {
  PAPER_CLIP_KEYS,
  PAPER_SOUND_CLIPS,
  type PaperClipKey,
} from "./paper-sound-clips";

export { PAPER_CLIP_KEYS, type PaperClipKey };

export const PAPER_SOUND_IDS = [
  "rail-slide",
  "page-turn",
  "segment-slide",
  "paper-tap",
  "switch-on",
  "switch-off",
  "sheet-open",
  "sheet-close",
  "disclosure-open",
  "disclosure-close",
  "ink-press",
] as const;

export type PaperSoundId = (typeof PAPER_SOUND_IDS)[number];
export type PaperSoundDirection = "up" | "down" | "forward" | "back";
export interface PaperSoundOptions {
  direction?: PaperSoundDirection;
  /** 0 is silent, 1 is the normal quiet level. Values above 1 are clamped. */
  intensity?: number;
}

interface FallbackLayer {
  start: number;
  length: number;
  level: number;
  texture: "crisp" | "air" | "grain";
}

interface Recipe {
  milliseconds: number;
  cooldown: number;
  level: number;
  lowCut: number;
  highCut: number;
  layers: readonly FallbackLayer[];
}

const fiber = (
  start: number,
  length: number,
  level: number,
  texture: "crisp" | "air" | "grain" = "crisp",
): FallbackLayer => ({ start, length, level, texture });

const RECIPES: Record<PaperSoundId, Recipe> = {
  "rail-slide": {
    milliseconds: 110,
    cooldown: 45,
    level: 0.56,
    lowCut: 650,
    highCut: 7800,
    layers: [fiber(0, 70, 0.85, "grain"), fiber(24, 78, 0.45, "air")],
  },
  "page-turn": {
    milliseconds: 220,
    cooldown: 60,
    level: 0.68,
    lowCut: 520,
    highCut: 8600,
    layers: [
      fiber(0, 82, 0.46, "air"),
      fiber(54, 145, 0.92, "crisp"),
      fiber(130, 82, 0.35, "grain"),
    ],
  },
  "segment-slide": {
    milliseconds: 85,
    cooldown: 35,
    level: 0.52,
    lowCut: 700,
    highCut: 8000,
    layers: [fiber(0, 62, 0.88, "grain"), fiber(28, 48, 0.34, "crisp")],
  },
  "paper-tap": {
    milliseconds: 45,
    cooldown: 28,
    level: 0.46,
    lowCut: 880,
    highCut: 7200,
    layers: [fiber(0, 26, 0.9, "crisp"), fiber(12, 28, 0.32, "grain")],
  },
  "switch-on": {
    milliseconds: 52,
    cooldown: 42,
    level: 0.54,
    lowCut: 950,
    highCut: 8400,
    layers: [fiber(0, 32, 0.85, "crisp"), fiber(20, 26, 0.45, "air")],
  },
  "switch-off": {
    milliseconds: 48,
    cooldown: 42,
    level: 0.44,
    lowCut: 780,
    highCut: 6600,
    layers: [fiber(0, 34, 0.82, "grain"), fiber(18, 24, 0.3, "crisp")],
  },
  "sheet-open": {
    milliseconds: 145,
    cooldown: 55,
    level: 0.62,
    lowCut: 600,
    highCut: 8400,
    layers: [fiber(0, 68, 0.48, "air"), fiber(34, 102, 0.88, "grain")],
  },
  "sheet-close": {
    milliseconds: 110,
    cooldown: 45,
    level: 0.52,
    lowCut: 720,
    highCut: 7600,
    layers: [fiber(0, 88, 0.85, "grain"), fiber(48, 52, 0.34, "crisp")],
  },
  "disclosure-open": {
    milliseconds: 90,
    cooldown: 42,
    level: 0.48,
    lowCut: 700,
    highCut: 8200,
    layers: [fiber(0, 48, 0.65, "air"), fiber(26, 56, 0.68, "crisp")],
  },
  "disclosure-close": {
    milliseconds: 78,
    cooldown: 42,
    level: 0.42,
    lowCut: 760,
    highCut: 7200,
    layers: [fiber(0, 62, 0.78, "grain"), fiber(30, 38, 0.28, "crisp")],
  },
  "ink-press": {
    milliseconds: 90,
    cooldown: 60,
    level: 0.38,
    lowCut: 680,
    highCut: 5600,
    layers: [fiber(0, 76, 0.8, "crisp"), fiber(22, 54, 0.34, "grain")],
  },
};

const MASTER_GAIN = 0.34;
const SAFETY_HIGHPASS_HZ = 340;
const MAX_VOICES = 3;
const MAX_RESUME_AGE_MS = 160;

function randomFromSeed(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value ^= value + Math.imul(value ^ (value >>> 7), 61 | value);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function smooth(value: number): number {
  const x = Math.max(0, Math.min(1, value));
  return x * x * (3 - 2 * x);
}

export function clipKeyFor(
  id: PaperSoundId,
  direction?: PaperSoundDirection,
): PaperClipKey {
  if (id === "rail-slide") {
    return direction === "up" ? "rail-slide-up" : "rail-slide-down";
  }
  if (id === "page-turn") {
    return direction === "back" ? "page-turn-back" : "page-turn-forward";
  }
  return id;
}

/** Decode a bundled base64 MP3 clip into an independent ArrayBuffer copy. */
export function decodeClipBytes(key: PaperClipKey): ArrayBuffer {
  const encoded = PAPER_SOUND_CLIPS[key];
  if (typeof atob === "function") {
    const binary = atob(encoded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes.buffer;
  }
  const nodeBuffer = Buffer.from(encoded, "base64");
  const copy = new Uint8Array(nodeBuffer.byteLength);
  copy.set(nodeBuffer);
  return copy.buffer;
}

/**
 * Pure, deterministic high-passed cellulose-friction fallback synthesis.
 * Never injects low-frequency tonal booms; used only when Web Audio
 * decodeAudioData is unavailable or fails on a host.
 */
export function synthesizePaperSound(
  id: PaperSoundId,
  sampleRate: number,
  options: Pick<PaperSoundOptions, "direction"> & { seed?: number } = {},
): Float32Array<ArrayBuffer> {
  if (
    !Number.isFinite(sampleRate) ||
    sampleRate < 8000 ||
    sampleRate > 192000
  ) {
    throw new RangeError(
      "Paper sound sample rate must be between 8000 and 192000 Hz.",
    );
  }
  const recipe = RECIPES[id];
  const key = clipKeyFor(id, options.direction);
  const tilt =
    key === "rail-slide-up"
      ? 1.08
      : key === "rail-slide-down"
        ? 0.94
        : key === "page-turn-back"
          ? 1.05
          : 1;
  const random = randomFromSeed(
    options.seed ?? 701 + PAPER_CLIP_KEYS.indexOf(key) * 997,
  );
  const count = Math.round((sampleRate * recipe.milliseconds) / 1000);
  const samples = new Float32Array(count);
  const taper = new Float32Array(count);
  const coeff = (hz: number) =>
    1 - Math.exp((-2 * Math.PI * Math.min(hz, sampleRate * 0.45)) / sampleRate);
  const highCutC = coeff(recipe.highCut * tilt);
  const midCutC = coeff(2100 * tilt);
  const lowCutC = coeff(recipe.lowCut * tilt);
  let lpHigh = 0;
  let lpMid = 0;
  let lpLow = 0;
  let lpLow2 = 0;
  let sum = 0;
  let weight = 0;

  for (let i = 0; i < count; i += 1) {
    const white = random() * 2 - 1;
    lpHigh += highCutC * (white - lpHigh);
    lpMid += midCutC * (white - lpMid);
    lpLow += lowCutC * (lpHigh - lpLow);
    lpLow2 += lowCutC * (lpLow - lpLow2);
    // Double-pole high-pass above recipe.lowCut guarantees zero bass thump.
    const band = lpHigh - lpLow2;
    const air = lpHigh - lpMid;
    const grain = band * 0.65 + air * 0.35;
    const crisp = air * 0.72 + band * 0.28;
    const milliseconds = (i * 1000) / sampleRate;
    let sample = 0;
    for (const layer of recipe.layers) {
      const position = (milliseconds - layer.start) / layer.length;
      if (position <= 0 || position >= 1) continue;
      const envelope = smooth(position / 0.2) * smooth((1 - position) / 0.68);
      const texture =
        layer.texture === "air"
          ? air
          : layer.texture === "grain"
            ? grain
            : crisp;
      const lift =
        key === "page-turn-back" && layer.texture === "air" ? 0.72 : 1;
      sample += texture * envelope * layer.level * lift;
    }
    const fade =
      smooth(i / (sampleRate * 0.0025)) *
      smooth((count - 1 - i) / (sampleRate * 0.006));
    taper[i] = fade;
    samples[i] = sample * fade;
    sum += samples[i];
    weight += fade;
  }

  const offset = weight > 0 ? sum / weight : 0;
  let peak = 0;
  for (let i = 0; i < count; i += 1) {
    samples[i] -= offset * taper[i];
    peak = Math.max(peak, Math.abs(samples[i]));
  }
  const scale = peak > 0 ? (0.44 * recipe.level) / peak : 0;
  for (let i = 0; i < count; i += 1) samples[i] *= scale;
  samples[0] = 0;
  samples[count - 1] = 0;
  return samples;
}

interface Voice {
  source: AudioBufferSourceNode;
  filter: BiquadFilterNode;
  gain: GainNode;
  endsAt: number;
}

interface PendingSound {
  id: PaperSoundId;
  options: PaperSoundOptions;
  requestedAt: number;
  generation: number;
}

let enabled = true;
let captureActive = false;
let suppressionCheck: (() => boolean) | undefined;
let context: AudioContext | undefined;
let master: GainNode | undefined;
let resumePending: AudioContext | undefined;
let pendingSound: PendingSound | undefined;
let visibilityDocument: Document | undefined;
let generation = 0;
let resumeAttempt = 0;
const decodedBuffers = new Map<PaperClipKey, AudioBuffer>();
const fallbackBuffers = new Map<PaperClipKey, AudioBuffer>();
const decodingKeys = new Set<PaperClipKey>();
const failedKeys = new Set<PaperClipKey>();
const voices = new Set<Voice>();
const lastPlayed = new Map<PaperSoundId, number>();

const now = () => performance.now();

function disconnect(node: AudioNode): void {
  try {
    node.disconnect();
  } catch {
    /* An unavailable output must stay silent. */
  }
}

function releaseVoice(voice: Voice, stop = false): void {
  voice.source.onended = null;
  if (stop) {
    try {
      voice.source.stop();
    } catch {
      /* It may already have ended. */
    }
  }
  disconnect(voice.source);
  disconnect(voice.filter);
  disconnect(voice.gain);
  voices.delete(voice);
}

function silence(): void {
  generation += 1;
  pendingSound = undefined;
  for (const voice of voices) releaseVoice(voice, true);
}

function allowed(): boolean {
  if (
    !enabled ||
    captureActive ||
    (typeof document !== "undefined" && document.hidden)
  ) {
    return false;
  }
  try {
    return !suppressionCheck?.();
  } catch {
    return false;
  }
}

function visibilityChanged(): void {
  if (!allowed()) silence();
}

function decodeClip(
  audio: AudioContext,
  key: PaperClipKey,
  onReady: (buffer: AudioBuffer) => void,
  onFail: () => void,
): void {
  if (typeof audio.decodeAudioData !== "function") {
    onFail();
    return;
  }
  try {
    const bytes = decodeClipBytes(key);
    let settled = false;
    const finish = (buffer: AudioBuffer) => {
      if (settled) return;
      settled = true;
      onReady(buffer);
    };
    const fail = () => {
      if (settled) return;
      settled = true;
      onFail();
    };
    const result = audio.decodeAudioData(bytes, finish, fail);
    if (result && typeof result.then === "function") {
      void result.then(finish, fail);
    }
  } catch {
    onFail();
  }
}

function fallbackBufferFor(
  audio: AudioContext,
  id: PaperSoundId,
  direction?: PaperSoundDirection,
): AudioBuffer | undefined {
  const key = clipKeyFor(id, direction);
  const existing = fallbackBuffers.get(key);
  if (existing) return existing;
  try {
    const samples = synthesizePaperSound(id, audio.sampleRate, { direction });
    const buffer = audio.createBuffer(1, samples.length, audio.sampleRate);
    buffer.getChannelData(0).set(samples);
    fallbackBuffers.set(key, buffer);
    return buffer;
  } catch {
    return undefined;
  }
}

function flushPendingIfReady(audio: AudioContext): void {
  const request = pendingSound;
  if (!request) return;
  if (
    context !== audio ||
    audio.state !== "running" ||
    request.generation !== generation
  ) {
    return;
  }
  if (now() - request.requestedAt > MAX_RESUME_AGE_MS) {
    pendingSound = undefined;
    return;
  }
  const key = clipKeyFor(request.id, request.options.direction);
  if (decodingKeys.has(key) && !decodedBuffers.has(key)) return;
  pendingSound = undefined;
  playReady(audio, request.id, request.options);
}

function startPredecoding(audio: AudioContext): void {
  if (typeof audio.decodeAudioData !== "function") {
    for (const id of PAPER_SOUND_IDS) {
      const directions: (PaperSoundDirection | undefined)[] =
        id === "rail-slide"
          ? ["up", "down"]
          : id === "page-turn"
            ? ["forward", "back"]
            : [undefined];
      for (const direction of directions) {
        fallbackBufferFor(audio, id, direction);
      }
    }
    return;
  }
  for (const key of PAPER_CLIP_KEYS) {
    if (decodedBuffers.has(key) || decodingKeys.has(key) || failedKeys.has(key))
      continue;
    decodingKeys.add(key);
    decodeClip(
      audio,
      key,
      (buffer) => {
        if (context !== audio) return;
        decodingKeys.delete(key);
        decodedBuffers.set(key, buffer);
        flushPendingIfReady(audio);
      },
      () => {
        if (context !== audio) return;
        decodingKeys.delete(key);
        failedKeys.add(key);
        flushPendingIfReady(audio);
      },
    );
  }
}

function ensureContext(): AudioContext | undefined {
  if (context && context.state !== "closed") return context;
  if (context) disposePaperSounds();
  // Older WKWebView hosts expose the same API under its prefixed constructor.
  const scope: typeof globalThis & {
    webkitAudioContext?: typeof AudioContext;
  } = globalThis;
  const Constructor = scope.AudioContext ?? scope.webkitAudioContext;
  if (!Constructor) return undefined;
  let created: AudioContext | undefined;
  try {
    created = new Constructor({ latencyHint: "interactive" });
    context = created;
    master = created.createGain();
    master.gain.value = MASTER_GAIN;
    master.connect(created.destination);
    startPredecoding(created);
    if (typeof document !== "undefined") {
      visibilityDocument = document;
      document.addEventListener("visibilitychange", visibilityChanged);
    }
    created.onstatechange = () => {
      if (created?.state !== "running") silence();
    };
    return created;
  } catch {
    disposePaperSounds();
    return undefined;
  }
}

function playReady(
  audio: AudioContext,
  id: PaperSoundId,
  options: PaperSoundOptions,
): void {
  if (context !== audio || audio.state !== "running" || !master) return;
  if (!allowed()) {
    silence();
    return;
  }
  const intensity = Math.max(0, Math.min(1, options.intensity ?? 1));
  if (!Number.isFinite(intensity) || intensity === 0) return;
  const timestamp = now();
  if (timestamp - (lastPlayed.get(id) ?? -Infinity) < RECIPES[id].cooldown) {
    return;
  }
  const key = clipKeyFor(id, options.direction);
  let buffer = decodedBuffers.get(key);
  if (!buffer) {
    if (decodingKeys.has(key)) {
      pendingSound = {
        id,
        options: { ...options },
        requestedAt: timestamp,
        generation,
      };
      return;
    }
    buffer = fallbackBufferFor(audio, id, options.direction);
  }
  if (!buffer) return;

  // Expiry also releases voices when a background webview delays ended events.
  for (const voice of voices) {
    if (voice.endsAt <= audio.currentTime) releaseVoice(voice, true);
  }
  if (voices.size >= MAX_VOICES) return;

  let source: AudioBufferSourceNode | undefined;
  let filter: BiquadFilterNode | undefined;
  let gain: GainNode | undefined;
  let voice: Voice | undefined;
  try {
    source = audio.createBufferSource();
    filter = audio.createBiquadFilter();
    gain = audio.createGain();
    const rate = 1 + (Math.random() * 2 - 1) * 0.025;
    source.buffer = buffer;
    source.playbackRate.value = rate;
    filter.type = "highpass";
    filter.frequency.value = Math.min(
      SAFETY_HIGHPASS_HZ * (0.95 + Math.random() * 0.1),
      audio.sampleRate * 0.45,
    );
    gain.gain.value = intensity * (0.95 + Math.random() * 0.1);
    source.connect(filter);
    filter.connect(gain);
    gain.connect(master);
    const active: Voice = {
      source,
      filter,
      gain,
      endsAt: audio.currentTime + buffer.duration / rate,
    };
    voice = active;
    source.onended = () => releaseVoice(active);
    voices.add(active);
    source.start();
    lastPlayed.set(id, timestamp);
  } catch {
    if (voice) releaseVoice(voice, true);
    else {
      if (source) disconnect(source);
      if (filter) disconnect(filter);
      if (gain) disconnect(gain);
    }
  }
}

function resumeContext(audio: AudioContext, retry = false): void {
  if ((!retry && resumePending === audio) || audio.state === "running") return;
  const attempt = ++resumeAttempt;
  resumePending = audio;
  try {
    void audio
      .resume()
      .then(() => {
        if (
          context !== audio ||
          resumePending !== audio ||
          attempt !== resumeAttempt
        ) {
          return;
        }
        resumePending = undefined;
        flushPendingIfReady(audio);
      })
      .catch(() => {
        if (resumePending === audio && attempt === resumeAttempt) {
          resumePending = undefined;
          pendingSound = undefined;
        }
      });
  } catch {
    resumePending = undefined;
    pendingSound = undefined;
  }
}

/** Best called synchronously on a trusted pointerdown/keydown. Makes no sound. */
export function preparePaperSounds(): void {
  if (!allowed()) {
    silence();
    return;
  }
  const audio = ensureContext();
  // Some autoplay policies leave resume pending instead of rejecting it. A new
  // trusted gesture must be able to unlock that context with another resume.
  if (audio) resumeContext(audio, true);
}

/** Cached playback only after initialization. Autoplay failures are silent. */
export function playPaperSound(
  id: PaperSoundId,
  options: PaperSoundOptions = {},
): void {
  if (!allowed()) {
    silence();
    return;
  }
  if (
    options.intensity !== undefined &&
    (!Number.isFinite(options.intensity) || options.intensity <= 0)
  ) {
    return;
  }
  const audio = ensureContext();
  if (!audio) return;
  if (audio.state === "running") playReady(audio, id, options);
  else {
    // At most one recent gesture survives resume; never replay a queue of taps.
    pendingSound = {
      id,
      options: { ...options },
      requestedAt: now(),
      generation,
    };
    resumeContext(audio);
  }
}

export function setPaperSoundsEnabled(value: boolean): void {
  enabled = value;
  if (!value) silence();
}

export function isPaperSoundsEnabled(): boolean {
  return enabled;
}

/**
 * Set true synchronously BEFORE opening a microphone, including meeting and
 * setup/test capture. Keep true through loading/listening and meeting recording.
 * This cuts active voices as well as refusing new sounds.
 */
export function setCaptureActive(value: boolean): void {
  captureActive = value;
  if (value) silence();
}

/**
 * Read current app state at each play/resume. Errors fail closed. Use alongside
 * setCaptureActive on capture transitions so an existing voice stops immediately.
 */
export function setSuppressionCheck(check: (() => boolean) | undefined): void {
  suppressionCheck = check;
  if (!allowed()) silence();
}

/** Release audio and listeners; preserve the caller's enabled/capture policy. */
export function disposePaperSounds(): void {
  silence();
  visibilityDocument?.removeEventListener(
    "visibilitychange",
    visibilityChanged,
  );
  visibilityDocument = undefined;
  const previous = context;
  context = undefined;
  resumePending = undefined;
  if (master) disconnect(master);
  master = undefined;
  decodedBuffers.clear();
  fallbackBuffers.clear();
  decodingKeys.clear();
  failedKeys.clear();
  lastPlayed.clear();
  if (previous) {
    previous.onstatechange = null;
    try {
      void previous.close().catch(() => {});
    } catch {
      /* Already closed. */
    }
  }
}

if (import.meta.hot) import.meta.hot.dispose(disposePaperSounds);
