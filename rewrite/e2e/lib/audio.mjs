// Synthetic audio for both harness layers. Layer 1 streams these samples
// through the simulated capture owner; Layer 2 hands the same WAV files to
// the real app as SONOJOT_TEST_AUDIO. Everything is deterministic: the same
// script always produces the same bytes, so committed fixtures can be checked.
import { readFileSync, writeFileSync } from "node:fs";

export const SAMPLE_RATE = 16000;
/** audio.rs delivers 10 ms blocks; app.rs publishes a level at most every 100 ms. */
export const BLOCK_MS = 10;
export const LEVEL_PUBLISH_MS = 100;
/** Energy gate the simulated recognizer uses: about -45 dBFS. */
export const VAD_RMS = 0.0056;

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Render a script to mono float samples.
 * A word is a voiced burst: a fundamental with decaying harmonics, a slow
 * vibrato and a raised-cosine envelope split into syllables, which gives the
 * level meter the rise and fall of speech. Gaps hold a -66 dBFS noise floor.
 * @param {{seed:number, duration:number, words:Array<{text:string,start:number,end:number,f0?:number,gain?:number}>, floor?:number}} script
 */
export function renderScript(script, sampleRate = SAMPLE_RATE) {
  const random = mulberry32(script.seed ?? 1);
  const total = Math.round(script.duration * sampleRate);
  const samples = new Float32Array(total);
  const floor = script.floor ?? 0.0005;
  for (let i = 0; i < total; i++) samples[i] = (random() * 2 - 1) * floor * 1.7;
  for (const word of script.words) {
    const f0 = word.f0 ?? 140;
    const gain = word.gain ?? 0.28;
    const start = Math.round(word.start * sampleRate);
    const end = Math.min(total, Math.round(word.end * sampleRate));
    const length = end - start;
    const syllables = Math.max(1, Math.round((word.end - word.start) / 0.18));
    let phase = 0;
    for (let n = 0; n < length; n++) {
      const t = n / sampleRate;
      const position = n / length;
      const envelope = 0.5 - 0.5 * Math.cos(2 * Math.PI * position);
      const syllable = 0.55 + 0.45 * Math.abs(Math.sin(Math.PI * position * syllables));
      const pitch = f0 * (1 + 0.03 * Math.sin(2 * Math.PI * 5 * t));
      phase += (2 * Math.PI * pitch) / sampleRate;
      let voice = 0;
      for (let h = 1; h <= 6; h++) voice += Math.sin(phase * h) / (h * 1.3);
      samples[start + n] += gain * envelope * syllable * voice * 0.55 + (random() * 2 - 1) * 0.004 * envelope;
    }
  }
  for (let i = 0; i < total; i++) samples[i] = Math.max(-1, Math.min(1, samples[i]));
  return samples;
}

export function encodeWav(samples, sampleRate = SAMPLE_RATE) {
  const data = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++)
    data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767), i * 2);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "latin1");
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8, "latin1");
  header.write("fmt ", 12, "latin1");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "latin1");
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

/** Read PCM16 or float32 WAV (any channel count) as mono floats. */
export function decodeWav(buffer) {
  if (buffer.toString("latin1", 0, 4) !== "RIFF" || buffer.toString("latin1", 8, 12) !== "WAVE")
    throw new Error("Not a WAV file.");
  let offset = 12;
  let format;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString("latin1", offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const body = buffer.subarray(offset + 8, offset + 8 + size);
    if (id === "fmt ") {
      format = {
        code: body.readUInt16LE(0),
        channels: body.readUInt16LE(2),
        sampleRate: body.readUInt32LE(4),
        bits: body.readUInt16LE(14),
      };
    } else if (id === "data") {
      if (!format) throw new Error("WAV data before format.");
      const bytes = format.bits / 8;
      const frames = Math.floor(body.length / (bytes * format.channels));
      const samples = new Float32Array(frames);
      for (let f = 0; f < frames; f++) {
        let sum = 0;
        for (let c = 0; c < format.channels; c++) {
          const at = (f * format.channels + c) * bytes;
          sum += format.code === 3 ? body.readFloatLE(at) : format.bits === 16 ? body.readInt16LE(at) / 32768 : body.readInt32LE(at) / 2147483648;
        }
        samples[f] = sum / format.channels;
      }
      return { samples, sampleRate: format.sampleRate, channels: format.channels };
    }
    offset += 8 + size + (size % 2);
  }
  throw new Error("WAV has no data chunk.");
}

export const readWav = (path) => decodeWav(readFileSync(path));
export const writeWav = (path, samples, sampleRate = SAMPLE_RATE) => writeFileSync(path, encodeWav(samples, sampleRate));

export function rms(samples, from = 0, to = samples.length) {
  const start = Math.max(0, Math.floor(from));
  const end = Math.min(samples.length, Math.ceil(to));
  if (end <= start) return 0;
  let sum = 0;
  for (let i = start; i < end; i++) sum += samples[i] * samples[i];
  return Math.sqrt(sum / (end - start));
}

/** Block RMS values exactly as audio.rs computes them (10 ms blocks). */
export function blockLevels(samples, sampleRate = SAMPLE_RATE, blockMs = BLOCK_MS) {
  const block = Math.ceil((sampleRate * blockMs) / 1000);
  const levels = [];
  for (let at = 0; at < samples.length; at += block) levels.push(rms(samples, at, at + block));
  return levels;
}

/** The meter's display calibration (src/lib/meter.ts normalizeRms). */
export function normalizeRms(value) {
  if (!Number.isFinite(value) || value <= 0) return 0;
  const db = 20 * Math.log10(Math.min(value, 1));
  return Math.max(0, Math.min(1, (db + 60) / 48));
}

export const dbfs = (value) => (value > 0 ? 20 * Math.log10(value) : -Infinity);

/**
 * Rough fundamental estimate for a voiced segment by autocorrelation, used by
 * the simulated diarizer to tell voices apart from the samples themselves.
 */
export function estimatePitch(samples, sampleRate, from, to) {
  const start = Math.floor(from * sampleRate);
  const end = Math.min(samples.length, Math.floor(to * sampleRate));
  const middle = Math.floor((start + end) / 2);
  const window = samples.subarray(Math.max(start, middle - 1024), Math.min(end, middle + 1024));
  if (window.length < 400) return null;
  let best = 0, bestLag = 0;
  for (let lag = Math.floor(sampleRate / 400); lag <= Math.floor(sampleRate / 70); lag++) {
    let sum = 0;
    for (let i = 0; i + lag < window.length; i++) sum += window[i] * window[i + lag];
    if (sum > best) { best = sum; bestLag = lag; }
  }
  return bestLag ? sampleRate / bestLag : null;
}
