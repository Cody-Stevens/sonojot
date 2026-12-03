import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  LIVE_PREVIEW_MODEL,
  livePreviewHelpText,
  previewBuiltIn,
  previewHelperWanted,
} from "./live-preview";
import type { ModelEntry } from "./model-library";

const model = (state: string, supported = true): ModelEntry => ({
  id: LIVE_PREVIEW_MODEL,
  name: "Moonshine Tiny Streaming",
  kind: "asr",
  roles: ["preview"],
  family: "Moonshine",
  languages: ["en"],
  older: false,
  deprecated: false,
  diskBytes: 45_233_659,
  ramMinBytes: null,
  ramMaxBytes: null,
  vramMinBytes: 0,
  vramMaxBytes: 0,
  memoryBasis: "",
  guidance: "",
  evidence: "",
  backend: "moonshine-ort-cpu",
  compatibility: "",
  state,
  downloadedBytes: 0,
  totalBytes: 45_233_659,
  error: null,
  installable: state !== "installed",
  removable: state === "installed",
  usedBy: [],
  revision: "quantized_26_08_21",
  quantization: "bundled-ort",
  contextTokens: null,
  supported,
  stage: null,
});

test("live preview uses the speech model natively with no extra download", () => {
  for (const speech of [
    "sonojot-desktop-live-en-v1",
    "sonojot-mobile-en-v1",
    "sonojot-micro-en-v1",
    "parakeet-tdt-0.6b-v2-sonojot-ft2",
    "parakeet-tdt-0.6b-v2",
    "whisper-small",
    "whisper-small-metal",
    "whisper-turbo-metal",
    "qwen3-asr-1.7b-q8-cuda",
    "qwen3-asr-1.7b-q8-metal",
    "moonshine-medium",
  ]) {
    for (const previewModel of [
      undefined,
      model("not-installed"),
      model("unavailable", false),
      model("installed"),
    ]) {
      const help = livePreviewHelpText(previewModel, speech);
      assert.match(help, /never reaches your text/, speech);
      assert.match(
        help,
        /Uses your speech model, with no extra download\./,
        speech,
      );
      assert.doesNotMatch(help, /Needs Moonshine|Not available/, speech);
    }
  }
});

test("every speech model uses built-in preview and never asks for the retired helper", () => {
  for (const id of [
    "sonojot-desktop-live-en-v1",
    "sonojot-mobile-en-v1",
    "sonojot-micro-en-v1",
    "parakeet-tdt-0.6b-v2-sonojot-ft2",
    "parakeet-tdt-0.6b-v2",
    "whisper-small",
    "whisper-small-metal",
    "whisper-large-v3-turbo",
    "qwen3-asr-1.7b-q8-cuda",
    "moonshine-small",
    "moonshine-medium",
  ]) {
    assert.equal(previewBuiltIn(id), true, `builtIn(${id})`);
    assert.equal(previewHelperWanted(id), false, `helperWanted(${id})`);
  }
  assert.equal(previewBuiltIn(""), false);
  assert.equal(previewHelperWanted(""), false);
});
