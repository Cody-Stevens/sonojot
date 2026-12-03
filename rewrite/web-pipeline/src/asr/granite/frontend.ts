// Granite audio frontend: soft-knee speech sweetener DSP, 512-point log-mel
// filterbank with deltas and two-frame stacking, and little-endian float32 .npy
// reader. Direct port of rewrite/src-tauri/src/granite_ctc/frontend.rs.

export const GRANITE_SAMPLE_RATE = 16_000;

/** 80 Hz second-order Butterworth high-pass at 16 kHz (scipy.signal.butter SOS). */
const HIGHPASS: readonly [number, number, number, number, number, number] = [
  0.978_030_479_206_559_9,
  -1.956_060_958_413_119_9,
  0.978_030_479_206_559_9,
  1.0,
  -1.955_578_240_315_035_2,
  0.956_543_676_511_203_1,
];

/** `soft_knee_speech_sweetener_v1` stage parameters from inference_recipe.json. */
export interface SweetenerConfig {
  targetDbfs: number;
  maxGainDb: number;
  thresholdDbfs: number;
  ratio: number;
  kneeDb: number;
  limiterKnee: number;
  limiterCeiling: number;
}

export const DEFAULT_SWEETENER: SweetenerConfig = {
  targetDbfs: -23.0,
  maxGainDb: 24.0,
  thresholdDbfs: -18.0,
  ratio: 2.5,
  kneeDb: 6.0,
  limiterKnee: 0.72,
  limiterCeiling: 0.98,
};

export function applySweetener(input: Float32Array, cfg: SweetenerConfig = DEFAULT_SWEETENER): Float32Array {
  const n = input.length;
  if (n < 32) return new Float32Array(input);

  // 1. High-pass, transposed direct form II in f64 like scipy.signal.sosfilt.
  const [b0, b1, b2, , a1, a2] = HIGHPASS;
  let z0 = 0;
  let z1 = 0;
  const y = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = input[i]!;
    const out = b0 * x + z0;
    z0 = b1 * x - a1 * out + z1;
    z1 = b2 * x - a2 * out;
    y[i] = out;
  }

  // 2. Speech-gated RMS over the loudest 60% of 20 ms frames.
  const frame = Math.round(0.02 * GRANITE_SAMPLE_RATE);
  const frames = Math.floor(n / frame);
  let activeRms: number;
  if (frames >= 2) {
    const power = new Float32Array(frames);
    for (let f = 0; f < frames; f++) {
      let sum = 0;
      const base = f * frame;
      for (let j = 0; j < frame; j++) {
        const v = y[base + j]!;
        sum += v * v;
      }
      power[f] = Math.fround(sum / frame);
    }
    power.sort((a, b) => b - a);
    const top = Math.max(1, Math.ceil(0.6 * frames));
    let sum = 0;
    for (let i = 0; i < top; i++) sum += power[i]!;
    activeRms = Math.fround(Math.sqrt(Math.fround(sum / top) + 1e-12));
  } else {
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const v = y[i]!;
      sum += v * v;
    }
    activeRms = Math.fround(Math.sqrt(Math.fround(sum / Math.max(1, n)) + 1e-12));
  }
  if (activeRms < 1e-6) return y;

  // 3. AGC towards targetDbfs, capped at maxGainDb.
  const target = 10 ** (cfg.targetDbfs / 20);
  const ceiling = 10 ** (cfg.maxGainDb / 20);
  const gain = Math.fround(Math.min(target / activeRms, ceiling));
  for (let i = 0; i < n; i++) y[i] = y[i]! * gain;

  // 4. Soft-knee compressor on a smoothed 10 ms RMS envelope.
  const hop = Math.round(0.01 * GRANITE_SAMPLE_RATE);
  const blocks = Math.max(1, Math.ceil(n / hop));
  const blockRms = new Float32Array(blocks);
  for (let block = 0; block < blocks; block++) {
    const start = block * hop;
    const end = Math.min(start + hop, n);
    let sum = 0;
    for (let i = start; i < end; i++) {
      const v = y[i]!;
      sum += v * v;
    }
    blockRms[block] = Math.sqrt(Math.fround(sum) / hop + 1e-12);
  }
  const envelope = new Float32Array(blocks);
  if (blocks >= 3) {
    for (let k = 0; k < blocks; k++) {
      const before = blockRms[k > 0 ? k - 1 : 0]!;
      const after = blockRms[k + 1 < blocks ? k + 1 : blocks - 1]!;
      envelope[k] = before * 0.25 + blockRms[k]! * 0.5 + after * 0.25;
    }
  } else {
    envelope.set(blockRms);
  }
  const half = 0.5 * cfg.kneeDb;
  const slope = 1.0 / cfg.ratio - 1.0;
  const gains = new Float32Array(blocks);
  for (let k = 0; k < blocks; k++) {
    const db = 20 * Math.log10(Math.max(envelope[k]!, 1e-8));
    let reduction = 0;
    if (db >= cfg.thresholdDbfs + half) {
      reduction = slope * (db - cfg.thresholdDbfs);
    } else if (db > cfg.thresholdDbfs - half) {
      const into = db - cfg.thresholdDbfs + half;
      reduction = (slope * (into * into)) / (2 * cfg.kneeDb);
    }
    gains[k] = 10 ** (reduction / 20);
  }
  if (blocks > 1) {
    const centre = (k: number) => (k + 0.5) * hop;
    const c0 = centre(0);
    const cLast = centre(blocks - 1);
    let block = 0;
    for (let index = 0; index < n; index++) {
      const x = Math.fround(index);
      let g: number;
      if (x <= c0) {
        g = gains[0]!;
      } else if (x >= cLast) {
        g = gains[blocks - 1]!;
      } else {
        while (centre(block + 1) < x) block++;
        const x0 = centre(block);
        const x1 = centre(block + 1);
        const g0 = gains[block]!;
        const g1 = gains[block + 1]!;
        g = g0 + ((x - x0) * (g1 - g0)) / (x1 - x0);
      }
      y[index] = y[index]! * Math.fround(g);
    }
  } else {
    const g0 = gains[0]!;
    for (let i = 0; i < n; i++) y[i] = y[i]! * g0;
  }

  // 5. C1 tanh soft limiter.
  const headroom = cfg.limiterCeiling - cfg.limiterKnee;
  for (let i = 0; i < n; i++) {
    const value = y[i]!;
    const magnitude = Math.abs(value);
    if (magnitude > cfg.limiterKnee) {
      const limited = cfg.limiterKnee + headroom * Math.tanh((magnitude - cfg.limiterKnee) / headroom);
      y[i] = value < 0 ? -limited : limited;
    }
  }
  return y;
}

export interface GraniteFeatures {
  data: Float32Array;
  frames: number;
  width: number;
}

/** Iterative radix-2 complex FFT (Float64). */
class Fft {
  readonly #size: number;
  readonly #cos: Float64Array;
  readonly #sin: Float64Array;
  readonly #reverse: Uint32Array;

  constructor(size: number) {
    this.#size = size;
    const bits = Math.log2(size) | 0;
    this.#reverse = new Uint32Array(size);
    for (let i = 0; i < size; i++) {
      let x = i;
      let r = 0;
      for (let b = 0; b < bits; b++) {
        r = (r << 1) | (x & 1);
        x >>>= 1;
      }
      this.#reverse[i] = r;
    }
    const half = size >>> 1;
    this.#cos = new Float64Array(half);
    this.#sin = new Float64Array(half);
    for (let k = 0; k < half; k++) {
      const angle = (-2 * Math.PI * k) / size;
      this.#cos[k] = Math.cos(angle);
      this.#sin[k] = Math.sin(angle);
    }
  }

  run(real: Float64Array, imag: Float64Array): void {
    const n = this.#size;
    for (let i = 0; i < n; i++) {
      const j = this.#reverse[i]!;
      if (i < j) {
        const tr = real[i]!;
        real[i] = real[j]!;
        real[j] = tr;
        const ti = imag[i]!;
        imag[i] = imag[j]!;
        imag[j] = ti;
      }
    }
    for (let length = 2; length <= n; length <<= 1) {
      const half = length >>> 1;
      const step = n / length;
      for (let start = 0; start < n; start += length) {
        for (let k = 0; k < half; k++) {
          const wr = this.#cos[k * step]!;
          const wi = this.#sin[k * step]!;
          const a = start + k;
          const b = a + half;
          const rb = real[b]!;
          const ib = imag[b]!;
          const tr = rb * wr - ib * wi;
          const ti = rb * wi + ib * wr;
          real[b] = real[a]! - tr;
          imag[b] = imag[a]! - ti;
          real[a] = real[a]! + tr;
          imag[a] = imag[a]! + ti;
        }
      }
    }
  }
}

export function reflect(index: number, length: number): number {
  if (length <= 1) return 0;
  const period = 2 * (length - 1);
  let position = ((index % period) + period) % period;
  if (position >= length) position = period - position;
  return position;
}

export class GraniteFrontend {
  readonly nFft: number;
  readonly hop: number;
  readonly mels: number;
  readonly floorDb: number;
  readonly stacking: number;
  readonly #window: Float32Array;
  readonly #filterbank: Float32Array;
  readonly #fft: Fft;

  constructor(
    nFft: number,
    hop: number,
    mels: number,
    floorDb: number,
    stacking: number,
    window: Float32Array,
    filterbank: Float32Array,
  ) {
    const bins = (nFft >>> 1) + 1;
    if (
      nFft < 64 ||
      (nFft & (nFft - 1)) !== 0 ||
      hop <= 0 ||
      mels <= 0 ||
      stacking <= 0 ||
      window.length !== nFft ||
      filterbank.length !== bins * mels ||
      !(floorDb >= 0 && floorDb <= 40)
    ) {
      throw new Error("Invalid Granite frontend geometry.");
    }
    this.nFft = nFft;
    this.hop = hop;
    this.mels = mels;
    this.floorDb = floorDb;
    this.stacking = stacking;
    this.#window = window;
    this.#filterbank = filterbank;
    this.#fft = new Fft(nFft);
  }

  get width(): number {
    return 2 * this.mels * this.stacking;
  }

  features(audio: Float32Array): GraniteFeatures {
    const width = this.width;
    const melFrames = Math.floor(audio.length / this.hop);
    const frames = this.stacking * Math.ceil(melFrames / this.stacking);
    if (frames === 0) return { data: new Float32Array(0), frames: 0, width };

    const needed = (frames - 1) * this.hop + 1;
    const length = Math.max(audio.length, needed);
    const pad = this.nFft >>> 1;
    const bins = pad + 1;
    const logmel = new Float32Array(frames * this.mels);
    const real = new Float64Array(this.nFft);
    const imag = new Float64Array(this.nFft);
    const power = new Float32Array(bins);

    for (let frame = 0; frame < frames; frame++) {
      const start = frame * this.hop;
      for (let k = 0; k < this.nFft; k++) {
        const pos = reflect(start + k - pad, length);
        const s = pos < audio.length ? audio[pos]! : 0;
        real[k] = Math.fround(s * this.#window[k]!);
      }
      imag.fill(0);
      this.#fft.run(real, imag);
      for (let bin = 0; bin < bins; bin++) {
        const r = real[bin]!;
        const im = imag[bin]!;
        power[bin] = r * r + im * im;
      }
      const rowOffset = frame * this.mels;
      for (let mel = 0; mel < this.mels; mel++) {
        let energy = 0;
        for (let bin = 0; bin < bins; bin++) {
          energy += power[bin]! * this.#filterbank[bin * this.mels + mel]!;
        }
        logmel[rowOffset + mel] = Math.log10(Math.max(Math.fround(energy), 1e-10));
      }
    }

    let peak = -Infinity;
    for (let i = 0; i < logmel.length; i++) if (logmel[i]! > peak) peak = logmel[i]!;
    const floor = Math.fround(peak - this.floorDb);
    for (let i = 0; i < logmel.length; i++) {
      logmel[i] = Math.max(logmel[i]!, floor) * 0.25 + 1.0;
    }

    const perFrame = 2 * this.mels;
    const data = new Float32Array(frames * perFrame);
    for (let frame = 0; frame < frames; frame++) {
      const prevOff = (frame > 0 ? frame - 1 : 0) * this.mels;
      const curOff = frame * this.mels;
      const nextOff = (frame + 1 < frames ? frame + 1 : frames - 1) * this.mels;
      const outOff = frame * perFrame;
      for (let mel = 0; mel < this.mels; mel++) {
        data[outOff + mel] = logmel[curOff + mel]!;
        data[outOff + this.mels + mel] = 0.5 * (logmel[nextOff + mel]! - logmel[prevOff + mel]!);
      }
    }
    return { data, frames: frames / this.stacking, width };
  }
}

/** Read a little-endian float32, C-order `.npy` array. */
export function readNpyF32(bytes: Uint8Array): { shape: number[]; values: Float32Array } {
  const fail = () => new Error("Invalid Granite .npy frontend array.");
  if (
    bytes.length < 10 ||
    bytes[0] !== 0x93 ||
    bytes[1] !== 0x4e ||
    bytes[2] !== 0x55 ||
    bytes[3] !== 0x4d ||
    bytes[4] !== 0x50 ||
    bytes[5] !== 0x59
  ) {
    throw fail();
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = bytes[6]!;
  let headerLen: number;
  let offset: number;
  if (version === 1) {
    headerLen = view.getUint16(8, true);
    offset = 10;
  } else if ((version === 2 || version === 3) && bytes.length >= 12) {
    headerLen = view.getUint32(8, true);
    offset = 12;
  } else {
    throw fail();
  }
  if (offset + headerLen > bytes.length) throw fail();
  const header = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(offset, offset + headerLen));
  if (!header.includes("'descr': '<f4'") || !header.includes("'fortran_order': False")) throw fail();
  const shapeMatch = /'shape': \(([^)]*)\)/.exec(header);
  if (!shapeMatch) throw fail();
  const shape = shapeMatch[1]!
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .map((part) => {
      if (!/^\d+$/.test(part)) throw fail();
      return Number(part);
    });
  const count = shape.reduce((a, b) => a * b, 1);
  const dataOffset = offset + headerLen;
  if (bytes.length - dataOffset !== count * 4) throw fail();
  const values = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const v = view.getFloat32(dataOffset + i * 4, true);
    if (!Number.isFinite(v)) throw fail();
    values[i] = v;
  }
  return { shape, values };
}
