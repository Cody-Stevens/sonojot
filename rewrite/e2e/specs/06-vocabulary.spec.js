// 6. Vocabulary: add, edit, turn off, delete, search, import and export
// your words, and prove each change reaches dictated text. The app has no
// import/export buttons; its import/export path is the CLI command surface
// (get_vocabulary / save_vocabulary), which is exercised over the real wire
// protocol here and against the real binary in Layer 2.
import { readFileSync, writeFileSync } from "node:fs";
import { test, expect } from "../bridge/harness.mjs";
import { cliInvoke, sendShortcut } from "../lib/wire.mjs";
import { verifyPicture } from "../visual/picture.mjs";
import { dictate, WORDS } from "./flows.mjs";

async function openWords(sonojot, options = {}) {
  const page = await sonojot.open({ settings: { autoPaste: false, cleanupMode: "clean" }, ...options });
  await page.getByRole("navigation", { name: "Main navigation" }).getByRole("button", { name: "Words", exact: true }).click();
  await expect(page.getByRole("region", { name: "Your words" })).toBeVisible();
  const views = page.getByRole("group", { name: "Word views" });
  await expect(views.getByRole("button")).toHaveCount(2);
  await expect(views.getByRole("button", { name: /^Words \d+$/ })).toHaveAttribute("aria-pressed", "true");
  await expect(views.getByRole("button", { name: /^Review(?: \d+)?$/ })).toHaveAttribute("aria-pressed", "false");
  return page;
}

async function dictateOnce(sonojot) {
  const socket = sonojot.socket ?? (sonojot.socket = await sonojot.controlSocket());
  const delivery = await dictate(sonojot, { start: () => sendShortcut(socket, "press"), stop: () => sendShortcut(socket, "press") });
  return delivery.text;
}

test("add a replacement, then dictation writes it", async ({ sonojot }, testInfo) => {
  const page = await openWords(sonojot);
  expect(await dictateOnce(sonojot)).toBe("Please ask grock about the castrel launch.");
  const add = page.getByRole("textbox", { name: "Add a word" });
  await add.fill("grock → Grok");
  await add.press("Enter");
  await expect(page.getByRole("button", { name: "grock becomes Grok" })).toBeVisible();
  await expect(add).toHaveValue("");
  expect(sonojot.backend.vocabulary).toEqual([expect.objectContaining({ heard: "grock", written: "Grok", kind: "replace", enabled: true })]);
  expect(await dictateOnce(sonojot)).toBe("Please ask Grok about the castrel launch.");
  await add.blur(); // a focus ring is state, not layout
  await verifyPicture(page, testInfo, "words-one-replacement", {
    theme: "fog",
    regions: [{ name: "Your words card", locator: page.getByRole("region", { name: "Your words" }), within: { left: [0.1, 0.3], right: [0.8, 0.95] } }],
    mask: [page.locator(".sync-words")],
  });
});

test("ASCII arrow and a plain word (hint) are both accepted; duplicates are refused", async ({ sonojot }) => {
  const page = await openWords(sonojot, { vocabulary: [WORDS.grok] });
  const add = page.getByRole("textbox", { name: "Add a word" });
  await add.fill("castrel -> Kestrel");
  await add.press("Enter");
  await expect(page.getByRole("button", { name: "castrel becomes Kestrel" })).toBeVisible();
  await add.fill("Ostrava");
  await add.press("Enter");
  await expect(page.getByRole("button", { name: "Ostrava hint" })).toBeVisible();
  await add.fill("grock → Groq");
  await add.press("Enter");
  await expect(page.getByRole("alert").first()).toContainText("already saved");
  expect(sonojot.backend.vocabulary.map((e) => `${e.kind}:${e.heard}→${e.written}`)).toEqual([
    "replace:grock→Grok",
    "replace:castrel→Kestrel",
    "hint:Ostrava→Ostrava",
  ]);
  // A hint is not a replacement: only the two replacements change the text.
  expect(await dictateOnce(sonojot)).toBe("Please ask Grok about the Kestrel launch.");
});

test("edit a word's written form and add an alias", async ({ sonojot }) => {
  const page = await openWords(sonojot, { vocabulary: [WORDS.grok] });
  await page.getByRole("button", { name: "grock becomes Grok" }).click();
  await page.getByRole("textbox", { name: "Written", exact: true }).fill("Grok 5");
  await page.getByRole("textbox", { name: "Also hears" }).fill("castrel");
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await expect(page.getByRole("button", { name: "grock becomes Grok 5" })).toBeVisible();
  expect(sonojot.backend.vocabulary[0]).toMatchObject({ written: "Grok 5", aliases: expect.arrayContaining(["castrel"]) });
  expect(await dictateOnce(sonojot)).toBe("Please ask Grok 5 about the Grok 5 launch.");
});

test("turning a word off stops it applying; turning it on again restores it", async ({ sonojot }) => {
  const page = await openWords(sonojot, { vocabulary: [WORDS.grok] });
  await page.getByRole("button", { name: "grock becomes Grok" }).click();
  const toggle = page.getByRole("switch", { name: "Use this word" });
  await expect(toggle).toBeChecked();
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await expect(page.getByRole("button", { name: "grock becomes Grok" })).toContainText("Off");
  expect(sonojot.backend.vocabulary[0].enabled).toBe(false);
  expect(await dictateOnce(sonojot)).toBe("Please ask grock about the castrel launch.");
  await page.getByRole("button", { name: "grock becomes Grok" }).click();
  await page.getByRole("switch", { name: "Use this word" }).click();
  await page.getByRole("button", { name: "Done", exact: true }).click();
  expect(await dictateOnce(sonojot)).toBe("Please ask Grok about the castrel launch.");
});

test("delete asks first, and Cancel keeps the word", async ({ sonojot }) => {
  const page = await openWords(sonojot, { vocabulary: [WORDS.grok, WORDS.kestrel] });
  await page.getByRole("button", { name: "grock becomes Grok" }).click();
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("Delete this word?");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  expect(sonojot.backend.vocabulary).toHaveLength(2);
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Delete word" }).click();
  await expect(page.getByRole("button", { name: "grock becomes Grok" })).toHaveCount(0);
  expect(sonojot.backend.vocabulary.map((e) => e.id)).toEqual(["w-kestrel"]);
  expect(await dictateOnce(sonojot)).toBe("Please ask grock about the castrel launch.");
});

test("search filters the list", async ({ sonojot }) => {
  const page = await openWords(sonojot, { vocabulary: [WORDS.grok, WORDS.kestrel] });
  const search = page.getByRole("searchbox", { name: "Search words" });
  await search.fill("kest");
  await expect(page.getByRole("button", { name: "Kestrel hint" })).toBeVisible();
  await expect(page.getByRole("button", { name: "grock becomes Grok" })).toHaveCount(0);
  await search.fill("nothing-like-this");
  await expect(page.getByText("No matching words.")).toBeVisible();
});

test("export and import round-trip through the CLI channel and the window follows", async ({ sonojot }, testInfo) => {
  const page = await openWords(sonojot, { vocabulary: [WORDS.grok, WORDS.kestrel] });
  const cli = await sonojot.cliChannel();
  // Export.
  const exported = await cliInvoke(cli, "get_vocabulary");
  const file = testInfo.outputPath("words-export.json");
  writeFileSync(file, JSON.stringify(exported, null, 2));
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual([WORDS.grok, WORDS.kestrel]);
  // Import a list prepared elsewhere (one new word, one changed).
  const incoming = [
    { ...WORDS.grok, written: "Grok AI" },
    { id: "w-launch", kind: "replace", heard: "launch", written: "Launch Day", enabled: true, scope: null, aliases: ["launch"], context: [] },
  ];
  const saved = await cliInvoke(cli, "save_vocabulary", { entries: incoming });
  expect(saved).toEqual(incoming);
  // The Words page reloads the list when you come back to it.
  await sonojot.navigate({ tab: "dictation" });
  await sonojot.navigate({ tab: "words" });
  await expect(page.getByRole("button", { name: "grock becomes Grok AI" })).toBeVisible();
  await expect(page.getByRole("button", { name: "launch becomes Launch Day" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Kestrel hint" })).toHaveCount(0);
  expect(await dictateOnce(sonojot)).toBe("Please ask Grok AI about the castrel Launch Day.");
  // Re-export equals what was imported.
  expect(await cliInvoke(cli, "get_vocabulary")).toEqual(incoming);
});

test("a malformed import is refused and leaves the words unchanged", async ({ sonojot }) => {
  const page = await openWords(sonojot, { vocabulary: [WORDS.grok] });
  const cli = await sonojot.cliChannel();
  const net = await import("node:net");
  // A wire request with the wrong protocol version is refused by the channel.
  const reply = await new Promise((resolve, reject) => {
    const s = net.connect(cli, () => s.write(JSON.stringify({ version: 99, command: "save_vocabulary", args: { entries: [] } }) + "\n"));
    let data = "";
    s.on("data", (d) => (data += d));
    s.on("close", () => resolve(JSON.parse(data)));
    s.on("error", reject);
  });
  expect(reply.ok).toBe(false);
  expect(sonojot.backend.vocabulary).toHaveLength(1);
  // An entry without a written form is refused by the window's own check.
  await page.getByRole("button", { name: "grock becomes Grok" }).click();
  await page.getByRole("textbox", { name: "Written", exact: true }).fill("");
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await expect(page.getByRole("alert").first()).toContainText("Each entry needs both forms");
  expect(sonojot.backend.vocabulary[0].written).toBe("Grok");
});
