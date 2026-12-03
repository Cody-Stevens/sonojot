// Unit tests for the TypeScript Granite CTC frontend, KenLM ARPA scorer, and
// CTC prefix beam search, mirroring rewrite/src-tauri/src/granite_ctc/{frontend,lm,beam}.rs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import {
  applySweetener,
  decodeBeam,
  GraniteFrontend,
  GraniteLm,
  greedyDecode,
  lmWords,
  readNpyF32,
  reflect,
  sparseFromLogits,
} from "../src/asr/granite/index.ts";

test("reflect matches numpy reflect padding", () => {
  const expected = [0, 1, 2, 3, 2, 1, 0, 1, 2, 3, 2, 1, 0, 1, 2, 3];
  const got = Array.from({ length: 16 }, (_, k) => reflect(k - 6, 4));
  assert.deepEqual(got, expected);
});

test("sweetener levels quiet speech and limits loud peaks", () => {
  const tone = Float32Array.from({ length: 16_000 }, (_, i) => 0.03 * Math.sin(i * 0.07));
  const out = applySweetener(tone);
  let sum = 0;
  for (let i = 4000; i < 12000; i++) sum += out[i]! * out[i]!;
  const level = 20 * Math.log10(Math.sqrt(sum / 8000));
  assert.ok(level >= -24.5 && level <= -21.5, `unexpected level ${level}`);

  const loud = Float32Array.from({ length: 16_000 }, (_, i) => (Math.sin(i * 0.07) >= 0 ? 0.99 : -0.99));
  assert.ok(applySweetener(loud).every((v) => Math.abs(v) < 0.98));

  const short = new Float32Array(10).fill(0.5);
  assert.deepEqual(Array.from(applySweetener(short)), Array.from(short));
});

test("readNpyF32 parses valid little-endian float32 arrays and rejects malformed ones", () => {
  const header = "{'descr': '<f4', 'fortran_order': False, 'shape': (2, 3), }";
  const padded = `${header.padEnd(117, " ")}\n`;
  const headerBytes = new TextEncoder().encode(padded);
  const buf = new Uint8Array(10 + headerBytes.length + 24);
  buf.set([0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59, 1, 0]);
  const view = new DataView(buf.buffer);
  view.setUint16(8, headerBytes.length, true);
  buf.set(headerBytes, 10);
  for (let i = 0; i < 6; i++) view.setFloat32(10 + headerBytes.length + i * 4, i, true);

  const { shape, values } = readNpyF32(buf);
  assert.deepEqual(shape, [2, 3]);
  assert.equal(values[5], 5);
  assert.throws(() => readNpyF32(buf.subarray(0, buf.length - 4)));
});

test("GraniteFrontend extracts finite stacked log-mel + delta frames", () => {
  const nFft = 64;
  const mels = 4;
  const win = new Float32Array(nFft).fill(1);
  const fb = new Float32Array((nFft / 2 + 1) * mels).fill(0.1);
  const fe = new GraniteFrontend(nFft, 16, mels, 8.0, 2, win, fb);
  const audio = Float32Array.from({ length: 160 }, (_, i) => Math.sin(i * 0.2));
  const f = fe.features(audio);
  assert.equal(f.width, 16);
  assert.equal(f.frames, 5);
  assert.equal(f.data.length, 5 * 16);
  assert.ok(f.data.every((v) => Number.isFinite(v)));
});

const ARPA =
  "\n\\data\\\nngram 1=6\nngram 2=4\nngram 3=2\n\n\\1-grams:\n-6.0\t<unk>\n-99\t<s>\t-0.5\n-1.0\t</s>\n-1.2\tthe\t-0.3\n-1.5\tcat\t-0.2\n-1.7\tsat\t-0.1\n\n\\2-grams:\n-0.4\t<s> the\t-0.25\n-0.6\tthe cat\t-0.15\n-0.7\tcat sat\n-0.2\tsat </s>\n\n\\3-grams:\n-0.1\t<s> the cat\n-0.05\tthe cat sat\n\n\\end\\\n";

test("GraniteLm scores follow ARPA backoff like KenLM and loads from gzip", async () => {
  const lm = await GraniteLm.fromGzip(new Uint8Array(gzipSync(Buffer.from(ARPA, "utf8"))));
  assert.equal(lm.order, 3);
  const close = (a: number, b: number) => Math.abs(a - b) < 1e-5;
  let cur = lm.begin();
  let r = lm.score(cur, "the");
  assert.ok(close(r.log10, -0.4), `${r.log10}`);
  r = lm.score(r.state, "cat");
  assert.ok(close(r.log10, -0.1), `${r.log10}`);
  r = lm.score(r.state, "sat");
  assert.ok(close(r.log10, -0.05), `${r.log10}`);
  const afterSat = r.state;
  const r2 = lm.score(afterSat, "the");
  assert.ok(close(r2.log10, -1.3), `${r2.log10}`);
  assert.ok(close(lm.score(r2.state, "zebra").log10, -6.3));
  assert.ok(close(lm.score(afterSat, "</s>").log10, -0.2));

  assert.throws(() => GraniteLm.fromArpa("nothing"));
  assert.throws(() => GraniteLm.fromArpa(ARPA.replace("ngram 3=2", "ngram 3=3")));
  assert.throws(() => GraniteLm.fromArpa(ARPA.replace("-0.05\tthe cat sat", "-0.05\tthe dog sat")));
});

test("lmWords, greedyDecode, sparseFromLogits, and decodeBeam match Rust beam.rs", () => {
  assert.deepEqual(lmWords("Don't's U.S. $420, ok!"), ["don't", "s", "u", "s", "ok"]);
  assert.deepEqual(lmWords("3.5 $20"), []);

  const tokens = {
    pieces: ["<blank>", "<x>", "\u2581hi", "\u2581there", "!", "\u258142"],
    special: [false, true, false, false, false, false],
    blank: 0,
  };
  const path = [2, 2, 0, 0, 3, 0, 3, 4, 0];
  const logits = new Float32Array(path.length * 6);
  path.forEach((id, t) => (logits[t * 6 + id] = 8.0));
  assert.equal(greedyDecode(tokens, logits, path.length), "hi there there!");

  const sparse = sparseFromLogits(logits, path.length, 6, 4, 0);
  const text = decodeBeam(sparse, tokens, undefined, {
    beamWidth: 4,
    alpha: 0,
    beta: 0,
    blankSkipProb: 0.99,
    symbolBonus: false,
  });
  assert.equal(text, "hi there there!");

  // Sparse blank run pruning.
  const blankPath = [0, 0, 2, 0, 0, 0];
  const blankLogits = new Float32Array(blankPath.length * 6);
  blankPath.forEach((id, t) => {
    for (let k = 0; k < 6; k++) blankLogits[t * 6 + k] = k === id ? 20 : -k;
  });
  const pruned = sparseFromLogits(blankLogits, blankPath.length, 6, 3, 0);
  assert.equal(pruned.frames, 2);
  assert.deepEqual(Array.from(pruned.ids.slice(0, 3)), [2, 0, 1]);
  assert.deepEqual(Array.from(pruned.ids.slice(3)), [0, 1, 2]);
});
