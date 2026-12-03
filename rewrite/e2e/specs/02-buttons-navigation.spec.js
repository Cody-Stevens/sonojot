// 2. Buttons and navigation: every rail tab, settings door and stage, the
// dictation and meeting chips, toggles, segmented choices, dropdowns,
// sheets and confirmations, copy and export actions, window controls and
// the screen tab's own buttons are clicked and their resulting state checked
// in the window and in the simulated backend.
import { existsSync, readFileSync } from "node:fs";
import { test, expect } from "../bridge/harness.mjs";
import { sendShortcut } from "../lib/wire.mjs";
import { stats } from "../lib/png.mjs";
import { capture } from "../visual/picture.mjs";
import { openFold } from "../../src/tests/app-helpers.js";
import { expectCurrentTab, mainHeading } from "./flows.mjs";

const rail = (page) => page.getByRole("navigation", { name: "Main navigation" });
const saved = (sonojot) => sonojot.page.evaluate(() => window.__testSnapshot().settings);

test("every rail tab opens its page and is marked current", async ({ sonojot }) => {
  const page = await sonojot.open();
  const expected = { Dictation: "Dictation", Meetings: "Meetings", Words: "Words", Settings: "Settings" };
  for (const [tab, heading] of Object.entries(expected)) {
    await rail(page).getByRole("button", { name: tab, exact: true }).click();
    await expectCurrentTab(page, tab);
    await expect(mainHeading(page)).toHaveText(heading);
    for (const other of Object.keys(expected).filter((t) => t !== tab))
      await expect(rail(page).getByRole("button", { name: other, exact: true })).not.toHaveAttribute("aria-current", "page");
  }
});

test("every settings door opens its stage and Back returns", async ({ sonojot }) => {
  const page = await sonojot.open({ syncEnabled: true });
  const doors = [
    ["Dictation", "Dictation"],
    ["Meetings", "Meetings"],
    ["Look and startup", "Look and startup"],
    ["Account and sync", "Account and sync"],
    ["Updates", "Updates"],
    ["Help", "Help"],
  ];
  for (const [door, heading] of doors) {
    await rail(page).getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByRole("main").getByRole("button", { name: new RegExp(`^${door}`) }).click();
    await expect(page.getByRole("main").getByRole("heading", { level: 1, name: heading })).toBeVisible();
    await page.getByRole("button", { name: "Back to Settings" }).click();
    await expect(mainHeading(page)).toHaveText("Settings");
  }
  // Advanced holds Memory and On disk.
  for (const stage of ["Memory", "On disk"]) {
    const fold = await openFold(page.getByRole("main"), /^\s*Advanced/);
    await fold.getByRole("button", { name: new RegExp(`^${stage}`) }).first().click();
    await expect(page.getByRole("button", { name: "Back to Settings" })).toBeVisible();
    await page.getByRole("button", { name: "Back to Settings" }).click();
  }
});

test("dictation and meeting chips open their stages", async ({ sonojot }) => {
  const page = await sonojot.open();
  for (const [chip, heading] of [["Shortcut and mic", "Shortcut and mic"], ["Speech", "Speech"], ["Cleanup", "Cleanup"], ["Paste and history", /Paste|Output/]]) {
    await page.getByRole("group", { name: "Dictation settings" }).getByRole("button", { name: new RegExp(`^${chip}`) }).click();
    await expect(page.getByRole("main").getByRole("heading", { level: 1 })).toHaveText(heading);
    await page.getByRole("button", { name: "Back to Dictation" }).click();
    await expect(mainHeading(page)).toHaveText("Dictation");
  }
  await rail(page).getByRole("button", { name: "Meetings", exact: true }).click();
  for (const chip of ["Sources, speech and speakers", "Notes"]) {
    await page.getByRole("group", { name: "Meeting settings" }).getByRole("button", { name: new RegExp(`^${chip}`) }).click();
    await expect(page.getByRole("button", { name: "Back to Meetings" })).toBeVisible();
    await page.getByRole("button", { name: "Back to Meetings" }).click();
    await expect(mainHeading(page)).toHaveText("Meetings");
  }
});

test("a toggle flips, saves and keeps its state after leaving the page", async ({ sonojot }) => {
  const page = await sonojot.open({ settings: { audioCues: true } });
  await sonojot.navigate({ tab: "dictation", stage: "input" });
  const cues = page.getByRole("switch", { name: "Sound cues" });
  await expect(cues).toBeChecked();
  await cues.click();
  await expect(cues).not.toBeChecked();
  expect((await saved(sonojot)).audioCues).toBe(false);
  await rail(page).getByRole("button", { name: "Words", exact: true }).click();
  await sonojot.navigate({ tab: "dictation", stage: "input" });
  await expect(page.getByRole("switch", { name: "Sound cues" })).not.toBeChecked();
});

test("segmented choices are exclusive and saved", async ({ sonojot }) => {
  const page = await sonojot.open();
  await sonojot.navigate({ tab: "dictation", stage: "trust" });
  const group = page.getByRole("group", { name: "How many marks" });
  await group.getByRole("button", { name: "Fewer" }).click();
  await expect(group.getByRole("button", { name: "Fewer" })).toHaveAttribute("aria-pressed", "true");
  await expect(group.getByRole("button", { name: "Balanced" })).toHaveAttribute("aria-pressed", "false");
  expect((await saved(sonojot)).trust.sensitivity).toBe("fewer");
  const style = page.getByRole("group", { name: "Mark style" });
  await style.getByRole("button", { name: "Dotted underline" }).click();
  expect((await saved(sonojot)).trust.markStyle).toBe("dots");
});

test("a dropdown opens, chooses, closes and saves; Escape leaves it unchanged", async ({ sonojot }) => {
  const page = await sonojot.open({ settings: { hotkeyMode: "toggle" } });
  await sonojot.navigate({ tab: "dictation", stage: "input" });
  const picker = page.locator(".picker").getByRole("button", { name: "Stops when", exact: true });
  await picker.click();
  const list = page.getByRole("listbox", { name: "Stops when" });
  await expect(list).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(list).toHaveCount(0);
  expect((await saved(sonojot)).hotkeyMode).toBe("toggle");
  await picker.click();
  await list.getByRole("option", { name: "I let go (hold to talk)" }).click();
  await expect(list).toHaveCount(0);
  await expect(picker).toContainText("I let go (hold to talk)");
  expect((await saved(sonojot)).hotkeyMode).toBe("hold");
  // The choice is live: a held shortcut now records until release.
  const socket = await sonojot.controlSocket();
  await sendShortcut(socket, "press");
  await sonojot.waitForState("listening");
  await sendShortcut(socket, "release");
  await sonojot.waitForState("idle");
});

test("the theme switch repaints the window from Fog paper to Basalt", async ({ sonojot }) => {
  const page = await sonojot.open({ settings: { theme: "fog" } });
  await sonojot.navigate({ tab: "settings", stage: "look" });
  const before = stats(await capture(page)).luminance;
  await page.getByRole("group", { name: "Theme" }).getByRole("button", { name: "Slate" }).click();
  await expect(page.getByRole("group", { name: "Theme" }).getByRole("button", { name: "Slate" })).toHaveAttribute("aria-pressed", "true");
  await expect.poll(async () => stats(await capture(page)).luminance).toBeLessThan(before - 0.3);
  expect((await saved(sonojot)).theme).toBe("slate");
});

test("sheets open and close by button and Escape; a delete confirmation can be cancelled", async ({ sonojot }) => {
  const page = await sonojot.open({}, { path: "/?page=meetings" });
  await page.getByRole("button", { name: /Design review/ }).first().click();
  await page.getByRole("button", { name: "Meeting options" }).click();
  const sheet = page.getByRole("dialog", { name: "Meeting", exact: true });
  await expect(sheet).toBeVisible();
  await sheet.getByRole("button", { name: "Close sheet" }).click();
  await expect(sheet).toHaveCount(0);
  await page.getByRole("button", { name: "Meeting options" }).click();
  await expect(sheet).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(sheet).toHaveCount(0);
  // Delete asks first; Cancel keeps the meeting.
  await page.getByRole("button", { name: "Meeting options" }).click();
  await sheet.getByRole("button", { name: /^Delete/ }).click();
  const confirm = page.getByRole("dialog").filter({ hasText: /Delete/ }).last();
  await expect(confirm).toBeVisible();
  await confirm.getByRole("button", { name: "Cancel" }).click();
  expect(sonojot.backend.meetings.some((m) => m.title === "Design review")).toBe(true);
});

test("copy and export actions deliver real text and files", async ({ sonojot }) => {
  const page = await sonojot.open();
  const row = page.getByRole("button", { name: "Open dictation: First, keep Grok 4.6." });
  await row.hover();
  await page.getByRole("button", { name: "Copy", exact: true }).first().click();
  await expect.poll(() => sonojot.backend.clipboard).toBe("First, keep Grok 4.6.");
  await page.evaluate(() => window.__testDialogSave("C:/Exports/first.md"));
  await page.getByRole("button", { name: "Export .md" }).first().click();
  await expect.poll(() => sonojot.backend.deliveries.find((d) => d.kind === "export")).toBeTruthy();
  const exported = sonojot.backend.deliveries.find((d) => d.kind === "export");
  expect(existsSync(exported.file)).toBe(true);
  expect(readFileSync(exported.file, "utf8")).toBe("First, keep Grok 4.6.\n");
  // Meeting export from the list.
  await rail(page).getByRole("button", { name: "Meetings", exact: true }).click();
  await page.evaluate(() => window.__testDialogSave("C:/Exports/client-call.md"));
  // Row actions appear on hover.
  const slip = page.getByRole("article").filter({ hasText: "Client call" });
  await slip.hover();
  await slip.getByRole("button", { name: "Export" }).click();
  await expect.poll(() => sonojot.backend.meetingDomain.exports.length).toBe(1);
  expect(readFileSync(sonojot.backend.meetingDomain.exports[0].file, "utf8")).toContain("# Client call");
});

test("window controls respond", async ({ sonojot }) => {
  const page = await sonojot.open();
  await page.getByRole("button", { name: "Maximize window" }).click();
  await expect(page.getByRole("button", { name: "Restore window" })).toBeVisible();
  await page.getByRole("button", { name: "Restore window" }).click();
  await expect(page.getByRole("button", { name: "Maximize window" })).toBeVisible();
  await page.getByRole("button", { name: "Minimize window" }).click();
  const calls = await page.evaluate(() => window.__testCalls.map((c) => c.command));
  expect(calls).toEqual(expect.arrayContaining(["plugin:window|toggle_maximize", "plugin:window|minimize"]));
});

test("screen tab: open, Open app, Hide", async ({ sonojot }) => {
  await sonojot.open();
  const tab = await sonojot.openScreenTab();
  const lip = tab.getByRole("button", { name: "Open dictation controls" });
  await expect(lip).toHaveAttribute("aria-expanded", "false");
  await lip.click();
  await expect(lip).toHaveAttribute("aria-expanded", "true");
  await tab.getByRole("button", { name: "Open app" }).click();
  await expect.poll(() => tab.evaluate(() => window.__testCalls.some((c) => c.command === "show_page" || c.command === "set_screen_tab"))).toBe(true);
  await lip.click();
  if ((await lip.getAttribute("aria-expanded")) === "false") await lip.click();
  await tab.getByRole("button", { name: "Hide" }).click();
  await expect.poll(() => tab.evaluate(() => window.__testCalls.filter((c) => c.command === "set_screen_tab").at(-1)?.args.visible)).toBe(false);
});
