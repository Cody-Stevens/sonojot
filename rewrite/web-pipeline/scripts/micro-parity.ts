// Compare this package's SonoJot Micro decoding (sherpa-onnx layout: separate
// prediction network and joiner; onnxruntime-node, CPU) with the desktop's
// sherpa-onnx transcripts of the same clips.
//
// usage: tsx scripts/micro-parity.ts MODEL_DIR PREPROCESSOR ENCODER CLIPS_DIR REFERENCE.json
//   MODEL_DIR holds decoder.int8.onnx, joiner.int8.onnx and tokens.txt (the pinned Micro files);
//   REFERENCE.json maps a WAV file name in CLIPS_DIR to the desktop's text for it.
// The desktop cuts audio at pauses (VAD) and the browser does not, so a clip can
// differ by a word at an edge; everything else should match word for word.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as ort from "onnxruntime-node";
import { Parakeet } from "../src/asr/parakeet.ts";
import { readWav16k } from "../test/wav.ts";

const [dir, preprocessor, encoder, clips, referencePath] = process.argv.slice(2);
if (!dir || !preprocessor || !encoder || !clips || !referencePath) {
  console.error("usage: tsx scripts/micro-parity.ts MODEL_DIR PREPROCESSOR ENCODER CLIPS_DIR REFERENCE.json");
  process.exit(2);
}
const options: ort.InferenceSession.SessionOptions = { intraOpNumThreads: 4, executionProviders: ["cpu"] };
const engine = new Parakeet(
  ort,
  {
    preprocessor: await ort.InferenceSession.create(preprocessor, options),
    encoder: await ort.InferenceSession.create(encoder, options),
    decoder: await ort.InferenceSession.create(join(dir, "decoder.int8.onnx"), options),
    joiner: await ort.InferenceSession.create(join(dir, "joiner.int8.onnx"), options),
  },
  readFileSync(join(dir, "tokens.txt"), "utf8"),
);
const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? [];
const reference = JSON.parse(readFileSync(referencePath, "utf8")) as Record<string, string>;
let same = 0,
  errors = 0,
  total = 0,
  seconds = 0,
  audioSeconds = 0;
for (const [file, want] of Object.entries(reference)) {
  const samples = readWav16k(readFileSync(join(clips, file)));
  const start = performance.now();
  const got = await engine.transcribe(samples);
  seconds += (performance.now() - start) / 1000;
  audioSeconds += samples.length / 16_000;
  const [g, w] = [words(got), words(want)];
  // Word edit distance.
  let row = Array.from({ length: w.length + 1 }, (_, j) => j);
  g.forEach((a, i) => {
    const next = [i + 1];
    w.forEach((b, j) => next.push(Math.min(row[j]! + (a === b ? 0 : 1), row[j + 1]! + 1, next[j]! + 1)));
    row = next;
  });
  const distance = row[w.length]!;
  errors += distance;
  total += w.length;
  if (got === want) same++;
  else console.log(`${distance ? "DIFF" : "CASE/PUNCT"} ${file} (${distance} words)\n  desktop: ${want}\n  browser: ${got}`);
}
console.log(`${same}/${Object.keys(reference).length} identical; word differences ${errors}/${total}; RTF ${(seconds / audioSeconds).toFixed(4)}`);
