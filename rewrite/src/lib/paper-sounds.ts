/**
 * Heavy cotton paper for people moving quietly between dictation and notes.
 * No assets, oscillators, capture ownership, or settings persistence live here.
 * Call preparePaperSounds from pointerdown/keydown to unlock audio early, then
 * playPaperSound on a committed interaction, never hover or an initial render.
 */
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

type PaperLayer =
  | {
      kind: "friction";
      start: number;
      length: number;
      level: number;
      texture: "fiber" | "air" | "cloth";
    }
  | {
      kind: "contact";
      start: number;
      length: number;
      level: number;
      frequency: number;
    };

interface Recipe {
  milliseconds: number;
  cooldown: number;
  level: number;
  cutoff: number;
  layers: readonly PaperLayer[];
}

const brush = (
  start: number,
  length: number,
  level: number,
  texture: "fiber" | "air" | "cloth" = "fiber",
): PaperLayer => ({ kind: "friction", start, length, level, texture });
const contact = (
  start: number,
  length: number,
  level: number,
  frequency = 190,
): PaperLayer => ({ kind: "contact", start, length, level, frequency });

const RECIPES: Record<PaperSoundId, Recipe> = {
  "rail-slide": {
    milliseconds: 75,
    cooldown: 45,
    level: 0.72,
    cutoff: 2500,
    layers: [
      brush(0, 59, 0.85, "cloth"),
      brush(9, 46, 0.28),
      contact(52, 20, 0.24),
    ],
  },
  "page-turn": {
    milliseconds: 135,
    cooldown: 60,
    level: 0.73,
    cutoff: 2900,
    layers: [
      brush(0, 57, 0.48, "air"),
      brush(40, 90, 0.92, "cloth"),
      contact(98, 27, 0.1, 155),
    ],
  },
  "segment-slide": {
    milliseconds: 55,
    cooldown: 35,
    level: 0.62,
    cutoff: 2650,
    layers: [brush(0, 42, 0.9, "cloth"), contact(32, 20, 0.24, 205)],
  },
  "paper-tap": {
    milliseconds: 32,
    cooldown: 28,
    level: 0.64,
    cutoff: 2700,
    layers: [brush(0, 16, 0.62), contact(0, 29, 0.38, 190)],
  },
  "switch-on": {
    milliseconds: 42,
    cooldown: 42,
    level: 0.67,
    cutoff: 2850,
    layers: [
      brush(0, 28, 0.8, "cloth"),
      brush(23, 13, 0.42),
      contact(24, 16, 0.27, 210),
    ],
  },
  "switch-off": {
    milliseconds: 42,
    cooldown: 42,
    level: 0.53,
    cutoff: 2150,
    layers: [brush(0, 30, 0.8, "cloth"), contact(24, 16, 0.22, 165)],
  },
  "sheet-open": {
    milliseconds: 85,
    cooldown: 55,
    level: 0.68,
    cutoff: 2800,
    layers: [
      brush(0, 38, 0.42, "air"),
      brush(23, 58, 0.85, "cloth"),
      contact(60, 21, 0.1),
    ],
  },
  "sheet-close": {
    milliseconds: 60,
    cooldown: 45,
    level: 0.57,
    cutoff: 2250,
    layers: [brush(0, 49, 0.85, "cloth"), contact(37, 19, 0.17, 165)],
  },
  "disclosure-open": {
    milliseconds: 62,
    cooldown: 42,
    level: 0.52,
    cutoff: 2600,
    layers: [
      brush(0, 30, 0.65),
      brush(19, 39, 0.6, "cloth"),
      contact(29, 19, 0.1, 215),
    ],
  },
  "disclosure-close": {
    milliseconds: 50,
    cooldown: 42,
    level: 0.45,
    cutoff: 2200,
    layers: [brush(0, 38, 0.75, "cloth"), contact(28, 18, 0.17, 180)],
  },
  "ink-press": {
    milliseconds: 48,
    cooldown: 60,
    level: 0.24,
    cutoff: 2000,
    layers: [brush(0, 40, 0.72), contact(9, 28, 0.12, 175)],
  },
};

const MASTER_GAIN = 0.2;
const MAX_VOICES = 3;
const MAX_RESUME_AGE_MS = 120;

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

function directionFor(id: PaperSoundId, direction?: PaperSoundDirection) {
  if (id === "rail-slide") return direction === "up" ? "up" : "down";
  if (id === "page-turn") return direction === "back" ? "back" : "forward";
  return "neutral";
}

/** Pure, deterministic mono synthesis. Safe to import and call without a DOM. */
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
  const direction = directionFor(id, options.direction);
  const tilt = direction === "up" ? 1.045 : direction === "down" ? 0.955 : 1;
  const random = randomFromSeed(
    options.seed ?? 701 + PAPER_SOUND_IDS.indexOf(id) * 997,
  );
  const count = Math.round((sampleRate * recipe.milliseconds) / 1000);
  const samples = new Float32Array(count);
  const taper = new Float32Array(count);
  const coefficient = (hz: number) =>
    1 - Math.exp((-2 * Math.PI * hz) / sampleRate);
  const fastCoefficient = coefficient(recipe.cutoff * tilt);
  const middleCoefficient = coefficient(720 * tilt);
  const slowCoefficient = coefficient(95);
  let fast = 0;
  let middle = 0;
  let brown = 0;
  let sum = 0;
  let weight = 0;

  for (let i = 0; i < count; i += 1) {
    const white = random() * 2 - 1;
    fast += fastCoefficient * (white - fast);
    middle += middleCoefficient * (white - middle);
    brown += slowCoefficient * (white - brown);
    // A three-band pink approximation, with sub-bass removed from the fibers.
    const fiber = (fast - middle) * 0.56 + (middle - brown) * 0.7;
    const cloth = (middle - brown) * 1.2 + (fast - middle) * 0.18;
    const air = (fast - middle) * 0.82;
    const milliseconds = (i * 1000) / sampleRate;
    let sample = 0;
    for (const layer of recipe.layers) {
      const position = (milliseconds - layer.start) / layer.length;
      if (position <= 0 || position >= 1) continue;
      if (layer.kind === "friction") {
        const envelope =
          smooth(position / 0.24) * smooth((1 - position) / 0.68);
        const texture =
          layer.texture === "fiber"
            ? fiber
            : layer.texture === "air"
              ? air
              : cloth;
        // Turning back lifts the leaf more lightly before the same warm landing.
        const lift = direction === "back" && layer.texture === "air" ? 0.76 : 1;
        sample += texture * envelope * layer.level * lift;
      } else {
        const seconds = (milliseconds - layer.start) / 1000;
        const frequency = layer.frequency * tilt;
        // A few heavily damped, inharmonic wood modes, never a sustained tone.
        const body =
          Math.sin(2 * Math.PI * frequency * seconds) +
          0.28 * Math.sin(2 * Math.PI * frequency * 1.71 * seconds);
        const envelope =
          smooth(seconds / 0.0018) *
          Math.exp(-position * 7.5) *
          smooth((1 - position) / 0.3);
        sample += (body * 0.58 + fiber * 0.42) * envelope * layer.level;
      }
    }
    const fade =
      smooth(i / (sampleRate * 0.0025)) *
      smooth((count - 1 - i) / (sampleRate * 0.006));
    taper[i] = fade;
    samples[i] = sample * fade;
    sum += samples[i];
    weight += fade;
  }

  // Remove DC without moving the zero endpoints or introducing an edge step.
  const offset = sum / weight;
  let peak = 0;
  for (let i = 0; i < count; i += 1) {
    samples[i] -= offset * taper[i];
    peak = Math.max(peak, Math.abs(samples[i]));
  }
  const scale = peak > 0 ? (0.48 * recipe.level) / peak : 0;
  for (let i = 0; i < count; i += 1) samples[i] *= scale;
  samples[0] = 0;
  samples[count - 1] = 0;
  return samples;
}

interface Voice {
  source: AudioBufferSourceNode;
  warmth: BiquadFilterNode;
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
const buffers = new Map<string, AudioBuffer>();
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
  disconnect(voice.warmth);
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
  )
    return false;
  try {
    return !suppressionCheck?.();
  } catch {
    return false;
  }
}

function visibilityChanged(): void {
  if (!allowed()) silence();
}

function bufferKey(id: PaperSoundId, direction?: PaperSoundDirection): string {
  return `${id}:${directionFor(id, direction)}`;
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
    for (const id of PAPER_SOUND_IDS) {
      const directions: (PaperSoundDirection | undefined)[] =
        id === "rail-slide"
          ? ["up", "down"]
          : id === "page-turn"
            ? ["forward", "back"]
            : [undefined];
      for (const direction of directions) {
        const samples = synthesizePaperSound(id, created.sampleRate, {
          direction,
        });
        const buffer = created.createBuffer(
          1,
          samples.length,
          created.sampleRate,
        );
        buffer.getChannelData(0).set(samples);
        buffers.set(bufferKey(id, direction), buffer);
      }
    }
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
  if (timestamp - (lastPlayed.get(id) ?? -Infinity) < RECIPES[id].cooldown)
    return;
  // Expiry also releases voices when a background webview delays ended events.
  for (const voice of voices) {
    if (voice.endsAt <= audio.currentTime) releaseVoice(voice, true);
  }
  if (voices.size >= MAX_VOICES) return;
  const buffer = buffers.get(bufferKey(id, options.direction));
  if (!buffer) return;
  let source: AudioBufferSourceNode | undefined;
  let warmth: BiquadFilterNode | undefined;
  let gain: GainNode | undefined;
  let voice: Voice | undefined;
  try {
    source = audio.createBufferSource();
    warmth = audio.createBiquadFilter();
    gain = audio.createGain();
    const rate = 1 + (Math.random() * 2 - 1) * 0.035;
    source.buffer = buffer;
    source.playbackRate.value = rate;
    warmth.type = "highshelf";
    warmth.frequency.value = Math.min(
      4500 * (0.95 + Math.random() * 0.1),
      audio.sampleRate * 0.45,
    );
    warmth.gain.value = -9;
    gain.gain.value = intensity * (0.94 + Math.random() * 0.12);
    source.connect(warmth);
    warmth.connect(gain);
    gain.connect(master);
    const active: Voice = {
      source,
      warmth,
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
      if (warmth) disconnect(warmth);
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
        )
          return;
        resumePending = undefined;
        const request = pendingSound;
        pendingSound = undefined;
        if (
          request &&
          request.generation === generation &&
          now() - request.requestedAt <= MAX_RESUME_AGE_MS
        ) {
          playReady(audio, request.id, request.options);
        }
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
  )
    return;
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
 * This cuts active voices as well as refusing new sounds. Native device latency
 * and room reverberation still belong to the capture owner's start safeguards.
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
  buffers.clear();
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
