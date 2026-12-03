import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ALL_FILES,
  DESKTOP,
  folderUrls,
  HUGGING_FACE_MODEL_URLS,
  huggingFaceUrls,
  KNOWN_FILES,
  MICRO,
  MICRO_PREPROCESSOR,
  MOBILE,
  PARAKEET,
  PUNCTUATION,
  speechPlan,
} from "../src/models.ts";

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

test("speechPlan plans desktop (default), mobile, micro v2, and parakeet with their bundled formatters", () => {
  const bytes = (files: readonly { bytes: number }[]) => files.reduce((sum, file) => sum + file.bytes, 0);

  const desktop = speechPlan();
  assert.equal(desktop.speech, "desktop");
  assert.equal(desktop.asr.kind, "granite");
  assert.equal(desktop.formatting?.kind, "format-head");
  assert.equal(desktop.formatting?.tier, "desktop");
  assert.equal(desktop.formatting?.mode, "surface");
  assert.deepEqual(new Set(desktop.files), new Set(ALL_FILES));
  assert.equal(bytes(desktop.files), 270_104_830);
  assert.equal(speechPlan("desktop", false).files.length, 7);

  const mobile = speechPlan("mobile");
  assert.equal(mobile.asr.kind, "granite");
  assert.equal(mobile.formatting?.kind, "format-head");
  assert.equal(mobile.formatting?.tier, "mobile");
  assert.equal(mobile.formatting?.mode, "surface");
  assert.equal(bytes(mobile.files), 142_922_148);
  assert.equal(speechPlan("mobile", false).files.length, 7);

  const micro = speechPlan("micro");
  assert.equal(micro.asr.kind, "tdt");
  assert.equal(micro.asr.joiner, MICRO.files.joiner);
  assert.equal(micro.asr.preprocessor, MICRO_PREPROCESSOR.file);
  assert.equal(micro.formatting?.kind, "fhv2");
  assert.ok(!micro.files.some((file) => Object.values(PUNCTUATION.files).includes(file as never)), "no separate formatting download");
  assert.equal(bytes(micro.files), 71_463_916);
  assert.ok(!speechPlan("micro", false).formatting);
  assert.equal(speechPlan("micro", false).files.length, 5);

  const parakeet = speechPlan("parakeet");
  assert.equal(parakeet.asr.kind, "tdt");
  assert.equal(parakeet.formatting?.kind, "format-head");
  assert.equal(parakeet.formatting?.tier, "desktop");
  assert.equal(parakeet.formatting?.mode, "auto");
  assert.ok(bytes(parakeet.files) > 380_000_000);

  for (const model of ["desktop", "mobile", "micro", "parakeet"] as const) {
    for (const f of speechPlan(model).files) {
      assert.ok(KNOWN_FILES.some((k) => k.sha256 === f.sha256), `${model}/${f.name} in KNOWN_FILES`);
    }
  }
  assert.throws(() => speechPlan("ultra" as never), /Unknown speech model/);
});

test("Desktop, Mobile, and Micro v2 pins match the desktop's optional_asr.rs", async () => {
  const { readFileSync } = await import("node:fs");
  const rust = readFileSync(new URL("../../src-tauri/src/optional_asr.rs", import.meta.url), "utf8");
  for (const bundle of [DESKTOP, MOBILE, MICRO]) {
    assert.ok(rust.includes(`revision: "${bundle.revision}"`), `${bundle.id} revision matches desktop`);
    assert.equal(HUGGING_FACE_MODEL_URLS[bundle.id], `https://huggingface.co/${bundle.repo}/resolve/${bundle.revision}/`);
    for (const file of [...Object.values(bundle.files), ...Object.values(bundle.formatting)]) {
      const escaped = file.name.replaceAll(".", "\\.").replaceAll("/", "\\/");
      const direct = new RegExp(`relative: "${escaped}", bytes: ([0-9_]+), sha256: "${file.sha256}"`).exec(rust);
      if (direct) {
        assert.equal(Number(direct[1]!.replaceAll("_", "")), file.bytes, `${bundle.id}/${file.name} size`);
      } else {
        // Shared constants (FORMAT_HEAD_VOCAB, GRANITE_FRONTEND, etc.) appear with their exact hash and size.
        assert.ok(rust.includes(file.sha256), `${bundle.id}/${file.name} hash pinned in optional_asr.rs`);
      }
    }
  }
  assert.equal(
    HUGGING_FACE_MODEL_URLS[MICRO_PREPROCESSOR.id],
    `https://huggingface.co/${MICRO_PREPROCESSOR.repo}/resolve/${MICRO_PREPROCESSOR.revision}/${MICRO_PREPROCESSOR.path}/`,
  );
  assert.equal(folderUrls("https://m.example/")(MICRO.formatting.model), "https://m.example/sonojot-micro-en-v2/fhv2_text_dyn_int8.onnx");
  assert.equal(folderUrls("https://m.example/")(DESKTOP.files.encoder), "https://m.example/sonojot-desktop-en-v1/G470-P9-en-gptq-all160.onnx");
  assert.equal(folderUrls("https://m.example/")(MOBILE.files.encoder), "https://m.example/sonojot-mobile-en-v1/Granite-8L-Nano-P9-en-gptq-all80.onnx");
});
