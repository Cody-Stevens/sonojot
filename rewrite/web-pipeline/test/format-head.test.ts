// Rust punctuation/format_head/tests.rs: the Sprint 21A span repairs, at the
// decision level (the shared renderer is covered by the text parity goldens).
import assert from "node:assert/strict";
import { test } from "node:test";
import { decide, guard, headTokens, mergePieceBoundaryLogits, neutralTokens, repairSpans, tokenPieceStarts } from "../src/text/format-head.ts";
import { Document } from "../src/text/punctuation.ts";
import type { FormatHeadOutput, Thresholds } from "../src/text/format-head.ts";
import { CLASSES } from "../src/text/wf-shared.ts";
import type { Class } from "../src/text/wf-shared.ts";

const FULL: Thresholds = { tau_del_dict: 0.85, case_cap_bias: -0.3, case_upper_bias: -0.3, p_override_punct: 0, p_override_case: 0 };
const O = 0;
const b = (c: Class) => CLASSES.indexOf(c) + 1;
const i = (c: Class) => CLASSES.indexOf(c) + 14;

/** [mark, span, delete, case] per token, chosen confidently. */
type Row = [number, number, boolean, number];
function logits(rows: Row[]): FormatHeadOutput {
  const hot = (width: number, at: number) => Array.from({ length: width }, (_, k) => (k === at ? 9 : 0));
  return {
    punct: Float32Array.from(rows.flatMap(([p]) => hot(5, p))),
    span: Float32Array.from(rows.flatMap(([, s]) => hot(27, s))),
    delete: Float32Array.from(rows.flatMap(([, , d]) => (d ? [0, 9] : [9, 0]))),
    case: Float32Array.from(rows.flatMap(([, , , c]) => hot(3, c))),
  };
}
function repaired(text: string, rows: Row[]) {
  const tokens = headTokens(text);
  assert.equal(tokens.length, rows.length, text);
  const decisions = decide(tokens, logits(rows), FULL, false);
  guard(tokens, decisions);
  repairSpans(tokens, decisions);
  return decisions;
}

test("a spoken year cut after twenty twenty takes its last word", () => {
  const spans = repaired("october first, twenty twenty six", [[O, b("DATE"), false, 1], [2, i("DATE"), false, 0], [O, i("DATE"), false, 0], [O, i("DATE"), false, 0], [1, O, false, 0]]).map((d) => d.span);
  assert.deepEqual(spans, ["B-DATE", "I-DATE", "I-DATE", "I-DATE", "I-DATE"]);
  const year = repaired("back in twenty twenty six", [[O, O, false, 0], [O, O, false, 0], [O, b("YEAR"), false, 0], [O, i("YEAR"), false, 0], [1, O, false, 0]]);
  assert.equal(year[4]!.span, "I-YEAR");
  const word = repaired("october first, twenty twenty please", [[O, b("DATE"), false, 1], [2, i("DATE"), false, 0], [O, i("DATE"), false, 0], [O, i("DATE"), false, 0], [1, O, false, 0]]);
  assert.equal(word[4]!.span, "O");
});

test("spans never merge across the recognizer's own period", () => {
  const version = repaired("V three. one dot nine", [[O, b("VERSION"), false, 2], [O, i("VERSION"), false, 0], [O, i("VERSION"), false, 0], [O, i("VERSION"), false, 0], [1, i("VERSION"), false, 0]]);
  assert.ok(version.every((d) => d.span === "O"));
  assert.equal(version[1]!.mark, ".");
  const cardinal = repaired("pick one. five more", [[O, O, false, 0], [O, b("CARDINAL"), false, 0], [O, i("CARDINAL"), false, 0], [1, O, false, 0]]);
  assert.ok(cardinal.every((d) => d.span === "O"));
  const spoken = repaired("version three point one", [[O, b("VERSION"), false, 0], [O, i("VERSION"), false, 0], [O, i("VERSION"), false, 0], [1, i("VERSION"), false, 0]]);
  assert.equal(spoken[0]!.span, "B-VERSION");
});

test("a standalone v before a number gets no period", () => {
  assert.equal(repaired("V three dot one", [[1, O, false, 2], [O, O, false, 0], [O, O, false, 0], [1, O, false, 0]])[0]!.mark, "");
  assert.equal(repaired("V. three", [[1, O, false, 2], [1, O, false, 0]])[0]!.mark, ".");
  assert.equal(repaired("plan v done", [[O, O, false, 0], [1, O, false, 0], [1, O, false, 0]])[1]!.mark, ".");
});

test("pounds stay money only with a currency cue", () => {
  const money: Row[] = [[O, O, false, 0], [O, O, false, 0], [O, b("MONEY"), false, 0], [1, i("MONEY"), false, 0]];
  assert.deepEqual(repaired("it weighs ten pounds", money).slice(2).map((d) => d.span), ["B-CARDINAL", "O"]);
  assert.deepEqual(repaired("it costs ten pounds", money).slice(2).map((d) => d.span), ["B-MONEY", "I-MONEY"]);
  assert.deepEqual(repaired("it weighs ten dollars", money).slice(2).map((d) => d.span), ["B-MONEY", "I-MONEY"]);
});

test("piece-join neutralization and Mode B false-period repair match desktop", () => {
  const text = "Concord. Returned to. Sarah in v2.4. Smith's office.";
  const doc = new Document(text);
  const tokens = headTokens(text);
  const smith = doc.words.findIndex((w) => w.text === "Smith's");
  const bounds = doc.words.map((_, idx) => idx === 1 || idx === 3 || idx === smith);
  const starts = tokenPieceStarts(doc, tokens, bounds);
  assert.deepEqual(starts, [false, true, false, true, false, false, true, false]);
  const neutralToks = neutralTokens(tokens);
  assert.ok(neutralToks.every((t) => t.hint[0] === 0 && t.hint[3] === 1 && t.hint[4] === 0));
  assert.equal(neutralToks[5]!.hint[7], 1);
  const primary = logits(Array.from({ length: 8 }, () => [1, O, false, 1] as Row));
  const neutral = logits(Array.from({ length: 8 }, () => [O, O, false, 0] as Row));
  mergePieceBoundaryLogits(tokens, starts, primary, neutral);
  assert.equal(primary.punct[0], 9);
  assert.equal(primary.punct[10], 9);
  assert.equal(primary.punct[26], 9);
  assert.equal(primary.case[3], 9);
  assert.equal(primary.case[10], 9);

  const surface: Thresholds = { tau_del_dict: 0.85, case_cap_bias: -0.3, case_upper_bias: -0.3, p_override_punct: 0.95, p_override_case: 0.98 };
  const single = headTokens("However,. in the. Simple test.");
  const out: FormatHeadOutput = {
    punct: Float32Array.from([
      0, 0, 4, 0, 0,
      4, 0, 0, 0, 0,
      3.8, 0, 0, 0, 0,
      4, 0, 0, 0, 0,
      0, 4, 0, 0, 0,
    ]),
    span: new Float32Array(5 * 27),
    delete: new Float32Array(5 * 2),
    case: Float32Array.from([3, 0, 0, 3, 0, 0, 3, 0, 0, 3, 0, 0, 3, 0, 0]),
  };
  const decisions = decide(single, out, surface, true);
  assert.deepEqual(decisions.map((d) => d.mark), [",", "", "", "", "."]);
  assert.equal(decisions[3]!.case, 0);
});
