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
export const MICRO = {
  id: "sonojot-micro-en-v1",
  repo: "SonoJot/sonojot-micro-en-v1",
  revision: "a6390268096b89aede11c204a1ebdfe95b49f0b7",
  /** Longest audio piece the trimmed positional table supports (1,250 frames of 80 ms). */
  maxSeconds: 95,
  files: {
    encoder: { model: "sonojot-micro-en-v1", name: "encoder.b128_pe1250.int8.onnx", bytes: 63_060_112, sha256: "e007aa7a8dcafd403613a4074f2ebae1a70267230dbfbc75e0105b1446f0eb2a" },
    decoder: { model: "sonojot-micro-en-v1", name: "decoder.int8.onnx", bytes: 3_981_473, sha256: "eb82d6c2b4d603839f70397dab90ec38c5650ae6066d469975347461af4625b0" },
    joiner: { model: "sonojot-micro-en-v1", name: "joiner.int8.onnx", bytes: 1_424_659, sha256: "f5090c59026e24a8e5a9282c6be2f988d8192561c576cbbafc9ec54967bd1f9b" },
    vocab: { model: "sonojot-micro-en-v1", name: "tokens.txt", bytes: 9_953, sha256: "450e56bd2f036fe5b6aa821865838cc5aa9d8b0106134ce9a9ba0664abe6cd10" },
  },
  /** Micro's own formatting head: the micro-tier graph, run in Mode B like the desktop runs it. */
  formatting: {
    model: { model: "sonojot-micro-en-v1", name: "format_head/format_head_micro_int8.onnx", bytes: 6_120_076, sha256: "871bf34d9444b09394722d61a0d14b78b47c856a6a4d2bb130f7ecbdc59acb43" },
    vocab: { model: "sonojot-micro-en-v1", name: "format_head/format_head_vocab.json", bytes: 167_527, sha256: "d627c4d2bad59ef55c86852a81fe09b7f443584ce0c009036462b0c34c748b86" },
    profiles: { model: "sonojot-micro-en-v1", name: "format_head/format_head_inference_profiles.json", bytes: 5_040, sha256: "a8c380b3635d21527bbc24f08ef73ebb38806da6cfe88163c3518dd88affa832" },
  },
} as const satisfies {
  id: string;
  repo: string;
  revision: string;
  maxSeconds: number;
  files: Record<string, ModelFile>;
  formatting: Record<"model" | "vocab" | "profiles", ModelFile>;
};

/**
 * Micro's 80-band log-mel preprocessor: `nemo80.onnx` from onnx-asr 0.12.0
 * (MIT), the same source as SonoJot Parakeet's `nemo128.onnx`. It lives in the
 * `web/` folder of Micro's repository at `revision`.
 */
export const MICRO_PREPROCESSOR = {
  id: "sonojot-micro-en-v1-web",
  repo: "SonoJot/sonojot-micro-en-v1",
  /** Hugging Face commit that added `web/nemo80.onnx`. */
  revision: "fa1ea6fc40a849aa59d3e9f5c2491b40669bc3fb",
  path: "web",
  file: { model: "sonojot-micro-en-v1-web", name: "nemo80.onnx", bytes: 89_473, sha256: "7ab6b0d1f57832e56f59aa7cab4289de50df7f8d5296cdfd281d9c9b7b8d73e0" },
} as const satisfies { id: string; repo: string; revision: string; path: string; file: ModelFile };

/** The speech models the browser can run. "mobile" and "desktop" need the Granite CTC runtime first. */
export type SpeechModel = "parakeet" | "micro";

/** Everything one speech model needs in the browser. */
export interface SpeechPlan {
  speech: SpeechModel;
  maxSeconds: number;
  asr: { preprocessor: ModelFile; encoder: ModelFile; decoder: ModelFile; joiner?: ModelFile; vocab: ModelFile };
  /** The formatting head to run, when formatting is on. */
  formatting?: {
    model: ModelFile;
    vocab: ModelFile;
    profiles: ModelFile;
    tier: "desktop" | "micro";
    /** "auto" for a third-party speech model, "surface" for a SonoJot model's own head (as the desktop does). */
    mode: "auto" | "surface";
  };
  files: ModelFile[];
}

export function speechPlan(speech: SpeechModel = "parakeet", formatting = true): SpeechPlan {
  const plan: Omit<SpeechPlan, "files"> =
    speech === "micro"
      ? {
          speech,
          maxSeconds: MICRO.maxSeconds,
          asr: { preprocessor: MICRO_PREPROCESSOR.file, ...MICRO.files },
          ...(formatting ? { formatting: { ...MICRO.formatting, tier: "micro" as const, mode: "surface" as const } } : {}),
        }
      : speech === "parakeet"
        ? {
            speech,
            maxSeconds: PARAKEET.maxSeconds,
            asr: PARAKEET.files,
            ...(formatting
              ? { formatting: { model: PUNCTUATION.files.model, vocab: PUNCTUATION.files.vocab, profiles: PUNCTUATION.files.profiles, tier: PUNCTUATION.tier, mode: "auto" as const } }
              : {}),
          }
        : (() => {
            throw new Error(`Unknown speech model "${String(speech)}". Use "parakeet" or "micro".`);
          })();
  const asrFiles = Object.values(plan.asr).filter((file): file is ModelFile => !!file);
  const formattingFiles = plan.formatting ? [plan.formatting.model, plan.formatting.vocab, plan.formatting.profiles] : [];
  return { ...plan, files: [...asrFiles, ...formattingFiles] };
}

export const ALL_FILES: readonly ModelFile[] = [
  ...Object.values(PARAKEET.files),
  ...Object.values(PUNCTUATION.files),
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
  [PARAKEET.id]: `https://huggingface.co/${PARAKEET.repo}/resolve/${PARAKEET.revision}/${PARAKEET.path}/`,
  [PUNCTUATION.id]: `https://huggingface.co/${PUNCTUATION.repo}/resolve/${PUNCTUATION.revision}/`,
  [MICRO.id]: `https://huggingface.co/${MICRO.repo}/resolve/${MICRO.revision}/`,
  [MICRO_PREPROCESSOR.id]: `https://huggingface.co/${MICRO_PREPROCESSOR.repo}/resolve/${MICRO_PREPROCESSOR.revision}/${MICRO_PREPROCESSOR.path}/`,
};
