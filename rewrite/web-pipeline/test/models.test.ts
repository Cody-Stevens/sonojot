import assert from "node:assert/strict";
import { test } from "node:test";
import { ALL_FILES, folderUrls, HUGGING_FACE_MODEL_URLS, huggingFaceUrls, MICRO, MICRO_PREPROCESSOR, PARAKEET, PUNCTUATION, speechPlan } from "../src/models.ts";

test("huggingFaceUrls resolves files at the repository root or in a subfolder", () => {
  const url = huggingFaceUrls({
    [PUNCTUATION.id]: { repo: "SonoJot/sonojot-format-head-en-v1", revision: "abc123" },
    [PARAKEET.id]: { repo: "SonoJot/sonojot-parakeet-v1", revision: "def456", path: "web" },
  });
  assert.equal(
    url(PUNCTUATION.files.vocab),
    "https://huggingface.co/SonoJot/sonojot-format-head-en-v1/resolve/abc123/format_head_vocab.json",
  );
  assert.equal(
    url(PARAKEET.files.encoder),
    "https://huggingface.co/SonoJot/sonojot-parakeet-v1/resolve/def456/web/encoder-model.q4.onnx",
  );
});

test("huggingFaceUrls ignores stray slashes in the subfolder and rejects unknown models", () => {
  const url = huggingFaceUrls({ [PARAKEET.id]: { repo: "o/r", revision: "1", path: "/web/" } });
  assert.equal(url(PARAKEET.files.vocab), "https://huggingface.co/o/r/resolve/1/web/vocab.txt");
  assert.throws(() => url(PUNCTUATION.files.model), /No Hugging Face repository/);
});

test("folderUrls lays files out as <model>/<name>", () => {
  assert.equal(
    folderUrls("https://models.example.com")(PARAKEET.files.decoder),
    `https://models.example.com/${PARAKEET.id}/decoder_joint-model.int8.onnx`,
  );
});

test("the pinned formatting release matches the desktop's (commit, sizes and file hashes)", async () => {
  const { readFileSync } = await import("node:fs");
  const rust = readFileSync(new URL("../../src-tauri/src/punctuation_model.rs", import.meta.url), "utf8");
  assert.match(rust, new RegExp(`FORMAT_HEAD_RELEASE_COMMIT: Option<&str> = Some\\("${PUNCTUATION.revision}"\\)`));
  assert.match(rust, new RegExp(`FORMAT_HEAD_ID: &str = "${PUNCTUATION.id}"`));
  for (const file of Object.values(PUNCTUATION.files)) {
    const pin = new RegExp(`relative: "${file.name}", bytes: ([0-9_]+), sha256: "${file.sha256}"`).exec(rust);
    assert.ok(pin, `${file.name} pinned by the desktop`);
    assert.equal(Number(pin[1]!.replaceAll("_", "")), file.bytes, `${file.name} size`);
  }
});

test("each speech model size plans its own files; SonoJot Micro brings its own formatting head", () => {
  const parakeet = speechPlan("parakeet");
  assert.deepEqual(new Set(parakeet.files), new Set(ALL_FILES));
  assert.equal(parakeet.formatting?.tier, "desktop");
  assert.equal(parakeet.formatting?.mode, "auto");
  const micro = speechPlan("micro");
  assert.equal(micro.asr.joiner, MICRO.files.joiner);
  assert.equal(micro.asr.preprocessor, MICRO_PREPROCESSOR.file);
  assert.equal(micro.formatting?.tier, "micro");
  assert.equal(micro.formatting?.mode, "surface");
  assert.ok(!micro.files.some((file) => Object.values(PUNCTUATION.files).includes(file as never)), "no separate formatting download");
  const bytes = (files: readonly { bytes: number }[]) => files.reduce((sum, file) => sum + file.bytes, 0);
  assert.equal(bytes(micro.files), 74_858_313);
  assert.ok(bytes(parakeet.files) > 380_000_000);
  assert.ok(!speechPlan("micro", false).formatting);
  assert.equal(speechPlan("micro", false).files.length, 5);
  assert.throws(() => speechPlan("desktop" as never), /Unknown speech model/);
});

test("Micro's pins match the desktop's, and its preprocessor resolves from Hugging Face", async () => {
  const { readFileSync } = await import("node:fs");
  const rust = readFileSync(new URL("../../src-tauri/src/optional_asr.rs", import.meta.url), "utf8");
  assert.ok(rust.includes(`revision: "${MICRO.revision}"`));
  for (const file of [...Object.values(MICRO.files), ...Object.values(MICRO.formatting)]) {
    const pin = new RegExp(`relative: "${file.name}", bytes: ([0-9_]+), sha256: "${file.sha256}"`).exec(rust);
    assert.ok(pin, `${file.name} pinned by the desktop`);
    assert.equal(Number(pin[1]!.replaceAll("_", "")), file.bytes, `${file.name} size`);
  }
  assert.equal(HUGGING_FACE_MODEL_URLS[MICRO.id], `https://huggingface.co/${MICRO.repo}/resolve/${MICRO.revision}/`);
  assert.equal(
    HUGGING_FACE_MODEL_URLS[MICRO_PREPROCESSOR.id],
    `https://huggingface.co/${MICRO_PREPROCESSOR.repo}/resolve/${MICRO_PREPROCESSOR.revision}/${MICRO_PREPROCESSOR.path}/`,
  );
  assert.equal(folderUrls("https://m.example/")(MICRO.formatting.model), "https://m.example/sonojot-micro-en-v1/format_head/format_head_micro_int8.onnx");
});
