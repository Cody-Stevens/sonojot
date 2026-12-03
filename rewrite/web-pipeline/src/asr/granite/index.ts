// SonoJot's Granite CTC speech models (SonoJot Desktop Live and SonoJot Mobile)
// in ONNX Runtime: soft-knee speech sweetener DSP, log-mel + deltas frontend,
// 4-bit GPTQ Granite encoder, and beam-16 CTC prefix search with KenLM ARPA.
// Direct port of rewrite/src-tauri/src/granite_ctc.rs.
import type { Ort, Session } from "../../ort.ts";
import { throwIfAborted } from "../parakeet.ts";
import { decodeBeam, greedyDecode, sparseFromLogits, type BeamOptions, type GraniteTokens } from "./beam.ts";
import { applySweetener, GRANITE_SAMPLE_RATE, GraniteFrontend, readNpyF32, type SweetenerConfig } from "./frontend.ts";
import { GraniteLm } from "./lm.ts";

export const MAX_GRANITE_SECTION_SAMPLES = 60 * GRANITE_SAMPLE_RATE;

interface ConfigJson {
  onnx_model: string;
  kenlm_model: string;
  vocab_size: number;
  blank_id: number;
  frontend: { sample_rate_hz: number; feature_dim: number; soft_knee_dsp: boolean };
}

interface RecipeJson {
  runtime: { engine: string };
  dsp_frontend: {
    enabled: boolean;
    spec: { name: string; stages: Array<Record<string, unknown>> };
  };
  ctc_beam_decoder: {
    method: string;
    beam_width: number;
    lm_file: string;
    lm_order: number;
    alpha: number;
    beta: number;
    blank_prior_beta?: number;
    blank_skip_prob: number;
    top_k_per_frame: number;
    blank_bias?: number;
  };
}

interface MetaJson {
  sampling_rate: number;
  num_mel_bins: number;
  n_fft: number;
  win_length: number;
  hop_length: number;
  delta_win_length: number;
  logmel_floor_db: number;
  frame_stacking: number;
  blank_id: number;
  special_ids: number[];
  vocab_size: number;
  id_to_token: string[];
}

export interface GraniteAssets {
  configBytes: Uint8Array;
  recipeBytes: Uint8Array;
  frontendMetaBytes: Uint8Array;
  windowPaddedBytes: Uint8Array;
  melFbBytes: Uint8Array;
  lmGzipBytes: Uint8Array;
}

function parseSweetener(dsp: RecipeJson["dsp_frontend"]): SweetenerConfig | undefined {
  if (!dsp.enabled) return undefined;
  if (dsp.spec.name !== "soft_knee_speech_sweetener_v1" || dsp.spec.stages.length !== 5) {
    throw new Error("Unsupported Granite DSP recipe.");
  }
  const stage = (op: string) => {
    const found = dsp.spec.stages.find((s) => s.op === op);
    if (!found) throw new Error(`Missing Granite DSP stage ${op}.`);
    return found;
  };
  const num = (map: Record<string, unknown>, key: string) => {
    const v = map[key];
    if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`Invalid Granite DSP parameter ${key}.`);
    return v;
  };
  const highpass = stage("butterworth_highpass");
  const gated = stage("speech_gated_rms");
  const agc = stage("agc");
  const comp = stage("soft_knee_compressor");
  const lim = stage("c1_tanh_soft_limiter");
  const kernel = Array.isArray(comp.envelope_smooth_kernel) ? comp.envelope_smooth_kernel : [];
  if (
    num(highpass, "order") !== 2 ||
    num(highpass, "cutoff_hz") !== 80 ||
    num(gated, "frame_ms") !== 20 ||
    num(gated, "active_top_fraction") !== 0.6 ||
    num(comp, "envelope_hop_ms") !== 10 ||
    kernel.length !== 3 ||
    kernel[0] !== 0.25 ||
    kernel[1] !== 0.5 ||
    kernel[2] !== 0.25
  ) {
    throw new Error("Granite DSP recipe differs from soft_knee_speech_sweetener_v1.");
  }
  return {
    targetDbfs: num(agc, "target_dbfs"),
    maxGainDb: num(agc, "max_gain_db"),
    thresholdDbfs: num(comp, "threshold_dbfs"),
    ratio: num(comp, "ratio"),
    kneeDb: num(comp, "knee_db"),
    limiterKnee: num(lim, "knee"),
    limiterCeiling: num(lim, "ceiling"),
  };
}

export class GraniteCtc {
  readonly #ort: Ort;
  readonly #session: Session;
  readonly #frontend: GraniteFrontend;
  readonly #sweetener: SweetenerConfig | undefined;
  readonly #tokens: GraniteTokens;
  readonly #lm: GraniteLm;
  readonly #options: BeamOptions;
  readonly #topK: number;

  private constructor(
    ort: Ort,
    session: Session,
    frontend: GraniteFrontend,
    sweetener: SweetenerConfig | undefined,
    tokens: GraniteTokens,
    lm: GraniteLm,
    options: BeamOptions,
    topK: number,
  ) {
    this.#ort = ort;
    this.#session = session;
    this.#frontend = frontend;
    this.#sweetener = sweetener;
    this.#tokens = tokens;
    this.#lm = lm;
    this.#options = options;
    this.#topK = topK;
  }

  static async create(ort: Ort, session: Session, assets: GraniteAssets): Promise<GraniteCtc> {
    const decodeText = new TextDecoder("utf-8", { fatal: true });
    const config = JSON.parse(decodeText.decode(assets.configBytes)) as ConfigJson;
    const recipe = JSON.parse(decodeText.decode(assets.recipeBytes)) as RecipeJson;
    const meta = JSON.parse(decodeText.decode(assets.frontendMetaBytes)) as MetaJson;
    const dec = recipe.ctc_beam_decoder;
    if (
      recipe.runtime.engine !== "onnxruntime" ||
      dec.method !== "ctc_prefix_beam_search_kenlm" ||
      dec.lm_file !== config.kenlm_model ||
      (dec.blank_bias ?? 0) !== 0 ||
      (dec.blank_prior_beta ?? 0) !== 0 ||
      dec.beam_width < 1 ||
      dec.beam_width > 64 ||
      dec.top_k_per_frame < 1 ||
      dec.top_k_per_frame > 64 ||
      !(dec.blank_skip_prob >= 0.5 && dec.blank_skip_prob < 1.0)
    ) {
      throw new Error("Invalid Granite decoder recipe.");
    }
    const stacked = 2 * meta.num_mel_bins * meta.frame_stacking;
    if (
      meta.sampling_rate !== GRANITE_SAMPLE_RATE ||
      config.frontend.sample_rate_hz !== GRANITE_SAMPLE_RATE ||
      meta.delta_win_length !== 3 ||
      meta.win_length > meta.n_fft ||
      config.frontend.feature_dim !== stacked ||
      config.frontend.soft_knee_dsp !== recipe.dsp_frontend.enabled ||
      meta.vocab_size !== config.vocab_size ||
      meta.id_to_token.length !== meta.vocab_size ||
      meta.blank_id !== config.blank_id ||
      meta.blank_id >= meta.vocab_size
    ) {
      throw new Error("Invalid Granite frontend metadata.");
    }
    const win = readNpyF32(assets.windowPaddedBytes);
    const fb = readNpyF32(assets.melFbBytes);
    if (win.shape.length !== 1 || win.shape[0] !== meta.n_fft) throw new Error("Invalid Granite window_padded.npy.");
    if (fb.shape.length !== 2 || fb.shape[0] !== meta.n_fft / 2 + 1 || fb.shape[1] !== meta.num_mel_bins) {
      throw new Error("Invalid Granite mel_fb.npy.");
    }
    const frontend = new GraniteFrontend(
      meta.n_fft,
      meta.hop_length,
      meta.num_mel_bins,
      meta.logmel_floor_db,
      meta.frame_stacking,
      win.values,
      fb.values,
    );
    const special = new Array<boolean>(meta.vocab_size).fill(false);
    for (const id of meta.special_ids) {
      if (id < 0 || id >= meta.vocab_size) throw new Error("Invalid Granite special token id.");
      special[id] = true;
    }
    const lm = await GraniteLm.fromGzip(assets.lmGzipBytes);
    if (lm.order !== dec.lm_order) throw new Error("Granite language model order mismatch.");
    return new GraniteCtc(
      ort,
      session,
      frontend,
      parseSweetener(recipe.dsp_frontend),
      { pieces: meta.id_to_token, special, blank: meta.blank_id },
      lm,
      {
        beamWidth: dec.beam_width,
        alpha: dec.alpha,
        beta: dec.beta,
        blankSkipProb: dec.blank_skip_prob,
        symbolBonus: true,
      },
      dec.top_k_per_frame,
    );
  }

  /** Transcribe one stretch of 16 kHz mono audio (splits >60 s sections like Rust granite_ctc). */
  async transcribe(samples: Float32Array, signal?: AbortSignal): Promise<string> {
    if (samples.length === 0) return "";
    const count = Math.max(1, Math.ceil(samples.length / MAX_GRANITE_SECTION_SAMPLES));
    const size = Math.max(1, Math.ceil(samples.length / count));
    const pieces: string[] = [];
    for (let offset = 0; offset < samples.length; offset += size) {
      throwIfAborted(signal);
      const slice = samples.subarray(offset, Math.min(offset + size, samples.length));
      const text = await this.#transcribeSection(slice, signal);
      if (text) pieces.push(text);
    }
    return pieces.join(" ");
  }

  async #transcribeSection(samples: Float32Array, signal?: AbortSignal): Promise<string> {
    const audio = this.#sweetener ? applySweetener(samples, this.#sweetener) : samples;
    const features = this.#frontend.features(audio);
    const expected = Math.floor(features.frames / 4);
    if (expected === 0) return "";
    throwIfAborted(signal);
    const { Tensor } = this.#ort;
    const inputFeatures = new Tensor("float32", features.data, [1, features.frames, features.width]);
    const attentionMask = new Tensor("int64", new BigInt64Array(features.frames).fill(1n), [1, features.frames]);
    const outputs = await this.#session.run({ input_features: inputFeatures, attention_mask: attentionMask });
    const logitsTensor = outputs.logits;
    if (!logitsTensor) throw new Error("Granite ONNX output missing logits.");
    const dims = logitsTensor.dims;
    const vocab = this.#tokens.pieces.length;
    if (dims.length !== 3 || dims[0] !== 1 || dims[2] !== vocab || (dims[1] ?? 0) < 0) {
      logitsTensor.dispose();
      throw new Error(`Unexpected Granite logits shape: ${dims.join("x")}`);
    }
    const raw = await logitsTensor.getData();
    logitsTensor.dispose();
    if (!(raw instanceof Float32Array)) throw new Error("Granite logits are not float32.");
    const frames = Math.min(expected, dims[1]!);
    const sparse = sparseFromLogits(raw, frames, vocab, this.#topK, this.#tokens.blank);
    return decodeBeam(sparse, this.#tokens, this.#lm, this.#options, signal);
  }

  /** Fast greedy CTC draft (no LM beam search), exposed for tests. */
  greedyFromLogits(logits: Float32Array, frames: number): string {
    return greedyDecode(this.#tokens, logits, frames);
  }
}

export { applySweetener, GraniteFrontend, readNpyF32, reflect, DEFAULT_SWEETENER } from "./frontend.ts";
export { GraniteLm } from "./lm.ts";
export { decodeBeam, greedyDecode, lmWords, sparseFromLogits } from "./beam.ts";
