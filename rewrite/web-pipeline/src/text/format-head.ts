// Rust punctuation/format_head.rs: SonoJot Formatting, the Phase 10 format
// head (Apache-2.0, 6.25 MB INT8 ONNX). One small transformer over whitespace
// words predicts the mark after each word, a 27-way written-form BIO label,
// keep/delete and casing, in the same label order as the older packages, so
// the shared renderer finishes the text. It always runs text-only here
// (audio_on = 0, zero audio and prosody).
import { locks, tokens as canonicalTokens } from "./canonical.ts";
import { check } from "./shared.ts";
import { commonLowercase } from "./punctuation.ts";
import type { Document, Mark } from "./punctuation.ts";
import type { BioLabel } from "./wf-shared.ts";
import { CLASSES } from "./wf-shared.ts";
import type { CaseThresholds } from "./casing.ts";

export const HINT_DIM = 8;
export const PROSODY_DIM = 6;
export const FHV2_BYTE_WIDTH = 20;
export const FHV2_STYLE_READ = 0;
export const FHV2_STYLE_PARL = 1;
const PUNCT = 5,
  SPAN = 27,
  CASE = 3;
/** The reference runner splits longer inputs into 400-word pieces. */
const MAX_WINDOW = 450,
  WINDOW = 400;

/** Mode B (surface-preserving) when the text already punctuates or capitalises, else Mode A. */
export type HeadMode = "auto" | "surface";
export type HeadTier = "desktop" | "mobile" | "micro";
export const AUDIO_DIM: Record<HeadTier, number> = { desktop: 1024, mobile: 1024, micro: 512 };

export interface Thresholds {
  tau_del_dict: number;
  case_cap_bias: number;
  case_upper_bias: number;
  p_override_punct: number;
  p_override_case: number;
}
export interface Profile {
  /** Mode A. */
  full: Thresholds;
  /** Mode B. */
  surface: Thresholds;
}

/** Inputs for one window of the graph. */
export interface FormatHeadInput {
  wordIds: number[];
  /** Row-major [words x 8]. */
  hints: Float32Array;
  audioDim: number;
}
/** Raw heads for one window, row-major. */
export interface FormatHeadOutput {
  punct: Float32Array;
  span: Float32Array;
  delete: Float32Array;
  case: Float32Array;
}
export interface FormatHeadRunner {
  run(input: FormatHeadInput): Promise<FormatHeadOutput>;
}

/** A loaded format head package (sonojot-format-head-en-v1). */
export interface FormatHeadPackage {
  kind: "format-head";
  vocab: Vocab;
  profile: Profile;
  tier: HeadTier;
  mode: HeadMode;
  runner: FormatHeadRunner;
}

/** Mode C conservative residual thresholds for Rev 2 `FHv2-T` (`fhv2_text_dyn_int8.onnx`). */
export interface Fhv2Thresholds {
  style_id: number;
  p_punct_add: number;
  p_punct_override: number;
  p_itn: number;
  p_case_override: number;
  case_cap_bias: number;
  case_upper_bias: number;
}

/** Inputs for one window of the `FHv2-T` Byte-CNN graph. */
export interface Fhv2Input {
  /** Row-major int64 [words x 20] (UTF-8 bytes of lowercased core + 1, 0-padded). */
  byteIds: BigInt64Array;
  /** Row-major float32 [words x 8]. */
  hints: Float32Array;
  /** Style id (0 = READ, 1 = PARL; 2 is forbidden). */
  styleId: number;
}

export interface Fhv2Runner {
  run(input: Fhv2Input): Promise<FormatHeadOutput>;
}

/** A loaded Rev 2 `FHv2-T` Byte-CNN formatter package (e.g. bundled in SonoJot Micro EN v2). */
export interface Fhv2Package {
  kind: "fhv2";
  thresholds: Fhv2Thresholds;
  runner: Fhv2Runner;
}

/** The renderer's casing rules take probabilities; one-hot rows follow the head's decision. */
export const CASE_THRESHOLDS: CaseThresholds = { raise: 0.51, upper: 0.51, lower_positional: 0.51, lower: 0.51 };

const FILLERS = new Set(["uh", "um", "ah", "er", "erm", "mm", "hmm", "hm", "mhm", "uhh", "umm"]);
const PROTECTED_ABBREVIATIONS = new Set(
  "mr. mrs. ms. dr. st. jr. sr. prof. inc. ltd. corp. co. vs. etc. u.s. u.k. u.n. e.u. a.m. p.m. ph.d. m.d. b.a. m.a. u.s.a.".split(" "),
);
const ALPHA = /\p{Alphabetic}/u,
  LOWER = /\p{Lowercase}/u,
  UPPER = /\p{Uppercase}/u;

// ---------------------------------------------------------------- vocabulary

/** 8,000 English words plus suffix buckets: an unknown word hashes its last four characters (32-bit FNV-1a). */
export class Vocab {
  readonly words: Map<string, number>;
  readonly maxWords: number;
  readonly totalSize: number;
  constructor(json: unknown) {
    const file = json as { w2i?: Record<string, number>; max_words?: number; total_size?: number };
    const w2i = file?.w2i,
      max = file?.max_words,
      total = file?.total_size;
    if (!w2i || typeof max !== "number" || typeof total !== "number" || max <= 2 || total <= max) throw new Error("Invalid format head vocabulary");
    const entries = Object.entries(w2i);
    if (entries.length > max || w2i["<PAD>"] !== 0 || entries.some(([, id]) => !Number.isInteger(id) || id < 0 || id >= max))
      throw new Error("Invalid format head vocabulary");
    this.words = new Map(entries);
    this.maxWords = max;
    this.totalSize = total;
  }
  known(word: string): boolean {
    return this.words.has(word);
  }
  encode(word: string): number {
    const id = this.words.get(word);
    if (id !== undefined) return id;
    const chars = Array.from(word);
    let hash = 2166136261;
    for (const ch of chars.slice(Math.max(0, chars.length - 4))) hash = Math.imul(hash ^ ch.codePointAt(0)!, 16777619) >>> 0;
    return this.maxWords + (hash % (this.totalSize - this.maxWords));
  }
}

// ------------------------------------------------------------------ profiles

function thresholds(value: unknown): Thresholds {
  const t = value as Partial<Thresholds> | undefined;
  const keys = ["tau_del_dict", "case_cap_bias", "case_upper_bias", "p_override_punct", "p_override_case"] as const;
  if (!t || keys.some((k) => typeof t[k] !== "number" || !Number.isFinite(t[k]))) throw new Error("Invalid format head profile");
  const r = t as Thresholds;
  const ok =
    r.tau_del_dict > 0.5 &&
    r.tau_del_dict <= 1 &&
    Math.abs(r.case_cap_bias) <= 5 &&
    Math.abs(r.case_upper_bias) <= 5 &&
    r.p_override_punct >= 0 &&
    r.p_override_punct <= 1.01 &&
    r.p_override_case >= 0 &&
    r.p_override_case <= 1.01;
  if (!ok) throw new Error("Invalid format head profile");
  return { tau_del_dict: r.tau_del_dict, case_cap_bias: r.case_cap_bias, case_upper_bias: r.case_upper_bias, p_override_punct: r.p_override_punct, p_override_case: r.p_override_case };
}

// Rust format_head.rs::parse_profiles.
export function parseProfiles(json: unknown, tier: HeadTier): Profile {
  const file = json as { schema_version?: number; tiers?: Record<string, { mode_a?: unknown; mode_b?: unknown }> };
  const modes = file?.schema_version === 1 ? file.tiers?.[tier] : undefined;
  if (!modes) throw new Error("Invalid format head profiles");
  return { full: thresholds(modes.mode_a), surface: thresholds(modes.mode_b) };
}

// -------------------------------------------------------- tokens and hints

export interface HeadToken {
  start: number;
  end: number;
  core: string;
  /** Lower-case vocabulary key. */
  word: string;
  hint: number[];
  /** The recognizer's own mark after the token. */
  mark: Mark;
}

const dottedInitials = (c: string) => c.length >= 4 && c.length % 2 === 0 && /^(?:[A-Za-z]\.)+$/.test(c);
const mixedCase = (c: string) => {
  const chars = Array.from(c);
  return chars.length >= 2 && chars.slice(1).some((x) => UPPER.test(x)) && chars.some((x) => LOWER.test(x));
};

// Rust format_head.rs::written_form_token: never deleted.
export function writtenFormToken(core: string): boolean {
  if (!core) return false;
  if (/[0-9]/.test(core) || /[$%€£°&@#+/]/u.test(core)) return true;
  if (PROTECTED_ABBREVIATIONS.has(core.toLowerCase()) || dottedInitials(core)) return true;
  return mixedCase(core);
}

// Rust format_head.rs::lookup_word.
export function lookupWord(core: string): string {
  const straight = core.replaceAll("’", "'");
  const trimmed = straight.replace(/^[^A-Za-z0-9']+|[^A-Za-z0-9']+$/g, "").toLowerCase();
  return trimmed || straight.toLowerCase();
}

function trailingMark(trail: string): Mark {
  if (trail.includes("?")) return "?";
  if (/[.!]/.test(trail)) return ".";
  if (trail.includes(";")) return ";";
  if (/[,:]/.test(trail)) return ",";
  return "";
}

// Rust format_head.rs::surface_hint: [period, comma, question, lower, Title, UPPER, mixed, digit-or-symbol].
export function surfaceHint(core: string, trail: string): number[] {
  const chars = Array.from(core);
  const letters = chars.filter((c) => ALPHA.test(c));
  let lower = 0,
    title = 0,
    upper = 0,
    mixed = 0;
  if (!letters.length || letters.every((c) => LOWER.test(c))) lower = 1;
  else if (letters.length > 1 && letters.every((c) => UPPER.test(c))) upper = 1;
  else if (UPPER.test(chars[0] ?? "") && chars.slice(1).filter((c) => ALPHA.test(c)).every((c) => LOWER.test(c))) title = 1;
  else if (letters.length === 1 && UPPER.test(letters[0]!)) title = 1;
  else mixed = 1;
  return [
    /[.!]/.test(trail) ? 1 : 0,
    /[,;:]/.test(trail) ? 1 : 0,
    trail.includes("?") ? 1 : 0,
    lower,
    title,
    upper,
    mixed,
    writtenFormToken(core) ? 1 : 0,
  ];
}

export function headTokens(text: string): HeadToken[] {
  const out: HeadToken[] = [];
  for (const token of canonicalTokens(text)) {
    const word = lookupWord(token.core);
    if (!word) continue;
    const trail = token.raw.slice(token.coreStart + token.core.length);
    out.push({ start: token.start, end: token.end, core: token.core, word, hint: surfaceHint(token.core, trail), mark: trailingMark(trail) });
  }
  return out;
}

// Rust format_head/core.rs::has_surface. The cleanup rules add a capital to
// the first word and "I" and a final period before the head runs, so only marks
// inside the text or two or more capitalised words after the first count.
const I_FORMS = new Set(["i", "i'm", "i'll", "i've", "i'd"]);
export function hasSurface(text: string): boolean {
  const trimmed = text.trimEnd();
  if (/[,?!;:]/.test(trimmed)) return true;
  if (/\.\s/.test(trimmed)) return true;
  const capitalised = trimmed
    .split(/\s+/u)
    .filter(Boolean)
    .slice(1)
    .filter((word) => {
      const bare = word.replace(/^[^\p{L}\p{N}'\u2019]+|[^\p{L}\p{N}'\u2019]+$/gu, "");
      return !I_FORMS.has(bare.toLowerCase().replaceAll("\u2019", "'")) && UPPER.test(Array.from(bare)[0] ?? "");
    }).length;
  return capitalised >= 2;
}

/** English only: text whose ordinary words are mostly unknown goes to the rules instead. */
export function englishEnough(tokens: readonly HeadToken[], vocab: Vocab): boolean {
  const ordinary = tokens.filter((t) => ALPHA.test(t.word) && !writtenFormToken(t.core));
  const known = ordinary.filter((t) => vocab.known(t.word)).length;
  return ordinary.length < 4 || known * 10 >= ordinary.length * 4;
}

// ------------------------------------------------------------------ decoding

export interface Decision {
  mark: Mark;
  span: BioLabel;
  delete: boolean;
  /** Undefined keeps the recognizer's own case. */
  case?: number;
}

function softmax(row: ArrayLike<number>): number[] {
  const values = Array.from(row);
  const max = Math.max(...values);
  const exp = values.map((v) => Math.exp(v - max));
  const sum = exp.reduce((a, b) => a + b, 0);
  return exp.map((v) => v / sum);
}
/** First maximum wins, like numpy argmax. */
function argmax(row: ArrayLike<number>): number {
  let best = 0;
  for (let i = 1; i < row.length; i++) if (row[i]! > row[best]!) best = i;
  return best;
}
const MARKS: Mark[] = ["", ".", ",", "?", ";"];

export function bio(index: number): BioLabel {
  if (index >= 1 && index <= 13) return `B-${CLASSES[index - 1]!}`;
  if (index >= 14 && index <= 26) return `I-${CLASSES[index - 14]!}`;
  return "O";
}
const classOf = (label: BioLabel) => (label === "O" ? undefined : label.slice(2));

const FALSE_PERIOD_MIN_NONE_P = 0.85;
const FALSE_PERIOD_MAX_PERIOD_P = 0.10;
const JOIN_PERIOD_MIN_ALT_P = 0.70;
const JOIN_PERIOD_MAX_KEEP_P = 0.15;

// Rust format_head/core.rs::token_piece_starts.
export function tokenPieceStarts(document: Document, tokens: readonly HeadToken[], bounds: readonly boolean[] = []): boolean[] {
  const starts = tokens.map(() => false);
  if (bounds.length !== document.words.length || !bounds.some(Boolean)) return starts;
  let token = 0;
  document.words.forEach((word, index) => {
    while (token < tokens.length && tokens[token]!.end <= word.start) token += 1;
    const owner = tokens[token];
    if (!owner || owner.start > word.start || word.end > owner.end) return;
    const first = index === 0 || document.words[index - 1]!.start < owner.start;
    if (first && token > 0 && bounds[index]) starts[token] = true;
  });
  return starts;
}

// Rust format_head/core.rs::neutral_tokens.
export function neutralTokens(tokens: readonly HeadToken[]): HeadToken[] {
  return tokens.map((token) => ({
    ...token,
    hint: [0, 0, 0, 1, 0, 0, 0, token.hint[7] ?? 0],
  }));
}

// Rust format_head/core.rs::merge_piece_boundary_logits.
export function mergePieceBoundaryLogits(
  tokens: readonly HeadToken[],
  pieceStarts: readonly boolean[],
  primary: FormatHeadOutput,
  neutral: FormatHeadOutput,
): void {
  const rows = tokens.length;
  if (
    pieceStarts.length !== rows ||
    primary.punct.length !== rows * PUNCT ||
    neutral.punct.length !== rows * PUNCT ||
    primary.case.length !== rows * CASE ||
    neutral.case.length !== rows * CASE
  )
    return;
  for (let index = 1; index < rows; index++) {
    if (!pieceStarts[index]) continue;
    const prev = index - 1;
    if (tokens[prev]!.mark === "." && !writtenFormToken(tokens[prev]!.core)) {
      const start = prev * PUNCT;
      primary.punct.set(neutral.punct.subarray(start, start + PUNCT), start);
    }
    const cur = tokens[index]!;
    if ((cur.hint[4] ?? 0) > 0.5 && !writtenFormToken(cur.core) && !I_FORMS.has(cur.word) && commonLowercase(cur.word)) {
      const start = index * CASE;
      primary.case.set(neutral.case.subarray(start, start + CASE), start);
    }
  }
}

// Rust format_head/core.rs::decide_with_boundaries.
export function decide(
  tokens: readonly HeadToken[],
  out: FormatHeadOutput,
  t: Thresholds,
  surface: boolean,
  pieceStarts: readonly boolean[] = [],
): Decision[] {
  const rows = tokens.length;
  if (out.punct.length !== rows * PUNCT || out.span.length !== rows * SPAN || out.delete.length !== rows * 2 || out.case.length !== rows * CASE)
    throw new Error("Invalid format head output");
  for (const head of [out.punct, out.span, out.delete, out.case]) if (head.some((v) => !Number.isFinite(v))) throw new Error("Invalid format head output");
  const hasBounds = pieceStarts.length === rows;
  const decisions: Decision[] = [];
  let previousKept: number | undefined;
  tokens.forEach((token, i) => {
    const isPieceEnd = hasBounds && Boolean(pieceStarts[i + 1]);
    const isPieceStart = hasBounds && i > 0 && Boolean(pieceStarts[i]);
    const punct = out.punct.subarray(i * PUNCT, (i + 1) * PUNCT);
    const probabilities = softmax(punct);
    const best = argmax(punct);
    const suspectJoinPeriod =
      isPieceEnd &&
      token.mark === "." &&
      !writtenFormToken(token.core) &&
      MARKS[best] !== "." &&
      probabilities[best]! >= JOIN_PERIOD_MIN_ALT_P &&
      probabilities[1]! < JOIN_PERIOD_MAX_KEEP_P;
    const splicedCommaPeriod = token.mark === "." && (token.hint[1] ?? 0) > 0.5 && !writtenFormToken(token.core);
    const impossibleMidPeriod =
      surface &&
      !isPieceEnd &&
      token.mark === "." &&
      i + 1 < rows &&
      !writtenFormToken(token.core) &&
      MARKS[best] === "" &&
      probabilities[0]! >= FALSE_PERIOD_MIN_NONE_P &&
      probabilities[1]! <= FALSE_PERIOD_MAX_PERIOD_P;
    const mark = !surface || suspectJoinPeriod || splicedCommaPeriod || impossibleMidPeriod || probabilities[best]! >= t.p_override_punct ? MARKS[best]! : token.mark;
    let span = bio(argmax(out.span.subarray(i * SPAN, (i + 1) * SPAN)));
    const deleteP = softmax(out.delete.subarray(i * 2, i * 2 + 2))[1]!;
    const repeat = i > 0 && token.word === tokens[i - 1]!.word && /^\p{Alphabetic}+$/u.test(token.word);
    const del = deleteP >= t.tau_del_dict && !writtenFormToken(token.core) && (FILLERS.has(token.word) || repeat);
    const removedPeriodBefore = i > 0 && tokens[i - 1]!.mark === "." && decisions[i - 1]!.mark !== ".";
    const positionalCapital =
      (isPieceStart || removedPeriodBefore) && !writtenFormToken(token.core) && !I_FORMS.has(token.word) && surfaceClass(token.core) === 1 && commonLowercase(token.word);
    const caseRow = Array.from(out.case.subarray(i * CASE, (i + 1) * CASE));
    caseRow[1]! += t.case_cap_bias;
    caseRow[2]! += t.case_upper_bias;
    const caseBest = argmax(caseRow);
    const caseClass = !surface || positionalCapital || softmax(caseRow)[caseBest]! >= t.p_override_case ? caseBest : undefined;
    // An I- label continues only the span of the kept word before it.
    if (span.startsWith("I-")) {
      const prev = previousKept === undefined ? undefined : decisions[previousKept]!.span;
      if (!prev || classOf(prev) !== classOf(span)) span = "O";
    }
    decisions.push({ mark, span, delete: del, ...(caseClass === undefined ? {} : { case: caseClass }) });
    if (!del) previousKept = i;
  });
  return decisions;
}

// Rust format_head.rs::guard: canonical passthrough.
export function guard(tokens: readonly HeadToken[], decisions: Decision[]): void {
  const lock = locks(tokens.map((t) => t.core));
  decisions.forEach((d, i) => {
    if (!lock.locked[i]) return;
    d.delete = false;
    delete d.case;
    if (lock.inner[i]) d.mark = tokens[i]!.mark;
  });
  let start = 0;
  while (start < decisions.length) {
    const cls = classOf(decisions[start]!.span);
    if (cls === undefined) {
      start += 1;
      continue;
    }
    let end = start + 1;
    while (end < decisions.length && decisions[end]!.span === `I-${cls}`) end += 1;
    let touched = false;
    for (let k = start; k < end; k++) if (lock.locked[k]) touched = true;
    if (touched) for (let k = start; k < end; k++) decisions[k]!.span = "O";
    start = end;
  }
}

// Rust format_head.rs::repair_spans: the Sprint 21A renderer repairs.
const ONES = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
const ones = (word: string): number | undefined => (word === "oh" ? 0 : ONES.indexOf(word) >= 0 ? ONES.indexOf(word) : undefined);
const TENS = new Set(["twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"]);
const POUND_CUES = new Set(["british", "sterling", "gbp", "uk", "cost", "costs", "costing", "price", "priced", "paid", "pay", "worth", "fee", "fees", "budget", "revenue", "profit", "sales", "million", "billion", "thousand", "pence", "quid", "euro", "euros", "dollar", "dollars"]);

/**
 * 1. A DATE or YEAR span ending "nineteen|twenty" + tens word takes a following unit word.
 * 2. No span crosses the recognizer's own sentence mark; its periods inside stay. A standalone
 *    "v" before a number never gets a period of its own.
 * 3. MONEY with "pound(s)" and no dollars or euros needs a currency cue within three words;
 *    otherwise only the number is a written form.
 */
export function repairSpans(tokens: readonly HeadToken[], decisions: Decision[]): void {
  const kept = decisions.flatMap((d, k) => (d.delete ? [] : [k]));
  const word = (k: number) => tokens[kept[k]!]!.word;
  let at = 0;
  while (at < kept.length) {
    const label = decisions[kept[at]!]!.span;
    if (!label.startsWith("B-")) {
      at += 1;
      continue;
    }
    const cls = classOf(label)!;
    let end = at + 1;
    while (end < kept.length && decisions[kept[end]!]!.span === `I-${cls}`) end += 1;
    const unit = end < kept.length ? ones(word(end)) : undefined;
    if ((cls === "DATE" || cls === "YEAR") && end - at >= 2 && ["nineteen", "twenty"].includes(word(end - 2)) && TENS.has(word(end - 1)) && unit !== undefined && unit >= 1 && unit <= 9) {
      decisions[kept[end]!]!.span = `I-${cls}` as BioLabel;
      end += 1;
      while (end < kept.length && decisions[kept[end]!]!.span.startsWith("I-") && decisions[kept[end]!]!.span !== `I-${cls}`) {
        decisions[kept[end]!]!.span = "O";
        end += 1;
      }
      while (end < kept.length && decisions[kept[end]!]!.span === `I-${cls}`) end += 1;
    }
    const span = kept.slice(at, end);
    const broken = span.slice(0, -1).some((k) => tokens[k]!.mark === "." || tokens[k]!.mark === "?");
    if (broken) {
      for (const k of span) decisions[k]!.span = "O";
      for (const k of span.slice(0, -1)) if (tokens[k]!.mark === ".") decisions[k]!.mark = ".";
    } else if (cls === "MONEY") {
      const words = span.map((_, offset) => word(at + offset));
      const pound = words.findIndex((w) => w === "pound" || w === "pounds");
      if (pound >= 0) {
        const other = words.some((w) => ["dollar", "dollars", "euro", "euros"].includes(w));
        const context: string[] = [];
        for (let k = Math.max(0, at - 3); k < Math.min(kept.length, end + 3); k++) context.push(word(k));
        const cued = [...context, ...words].some((w) => POUND_CUES.has(w));
        if (!other && !cued)
          span.forEach((k, offset) => {
            decisions[k]!.span = offset >= pound ? "O" : offset === 0 ? "B-CARDINAL" : "I-CARDINAL";
          });
      }
    }
    at = end;
  }
  for (let k = 0; k + 1 < kept.length; k++) {
    const index = kept[k]!;
    const next = word(k + 1);
    if (decisions[index]!.mark === "." && tokens[index]!.word === "v" && tokens[index]!.mark !== "." && (ones(next) !== undefined || TENS.has(next) || /^[0-9]/.test(next)))
      decisions[index]!.mark = "";
  }
}

function oneHot(c: number): [number, number, number] {
  const row: [number, number, number] = [0, 0, 0];
  row[Math.min(c, 2)] = 1;
  return row;
}
function surfaceClass(word: string): number {
  const letters = Array.from(word).filter((c) => ALPHA.test(c));
  if (!letters.length || letters.every((c) => LOWER.test(c))) return 0;
  if (letters.length > 1 && letters.every((c) => UPPER.test(c))) return 2;
  return 1;
}

export interface HeadPrediction {
  labels: Mark[];
  spans: BioLabel[];
  deletes: boolean[];
  cases: [number, number, number][];
  caseThresholds: CaseThresholds;
}

// Rust format_head.rs::project: spread token decisions over the renderer's words.
export function project(document: Document, tokens: readonly HeadToken[], decisions: readonly Decision[]): HeadPrediction {
  if (tokens.length !== decisions.length) throw new Error("Invalid format head output");
  const result: HeadPrediction = { labels: [], spans: [], deletes: [], cases: [], caseThresholds: CASE_THRESHOLDS };
  let t = 0;
  document.words.forEach((word, index) => {
    while (t < tokens.length && tokens[t]!.end <= word.start) t += 1;
    const owner = tokens[t];
    if (!owner || owner.start > word.start || word.end > owner.end) throw new Error("Invalid format head alignment");
    const d = decisions[t]!;
    const first = index === 0 || document.words[index - 1]!.start < owner.start;
    const next = document.words[index + 1];
    const last = !next || next.start >= owner.end;
    result.labels.push(last ? d.mark : "");
    const cls = classOf(d.span);
    result.spans.push(first ? d.span : cls === undefined ? "O" : (`I-${cls}` as BioLabel));
    result.deletes.push(d.delete);
    result.cases.push(first && d.case !== undefined ? oneHot(d.case) : oneHot(surfaceClass(word.text)));
  });
  return result;
}

// Rust format_head/core.rs::finish_with_boundaries.
export function finishHead(
  document: Document,
  tokens: readonly HeadToken[],
  out: FormatHeadOutput,
  profile: Profile,
  surface: boolean,
  pieceStarts: readonly boolean[] = [],
): HeadPrediction {
  const decisions = decide(tokens, out, surface ? profile.surface : profile.full, surface, pieceStarts);
  guard(tokens, decisions);
  repairSpans(tokens, decisions);
  return project(document, tokens, decisions);
}

async function runAllHead(tokens: readonly HeadToken[], pkg: FormatHeadPackage, signal?: AbortSignal): Promise<FormatHeadOutput> {
  const pieces = tokens.length > MAX_WINDOW ? Array.from({ length: Math.ceil(tokens.length / WINDOW) }, (_, k) => tokens.slice(k * WINDOW, (k + 1) * WINDOW)) : [tokens];
  const parts: FormatHeadOutput[] = [];
  for (const piece of pieces) {
    check(signal);
    const hints = new Float32Array(piece.length * HINT_DIM);
    piece.forEach((token, i) => hints.set(token.hint, i * HINT_DIM));
    parts.push(await pkg.runner.run({ wordIds: piece.map((token) => pkg.vocab.encode(token.word)), hints, audioDim: AUDIO_DIM[pkg.tier] }));
  }
  check(signal);
  const join = (key: keyof FormatHeadOutput) => {
    const total = parts.reduce((n, p) => n + p[key].length, 0);
    const all = new Float32Array(total);
    let offset = 0;
    for (const p of parts) {
      all.set(p[key], offset);
      offset += p[key].length;
    }
    return all;
  };
  return { punct: join("punct"), span: join("span"), delete: join("delete"), case: join("case") };
}

// Rust format_head.rs::HeadEngine::predict.
export async function predictHead(
  document: Document,
  pkg: FormatHeadPackage,
  signal?: AbortSignal,
  bounds: readonly boolean[] = [],
): Promise<HeadPrediction> {
  const tokens = headTokens(document.text);
  if (!tokens.length) throw new Error("No words for the format head");
  if (!englishEnough(tokens, pkg.vocab)) throw new Error("Not English: rules only");
  const pieceStarts = tokenPieceStarts(document, tokens, bounds);
  const out = await runAllHead(tokens, pkg, signal);
  const surface = pkg.mode === "surface" || hasSurface(document.text);
  if (surface && pieceStarts.some(Boolean)) {
    const neutral = await runAllHead(neutralTokens(tokens), pkg, signal);
    mergePieceBoundaryLogits(tokens, pieceStarts, out, neutral);
  }
  return finishHead(document, tokens, out, pkg.profile, surface, pieceStarts);
}

export function loadFormatHeadPackage(
  vocabJson: unknown,
  profilesJson: unknown,
  runner: FormatHeadRunner,
  options: { tier?: HeadTier; mode?: HeadMode } = {},
): FormatHeadPackage {
  const parse = (v: unknown) => (typeof v === "string" ? JSON.parse(v) : v);
  const tier = options.tier ?? "desktop";
  return { kind: "format-head", vocab: new Vocab(parse(vocabJson)), profile: parseProfiles(parse(profilesJson), tier), tier, mode: options.mode ?? "auto", runner };
}

export const isFormatHead = (pkg: unknown): pkg is FormatHeadPackage => (pkg as FormatHeadPackage | undefined)?.kind === "format-head";

// ---------------------------------------------------------------------- FHv2

const UTF8 = new TextEncoder();

export function parseFhv2Recipe(json: unknown): Fhv2Thresholds {
  const file = json as {
    format_head_runtime?: {
      onnx_file?: string;
      dev_calibrated_mode_c_profile?: Partial<Fhv2Thresholds>;
    };
  };
  const rt = file?.format_head_runtime;
  const p = rt?.dev_calibrated_mode_c_profile;
  if (!rt || rt.onnx_file !== "fhv2_text_dyn_int8.onnx" || !p) throw new Error("Invalid FHv2 inference recipe");
  const thresholds: Fhv2Thresholds = {
    style_id: Number(p.style_id),
    p_punct_add: Number(p.p_punct_add),
    p_punct_override: Number(p.p_punct_override),
    p_itn: Number(p.p_itn),
    p_case_override: Number(p.p_case_override),
    case_cap_bias: Number(p.case_cap_bias ?? 0),
    case_upper_bias: Number(p.case_upper_bias ?? 0),
  };
  const ok =
    (thresholds.style_id === FHV2_STYLE_READ || thresholds.style_id === FHV2_STYLE_PARL) &&
    Number.isFinite(thresholds.p_punct_add) &&
    thresholds.p_punct_add >= 0 &&
    thresholds.p_punct_add <= 1.01 &&
    Number.isFinite(thresholds.p_punct_override) &&
    thresholds.p_punct_override >= 0 &&
    thresholds.p_punct_override <= 1.01 &&
    Number.isFinite(thresholds.p_itn) &&
    thresholds.p_itn >= 0 &&
    thresholds.p_itn <= 1.0 &&
    Number.isFinite(thresholds.p_case_override) &&
    thresholds.p_case_override >= 0 &&
    thresholds.p_case_override <= 1.01 &&
    Number.isFinite(thresholds.case_cap_bias) &&
    Math.abs(thresholds.case_cap_bias) <= 5 &&
    Number.isFinite(thresholds.case_upper_bias) &&
    Math.abs(thresholds.case_upper_bias) <= 5;
  if (!ok) throw new Error("Invalid FHv2 Mode C thresholds");
  return thresholds;
}

/** Rust format_head/core.rs::encode_fhv2_bytes: UTF-8 bytes of lowercased core + 1, 0-padded to 20. */
export function encodeFhv2Bytes(tokens: readonly HeadToken[]): BigInt64Array {
  const out = new BigInt64Array(tokens.length * FHV2_BYTE_WIDTH);
  for (let i = 0; i < tokens.length; i++) {
    const bytes = UTF8.encode(tokens[i]!.core.toLowerCase());
    const limit = Math.min(FHV2_BYTE_WIDTH, bytes.length);
    const base = i * FHV2_BYTE_WIDTH;
    for (let j = 0; j < limit; j++) out[base + j] = BigInt(bytes[j]! + 1);
  }
  return out;
}

// Rust format_head/core.rs::decide_fhv2_with_boundaries.
export function decideFhv2(
  tokens: readonly HeadToken[],
  out: FormatHeadOutput,
  t: Fhv2Thresholds,
  pieceStarts: readonly boolean[] = [],
): Decision[] {
  if (t.style_id !== FHV2_STYLE_READ && t.style_id !== FHV2_STYLE_PARL) throw new Error("Forbidden FHv2 style_id");
  const rows = tokens.length;
  if (out.punct.length !== rows * PUNCT || out.span.length !== rows * SPAN || out.delete.length !== rows * 2 || out.case.length !== rows * CASE)
    throw new Error("Invalid FHv2 output");
  for (const head of [out.punct, out.span, out.delete, out.case]) if (head.some((v) => !Number.isFinite(v))) throw new Error("Invalid FHv2 output");
  const hasBounds = pieceStarts.length === rows;
  const decisions: Decision[] = [];
  tokens.forEach((token, i) => {
    const isPieceEnd = hasBounds && Boolean(pieceStarts[i + 1]);
    const isPieceStart = hasBounds && i > 0 && Boolean(pieceStarts[i]);
    const punct = out.punct.subarray(i * PUNCT, (i + 1) * PUNCT);
    const probabilities = softmax(punct);
    const best = argmax(punct);
    const suspectJoinPeriod =
      isPieceEnd &&
      token.mark === "." &&
      !writtenFormToken(token.core) &&
      MARKS[best] !== "." &&
      probabilities[best]! >= JOIN_PERIOD_MIN_ALT_P &&
      probabilities[1]! < JOIN_PERIOD_MAX_KEEP_P;
    const splicedCommaPeriod = token.mark === "." && (token.hint[1] ?? 0) > 0.5 && !writtenFormToken(token.core);
    const impossibleMidPeriod =
      !isPieceEnd &&
      token.mark === "." &&
      i + 1 < rows &&
      !writtenFormToken(token.core) &&
      MARKS[best] === "" &&
      probabilities[0]! >= FALSE_PERIOD_MIN_NONE_P &&
      probabilities[1]! <= FALSE_PERIOD_MAX_PERIOD_P;
    const punctGate = token.mark === "" ? MARKS[best] !== "" && probabilities[best]! >= t.p_punct_add : probabilities[best]! >= t.p_punct_override;
    const mark = suspectJoinPeriod || splicedCommaPeriod || impossibleMidPeriod || punctGate ? MARKS[best]! : token.mark;

    const spanRow = out.span.subarray(i * SPAN, (i + 1) * SPAN);
    const spanBest = argmax(spanRow);
    let span: BioLabel = spanBest !== 0 && softmax(spanRow)[spanBest]! >= t.p_itn ? bio(spanBest) : "O";
    if (span.startsWith("I-")) {
      const prev = decisions.length > 0 ? decisions[decisions.length - 1]!.span : undefined;
      if (!prev || classOf(prev) !== classOf(span)) span = "O";
    }

    const removedPeriodBefore = i > 0 && tokens[i - 1]!.mark === "." && decisions[i - 1]!.mark !== ".";
    const positionalCapital =
      (isPieceStart || removedPeriodBefore) && !writtenFormToken(token.core) && !I_FORMS.has(token.word) && surfaceClass(token.core) === 1 && commonLowercase(token.word);
    const caseRow = Array.from(out.case.subarray(i * CASE, (i + 1) * CASE));
    caseRow[1]! += t.case_cap_bias;
    caseRow[2]! += t.case_upper_bias;
    const caseBest = argmax(caseRow);
    const caseClass = positionalCapital || softmax(caseRow)[caseBest]! >= t.p_case_override ? caseBest : undefined;

    decisions.push({ mark, span, delete: false, ...(caseClass === undefined ? {} : { case: caseClass }) });
  });
  return decisions;
}

export function finishFhv2(
  document: Document,
  tokens: readonly HeadToken[],
  out: FormatHeadOutput,
  thresholds: Fhv2Thresholds,
  pieceStarts: readonly boolean[] = [],
): HeadPrediction {
  const decisions = decideFhv2(tokens, out, thresholds, pieceStarts);
  guard(tokens, decisions);
  repairSpans(tokens, decisions);
  return project(document, tokens, decisions);
}

async function runAllFhv2(tokens: readonly HeadToken[], pkg: Fhv2Package, signal?: AbortSignal): Promise<FormatHeadOutput> {
  const pieces = tokens.length > MAX_WINDOW ? Array.from({ length: Math.ceil(tokens.length / WINDOW) }, (_, k) => tokens.slice(k * WINDOW, (k + 1) * WINDOW)) : [tokens];
  const parts: FormatHeadOutput[] = [];
  for (const piece of pieces) {
    check(signal);
    const hints = new Float32Array(piece.length * HINT_DIM);
    piece.forEach((token, i) => hints.set(token.hint, i * HINT_DIM));
    parts.push(await pkg.runner.run({ byteIds: encodeFhv2Bytes(piece), hints, styleId: pkg.thresholds.style_id }));
  }
  check(signal);
  const join = (key: keyof FormatHeadOutput) => {
    const total = parts.reduce((n, p) => n + p[key].length, 0);
    const all = new Float32Array(total);
    let offset = 0;
    for (const p of parts) {
      all.set(p[key], offset);
      offset += p[key].length;
    }
    return all;
  };
  return { punct: join("punct"), span: join("span"), delete: join("delete"), case: join("case") };
}

export async function predictFhv2(
  document: Document,
  pkg: Fhv2Package,
  signal?: AbortSignal,
  bounds: readonly boolean[] = [],
): Promise<HeadPrediction> {
  const tokens = headTokens(document.text);
  if (!tokens.length) throw new Error("No words for FHv2");
  const pieceStarts = tokenPieceStarts(document, tokens, bounds);
  const out = await runAllFhv2(tokens, pkg, signal);
  if (pieceStarts.some(Boolean)) {
    const neutral = await runAllFhv2(neutralTokens(tokens), pkg, signal);
    mergePieceBoundaryLogits(tokens, pieceStarts, out, neutral);
  }
  return finishFhv2(document, tokens, out, pkg.thresholds, pieceStarts);
}

export function loadFhv2Package(recipeJson: unknown, runner: Fhv2Runner): Fhv2Package {
  const parsed = typeof recipeJson === "string" ? JSON.parse(recipeJson) : recipeJson;
  return { kind: "fhv2", thresholds: parseFhv2Recipe(parsed), runner };
}

export const isFhv2 = (pkg: unknown): pkg is Fhv2Package => (pkg as Fhv2Package | undefined)?.kind === "fhv2";
