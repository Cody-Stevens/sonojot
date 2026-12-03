// The one place that turns a punctuation window into ONNX feeds and reads the
// heads back. The browser worker passes onnxruntime-web and the Node parity
// harness passes onnxruntime-node, so both run the graph the same way. The
// engine is a parameter: this module imports none.
import type { PunctuationInput, PunctuationOutput, PunctuationRunner } from "./contract.ts";
import type { Fhv2Input, Fhv2Runner, FormatHeadInput, FormatHeadOutput, FormatHeadRunner } from "./format-head.ts";
import { FHV2_BYTE_WIDTH, HINT_DIM, PROSODY_DIM } from "./format-head.ts";

/** The part of an onnxruntime tensor the runner reads. */
export interface TensorLike {
  readonly data: unknown;
  readonly dims: readonly number[];
}

/** The part of an onnxruntime module (web or node) the runner uses. */
export interface OrtLike<T extends TensorLike> {
  Tensor: {
    new (type: "int64", data: BigInt64Array, dims: readonly number[]): T;
    new (type: "float32", data: Float32Array, dims: readonly number[]): T;
    new (type: "bool", data: Uint8Array, dims: readonly number[]): T;
  };
}

/** The part of an `InferenceSession` the runner uses. */
export interface SessionLike<T extends TensorLike> {
  run(feeds: Record<string, T>): Promise<Record<string, TensorLike | undefined>>;
}

function head(output: Record<string, TensorLike | undefined>, name: string, tokens: number): Float32Array | undefined {
  const tensor = output[name];
  if (!tensor) return undefined;
  if (!(tensor.data instanceof Float32Array) || tensor.dims.length !== 3 || tensor.dims[0] !== 1 || tensor.dims[1] !== tokens)
    throw new Error(`Invalid ${name} tensor`);
  return tensor.data;
}

/**
 * Feeds `input_ids` and `attention_mask`, plus `case_hints` when the package has
 * a casing label (punct-v4), as int64 [1 x tokens]. `session` is read on each
 * run, so the caller can create the session after the package is parsed.
 */
export function punctuationRunner<T extends TensorLike>(ort: OrtLike<T>, session: () => SessionLike<T>): PunctuationRunner {
  return {
    async run({ inputIds, caseHints }: PunctuationInput): Promise<PunctuationOutput> {
      const tokens = inputIds.length,
        shape = [1, tokens];
      const feeds: Record<string, T> = {
        input_ids: new ort.Tensor("int64", BigInt64Array.from(inputIds, BigInt), shape),
        attention_mask: new ort.Tensor("int64", new BigInt64Array(tokens).fill(1n), shape),
      };
      if (caseHints) feeds.case_hints = new ort.Tensor("int64", BigInt64Array.from(caseHints, BigInt), shape);
      const output = await session().run(feeds);
      const logits = head(output, "logits", tokens);
      if (!logits) throw new Error("Missing logits tensor");
      const spanLogits = head(output, "span_logits", tokens),
        caseLogits = head(output, "case_logits", tokens),
        deleteLogits = head(output, "delete_logits", tokens);
      return {
        logits,
        ...(spanLogits ? { spanLogits } : {}),
        ...(caseLogits ? { caseLogits } : {}),
        ...(deleteLogits ? { deleteLogits } : {}),
      };
    },
  };
}

/**
 * SonoJot Formatting (the format head), text-only: `word_ids` int64 [1 x words],
 * `surface_hints` float32 [1 x words x 8], zero `h_audio` [1 x words x audioDim]
 * and `prosody` [1 x words x 6], `audio_on` [1 x 1] = 0 and an all-false
 * `pad_mask`. Reads `punct_logits`, `span_logits`, `delete_logits` and `case_logits`.
 */
export function formatHeadRunner<T extends TensorLike>(ort: OrtLike<T>, session: () => SessionLike<T>): FormatHeadRunner {
  return {
    async run({ wordIds, hints, audioDim }: FormatHeadInput): Promise<FormatHeadOutput> {
      const words = wordIds.length;
      if (hints.length !== words * HINT_DIM) throw new Error("Invalid format head hints");
      const feeds: Record<string, T> = {
        word_ids: new ort.Tensor("int64", BigInt64Array.from(wordIds, BigInt), [1, words]),
        surface_hints: new ort.Tensor("float32", hints, [1, words, HINT_DIM]),
        h_audio: new ort.Tensor("float32", new Float32Array(words * audioDim), [1, words, audioDim]),
        prosody: new ort.Tensor("float32", new Float32Array(words * PROSODY_DIM), [1, words, PROSODY_DIM]),
        audio_on: new ort.Tensor("float32", new Float32Array(1), [1, 1]),
        pad_mask: new ort.Tensor("bool", new Uint8Array(words), [1, words]),
      };
      const output = await session().run(feeds);
      const read = (name: string) => {
        const data = head(output, name, words);
        if (!data) throw new Error(`Missing ${name} tensor`);
        return data;
      };
      return { punct: read("punct_logits"), span: read("span_logits"), delete: read("delete_logits"), case: read("case_logits") };
    },
  };
}

/**
 * Rev 2 `FHv2-T` Byte-CNN formatter: `byte_ids` int64 [1 x words x 20],
 * `hints` float32 [1 x words x 8], and `style_id` int64 [1].
 * Reads `punct_logits`, `span_logits`, `delete_logits` and `case_logits`.
 */
export function fhv2Runner<T extends TensorLike>(ort: OrtLike<T>, session: () => SessionLike<T>): Fhv2Runner {
  return {
    async run({ byteIds, hints, styleId }: Fhv2Input): Promise<FormatHeadOutput> {
      const words = byteIds.length / FHV2_BYTE_WIDTH;
      if (!Number.isInteger(words) || words <= 0 || hints.length !== words * HINT_DIM) throw new Error("Invalid FHv2 input dimensions");
      const feeds: Record<string, T> = {
        byte_ids: new ort.Tensor("int64", byteIds, [1, words, FHV2_BYTE_WIDTH]),
        hints: new ort.Tensor("float32", hints, [1, words, HINT_DIM]),
        style_id: new ort.Tensor("int64", BigInt64Array.of(BigInt(styleId)), [1]),
      };
      const output = await session().run(feeds);
      const read = (name: string) => {
        const data = head(output, name, words);
        if (!data) throw new Error(`Missing ${name} tensor`);
        return data;
      };
      return { punct: read("punct_logits"), span: read("span_logits"), delete: read("delete_logits"), case: read("case_logits") };
    },
  };
}
