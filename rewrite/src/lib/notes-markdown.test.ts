import { strict as assert } from "node:assert";
import { test } from "node:test";
import { parseInline, parseNotesMarkdown } from "./notes-markdown";

test("notes-markdown parses headings, tasks, bullets, ordered lists, rules and inline formatting", () => {
  const md = [
    "## Key Decisions",
    "- Ship `0.28.14` on **Friday**",
    "  - Confirm *macOS* signing",
    "## Action Items",
    "- [ ] **Alex**: verify installer",
    "- [x] **Sam**: publish manifest",
    "1. Run smoke test",
    "---",
    "Plain paragraph with **bold** and `code`.",
  ].join("\n");

  const blocks = parseNotesMarkdown(md);
  assert.deepEqual(blocks[0], {
    kind: "heading",
    level: 2,
    spans: [{ kind: "text", text: "Key Decisions" }],
  });
  assert.deepEqual(blocks[1], {
    kind: "bullet",
    indent: 0,
    spans: [
      { kind: "text", text: "Ship " },
      { kind: "code", text: "0.28.14" },
      { kind: "text", text: " on " },
      { kind: "strong", text: "Friday" },
    ],
  });
  assert.equal(blocks[2].kind, "bullet");
  if (blocks[2].kind === "bullet") assert.equal(blocks[2].indent, 1);
  assert.deepEqual(blocks[4], {
    kind: "task",
    checked: false,
    indent: 0,
    spans: [
      { kind: "strong", text: "Alex" },
      { kind: "text", text: ": verify installer" },
    ],
  });
  assert.equal(blocks[5].kind, "task");
  if (blocks[5].kind === "task") assert.equal(blocks[5].checked, true);
  assert.equal(blocks[6].kind, "ordered");
  if (blocks[6].kind === "ordered") assert.equal(blocks[6].marker, "1.");
  assert.deepEqual(blocks[7], { kind: "rule" });
  assert.equal(blocks[8].kind, "paragraph");
});

test("notes-markdown keeps plain text and unclosed markers safe without HTML interpretation", () => {
  assert.deepEqual(parseInline("<script>alert(1)</script> *unclosed"), [
    { kind: "text", text: "<script>alert(1)</script> *unclosed" },
  ]);
});
