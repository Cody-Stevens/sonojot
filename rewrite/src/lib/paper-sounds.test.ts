import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import {
  PAPER_CLIP_KEYS,
  PAPER_SOUND_IDS,
  clipKeyFor,
  decodeClipBytes,
  disposePaperSounds,
  isPaperSoundsEnabled,
  playPaperSound,
  preparePaperSounds,
  setCaptureActive,
  setPaperSoundsEnabled,
  setSuppressionCheck,
  synthesizePaperSound,
  type PaperSoundDirection,
  type PaperSoundId,
} from "./paper-sounds";

const durations: Record<PaperSoundId, number> = {
  "rail-slide": 110,
  "page-turn": 220,
  "segment-slide": 85,
  "paper-tap": 45,
  "switch-on": 52,
  "switch-off": 48,
  "sheet-open": 145,
  "sheet-close": 110,
  "disclosure-open": 90,
  "disclosure-close": 78,
  "ink-press": 90,
};

function peak(samples: Float32Array): number {
  return samples.reduce(
    (maximum, sample) => Math.max(maximum, Math.abs(sample)),
    0,
  );
}

function energy(samples: Float32Array): number {
  return samples.reduce((sum, sample) => sum + sample * sample, 0);
}

describe("paper synthesis", () => {
  for (const rate of [8000, 22050, 44100, 48000, 96000, 192000]) {
    test(`all recipes are finite, quiet, DC-free, and tapered at ${rate} Hz`, () => {
      for (const id of PAPER_SOUND_IDS) {
        const directions: (PaperSoundDirection | undefined)[] =
          id === "rail-slide"
            ? ["up", "down"]
            : id === "page-turn"
              ? ["forward", "back"]
              : [undefined];
        for (const direction of directions) {
          for (const seed of [0, 291, 0xffffffff]) {
            const samples = synthesizePaperSound(id, rate, { direction, seed });
            const label = `${id}, ${direction}, seed ${seed}`;
            assert.equal(
              samples.length,
              Math.round((durations[id] * rate) / 1000),
              label,
            );
            assert.ok(samples.every(Number.isFinite), label);
            assert.ok(peak(samples) > 0.05 && peak(samples) <= 0.48, label);
            assert.ok(energy(samples) / samples.length > 0.00001, label);
            assert.equal(samples[0], 0, label);
            assert.equal(samples.at(-1), 0, label);
            const dc =
              samples.reduce((sum, sample) => sum + sample, 0) / samples.length;
            assert.ok(Math.abs(dc) < 1e-7, `${label}: DC ${dc}`);
            const edge = Math.max(1, Math.round(rate * 0.0005));
            assert.ok(
              peak(samples.subarray(0, edge)) < peak(samples) * 0.12,
              `${label}: attack`,
            );
            assert.ok(
              peak(samples.subarray(-edge)) < peak(samples) * 0.03,
              `${label}: release`,
            );
          }
        }
      }
    });
  }

  test("seeds reproduce the same fibers and different seeds change the texture", () => {
    for (const id of PAPER_SOUND_IDS) {
      assert.deepEqual(
        synthesizePaperSound(id, 48000),
        synthesizePaperSound(id, 48000),
      );
      assert.notDeepEqual(
        synthesizePaperSound(id, 48000, { seed: 1 }),
        synthesizePaperSound(id, 48000, { seed: 2 }),
      );
    }
  });

  test("rail direction changes its timbre and back turns lift more lightly", () => {
    assert.notDeepEqual(
      synthesizePaperSound("rail-slide", 48000, { direction: "up" }),
      synthesizePaperSound("rail-slide", 48000, { direction: "down" }),
    );
    const forward = synthesizePaperSound("page-turn", 48000, {
      direction: "forward",
    });
    const back = synthesizePaperSound("page-turn", 48000, {
      direction: "back",
    });
    assert.ok(
      energy(back.subarray(0, 1440)) < energy(forward.subarray(0, 1440)) * 0.8,
    );
    assert.deepEqual(synthesizePaperSound("page-turn", 48000), forward);
    assert.deepEqual(
      synthesizePaperSound("rail-slide", 48000),
      synthesizePaperSound("rail-slide", 48000, { direction: "down" }),
    );
    assert.deepEqual(
      synthesizePaperSound("paper-tap", 48000),
      synthesizePaperSound("paper-tap", 48000, { direction: "up" }),
    );
  });

  test("bundled CC0 MP3 paper clips cover every interaction and stay compact", () => {
    let totalBytes = 0;
    for (const key of PAPER_CLIP_KEYS) {
      const bytes = new Uint8Array(decodeClipBytes(key));
      assert.ok(bytes.byteLength >= 500, `${key} should contain MP3 audio`);
      // Standard MP3 files start with ID3 tag ("ID3") or MPEG frame sync (0xFF 0xE0+).
      const hasId3 =
        bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33;
      const hasSync = bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0;
      assert.ok(hasId3 || hasSync, `${key} should have valid MP3 header`);
      totalBytes += bytes.byteLength;
    }
    assert.ok(
      totalBytes < 45_000,
      `all 13 bundled clips should stay compact (${totalBytes} bytes)`,
    );
    assert.equal(clipKeyFor("page-turn", "forward"), "page-turn-forward");
    assert.equal(clipKeyFor("page-turn", "back"), "page-turn-back");
    assert.equal(clipKeyFor("rail-slide", "up"), "rail-slide-up");
    assert.equal(clipKeyFor("rail-slide", "down"), "rail-slide-down");
  });

  test("ink settling and switch release stay softer than a normal press", () => {
    assert.ok(
      peak(synthesizePaperSound("ink-press", 48000)) <
        peak(synthesizePaperSound("paper-tap", 48000)),
    );
    assert.ok(
      peak(synthesizePaperSound("switch-off", 48000)) <
        peak(synthesizePaperSound("switch-on", 48000)),
    );
  });

  test("invalid sample rates cannot allocate unbounded or invalid buffers", () => {
    for (const rate of [NaN, Infinity, -Infinity, -1, 0, 7999, 192001]) {
      assert.throws(() => synthesizePaperSound("paper-tap", rate), RangeError);
    }
  });
});

// Structural Web Audio doubles cover only the platform boundary used by the
// engine. The actual synthesis above runs unchanged, with no browser or DOM.
class FakeNode {
  connections: FakeNode[] = [];
  disconnected = false;
  connect(node: FakeNode): FakeNode {
    this.connections.push(node);
    return node;
  }
  disconnect(): void {
    this.disconnected = true;
    this.connections = [];
  }
}
class FakeGain extends FakeNode {
  gain = { value: 1 };
}
class FakeFilter extends FakeNode {
  type = "lowpass";
  frequency = { value: 350 };
  gain = { value: 0 };
}
class FakeBuffer {
  readonly samples: Float32Array;
  readonly duration: number;
  constructor(
    readonly channels: number,
    length: number,
    readonly sampleRate: number,
  ) {
    this.samples = new Float32Array(length);
    this.duration = length / sampleRate;
  }
  getChannelData(channel: number): Float32Array {
    assert.equal(channel, 0);
    return this.samples;
  }
}
class FakeSource extends FakeNode {
  buffer: FakeBuffer | null = null;
  playbackRate = { value: 1 };
  onended: (() => void) | null = null;
  started = false;
  stopped = false;
  ended = false;
  failStart = false;
  start(): void {
    if (this.failStart) throw new Error("Output unavailable");
    this.started = true;
  }
  stop(): void {
    this.stopped = true;
  }
  finish(): void {
    this.ended = true;
    this.onended?.();
  }
}

let clock = 0;
class FakeContext {
  static instances: FakeContext[] = [];
  static initialState: AudioContextState = "running";
  static resumeMode: "immediate" | "pending" | "reject" | "throw" = "immediate";
  readonly sampleRate = 48000;
  readonly destination = new FakeNode();
  readonly buffers: FakeBuffer[] = [];
  readonly sources: FakeSource[] = [];
  readonly gains: FakeGain[] = [];
  readonly filters: FakeFilter[] = [];
  state: AudioContextState = FakeContext.initialState;
  onstatechange: (() => void) | null = null;
  resumeCalls = 0;
  closeCalls = 0;
  completeResume: (() => void) | undefined;
  failAt: "source" | "filter" | "gain" | "start" | undefined;

  constructor(readonly options: AudioContextOptions) {
    FakeContext.instances.push(this);
  }
  get currentTime(): number {
    return clock / 1000;
  }
  createGain(): FakeGain {
    if (this.failAt === "gain") throw new Error("Gain unavailable");
    const gain = new FakeGain();
    this.gains.push(gain);
    return gain;
  }
  createBiquadFilter(): FakeFilter {
    if (this.failAt === "filter") throw new Error("Filter unavailable");
    const filter = new FakeFilter();
    this.filters.push(filter);
    return filter;
  }
  createBufferSource(): FakeSource {
    if (this.failAt === "source") throw new Error("Source unavailable");
    const source = new FakeSource();
    source.failStart = this.failAt === "start";
    this.sources.push(source);
    return source;
  }
  createBuffer(channels: number, length: number, rate: number): FakeBuffer {
    const buffer = new FakeBuffer(channels, length, rate);
    this.buffers.push(buffer);
    return buffer;
  }
  resume(): Promise<void> {
    this.resumeCalls += 1;
    if (FakeContext.resumeMode === "throw") throw new Error("Autoplay blocked");
    if (FakeContext.resumeMode === "reject")
      return Promise.reject(new Error("Autoplay blocked"));
    return new Promise((resolve) => {
      this.completeResume = () => {
        this.state = "running";
        this.onstatechange?.();
        resolve();
      };
      if (FakeContext.resumeMode === "immediate") this.completeResume();
    });
  }
  close(): Promise<void> {
    this.closeCalls += 1;
    this.state = "closed";
    return Promise.resolve();
  }
}

class FakeDocument extends EventTarget {
  hidden = false;
  changeVisibility(hidden: boolean): void {
    this.hidden = hidden;
    this.dispatchEvent(new Event("visibilitychange"));
  }
}

function currentContext(): FakeContext {
  const context = FakeContext.instances.at(-1);
  assert.ok(context, "Audio context was created");
  return context;
}

const flushResume = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

describe("paper playback", () => {
  const descriptors = new Map<string, PropertyDescriptor | undefined>();
  let document: FakeDocument;
  function replaceGlobal(name: string, value: unknown): void {
    Object.defineProperty(globalThis, name, {
      value,
      configurable: true,
      writable: true,
    });
  }

  beforeEach(() => {
    disposePaperSounds();
    setPaperSoundsEnabled(true);
    setCaptureActive(false);
    setSuppressionCheck(undefined);
    for (const name of ["AudioContext", "webkitAudioContext", "document"]) {
      descriptors.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    }
    document = new FakeDocument();
    replaceGlobal("document", document);
    replaceGlobal("AudioContext", FakeContext);
    replaceGlobal("webkitAudioContext", undefined);
    FakeContext.instances = [];
    FakeContext.initialState = "running";
    FakeContext.resumeMode = "immediate";
    clock = 0;
    mock.method(performance, "now", () => clock);
    mock.method(Math, "random", () => 0.5);
  });

  afterEach(() => {
    disposePaperSounds();
    setCaptureActive(false);
    setPaperSoundsEnabled(true);
    setSuppressionCheck(undefined);
    for (const [name, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
    descriptors.clear();
    mock.restoreAll();
  });

  test("initialization is lazy, prepares every direction once, and makes no sound", () => {
    assert.equal(FakeContext.instances.length, 0);
    preparePaperSounds();
    const context = currentContext();
    assert.equal(context.options.latencyHint, "interactive");
    assert.equal(context.buffers.length, 13);
    assert.ok(context.buffers.every((buffer) => buffer.channels === 1));
    assert.equal(context.sources.length, 0);
    assert.equal(context.gains[0].gain.value, 0.34);
    preparePaperSounds();
    playPaperSound("paper-tap");
    clock = 40;
    playPaperSound("paper-tap");
    assert.equal(FakeContext.instances.length, 1);
    assert.equal(context.buffers.length, 13);
    assert.equal(context.sources[0].buffer, context.sources[1].buffer);
  });

  test("each sound keeps its own cooldown; discarded taps do not extend it", () => {
    playPaperSound("paper-tap");
    const context = currentContext();
    for (clock = 1; clock < 28; clock += 1) playPaperSound("paper-tap");
    assert.equal(context.sources.length, 1);
    playPaperSound("paper-tap");
    assert.equal(context.sources.length, 2);
    playPaperSound("segment-slide");
    assert.equal(context.sources.length, 3);
    clock = 62;
    playPaperSound("segment-slide");
    assert.equal(context.sources.length, 3);
    clock = 63;
    playPaperSound("segment-slide");
    assert.equal(context.sources.length, 4);
  });

  test("direction changes cannot bypass a sound's cooldown", () => {
    playPaperSound("rail-slide", { direction: "up" });
    playPaperSound("rail-slide", { direction: "down" });
    assert.equal(currentContext().sources.length, 1);
    clock = 45;
    playPaperSound("rail-slide", { direction: "down" });
    assert.equal(currentContext().sources.length, 2);
    assert.notEqual(
      currentContext().sources[0].buffer,
      currentContext().sources[1].buffer,
    );
  });

  test("directional page turns select distinct cached buffers", () => {
    playPaperSound("page-turn", { direction: "forward" });
    clock = 60;
    playPaperSound("page-turn", { direction: "back" });
    const [forward, back] = currentContext().sources;
    assert.ok(forward.buffer && back.buffer);
    assert.notEqual(forward.buffer, back.buffer);
    assert.notDeepEqual(forward.buffer.samples, back.buffer.samples);
  });

  test("three voices cap bursts and ended sources release the whole graph", () => {
    playPaperSound("page-turn");
    playPaperSound("sheet-open");
    playPaperSound("rail-slide");
    playPaperSound("paper-tap");
    const context = currentContext();
    assert.equal(context.sources.length, 3);
    context.sources[0].finish();
    assert.equal(context.sources[0].onended, null);
    assert.ok(
      context.sources[0].disconnected &&
        context.filters[0].disconnected &&
        context.gains[1].disconnected,
    );
    playPaperSound("paper-tap");
    assert.equal(context.sources.length, 4);
  });

  test("expired voices release capacity even if ended events are delayed", () => {
    playPaperSound("page-turn");
    playPaperSound("sheet-open");
    playPaperSound("rail-slide");
    clock = 300;
    playPaperSound("paper-tap");
    const context = currentContext();
    assert.equal(context.sources.length, 4);
    assert.ok(
      context.sources
        .slice(0, 3)
        .every((source) => source.stopped && source.disconnected),
    );
  });

  test("rapid mixed interactions stay bounded without a playback queue", () => {
    for (clock = 0; clock < 1000; clock += 1) {
      playPaperSound(PAPER_SOUND_IDS[clock % PAPER_SOUND_IDS.length]);
      assert.ok(
        currentContext().sources.filter(
          (source) => source.started && !source.stopped,
        ).length <= 3,
      );
    }
    assert.ok(currentContext().sources.length < 80);
  });

  test("enabled policy prevents initialization and immediately cuts current voices", () => {
    setPaperSoundsEnabled(false);
    assert.equal(isPaperSoundsEnabled(), false);
    preparePaperSounds();
    playPaperSound("paper-tap");
    assert.equal(FakeContext.instances.length, 0);
    setPaperSoundsEnabled(true);
    assert.equal(isPaperSoundsEnabled(), true);
    playPaperSound("paper-tap");
    const context = currentContext();
    setPaperSoundsEnabled(false);
    assert.ok(context.sources[0].stopped && context.sources[0].disconnected);
    clock = 100;
    playPaperSound("page-turn");
    assert.equal(context.sources.length, 1);
    setPaperSoundsEnabled(true);
    playPaperSound("paper-tap");
    assert.equal(context.sources.length, 2);
  });

  test("capture refuses new sounds and stops every current voice immediately", () => {
    setCaptureActive(true);
    preparePaperSounds();
    playPaperSound("rail-slide");
    assert.equal(FakeContext.instances.length, 0);
    setCaptureActive(false);
    playPaperSound("page-turn");
    playPaperSound("sheet-open");
    const context = currentContext();
    setCaptureActive(true);
    assert.ok(
      context.sources.every((source) => source.stopped && source.disconnected),
    );
    for (const id of PAPER_SOUND_IDS) playPaperSound(id);
    assert.equal(context.sources.length, 2);
    setCaptureActive(false);
    playPaperSound("ink-press");
    assert.equal(context.sources.length, 3);
  });

  test("dynamic suppression covers loading, listening, meetings and pending starts", () => {
    const state = {
      dictation: "idle",
      meetingRecording: false,
      pendingStart: false,
    };
    setSuppressionCheck(
      () =>
        ["loading", "listening"].includes(state.dictation) ||
        state.meetingRecording ||
        state.pendingStart,
    );
    for (const dictation of ["loading", "listening"]) {
      state.dictation = dictation;
      playPaperSound("paper-tap");
    }
    state.dictation = "idle";
    state.meetingRecording = true;
    playPaperSound("paper-tap");
    state.meetingRecording = false;
    state.pendingStart = true;
    playPaperSound("paper-tap");
    assert.equal(FakeContext.instances.length, 0);
    state.pendingStart = false;
    playPaperSound("paper-tap");
    assert.equal(currentContext().sources.length, 1);
    state.meetingRecording = true;
    playPaperSound("page-turn");
    assert.ok(currentContext().sources[0].stopped);
    assert.equal(currentContext().sources.length, 1);
  });

  test("a throwing suppression predicate fails closed", () => {
    playPaperSound("page-turn");
    setSuppressionCheck(() => {
      throw new Error("State unavailable");
    });
    assert.ok(currentContext().sources[0].stopped);
    assert.doesNotThrow(() => playPaperSound("paper-tap"));
    assert.equal(currentContext().sources.length, 1);
  });

  test("hidden windows are silent and hiding stops active voices", () => {
    document.hidden = true;
    playPaperSound("paper-tap");
    assert.equal(FakeContext.instances.length, 0);
    document.changeVisibility(false);
    playPaperSound("page-turn");
    const context = currentContext();
    document.changeVisibility(true);
    assert.ok(context.sources[0].stopped);
    clock = 300;
    playPaperSound("paper-tap");
    assert.equal(context.sources.length, 1);
    document.changeVisibility(false);
    playPaperSound("paper-tap");
    assert.equal(context.sources.length, 2);
  });

  test("unavailable Web Audio and constructor failures are silent no-ops", () => {
    replaceGlobal("AudioContext", undefined);
    assert.doesNotThrow(() => {
      preparePaperSounds();
      playPaperSound("paper-tap");
      disposePaperSounds();
    });
    replaceGlobal(
      "AudioContext",
      class {
        constructor() {
          throw new Error("No output");
        }
      },
    );
    assert.doesNotThrow(() => {
      preparePaperSounds();
      playPaperSound("paper-tap");
    });
    assert.equal(FakeContext.instances.length, 0);
  });

  test("legacy WebKit constructor works without the unprefixed API", () => {
    replaceGlobal("AudioContext", undefined);
    replaceGlobal("webkitAudioContext", FakeContext);
    playPaperSound("paper-tap");
    assert.equal(currentContext().sources.length, 1);
  });

  test("a suspended context resumes and plays only the most recent gesture", async () => {
    FakeContext.initialState = "suspended";
    FakeContext.resumeMode = "pending";
    preparePaperSounds();
    playPaperSound("page-turn");
    playPaperSound("paper-tap");
    const context = currentContext();
    assert.equal(context.resumeCalls, 1);
    assert.equal(context.sources.length, 0);
    context.completeResume?.();
    await flushResume();
    assert.equal(context.sources.length, 1);
    assert.equal(context.sources[0].buffer?.duration, 0.045);
  });

  test("a delayed autoplay resume never plays stale interactions", async () => {
    FakeContext.initialState = "suspended";
    FakeContext.resumeMode = "pending";
    playPaperSound("paper-tap");
    const context = currentContext();
    clock = 161;
    context.completeResume?.();
    await flushResume();
    assert.equal(context.sources.length, 0);
    playPaperSound("paper-tap");
    assert.equal(context.sources.length, 1);
  });

  test("a fresh gesture retries a resume left pending by autoplay policy", async () => {
    FakeContext.initialState = "suspended";
    FakeContext.resumeMode = "pending";
    playPaperSound("page-turn");
    const context = currentContext();
    const oldResume = context.completeResume;
    clock = 200;
    preparePaperSounds();
    playPaperSound("paper-tap");
    assert.equal(context.resumeCalls, 2);
    oldResume?.();
    await flushResume();
    assert.equal(context.sources.length, 0);
    context.completeResume?.();
    await flushResume();
    assert.equal(context.sources.length, 1);
    assert.equal(context.sources[0].buffer?.duration, 0.045);
  });

  for (const block of ["capture", "disabled", "hidden", "predicate"] as const) {
    test(`${block} takes effect while an autoplay resume is pending`, async () => {
      FakeContext.initialState = "suspended";
      FakeContext.resumeMode = "pending";
      let suppressed = false;
      setSuppressionCheck(() => suppressed);
      playPaperSound("paper-tap");
      const context = currentContext();
      if (block === "capture") {
        setCaptureActive(true);
        setCaptureActive(false);
      }
      if (block === "disabled") {
        setPaperSoundsEnabled(false);
        setPaperSoundsEnabled(true);
      }
      if (block === "hidden") {
        document.changeVisibility(true);
        document.changeVisibility(false);
      }
      if (block === "predicate") suppressed = true;
      context.completeResume?.();
      await flushResume();
      assert.equal(context.sources.length, 0);
    });
  }

  for (const mode of ["reject", "throw"] as const) {
    test(`autoplay ${mode} is silent and a later gesture can retry`, async () => {
      FakeContext.initialState = "suspended";
      FakeContext.resumeMode = mode;
      assert.doesNotThrow(() => playPaperSound("paper-tap"));
      await flushResume();
      const context = currentContext();
      assert.equal(context.sources.length, 0);
      FakeContext.resumeMode = "immediate";
      playPaperSound("paper-tap");
      await flushResume();
      assert.equal(context.resumeCalls, 2);
      assert.equal(context.sources.length, 1);
    });
  }

  test("suspending an output cuts old voices before a later resume", async () => {
    playPaperSound("page-turn");
    const context = currentContext();
    context.state = "suspended";
    context.onstatechange?.();
    assert.ok(context.sources[0].stopped);
    playPaperSound("paper-tap");
    await flushResume();
    assert.equal(context.sources.length, 2);
  });

  test("variation stays within physical tolerances and a clean high-passed signal path", () => {
    mock.method(Math, "random", () => 0);
    playPaperSound("paper-tap");
    clock = 40;
    mock.method(Math, "random", () => 1);
    playPaperSound("paper-tap");
    const context = currentContext();
    assert.equal(context.sources[0].playbackRate.value, 0.975);
    assert.equal(context.sources[1].playbackRate.value, 1.025);
    assert.equal(context.filters[0].frequency.value, 323);
    assert.equal(context.filters[1].frequency.value, 357);
    for (let index = 0; index < 2; index += 1) {
      assert.equal(context.filters[index].type, "highpass");
      assert.equal(
        context.gains[index + 1].gain.value,
        index === 0 ? 0.95 : 1.05,
      );
      const buffer = context.sources[index].buffer;
      assert.ok(buffer);
      assert.ok(
        peak(buffer.samples) *
          context.gains[index + 1].gain.value *
          context.gains[0].gain.value *
          3 <
          0.35,
      );
    }
  });

  test("decoded real MP3 clips take precedence when decodeAudioData is available", async () => {
    const decoded = new FakeBuffer(1, 4410, 44100);
    class DecodingContext extends FakeContext {
      decodeCalls = 0;
      decodeAudioData(
        _bytes: ArrayBuffer,
        onSuccess?: (buf: FakeBuffer) => void,
      ): Promise<FakeBuffer> {
        this.decodeCalls += 1;
        onSuccess?.(decoded);
        return Promise.resolve(decoded);
      }
    }
    replaceGlobal("AudioContext", DecodingContext);
    preparePaperSounds();
    await flushResume();
    playPaperSound("page-turn", { direction: "forward" });
    const ctx = FakeContext.instances.at(-1) as DecodingContext;
    assert.equal(ctx.decodeCalls, PAPER_CLIP_KEYS.length);
    assert.equal(ctx.sources.length, 1);
    assert.equal(ctx.sources[0].buffer, decoded);
  });

  test("failed MP3 decode falls back cleanly to synthesized fiber buffer", async () => {
    class FailingDecodeContext extends FakeContext {
      decodeAudioData(
        _bytes: ArrayBuffer,
        _onSuccess?: (buf: FakeBuffer) => void,
        onError?: (err: Error) => void,
      ): Promise<FakeBuffer> {
        const err = new Error("codec unavailable");
        onError?.(err);
        return Promise.reject(err);
      }
    }
    replaceGlobal("AudioContext", FailingDecodeContext);
    preparePaperSounds();
    await flushResume();
    playPaperSound("paper-tap");
    const ctx = currentContext();
    assert.equal(ctx.sources.length, 1);
    assert.ok(ctx.sources[0].buffer);
  });

  test("intensity is bounded and silent or invalid requests create no audio", () => {
    for (const intensity of [0, -1, NaN, Infinity, -Infinity])
      playPaperSound("paper-tap", { intensity });
    assert.equal(FakeContext.instances.length, 0);
    playPaperSound("paper-tap", { intensity: 0.5 });
    assert.equal(currentContext().gains[1].gain.value, 0.5);
    clock = 40;
    playPaperSound("paper-tap", { intensity: 50 });
    assert.equal(currentContext().gains[2].gain.value, 1);
  });

  for (const stage of ["source", "filter", "gain", "start"] as const) {
    test(`failed ${stage} creation releases partial nodes and consumes no cooldown`, () => {
      preparePaperSounds();
      const context = currentContext();
      context.failAt = stage;
      assert.doesNotThrow(() => playPaperSound("paper-tap"));
      assert.ok(context.sources.every((source) => source.disconnected));
      assert.ok(context.filters.every((filter) => filter.disconnected));
      assert.ok(context.gains.slice(1).every((gain) => gain.disconnected));
      context.failAt = undefined;
      playPaperSound("paper-tap");
      assert.equal(
        context.sources.filter((source) => source.started).length,
        1,
      );
    });
  }

  test("disposing cancels pending resume, closes once, and permits clean reuse", async () => {
    FakeContext.initialState = "suspended";
    FakeContext.resumeMode = "pending";
    playPaperSound("paper-tap");
    const old = currentContext();
    disposePaperSounds();
    disposePaperSounds();
    assert.equal(old.closeCalls, 1);
    assert.ok(old.gains[0].disconnected);
    assert.equal(old.onstatechange, null);
    FakeContext.initialState = "running";
    playPaperSound("page-turn");
    const fresh = currentContext();
    assert.notEqual(old, fresh);
    old.completeResume?.();
    await flushResume();
    assert.equal(old.sources.length, 0);
    assert.equal(fresh.sources.length, 1);
  });

  test("disposing preserves disabled and capture policy", () => {
    preparePaperSounds();
    setPaperSoundsEnabled(false);
    setCaptureActive(true);
    disposePaperSounds();
    assert.equal(isPaperSoundsEnabled(), false);
    setPaperSoundsEnabled(true);
    playPaperSound("paper-tap");
    assert.equal(FakeContext.instances.length, 1);
    setCaptureActive(false);
    playPaperSound("paper-tap");
    assert.equal(FakeContext.instances.length, 2);
  });
});
