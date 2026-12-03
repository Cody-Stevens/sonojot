// 4. Live transcription: interim text streams while audio is captured, the
// live-preview draft follows in lighter ink, cleanup settles punctuation and
// capitals after Stop, and Doubtful Words marks a shaky word over the app it
// was pasted into, plays its audio clip and replaces or keeps it.
import { test, expect } from "../bridge/harness.mjs";
import { sendShortcut } from "../lib/wire.mjs";
import { SAMPLE_RATE } from "../lib/audio.mjs";
import { scripts } from "../fixtures/scripts.mjs";
import { capture, verifyPicture } from "../visual/picture.mjs";
import { crop, stats } from "../lib/png.mjs";
import { RAW, recordText, WORDS } from "./flows.mjs";

test("interim text grows word by word while listening, in spoken order", async ({ sonojot }) => {
  const page = await sonojot.open({ settings: { autoPaste: false, livePreview: true }, vocabulary: [WORDS.grok] });
  const socket = await sonojot.controlSocket();
  const band = page.getByRole("region", { name: "Dictation status" });
  await sendShortcut(socket, "press");
  await sonojot.waitForState("listening");
  const seen = [];
  const started = Date.now();
  while (Date.now() - started < 5000) {
    const text = (await band.locator(".transcript-preview, [aria-label='Live transcript']").first().textContent().catch(() => "")) ?? "";
    const state = sonojot.backend.snapshotPatch.state;
    if (text && text !== seen.at(-1)?.text) seen.push({ text: text.trim(), state, at: Date.now() - started });
    if (sonojot.backend.snapshotPatch.interimText === RAW) break;
    await page.waitForTimeout(40);
  }
  // Every rendered update happened while listening, and each extends the last.
  expect(seen.length).toBeGreaterThanOrEqual(5);
  expect(seen.every((s) => s.state === "listening")).toBe(true);
  const committed = seen.map((s) => s.text);
  const words = RAW.split(" ");
  let index = 0;
  for (const text of committed) {
    const spoken = text.split(/\s+/).filter(Boolean);
    // Allow the last word to be a live-preview fragment.
    for (let i = 0; i < spoken.length - 1; i++) expect(spoken[i]).toBe(words[i]);
    expect(spoken.length).toBeGreaterThanOrEqual(index);
    index = spoken.length;
  }
  // Words arrive no earlier than their audio: the first word ends at ~0.75 s.
  const firstWordEnd = scripts.dictation.words[0].end;
  const first = seen.find((s) => s.text.startsWith("please"));
  expect(first.at).toBeGreaterThan(firstWordEnd * 1000 - 150);
  await sendShortcut(socket, "press");
  await sonojot.waitForState("idle");
});

test("live preview draft appears in lighter ink and never outlives the result", async ({ sonojot }, testInfo) => {
  await sonojot.open({ settings: { autoPaste: false, livePreview: true } });
  const tab = await sonojot.openScreenTab();
  await tab.getByRole("button", { name: "Open dictation controls" }).click();
  const socket = await sonojot.controlSocket();
  await sendShortcut(socket, "press");
  const draft = tab.getByLabel("Live transcript").locator("[data-live-preview]");
  await expect(draft).toBeVisible({ timeout: 6000 });
  const opacity = await draft.evaluate((node) => Number(getComputedStyle(node).opacity));
  expect(opacity).toBeGreaterThan(0.3);
  expect(opacity).toBeLessThan(1);
  await verifyPicture(tab, testInfo, "screen-tab-live-preview", { element: tab.locator(".screen-tab"), scope: ".screen-tab", baseline: false });
  await sonojot.waitForWords("launch");
  await sendShortcut(socket, "press");
  await sonojot.waitForState("idle");
  await expect(draft).toHaveCount(0);
  expect(sonojot.backend.history.at(-1).published).not.toMatch(/launc$/);
});

test("with live preview off no draft is shown, only committed words", async ({ sonojot }) => {
  await sonojot.open({ settings: { autoPaste: false, livePreview: false } });
  const tab = await sonojot.openScreenTab();
  await tab.getByRole("button", { name: "Open dictation controls" }).click();
  const socket = await sonojot.controlSocket();
  await sendShortcut(socket, "press");
  await sonojot.waitForWords("castrel");
  await expect(tab.getByLabel("Live transcript")).toContainText("castrel");
  await expect(tab.locator("[data-live-preview]")).toHaveCount(0);
  expect(sonojot.backend.snapshotPatch.previewText).toBe("");
  await sendShortcut(socket, "press");
  await sonojot.waitForState("idle");
});

test("silence produces no words and no history", async ({ sonojot }) => {
  await sonojot.open({ settings: { autoPaste: false } });
  sonojot.backend.useAudio("silence");
  const before = sonojot.backend.history.length;
  const socket = await sonojot.controlSocket();
  await sendShortcut(socket, "press");
  await sonojot.waitForState("listening");
  await new Promise((r) => setTimeout(r, 1800));
  expect(sonojot.backend.snapshotPatch.interimText).toBe("");
  await sendShortcut(socket, "press");
  await sonojot.waitForState("idle");
  expect(sonojot.backend.history.length).toBe(before);
  expect(sonojot.backend.lastDelivery.kind).toBe("empty");
});

test("cleanup settles punctuation and capitals; the raw words stay available", async ({ sonojot }) => {
  const page = await sonojot.open({ settings: { autoPaste: false, cleanupMode: "clean" }, vocabulary: [WORDS.grok] });
  const tab = await sonojot.openScreenTab();
  await tab.getByRole("button", { name: "Open dictation controls" }).click();
  const socket = await sonojot.controlSocket();
  await sendShortcut(socket, "press");
  await sonojot.waitForWords("launch");
  const statuses = await recordText(tab.locator(".tab-control-row"), { child: "[role=status]" });
  await sendShortcut(socket, "press");
  await sonojot.waitForState("idle");
  // Listening, then Finishing, then Cleaning up text, then the result.
  await expect.poll(statuses).toEqual(["Listening", "Finishing dictation", "Cleaning up text", "Text ready"]);
  const snapshot = await sonojot.snapshot();
  expect(snapshot.originalText).toBe(RAW);
  expect(snapshot.outputText).toBe("Please ask Grok about the castrel launch.");
  // Copy original returns the unpunctuated recognition, not the cleaned text.
  await page.evaluate(() => window.__TAURI_INTERNALS__.invoke("copy_text", { original: true }));
  expect(sonojot.backend.clipboard).toBe(RAW);
});

test("Original mode publishes the recognition untouched", async ({ sonojot }) => {
  await sonojot.open({ settings: { autoPaste: false, cleanupMode: "original" }, vocabulary: [WORDS.grok] });
  const socket = await sonojot.controlSocket();
  await sendShortcut(socket, "press");
  await sonojot.waitForWords("launch");
  await sendShortcut(socket, "press");
  await sonojot.waitForState("idle");
  expect(sonojot.backend.clipboard).toBe(RAW);
});

test("Stop cleanup keeps the available text", async ({ sonojot }) => {
  await sonojot.open({ settings: { autoPaste: false, cleanupMode: "clean" }, vocabulary: [WORDS.grok] });
  sonojot.backend.holdCleanup = true;
  const tab = await sonojot.openScreenTab();
  await tab.getByRole("button", { name: "Open dictation controls" }).click();
  const socket = await sonojot.controlSocket();
  await sendShortcut(socket, "press");
  await sonojot.waitForWords("launch");
  await sendShortcut(socket, "press");
  await sonojot.waitForState("cleaning");
  await tab.getByRole("button", { name: "Stop cleanup" }).click();
  await sonojot.waitForState("idle");
  expect(sonojot.backend.clipboard).toBe(RAW);
});

test.describe("doubtful words", () => {
  async function pasteWithMarks(sonojot, vocabulary = [WORDS.grok]) {
    await sonojot.open({ settings: { autoPaste: true, trust: { enabled: true, sensitivity: "balanced", markStyle: "band", popoverStyle: "card", playOn: "hover", offApps: [], nextShortcut: "" } }, vocabulary });
    const overlay = await sonojot.openTrustOverlay();
    const socket = await sonojot.controlSocket();
    await sendShortcut(socket, "press");
    await sonojot.waitForWords("launch");
    await sendShortcut(socket, "press");
    await sonojot.waitForState("idle");
    await expect(overlay.locator(".mk").first()).toBeVisible();
    return overlay;
  }

  test("the shaky word is marked exactly over its text in the host app", async ({ sonojot }, testInfo) => {
    const overlay = await pasteWithMarks(sonojot);
    expect(sonojot.backend.pasted.at(-1).text).toBe("Please ask Grok about the castrel launch.");
    expect(sonojot.backend.snapshotPatch.deliveryNotice).toBe("Pasted · 1 to check");
    const mark = await overlay.locator(".mk").first().boundingBox();
    const word = await overlay.evaluate(() => {
      const node = document.getElementById("sim-host-text").firstChild;
      const at = node.textContent.indexOf("castrel");
      const range = document.createRange();
      range.setStart(node, at);
      range.setEnd(node, at + 7);
      const r = range.getBoundingClientRect();
      return { x: r.left, y: r.top, width: r.width, height: r.height };
    });
    // Structural: the band covers the word horizontally and sits on its line.
    expect(mark.x).toBeLessThanOrEqual(word.x + 2);
    expect(mark.x + mark.width).toBeGreaterThanOrEqual(word.x + word.width - 2);
    expect(Math.abs(mark.y + mark.height / 2 - (word.y + word.height / 2))).toBeLessThan(word.height);
    // Pixels: the band tints the word; a word without a mark stays untinted.
    const image = await capture(overlay);
    const marked = stats(crop(image, word));
    const plainBox = await overlay.evaluate(() => {
      const node = document.getElementById("sim-host-text").firstChild;
      const at = node.textContent.indexOf("launch");
      const range = document.createRange();
      range.setStart(node, at);
      range.setEnd(node, at + 6);
      const r = range.getBoundingClientRect();
      return { x: r.left, y: r.top, width: r.width, height: r.height };
    });
    const plain = stats(crop(image, plainBox));
    const tint = Math.hypot(marked.r - plain.r, marked.g - plain.g, marked.b - plain.b);
    expect(tint, "the marked word should be visibly tinted compared to an unmarked word").toBeGreaterThan(8);
    await verifyPicture(overlay, testInfo, "doubtful-word-marked", { layout: false, baseline: false });
  });

  test("opening a mark plays that word's audio clip and Your words offers the replacement", async ({ sonojot }, testInfo) => {
    const overlay = await pasteWithMarks(sonojot, [WORDS.grok, WORDS.kestrel]);
    await overlay.locator(".mk").first().click();
    const pop = overlay.locator(".pop");
    await expect(pop).toBeVisible();
    await expect(pop).toContainText("Unsure about");
    await expect(pop).toContainText("castrel");
    await expect(pop.locator(".opt").first()).toContainText("Kestrel");
    await expect(pop).toContainText("Your words");
    // The clip is the word plus 0.3 s each side, cut from the captured audio.
    await expect.poll(() => overlay.evaluate(() => window.__simPlayed.length)).toBeGreaterThan(0);
    const played = await overlay.evaluate(() => window.__simPlayed[0]);
    const word = scripts.dictation.words.find((w) => w.text === "castrel");
    expect(played.seconds).toBeCloseTo(word.end - word.start + 0.6, 1);
    expect(played.rms).toBeGreaterThan(0.02);
    expect(sonojot.backend.lastSnippet.word).toBe("castrel");
    await verifyPicture(overlay, testInfo, "doubtful-word-card", { element: pop, layout: true, scope: ".pop", baseline: false });
  });

  test("choosing the replacement rewrites the pasted text and history", async ({ sonojot }) => {
    const overlay = await pasteWithMarks(sonojot, [WORDS.grok, WORDS.kestrel]);
    await overlay.locator(".mk").first().click();
    await overlay.locator(".pop .opt").filter({ hasText: "Kestrel" }).first().click();
    await expect(overlay.locator(".mk")).toHaveCount(0);
    const fixed = "Please ask Grok about the Kestrel launch.";
    expect(sonojot.backend.pasted.at(-1).text).toBe(fixed);
    expect(sonojot.backend.history.at(-1).published).toBe(fixed);
    await expect(overlay.locator("#sim-host-text")).toHaveText(fixed);
    await expect(sonojot.page.getByRole("button", { name: `Open dictation: ${fixed}` })).toBeVisible();
    expect(sonojot.backend.trustEvents.filter((e) => e.type === "choose")).toEqual([{ type: "choose", mark: 1, text: "Kestrel" }]);
  });

  test("Keep leaves the text as heard and clears the mark", async ({ sonojot }) => {
    const overlay = await pasteWithMarks(sonojot);
    await overlay.locator(".mk").first().click();
    await overlay.locator(".pop .opt.keep").click();
    await expect(overlay.locator(".mk")).toHaveCount(0);
    expect(sonojot.backend.pasted.at(-1).text).toBe("Please ask Grok about the castrel launch.");
    expect(sonojot.backend.snapshotPatch.deliveryNotice).toBeNull();
  });

  test("a clipboard delivery never shows marks", async ({ sonojot }) => {
    await sonojot.open({ settings: { autoPaste: false } });
    const overlay = await sonojot.openTrustOverlay();
    const socket = await sonojot.controlSocket();
    await sendShortcut(socket, "press");
    await sonojot.waitForWords("launch");
    await sendShortcut(socket, "press");
    await sonojot.waitForState("idle");
    await overlay.waitForTimeout(300);
    await expect(overlay.locator(".mk")).toHaveCount(0);
    expect(SAMPLE_RATE).toBe(16000);
  });
});
