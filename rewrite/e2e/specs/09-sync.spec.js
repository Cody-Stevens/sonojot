// 9. Meeting and vocabulary sync between two computers. Each computer is its
// own browser context and simulated backend; they share a relay that stores
// only AES-256-GCM ciphertext. Covers account setup and the recovery code,
// adding a second computer, encrypted push and pull of words and meetings,
// conflict choices, a meeting deleted elsewhere, and the missing-meeting
// safeguard. An opt-in test runs the real sync server's own E2E suite.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test, expect } from "../bridge/harness.mjs";
import { verifyPicture } from "../visual/picture.mjs";
import { WORDS } from "./flows.mjs";

async function openAccount(device) {
  const page = await device.open({ syncEnabled: true });
  await page.getByRole("navigation", { name: "Main navigation" }).getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("main").getByRole("button", { name: /^Account and sync/ }).click();
  await expect(page.getByRole("heading", { name: "Account and sync" })).toBeVisible();
  return page;
}

/** First computer: sign up, create the key, save the recovery code. */
async function setUpFirst(device, testInfo) {
  const page = await openAccount(device);
  await page.getByRole("button", { name: "Set up sync" }).click();
  await page.getByRole("button", { name: "Create encryption key" }).click();
  const code = page.locator("output.recovery-code");
  await expect(code).toHaveText(/^[A-Z0-9]{4}(-[A-Z0-9]{4}){3}$/);
  const recovery = (await code.textContent()).trim();
  if (testInfo) await verifyPicture(page, testInfo, "sync-recovery-code", { theme: "fog", baseline: false, mask: [code] });
  await page.getByRole("button", { name: "Done" }).isDisabled();
  await page.getByRole("checkbox", { name: "I saved my recovery code" }).check();
  await page.getByRole("button", { name: "Done" }).click();
  await expect(page.locator("output.recovery-code")).toHaveCount(0);
  expect(device.backend.sync.status()).toMatchObject({ signedIn: true, unlocked: true, recoveryPending: false });
  return { page, recovery };
}

/** Second computer: sign in, then unlock with the recovery code. */
async function addSecond(device, recovery) {
  const page = await openAccount(device);
  await page.getByRole("button", { name: "Add this computer" }).click();
  await page.getByRole("button", { name: "Use recovery code instead" }).click();
  await page.getByLabel("Recovery code").fill(recovery);
  await page.getByRole("button", { name: "Unlock" }).click();
  await expect.poll(() => device.backend.sync.status().unlocked).toBe(true);
  return page;
}

async function syncNowFromWords(page) {
  await page.getByRole("navigation", { name: "Main navigation" }).getByRole("button", { name: "Words", exact: true }).click();
  await page.getByRole("button", { name: "Sync now" }).click();
  await expect(page.locator(".sync-words")).toContainText("Synced");
}

test("a wrong recovery code is refused and the computer stays locked", async ({ sonojot }) => {
  await setUpFirst(sonojot);
  const b = await sonojot.device("device-b");
  const page = await openAccount(b);
  await page.getByRole("button", { name: "Add this computer" }).click();
  await page.getByRole("button", { name: "Use recovery code instead" }).click();
  // Log every error the screen shows, however briefly.
  await page.evaluate(() => {
    window.__alerts = [];
    new MutationObserver(() => {
      for (const el of document.querySelectorAll("[role=alert]")) {
        const text = el.textContent.trim();
        if (text && !window.__alerts.includes(text)) window.__alerts.push(text);
      }
    }).observe(document.body, { subtree: true, childList: true, characterData: true });
  });
  await page.getByLabel("Recovery code").fill("AAAA-BBBB-CCCC-DDDD");
  await page.getByRole("button", { name: "Unlock" }).click();
  // The refusal is the end of the attempt: the screen does not reload after it.
  await expect.poll(() => b.backend.calls.filter((c) => c.args?.operation === "recovery_use").length).toBe(1);
  await expect(page.getByRole("alert").first()).toContainText("doesn't match");
  expect(b.backend.sync.status().unlocked).toBe(false);
  await expect(page.getByLabel("Recovery code")).toHaveValue("");
  const shown = await page.evaluate(() => window.__alerts);
  test.info().annotations.push({ type: "alerts", description: JSON.stringify(shown) });
  expect(shown.some((t) => t.includes("doesn't match")), "the refusal reached the screen").toBe(true);
});

// Found by this harness: reloading after a refused code cleared its error.
test("a wrong recovery code's error stays on screen", async ({ sonojot }) => {
  await setUpFirst(sonojot);
  const b = await sonojot.device("device-b");
  const page = await openAccount(b);
  await page.getByRole("button", { name: "Add this computer" }).click();
  await page.getByRole("button", { name: "Use recovery code instead" }).click();
  await page.getByLabel("Recovery code").fill("AAAA-BBBB-CCCC-DDDD");
  await page.getByRole("button", { name: "Unlock" }).click();
  await expect(page.getByRole("alert").first()).toContainText("doesn't match", { timeout: 3000 });
});

test("words added on one computer arrive on the other, and the server only holds ciphertext", async ({ sonojot }, testInfo) => {
  const { page: a, recovery } = await setUpFirst(sonojot, testInfo);
  sonojot.backend.vocabulary = [WORDS.grok, WORDS.kestrel];
  await syncNowFromWords(a);
  const relay = sonojot.relay;
  const dump = relay.dump();
  for (const secret of ["Kestrel", "grock", "Grok", "Design review", "March timeline", recovery]) expect(dump).not.toContain(secret);
  expect(relay.requests.filter((r) => r.operation === "push").map((r) => r.detail)).toEqual(
    expect.arrayContaining(["word/w-grok", "word/w-kestrel", "meeting/meeting-one", "meeting/meeting-outage"]),
  );

  const b = await sonojot.device("device-b");
  const bPage = await addSecond(b, recovery);
  await syncNowFromWords(bPage);
  await expect(bPage.getByRole("button", { name: "grock becomes Grok" })).toBeVisible();
  await expect(bPage.getByRole("button", { name: "Kestrel hint" })).toBeVisible();
  expect(b.backend.vocabulary.map((w) => w.id).sort()).toEqual(["w-grok", "w-kestrel"]);
  // And the word works on B's dictation.
  expect(b.backend.vocabulary.find((w) => w.id === "w-grok").written).toBe("Grok");
  await verifyPicture(bPage, testInfo, "words-after-sync", { theme: "fog", baseline: false });
});

test("a word deleted on one computer is deleted on the other", async ({ sonojot }) => {
  const { page: a, recovery } = await setUpFirst(sonojot);
  sonojot.backend.vocabulary = [WORDS.grok, WORDS.kestrel];
  await syncNowFromWords(a);
  const b = await sonojot.device("device-b");
  const bPage = await addSecond(b, recovery);
  await syncNowFromWords(bPage);
  // Delete on A through the window.
  await a.getByRole("button", { name: "Kestrel hint" }).click();
  await a.getByRole("button", { name: "Delete", exact: true }).click();
  await a.getByRole("dialog").getByRole("button", { name: "Delete word" }).click();
  await a.getByRole("button", { name: "Sync now" }).click();
  await expect.poll(() => sonojot.relay.requests.some((r) => r.device === "device-a" && r.detail === "word/w-kestrel" && r.operation === "push")).toBe(true);
  await bPage.getByRole("button", { name: "Sync now" }).click();
  await expect(bPage.getByRole("button", { name: "Kestrel hint" })).toHaveCount(0);
  expect(b.backend.vocabulary.map((w) => w.id)).toEqual(["w-grok"]);
});

test("a word edited on both computers asks which version to keep", async ({ sonojot }) => {
  const { page: a, recovery } = await setUpFirst(sonojot);
  sonojot.backend.vocabulary = [WORDS.grok];
  await syncNowFromWords(a);
  const b = await sonojot.device("device-b");
  const bPage = await addSecond(b, recovery);
  await syncNowFromWords(bPage);
  sonojot.backend.vocabulary = [{ ...WORDS.grok, written: "Grok (A)" }];
  await a.getByRole("button", { name: "Sync now" }).click();
  await expect.poll(() => sonojot.relay.requests.filter((r) => r.detail === "word/w-grok").length).toBe(2);
  b.backend.vocabulary = [{ ...WORDS.grok, written: "Grok (B)" }];
  await bPage.getByRole("button", { name: "Sync now" }).click();
  const conflict = bPage.locator(".sync-conflict");
  await expect(conflict).toContainText("Edited on two devices: grock. Your version: Grok (B)");
  await conflict.getByRole("button", { name: "Use this device’s version" }).click();
  await expect(conflict).toHaveCount(0);
  await a.getByRole("button", { name: "Sync now" }).click();
  await expect.poll(() => sonojot.backend.vocabulary[0]?.written).toBe("Grok (B)");
});

test.describe("meetings", () => {
  async function twoComputers(sonojot) {
    const { page: a, recovery } = await setUpFirst(sonojot);
    await syncNowFromWords(a);
    const b = await sonojot.device("device-b");
    const bPage = await addSecond(b, recovery);
    await syncNowFromWords(bPage);
    return { a, b, bPage };
  }
  const openMeeting = async (page, title) => {
    await page.getByRole("navigation", { name: "Main navigation" }).getByRole("button", { name: "Meetings", exact: true }).click();
    await page.getByRole("button", { name: new RegExp(title) }).first().click();
    await expect(page.locator(".meeting-heading")).toBeVisible();
  };

  test("a meeting recorded on one computer appears on the other", async ({ sonojot }) => {
    const { a, b, bPage } = await twoComputers(sonojot);
    sonojot.backend.addSyncedMeeting({ id: "meeting-new", title: "Vendor call", createdAt: "2026-11-19T15:00:00Z", durationSeconds: 120, source: "both", transcript: "[0:01] You: Shipping Friday.", notes: "- Ship Friday", speakerCount: 1 });
    await a.getByRole("button", { name: "Sync now" }).click();
    await expect.poll(() => sonojot.relay.requests.some((r) => r.detail === "meeting/meeting-new")).toBe(true);
    expect(sonojot.relay.dump()).not.toContain("Vendor call");
    await bPage.getByRole("button", { name: "Sync now" }).click();
    await openMeeting(bPage, "Vendor call");
    await expect(bPage.getByRole("region", { name: "Meeting notes" })).toContainText("Ship Friday");
    await expect(bPage.getByRole("button", { name: "Sync: Synced" })).toBeVisible();
    expect(b.backend.meetings.find((m) => m.id === "meeting-new").hasAudio).toBe(false);
  });

  test("a title changed on both computers asks for a choice", async ({ sonojot }) => {
    const { a, b, bPage } = await twoComputers(sonojot);
    sonojot.backend.patchMeeting("meeting-one", { title: "Design review (from A)" });
    await a.getByRole("button", { name: "Sync now" }).click();
    await expect.poll(() => sonojot.relay.requests.filter((r) => r.detail === "meeting/meeting-one").length).toBe(2);
    b.backend.patchMeeting("meeting-one", { title: "Design review (from B)" });
    await bPage.getByRole("button", { name: "Sync now" }).click();
    await openMeeting(bPage, "Design review");
    await bPage.getByRole("button", { name: "Sync: Needs a choice" }).click();
    const sync = bPage.getByLabel("Meeting sync");
    await expect(sync).toContainText("Meeting details changed on two devices");
    await expect(sync).toContainText('title: "Design review (from B)"');
    // The synced value is shown until you choose.
    expect(b.backend.meetings.find((m) => m.id === "meeting-one").title).toBe("Design review (from A)");
    await sync.getByRole("button", { name: "Use this value" }).click();
    await expect(sync).not.toContainText("Meeting details changed on two devices");
    expect(b.backend.meetings.find((m) => m.id === "meeting-one").title).toBe("Design review (from B)");
    await bPage.keyboard.press("Escape");
    await syncNowFromWords(bPage);
    await a.getByRole("button", { name: "Sync now" }).click();
    await expect.poll(() => sonojot.backend.meetings.find((m) => m.id === "meeting-one").title).toBe("Design review (from B)");
  });

  test("a meeting deleted elsewhere is kept here until you choose", async ({ sonojot }) => {
    const { a, b, bPage } = await twoComputers(sonojot);
    sonojot.backend.removeMeeting("meeting-outage");
    await a.getByRole("button", { name: "Sync now" }).click();
    await expect.poll(() => sonojot.relay.requests.some((r) => r.detail === "meeting/meeting-outage (deleted)")).toBe(true);
    await bPage.getByRole("button", { name: "Sync now" }).click();
    // Nothing was deleted silently.
    expect(b.backend.meetings.some((m) => m.id === "meeting-outage")).toBe(true);
    await openMeeting(bPage, "Client call");
    await bPage.getByRole("button", { name: "Sync: Needs a choice" }).click();
    const sync = bPage.getByLabel("Meeting sync");
    await expect(sync).toContainText("no longer available from sync");
    await sync.getByRole("button", { name: "Keep on this computer", exact: true }).click();
    await expect(sync).toContainText("Kept on this computer");
    expect(b.backend.meetings.some((m) => m.id === "meeting-outage")).toBe(true);
  });

  test("missing meetings need an explicit choice; keeping them deletes nothing", async ({ sonojot }, testInfo) => {
    const { a, b, bPage } = await twoComputers(sonojot);
    b.backend.sync.markMissing("meeting-one");
    await bPage.getByRole("button", { name: "Sync now" }).click();
    const notice = bPage.getByText("1 meetings are missing on this computer");
    await expect(notice).toBeVisible();
    await verifyPicture(bPage, testInfo, "sync-missing-meetings", { theme: "fog", baseline: false });
    await bPage.getByRole("button", { name: "Keep them on other devices" }).click();
    await expect(notice).toHaveCount(0);
    const tombstones = sonojot.relay.requests.filter((r) => String(r.detail).includes("deleted"));
    expect(tombstones).toEqual([]);
    await a.getByRole("button", { name: "Sync now" }).click();
    expect(sonojot.backend.meetings.some((m) => m.id === "meeting-one")).toBe(true);
  });

  test("Delete them everywhere asks first", async ({ sonojot }) => {
    const { b, bPage } = await twoComputers(sonojot);
    b.backend.sync.markMissing("meeting-one");
    await bPage.getByRole("button", { name: "Sync now" }).click();
    await bPage.getByRole("button", { name: "Delete them everywhere" }).click();
    const dialog = bPage.getByRole("dialog");
    await expect(dialog).toContainText("Delete missing meetings everywhere?");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(bPage.getByText("1 meetings are missing on this computer")).toBeVisible();
  });
});

// Optional: the real sync server's end-to-end suite (Miniflare + the Rust
// sync engine). Needs sync-server dependencies and cargo; opt in with
// SONOJOT_E2E_SYNC_SERVER=1.
test("integration: local sync-server end-to-end suite", async () => {
  test.skip(process.env.SONOJOT_E2E_SYNC_SERVER !== "1", "Set SONOJOT_E2E_SYNC_SERVER=1 to run the local sync-server suite.");
  test.setTimeout(30 * 60_000);
  const server = fileURLToPath(new URL("../../../sync-server/", import.meta.url));
  test.skip(!existsSync(`${server}node_modules`), "Run npm ci in sync-server first.");
  const result = spawnSync(process.platform === "win32" ? "npm.cmd" : "npm", ["run", "test:e2e"], { cwd: server, encoding: "utf8", timeout: 29 * 60_000, shell: process.platform === "win32" });
  expect(result.status, `${result.stdout}\n${result.stderr}`.slice(-4000)).toBe(0);
});
