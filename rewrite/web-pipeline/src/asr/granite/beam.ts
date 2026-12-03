// CTC prefix beam search over sparse top-k frames with word n-gram scoring.
// Direct port of rewrite/src-tauri/src/granite_ctc/beam.rs.
import { throwIfAborted } from "../parakeet.ts";
import type { GraniteLm, LmState } from "./lm.ts";

const SPARSE_BLANK_KEEP = 0.9995;
const MIN_TOKEN_LOGPROB = -14.0;
const LN_10 = Math.LN10;
const STRUCT_CHAR = /[$@/:_~=#+%]/;
const ALNUM_OR_STRUCT = /[\p{L}\p{N}$@/:_~=#+%]/u;

export interface GraniteTokens {
  pieces: readonly string[];
  special: readonly boolean[];
  blank: number;
}

export function skipToken(tokens: GraniteTokens, id: number): boolean {
  return id === tokens.blank || (tokens.special[id] ?? true);
}

/** Greedy CTC collapse (matches Rust `Tokens::greedy`). */
export function greedyDecode(tokens: GraniteTokens, logits: Float32Array, frames: number): string {
  const vocab = tokens.pieces.length;
  let previous = -1;
  let text = "";
  for (let t = 0; t < frames; t++) {
    const base = t * vocab;
    let best = 0;
    let bestVal = logits[base]!;
    for (let k = 1; k < vocab; k++) {
      const v = logits[base + k]!;
      if (v > bestVal) {
        bestVal = v;
        best = k;
      }
    }
    if (best !== previous && !skipToken(tokens, best)) {
      text += tokens.pieces[best]!;
    }
    previous = best;
  }
  return text.replaceAll("\u2581", " ").trim();
}

export interface SparseFrames {
  k: number;
  frames: number;
  ids: Uint32Array;
  vals: Float32Array;
  blank: Float32Array;
  lse: Float32Array;
}

/** Extract top-k logits per frame and drop long runs of pure-blank frames. */
export function sparseFromLogits(logits: Float32Array, frames: number, vocab: number, topK: number, blank: number): SparseFrames {
  const k = Math.min(topK, vocab);
  const allIds = new Uint32Array(frames * k);
  const allVals = new Float32Array(frames * k);
  const allBlank = new Float32Array(frames);
  const allLse = new Float32Array(frames);
  const active = new Uint8Array(frames);

  const bufIds = new Uint32Array(k);
  const bufVals = new Float32Array(k);

  for (let t = 0; t < frames; t++) {
    const base = t * vocab;
    let max = -Infinity;
    for (let i = 0; i < vocab; i++) {
      const v = logits[base + i]!;
      if (v > max) max = v;
    }
    let sum = 0;
    for (let i = 0; i < vocab; i++) sum += Math.exp(logits[base + i]! - max);
    const lse = Math.fround(max + Math.log(sum));
    const blankVal = logits[base + blank]!;
    allBlank[t] = blankVal;
    allLse[t] = lse;
    active[t] = Math.exp(Math.fround(blankVal - lse)) < SPARSE_BLANK_KEEP ? 1 : 0;

    // Maintain a descending top-k buffer (ties broken by smaller token id).
    let filled = 0;
    for (let id = 0; id < vocab; id++) {
      const v = logits[base + id]!;
      if (filled === k) {
        const lastVal = bufVals[k - 1]!;
        if (v < lastVal || (v === lastVal && id >= bufIds[k - 1]!)) continue;
      }
      let pos = filled < k ? filled++ : k - 1;
      while (pos > 0) {
        const prevVal = bufVals[pos - 1]!;
        if (v > prevVal || (v === prevVal && id < bufIds[pos - 1]!)) {
          bufVals[pos] = prevVal;
          bufIds[pos] = bufIds[pos - 1]!;
          pos--;
        } else {
          break;
        }
      }
      bufVals[pos] = v;
      bufIds[pos] = id;
    }
    allIds.set(bufIds, t * k);
    allVals.set(bufVals, t * k);
  }

  const keep = new Uint8Array(active);
  for (let t = 1; t < frames; t++) {
    if (active[t - 1] && !active[t]) keep[t] = 1;
  }
  let keptCount = 0;
  for (let t = 0; t < frames; t++) if (keep[t]) keptCount++;
  if (frames > 0 && keptCount === 0) {
    keep[0] = 1;
    keptCount = 1;
  }

  const ids = new Uint32Array(keptCount * k);
  const vals = new Float32Array(keptCount * k);
  const blankOut = new Float32Array(keptCount);
  const lseOut = new Float32Array(keptCount);
  let out = 0;
  for (let t = 0; t < frames; t++) {
    if (!keep[t]) continue;
    ids.set(allIds.subarray(t * k, (t + 1) * k), out * k);
    vals.set(allVals.subarray(t * k, (t + 1) * k), out * k);
    blankOut[out] = allBlank[t]!;
    lseOut[out] = allLse[t]!;
    out++;
  }
  return { k, frames: keptCount, ids, vals, blank: blankOut, lse: lseOut };
}

export interface BeamOptions {
  beamWidth: number;
  alpha: number;
  beta: number;
  blankSkipProb: number;
  symbolBonus: boolean;
}

interface Beam {
  prefix: number[];
  key: string;
  pb: number;
  pnb: number;
  lm: number;
  state: LmState | undefined;
  word: string;
}

function logaddexp(a: number, b: number): number {
  if (a === -Infinity) return b;
  if (b === -Infinity) return a;
  return a > b ? a + Math.log1p(Math.exp(b - a)) : b + Math.log1p(Math.exp(a - b));
}

/** `[a-z]+(?:'[a-z]+)?` over the lower-cased text, like Rust `lm_words`. */
export function lmWords(text: string): string[] {
  const lower = text.toLowerCase();
  const matches = lower.match(/[a-z]+(?:'[a-z]+)?/g);
  return matches ?? [];
}

function scoreWord(
  lm: GraniteLm | undefined,
  options: BeamOptions,
  word: string,
  state: LmState | undefined,
): { state: LmState | undefined; score: number } {
  if (!lm || !state) return { state, score: 0 };
  const words = lmWords(word);
  let score = 0;
  let cur: LmState = state;
  for (const w of words) {
    const res = lm.score(cur, w);
    score += options.alpha * (res.log10 * LN_10) + options.beta;
    cur = res.state;
  }
  if (!words.length && options.symbolBonus && (ALNUM_OR_STRUCT.test(word) || STRUCT_CHAR.test(word))) {
    score += options.beta;
  }
  return { state: cur, score };
}

export function decodeBeam(
  sparse: SparseFrames,
  tokens: GraniteTokens,
  lm: GraniteLm | undefined,
  options: BeamOptions,
  signal?: AbortSignal,
): string {
  const activeLm = lm && (options.alpha !== 0 || options.beta !== 0) ? lm : undefined;
  const skipLogprob = Math.log(options.blankSkipProb);
  let beams: Beam[] = [
    {
      prefix: [],
      key: "",
      pb: 0,
      pnb: -Infinity,
      lm: 0,
      state: activeLm?.begin(),
      word: "",
    },
  ];
  const candidates: Array<[number, number]> = [];

  for (let t = 0; t < sparse.frames; t++) {
    if ((t & 63) === 0) throwIfAborted(signal);
    const lse = sparse.lse[t]!;
    const lpBlank = sparse.blank[t]! - lse;
    if (lpBlank > skipLogprob) {
      for (const beam of beams) {
        beam.pb = logaddexp(beam.pb, beam.pnb) + lpBlank;
        beam.pnb = -Infinity;
      }
      continue;
    }
    candidates.length = 0;
    const base = t * sparse.k;
    for (let k = 0; k < sparse.k; k++) {
      const id = sparse.ids[base + k]!;
      if (skipToken(tokens, id)) continue;
      const lp = sparse.vals[base + k]! - lse;
      if (lp < MIN_TOKEN_LOGPROB) continue;
      candidates.push([id, lp]);
    }
    const next: Beam[] = [];
    const index = new Map<string, number>();

    for (const beam of beams) {
      const total = logaddexp(beam.pb, beam.pnb);
      const existing = index.get(beam.key);
      if (existing !== undefined) {
        next[existing]!.pb = logaddexp(next[existing]!.pb, total + lpBlank);
      } else {
        index.set(beam.key, next.length);
        next.push({
          prefix: beam.prefix,
          key: beam.key,
          pb: total + lpBlank,
          pnb: -Infinity,
          lm: beam.lm,
          state: beam.state,
          word: beam.word,
        });
      }

      const last = beam.prefix.length ? beam.prefix[beam.prefix.length - 1] : undefined;
      for (const [id, lp] of candidates) {
        let source: number;
        if (id === last) {
          const sameIdx = index.get(beam.key);
          if (sameIdx !== undefined) {
            next[sameIdx]!.pnb = logaddexp(next[sameIdx]!.pnb, beam.pnb + lp);
          } else {
            index.set(beam.key, next.length);
            next.push({
              prefix: beam.prefix,
              key: beam.key,
              pb: -Infinity,
              pnb: beam.pnb + lp,
              lm: beam.lm,
              state: beam.state,
              word: beam.word,
            });
          }
          if (beam.pb === -Infinity) continue;
          source = beam.pb + lp;
        } else {
          source = total + lp;
        }

        const nextKey = beam.key ? `${beam.key},${id}` : `${id}`;
        const hit = index.get(nextKey);
        if (hit !== undefined) {
          next[hit]!.pnb = logaddexp(next[hit]!.pnb, source);
          continue;
        }
        const piece = tokens.pieces[id]!;
        let state = beam.state;
        let lmScore = beam.lm;
        let word: string;
        if (piece.startsWith("\u2581")) {
          if (beam.word.length > 0) {
            const scored = scoreWord(activeLm, options, beam.word, beam.state);
            state = scored.state;
            lmScore = beam.lm + scored.score;
          }
          word = piece.slice(1);
        } else {
          word = beam.word + piece;
        }
        index.set(nextKey, next.length);
        next.push({
          prefix: [...beam.prefix, id],
          key: nextKey,
          pb: -Infinity,
          pnb: source,
          lm: lmScore,
          state,
          word,
        });
      }
    }

    if (next.length > options.beamWidth) {
      next.sort((a, b) => {
        const sa = logaddexp(a.pb, a.pnb) + a.lm;
        const sb = logaddexp(b.pb, b.pnb) + b.lm;
        return sb - sa;
      });
      next.length = options.beamWidth;
    }
    beams = next;
  }

  let bestScore = -Infinity;
  let bestText = "";
  for (const beam of beams) {
    let score = beam.lm;
    let state = beam.state;
    if (beam.word.length > 0) {
      const scored = scoreWord(activeLm, options, beam.word, state);
      state = scored.state;
      score += scored.score;
    }
    if (activeLm && state) {
      score += options.alpha * (activeLm.score(state, "</s>").log10 * LN_10);
    }
    const total = logaddexp(beam.pb, beam.pnb) + score;
    if (total > bestScore) {
      bestScore = total;
      bestText = beam.prefix
        .map((id) => tokens.pieces[id]!)
        .join("")
        .replaceAll("\u2581", " ")
        .trim();
    }
  }
  return bestText;
}
