// Contract between the text pipeline (punctuation and cleanup) and the runtime
// that hosts it. The text code never imports an inference engine: the browser
// worker passes an onnxruntime-web session and the Node parity tests pass an
// onnxruntime-node session, both wrapped in `PunctuationRunner` (or
// `FormatHeadRunner` for SonoJot Formatting, the format head).
import type { Fhv2Package, FormatHeadPackage } from "./format-head.ts";

/** Mirrors the desktop's cleanup modes (`cleanup::Mode`). */
export type CleanupMode = "clean" | "format" | "original";

/** One window of token ids for the punctuation model; batch size is always 1. */
export interface PunctuationInput {
  /** Token ids, CLS first and SEP last, as the desktop encodes them. */
  inputIds: number[];
  /** Per-token casing hint ids, present when the package has a casing label (punct-v4). */
  caseHints?: number[];
}

/** Raw head outputs for one window, row-major [tokens x classes]. */
export interface PunctuationOutput {
  logits: Float32Array;
  /** Present when the package has a written-form span head (v2 and later). */
  spanLogits?: Float32Array;
  /** Present when the package has a casing label: [tokens x 3] lower, Capitalised, UPPER. */
  caseLogits?: Float32Array;
  /** Present when the package has a delete head (punct-v4): [tokens x 2] KEEP, DELETE. */
  deleteLogits?: Float32Array;
}

/**
 * The release values the desktop installer writes into a package's manifest.json
 * (punctuation_model.rs `release_thresholds`). The browser does not download the
 * manifest; `src/models.ts` pins these next to the model files.
 */
export interface PackageManifest {
  /** Clean mode deletes a word when P(DELETE) reaches this (punct-v4). */
  delete_threshold?: number;
  /** Casing thresholds; they take precedence over punct-config.json's copy, as on the desktop. */
  case_thresholds?: { raise: number; upper: number; lower_positional: number; lower: number };
}

/** Runs the ONNX graph. Implementations feed `input_ids` and `attention_mask` (int64). */
export interface PunctuationRunner {
  run(input: PunctuationInput): Promise<PunctuationOutput>;
}

/** A loaded punctuation package (for example sonojot-punct-v3). */
export interface PunctuationPackage {
  /** Parsed punct-config.json. */
  config: unknown;
  /** Parsed tokenizer.json. */
  tokenizer: unknown;
  runner: PunctuationRunner;
  /** Installer manifest values; required for a package with a delete head. */
  manifest?: PackageManifest;
}

export interface PostprocessOptions {
  mode: CleanupMode;
  /**
   * The formatting model: SonoJot Formatting (the format head) or an older
   * punctuation package. Absent: rules only, as the desktop does when none is installed.
   */
  punctuation?: PunctuationPackage | FormatHeadPackage | Fhv2Package;
  /** Written numbers, money and dates in Clean mode. Default true, like the desktop. */
  writtenForm?: boolean;
  /** Separately decoded recognizer pieces of `raw`, in order; a casing package reads their starts. */
  pieces?: readonly string[];
  signal?: AbortSignal;
}

export interface PostprocessResult {
  text: string;
  /** Which stages ran, for diagnostics: e.g. ["rules", "punctuation", "written-form"]. */
  stages: string[];
}
