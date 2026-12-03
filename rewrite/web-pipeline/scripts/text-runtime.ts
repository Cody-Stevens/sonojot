import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as ort from "onnxruntime-node";
import { loadFormatHeadPackage } from "../src/text/index.ts";
import { formatHeadRunner } from "../src/text/runner.ts";
import { PUNCTUATION } from "../src/models.ts";
import type { FormatHeadPackage } from "../src/text/index.ts";

// The package the browser ships (src/models.ts PUNCTUATION). Set SONOJOT_PUNCT_MODEL_DIR to its folder.
export const modelDirectory =
  process.env.SONOJOT_PUNCT_MODEL_DIR ??
  join(process.env.LOCALAPPDATA ?? "", `SonoJot/models/rewrite/punctuation/${PUNCTUATION.id}`);
export const hasModel = Object.values(PUNCTUATION.files).every((file) => existsSync(join(modelDirectory, file.name)));

export async function openPunctuation(): Promise<{ package: FormatHeadPackage; close: () => Promise<void> }> {
  const vocab: unknown = JSON.parse(readFileSync(join(modelDirectory, PUNCTUATION.files.vocab.name), "utf8"));
  const profiles: unknown = JSON.parse(readFileSync(join(modelDirectory, PUNCTUATION.files.profiles.name), "utf8"));
  const session = await ort.InferenceSession.create(join(modelDirectory, PUNCTUATION.files.model.name), {
    executionProviders: ["cpu"],
    intraOpNumThreads: 4,
    interOpNumThreads: 1,
    graphOptimizationLevel: "all",
  });
  // The same feeds, output checks and mode as the browser worker.
  const pkg = loadFormatHeadPackage(vocab, profiles, formatHeadRunner(ort, () => session), { tier: PUNCTUATION.tier, mode: "auto" });
  return { package: pkg, close: () => session.release() };
}
