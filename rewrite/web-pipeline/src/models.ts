// Pinned model files. Every download is checked against these sizes and
// SHA-256 values before it is cached or loaded, whatever host serves it.

export interface ModelFile {
  /** Model folder on the host, e.g. "sonojot-format-head-en-v1". */
  model: string;
  /** File name inside that folder. */
  name: string;
  bytes: number;
  sha256: string;
}

/**
 * SonoJot Parakeet v1 (CC BY 4.0): SonoJot's fine-tune of NVIDIA Parakeet TDT
 * 0.6B v2, the English model SonoJot ships on the desktop and phone. Browser
 * build: encoder weights in 4-bit MatMulNBits (block 64) so one file runs on
 * WebGPU and WASM; see rewrite/evaluation/web-pipeline-2026-11/REPORT.md for how
 * it was made and measured. On Hugging Face the files are in the `web/`
 * folder of `repo` at `revision`.
 */
export const PARAKEET = {
  id: "sonojot-parakeet-v1-web-q4",
  repo: "SonoJot/sonojot-parakeet-v1",
  /** Hugging Face commit that added the browser files. */
  revision: "d4702f0ad09acfbfd6517a37df98906c91423fec",
  path: "web",
  /** Longest audio piece the trimmed positional table supports (2,500 frames of 80 ms). */
  maxSeconds: 195,
  files: {
    preprocessor: {
      model: "sonojot-parakeet-v1-web-q4",
      name: "nemo128.onnx",
      bytes: 138_824,
      sha256: "5b4a84c52eeaa615dc46d781cc7e4598f9b432184831d57493c48adcd01371a9",
    },
    encoder: {
      model: "sonojot-parakeet-v1-web-q4",
      name: "encoder-model.q4.onnx",
      bytes: 366_128_171,
      sha256: "3a256d2bf773a22576000f70e8d7dd56018c708b361b27a59554a5f54bf76b53",
    },
    decoder: {
      model: "sonojot-parakeet-v1-web-q4",
      name: "decoder_joint-model.int8.onnx",
      bytes: 8_998_286,
      sha256: "21af23d179374499aff5b63a98ecab548f738c258fc55402cd8067f14e96dbdd",
    },
    vocab: {
      model: "sonojot-parakeet-v1-web-q4",
      name: "vocab.txt",
      bytes: 9_384,
      sha256: "ec182b70dd42113aff6c5372c75cac58c952443eb22322f57bbd7f53977d497d",
    },
  },
} as const satisfies { id: string; repo: string; revision: string; path: string; maxSeconds: number; files: Record<string, ModelFile> };

/**
 * SonoJot Formatting (Apache-2.0): the 6.25 MB Phase 10 format head, the same
 * package the desktop installs for speech models without their own (see
 * FORMAT_HEAD_PINS in rewrite/src-tauri/src/punctuation_model.rs). Punctuation,
 * casing, written forms and filler removal in one pass, run text-only. It needs
 * no tokenizer: an 8,192-word table maps words to ids.
 */
export const PUNCTUATION = {
  id: "sonojot-format-head-en-v1",
  repo: "SonoJot/sonojot-format-head-en-v1",
  /** Hugging Face commit the files come from. */
  revision: "4e6ca11b2dc4944241f92b4944a14feffefa8ae6",
  files: {
    model: {
      model: "sonojot-format-head-en-v1",
      name: "format_head_desktop_int8.onnx",
      bytes: 6_251_134,
      sha256: "0d217b3098d2cafeff4e0584df9c0c8c51f79ad41600348fce4ffffab58340ad",
    },
    vocab: {
      model: "sonojot-format-head-en-v1",
      name: "format_head_vocab.json",
      bytes: 167_527,
      sha256: "d627c4d2bad59ef55c86852a81fe09b7f443584ce0c009036462b0c34c748b86",
    },
    profiles: {
      model: "sonojot-format-head-en-v1",
      name: "format_head_inference_profiles.json",
      bytes: 5_040,
      sha256: "a8c380b3635d21527bbc24f08ef73ebb38806da6cfe88163c3518dd88affa832",
    },
  },
  /** The desktop graph and thresholds, run as the desktop runs it for a third-party speech model. */
  tier: "desktop",
} as const satisfies {
  id: string;
  repo: string;
  revision: string;
  files: Record<string, ModelFile>;
  tier: "desktop" | "mobile" | "micro";
};

/**
 * SonoJot Micro EN v1 (CC BY 4.0 weights, Apache-2.0 formatting head): a
 * FastConformer TDT fine-tune of nvidia/parakeet-tdt_ctc-110m, in the
 * sherpa-onnx layout (separate prediction network and joiner). The browser
 * uses the same 4-bit block-128 encoder as the desktop (`b128_pe1250`, up to
 * 100 s per piece): on 11 public clips it matched the desktop's words on 214 of
 * 215, where the block-64 file differed on 5. Micro brings its own formatting
 * head (`format_head/`), so it needs no separate formatting download: about
 * 75 MB in all, against 381 MB for SonoJot Parakeet.
 * Sizes from the Hub, hashes from the repository's SHA256SUMS at `revision`.
 */
/**
 * SonoJot Desktop Live EN v1 (Apache-2.0 base / CC-BY-4.0 & CC0 fine-tuning & KenLM):
 * 16-layer Granite TurboCTC 470M in 4-bit Gram-GPTQ (`MatMulNBits`) plus 4-gram
 * KenLM ARPA and its own desktop-tier Phase 10 format head (`format_head/`).
 * About 270 MB in all, matching SonoJot's desktop default.
 */
export const DESKTOP = {
  id: "sonojot-desktop-en-v1",
  repo: "SonoJot/sonojot-desktop-en-v1",
  revision: "95ea4079b1c3344809ca1bcb68eaff66def52185",
  maxSeconds: 60,
  files: {
    encoder: { model: "sonojot-desktop-en-v1", name: "G470-P9-en-gptq-all160.onnx", bytes: 259_396_913, sha256: "2b21607ba19edae932a8fdc09a6ae499483adc13d307ccb808c69b542faede2a" },
    lm: { model: "sonojot-desktop-en-v1", name: "permissive_4gram_mkn.arpa.gz", bytes: 4_055_992, sha256: "d637ef523bfa7567144b50b135f1a32432ebd2d21911998bc830f33b570dcc3f" },
    config: { model: "sonojot-desktop-en-v1", name: "config.json", bytes: 2_173, sha256: "4c1c0f33b3f1be473c10ff9bb5a185da990faff968decde84c556a5f77c0633b" },
    recipe: { model: "sonojot-desktop-en-v1", name: "inference_recipe.json", bytes: 3_143, sha256: "e554d5b07d1ac526fca6b9b0c984a7c3f5184ddb2ce9f9edebd8e6be20edfce3" },
    frontendMeta: { model: "sonojot-desktop-en-v1", name: "frontend_assets/frontend_meta.json", bytes: 138_364, sha256: "6fc377543e739071f60df928473259bbf3cdb5183ef0cf0ff8484963e4f4043b" },
    windowPadded: { model: "sonojot-desktop-en-v1", name: "frontend_assets/window_padded.npy", bytes: 2_176, sha256: "298c9c30721400787f73707798f50648375172036bed724e306e2337c5160665" },
    melFb: { model: "sonojot-desktop-en-v1", name: "frontend_assets/mel_fb.npy", bytes: 82_368, sha256: "26a85961bd2ba16affb964d7582f9e8912c03708643555e1fba59d2dadeeeead" },
  },
  formatting: {
    model: { model: "sonojot-desktop-en-v1", name: "format_head/format_head_desktop_int8.onnx", bytes: 6_251_134, sha256: "0d217b3098d2cafeff4e0584df9c0c8c51f79ad41600348fce4ffffab58340ad" },
    vocab: { model: "sonojot-desktop-en-v1", name: "format_head/format_head_vocab.json", bytes: 167_527, sha256: "d627c4d2bad59ef55c86852a81fe09b7f443584ce0c009036462b0c34c748b86" },
    profiles: { model: "sonojot-desktop-en-v1", name: "format_head/format_head_inference_profiles.json", bytes: 5_040, sha256: "a8c380b3635d21527bbc24f08ef73ebb38806da6cfe88163c3518dd88affa832" },
  },
} as const satisfies {
  id: string;
  repo: string;
  revision: string;
  maxSeconds: number;
  files: Record<"encoder" | "lm" | "config" | "recipe" | "frontendMeta" | "windowPadded" | "melFb", ModelFile>;
  formatting: Record<"model" | "vocab" | "profiles", ModelFile>;
};

/**
 * SonoJot Mobile EN v1 (Apache-2.0 base / CC-BY-4.0, CC0 & Public Domain fine-tuning & KenLM):
 * 8-layer Granite CTC in 4-bit Gram-GPTQ (`MatMulNBits`) plus 5-gram KenLM ARPA
 * and its own mobile-tier Phase 10 format head (`format_head/`).
 * About 143 MB in all, matching SonoJot's mobile default.
 */
export const MOBILE = {
  id: "sonojot-mobile-en-v1",
  repo: "SonoJot/sonojot-mobile-en-v1",
  revision: "4b7539e046d8aeacc34929b8bbf640ca232ab069",
  maxSeconds: 60,
  files: {
    encoder: { model: "sonojot-mobile-en-v1", name: "Granite-8L-Nano-P9-en-gptq-all80.onnx", bytes: 131_030_296, sha256: "1b4461d17a7a26fa3fd4d06fe98aa409d8058342272050ac8ada882e986bb4bb" },
    lm: { model: "sonojot-mobile-en-v1", name: "permissive_v2_5gram_kn.arpa.gz", bytes: 5_241_268, sha256: "d0f4620bb00217c08526b1b27c0b4e08de26b0e3c1069fb646edca177ab5c6ad" },
    config: { model: "sonojot-mobile-en-v1", name: "config.json", bytes: 1_902, sha256: "36fbfef146f369f9e62da14bc4d00646244a1f81d9ff2cb1add4966e50ae6467" },
    recipe: { model: "sonojot-mobile-en-v1", name: "inference_recipe.json", bytes: 2_072, sha256: "17218faef4a068125fa99d7874992688334399c9f41776964d73c6cfbd3730f6" },
    frontendMeta: { model: "sonojot-mobile-en-v1", name: "frontend_assets/frontend_meta.json", bytes: 138_364, sha256: "6fc377543e739071f60df928473259bbf3cdb5183ef0cf0ff8484963e4f4043b" },
    windowPadded: { model: "sonojot-mobile-en-v1", name: "frontend_assets/window_padded.npy", bytes: 2_176, sha256: "298c9c30721400787f73707798f50648375172036bed724e306e2337c5160665" },
    melFb: { model: "sonojot-mobile-en-v1", name: "frontend_assets/mel_fb.npy", bytes: 82_368, sha256: "26a85961bd2ba16affb964d7582f9e8912c03708643555e1fba59d2dadeeeead" },
  },
  formatting: {
    model: { model: "sonojot-mobile-en-v1", name: "format_head/format_head_mobile_int8.onnx", bytes: 6_251_135, sha256: "6226a1c405edf2e88cee4f5d3842661bbbe44a2803aaa8fc4bad20c60a2a9ec8" },
    vocab: { model: "sonojot-mobile-en-v1", name: "format_head/format_head_vocab.json", bytes: 167_527, sha256: "d627c4d2bad59ef55c86852a81fe09b7f443584ce0c009036462b0c34c748b86" },
    profiles: { model: "sonojot-mobile-en-v1", name: "format_head/format_head_inference_profiles.json", bytes: 5_040, sha256: "a8c380b3635d21527bbc24f08ef73ebb38806da6cfe88163c3518dd88affa832" },
  },
} as const satisfies {
  id: string;
  repo: string;
  revision: string;
  maxSeconds: number;
  files: Record<"encoder" | "lm" | "config" | "recipe" | "frontendMeta" | "windowPadded" | "melFb", ModelFile>;
  formatting: Record<"model" | "vocab" | "profiles", ModelFile>;
};

/**
 * SonoJot Micro EN v2 (CC BY 4.0 weights, Apache-2.0 `FHv2-T` Byte-CNN formatter):
 * FastConformer TDT 110M fine-tune (`b128_pe1250`, up to 100 s per piece) paired
 * with the 2.90 MB open-vocabulary `FHv2-T` Mode C formatter. About 71.5 MB in all.
 */
export const MICRO = {
  id: "sonojot-micro-en-v2",
  repo: "SonoJot/sonojot-micro-en-v2",
  revision: "e24fca83b258b4f40453a97146786c7e1ce5113a",
  /** Longest audio piece the trimmed positional table supports (1,250 frames of 80 ms). */
  maxSeconds: 95,
  files: {
    encoder: { model: "sonojot-micro-en-v2", name: "encoder.b128_pe1250.int8.onnx", bytes: 63_060_112, sha256: "e007aa7a8dcafd403613a4074f2ebae1a70267230dbfbc75e0105b1446f0eb2a" },
    decoder: { model: "sonojot-micro-en-v2", name: "decoder.int8.onnx", bytes: 3_981_473, sha256: "eb82d6c2b4d603839f70397dab90ec38c5650ae6066d469975347461af4625b0" },
    joiner: { model: "sonojot-micro-en-v2", name: "joiner.int8.onnx", bytes: 1_424_659, sha256: "f5090c59026e24a8e5a9282c6be2f988d8192561c576cbbafc9ec54967bd1f9b" },
    vocab: { model: "sonojot-micro-en-v2", name: "tokens.txt", bytes: 9_953, sha256: "450e56bd2f036fe5b6aa821865838cc5aa9d8b0106134ce9a9ba0664abe6cd10" },
  },
  /** Micro v2's bundled open-vocabulary `FHv2-T` Byte-CNN formatter (Mode C). */
  formatting: {
    model: { model: "sonojot-micro-en-v2", name: "fhv2_text_dyn_int8.onnx", bytes: 2_895_599, sha256: "3bb62a2a17044854820fdc06d5029f9d0037d409d466ceb2e105d00a8c5c9025" },
    recipe: { model: "sonojot-micro-en-v2", name: "inference_recipe.json", bytes: 2_647, sha256: "4fd70dba8ebfee4e0e8277aed698cc219cb1fa9e16e6da02cf7393de3c064b81" },
  },
} as const satisfies {
  id: string;
  repo: string;
  revision: string;
  maxSeconds: number;
  files: Record<"encoder" | "decoder" | "joiner" | "vocab", ModelFile>;
  formatting: Record<"model" | "recipe", ModelFile>;
};

/**
 * Micro's 80-band log-mel preprocessor: `nemo80.onnx` from onnx-asr 0.12.0
 * (MIT), the same source as SonoJot Parakeet's `nemo128.onnx`. It lives in the
 * `web/` folder of Micro v1's repository (the ASR backbone is byte-identical in v2).
 */
export const MICRO_PREPROCESSOR = {
  id: "sonojot-micro-en-v1-web",
  repo: "SonoJot/sonojot-micro-en-v1",
  /** Hugging Face commit that added `web/nemo80.onnx`. */
  revision: "fa1ea6fc40a849aa59d3e9f5c2491b40669bc3fb",
  path: "web",
  file: { model: "sonojot-micro-en-v1-web", name: "nemo80.onnx", bytes: 89_473, sha256: "7ab6b0d1f57832e56f59aa7cab4289de50df7f8d5296cdfd281d9c9b7b8d73e0" },
} as const satisfies { id: string; repo: string; revision: string; path: string; file: ModelFile };

/** The English speech models the browser can run. */
export type SpeechModel = "desktop" | "mobile" | "micro" | "parakeet";

export type AsrPlan =
  | { kind: "granite"; encoder: ModelFile; lm: ModelFile; config: ModelFile; recipe: ModelFile; frontendMeta: ModelFile; windowPadded: ModelFile; melFb: ModelFile }
  | { kind: "tdt"; preprocessor: ModelFile; encoder: ModelFile; decoder: ModelFile; joiner?: ModelFile; vocab: ModelFile };

export type FormattingPlan =
  | {
      kind: "format-head";
      model: ModelFile;
      vocab: ModelFile;
      profiles: ModelFile;
      tier: "desktop" | "mobile" | "micro";
      /** "auto" for a third-party speech model, "surface" for a SonoJot model's own head (as the desktop does). */
      mode: "auto" | "surface";
    }
  | {
      kind: "fhv2";
      model: ModelFile;
      recipe: ModelFile;
    };

/** Everything one speech model needs in the browser. */
export interface SpeechPlan {
  speech: SpeechModel;
  maxSeconds: number;
  asr: AsrPlan;
  /** The formatting model to run, when formatting is on. */
  formatting?: FormattingPlan;
  files: ModelFile[];
}

export function speechPlan(speech: SpeechModel = "desktop", formatting = true): SpeechPlan {
  let plan: Omit<SpeechPlan, "files">;
  switch (speech) {
    case "desktop":
      plan = {
        speech,
        maxSeconds: DESKTOP.maxSeconds,
        asr: { kind: "granite", ...DESKTOP.files },
        ...(formatting ? { formatting: { kind: "format-head" as const, ...DESKTOP.formatting, tier: "desktop" as const, mode: "surface" as const } } : {}),
      };
      break;
    case "mobile":
      plan = {
        speech,
        maxSeconds: MOBILE.maxSeconds,
        asr: { kind: "granite", ...MOBILE.files },
        ...(formatting ? { formatting: { kind: "format-head" as const, ...MOBILE.formatting, tier: "mobile" as const, mode: "surface" as const } } : {}),
      };
      break;
    case "micro":
      plan = {
        speech,
        maxSeconds: MICRO.maxSeconds,
        asr: { kind: "tdt", preprocessor: MICRO_PREPROCESSOR.file, ...MICRO.files },
        ...(formatting ? { formatting: { kind: "fhv2" as const, ...MICRO.formatting } } : {}),
      };
      break;
    case "parakeet":
      plan = {
        speech,
        maxSeconds: PARAKEET.maxSeconds,
        asr: { kind: "tdt", ...PARAKEET.files },
        ...(formatting
          ? { formatting: { kind: "format-head" as const, model: PUNCTUATION.files.model, vocab: PUNCTUATION.files.vocab, profiles: PUNCTUATION.files.profiles, tier: PUNCTUATION.tier, mode: "auto" as const } }
          : {}),
      };
      break;
    default:
      throw new Error(`Unknown speech model "${String(speech)}". Use "desktop", "mobile", "micro", or "parakeet".`);
  }
  const asrFiles = Object.values(plan.asr).filter((value): value is ModelFile => typeof value === "object" && value !== null);
  const formattingFiles = !plan.formatting
    ? []
    : plan.formatting.kind === "fhv2"
      ? [plan.formatting.model, plan.formatting.recipe]
      : [plan.formatting.model, plan.formatting.vocab, plan.formatting.profiles];
  return { ...plan, files: [...asrFiles, ...formattingFiles] };
}

/** Files for the default speech model ("desktop"). */
export const ALL_FILES: readonly ModelFile[] = speechPlan("desktop").files;

/** Every pinned file across all supported browser speech models (used by cache/resume accounting). */
export const KNOWN_FILES: readonly ModelFile[] = [
  ...speechPlan("desktop").files,
  ...speechPlan("mobile").files,
  ...speechPlan("micro").files,
  ...speechPlan("parakeet").files,
];

/** Maps a pinned file to the URL it is fetched from. */
export type ModelUrl = (file: ModelFile) => string;

/** Files laid out as `<base>/<model>/<name>`, e.g. a SonoJot-owned host or the app's own origin. */
export function folderUrls(base: string): ModelUrl {
  const root = base.endsWith("/") ? base : `${base}/`;
  return (file) => new URL(`${file.model}/${file.name}`, root).href;
}

/** Where a model folder lives on Hugging Face; `path` is a subfolder of the repository, e.g. "web". */
export interface HuggingFaceSource {
  repo: string;
  revision: string;
  path?: string;
}

/**
 * Hugging Face `resolve` URLs pinned to a commit. Downloads redirect to
 * *.hf.co CDN hosts, so a CSP needs `connect-src https://huggingface.co https://*.hf.co`.
 */
export function huggingFaceUrls(repos: Record<string, HuggingFaceSource>): ModelUrl {
  return (file) => {
    const source = repos[file.model];
    if (!source) throw new Error(`No Hugging Face repository for ${file.model}.`);
    const folder = source.path?.replace(/^\/+|\/+$/g, "");
    return `https://huggingface.co/${source.repo}/resolve/${source.revision}/${folder ? `${folder}/` : ""}${file.name}`;
  };
}

/**
 * The default download source: each model folder at its pinned Hugging Face
 * commit. A page using it needs `connect-src https://huggingface.co https://*.hf.co`.
 */
export const HUGGING_FACE_MODEL_URLS: Record<string, string> = {
  [DESKTOP.id]: `https://huggingface.co/${DESKTOP.repo}/resolve/${DESKTOP.revision}/`,
  [MOBILE.id]: `https://huggingface.co/${MOBILE.repo}/resolve/${MOBILE.revision}/`,
  [MICRO.id]: `https://huggingface.co/${MICRO.repo}/resolve/${MICRO.revision}/`,
  [MICRO_PREPROCESSOR.id]: `https://huggingface.co/${MICRO_PREPROCESSOR.repo}/resolve/${MICRO_PREPROCESSOR.revision}/${MICRO_PREPROCESSOR.path}/`,
  [PARAKEET.id]: `https://huggingface.co/${PARAKEET.repo}/resolve/${PARAKEET.revision}/${PARAKEET.path}/`,
  [PUNCTUATION.id]: `https://huggingface.co/${PUNCTUATION.repo}/resolve/${PUNCTUATION.revision}/`,
};
