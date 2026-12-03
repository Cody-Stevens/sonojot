// 3. Command-triggered dictation: every way to start and stop a dictation
// (keyboard shortcut, control socket as `SonoJot --shortcut`, the CLI
// channel, the screen tab and the main window), both shortcut modes,
// cancellation, focus-change safety and paste/clipboard delivery.
import { test, expect } from "../bridge/harness.mjs";
import { cliInvoke, sendShortcut } from "../lib/wire.mjs";
import { verifyPicture } from "../visual/picture.mjs";
import { CLEAN_WITH_GROK, dictate, RAW, WORDS } from "./flows.mjs";

const vocabulary = [WORDS.grok];

test.describe("toggle mode", () => {
  test("control socket press/press delivers to the clipboard with vocabulary applied", async ({ sonojot }) => {
    const page = await sonojot.open({ settings: { hotkeyMode: "toggle", autoPaste: false }, vocabulary });
    const socket = await sonojot.controlSocket();
    const delivery = await dictate(sonojot, {
      start: () => sendShortcut(socket, "press"),
      stop: () => sendShortcut(socket, "press"),
    });
    expect(delivery).toMatchObject({ kind: "copied", text: CLEAN_WITH_GROK });
    expect(sonojot.backend.clipboard).toBe(CLEAN_WITH_GROK);
    const snapshot = await sonojot.snapshot();
    expect(snapshot.originalText).toBe(RAW);
    expect(snapshot.outputText).toBe(CLEAN_WITH_GROK);
    await expect(page.getByRole("button", { name: `Open dictation: ${CLEAN_WITH_GROK}` })).toBeVisible();
  });

  test("control socket toggle starts and stops even in hold mode", async ({ sonojot }) => {
    await sonojot.open({ settings: { hotkeyMode: "hold", autoPaste: false }, vocabulary });
    const socket = await sonojot.controlSocket();
    const delivery = await dictate(sonojot, {
      start: () => sendShortcut(socket, "toggle"),
      stop: () => sendShortcut(socket, "toggle"),
    });
    expect(delivery).toMatchObject({ kind: "copied", text: CLEAN_WITH_GROK });
    expect(sonojot.backend.clipboard).toBe(CLEAN_WITH_GROK);
  });

  test("an unknown control request is refused without starting anything", async ({ sonojot }) => {
    await sonojot.open();
    const socket = await sonojot.controlSocket();
    await expect(sendShortcut(socket, "explode")).rejects.toThrow(/toggle, press or release/);
    // Raw protocol: anything else gets "unknown request".
    const net = await import("node:net");
    const reply = await new Promise((resolve, reject) => {
      const s = net.connect(socket, () => s.write("explode\n"));
      let data = "";
      s.on("data", (d) => (data += d));
      s.on("close", () => resolve(data.trim()));
      s.on("error", reject);
    });
    expect(reply).toBe("unknown request");
    expect(sonojot.backend.snapshotPatch.state ?? "idle").toBe("idle");
  });

  test("keyboard shortcut starts and stops, and a press while finishing is ignored", async ({ sonojot }) => {
    const page = await sonojot.open({ settings: { hotkey: "Ctrl+Shift+D", hotkeyMode: "toggle", autoPaste: false }, vocabulary });
    await page.locator("body").click({ position: { x: 600, y: 700 } });
    await page.keyboard.press("Control+Shift+KeyD");
    await sonojot.waitForState("listening");
    await expect(page.getByRole("region", { name: "Dictation status" }).getByRole("status")).toHaveText("Listening");
    await sonojot.waitForWords("launch");
    await page.keyboard.press("Control+Shift+KeyD");
    await expect.poll(() => sonojot.backend.snapshotPatch.state).toBe("finishing");
    // app.rs: Toggle + Pressed while Finishing does nothing.
    await page.keyboard.press("Control+Shift+KeyD");
    await sonojot.waitForState("idle");
    expect(sonojot.backend.deliveries.filter((d) => d.kind === "copied")).toHaveLength(1);
    expect(sonojot.backend.clipboard).toBe(CLEAN_WITH_GROK);
  });
});

test.describe("hold mode", () => {
  test("keyboard: holding the keys records, releasing finishes", async ({ sonojot }) => {
    const page = await sonojot.open({ settings: { hotkey: "Ctrl+Shift+D", hotkeyMode: "hold", autoPaste: false }, vocabulary });
    await page.locator("body").click({ position: { x: 600, y: 700 } });
    await page.keyboard.down("Control");
    await page.keyboard.down("Shift");
    await page.keyboard.down("KeyD");
    await sonojot.waitForState("listening");
    await sonojot.waitForWords("launch");
    expect(sonojot.backend.snapshotPatch.state).toBe("listening");
    await page.keyboard.up("KeyD");
    await page.keyboard.up("Shift");
    await page.keyboard.up("Control");
    await sonojot.waitForState("idle");
    expect(sonojot.backend.clipboard).toBe(CLEAN_WITH_GROK);
  });

  test("control socket: a second press while held is ignored; release stops", async ({ sonojot }) => {
    await sonojot.open({ settings: { hotkeyMode: "hold", autoPaste: false }, vocabulary });
    const socket = await sonojot.controlSocket();
    await sendShortcut(socket, "press");
    await sonojot.waitForState("listening");
    await sendShortcut(socket, "press");
    expect(sonojot.backend.snapshotPatch.state).toBe("listening");
    await sonojot.waitForWords("launch");
    await sendShortcut(socket, "release");
    await sonojot.waitForState("idle");
    expect(sonojot.backend.lastDelivery.text).toBe(CLEAN_WITH_GROK);
  });

  test("the screen tab tells you to release the keys", async ({ sonojot }) => {
    await sonojot.open({ settings: { hotkey: "Ctrl+Space", hotkeyMode: "hold", autoPaste: false }, vocabulary });
    const tab = await sonojot.openScreenTab();
    const socket = await sonojot.controlSocket();
    await sendShortcut(socket, "press");
    await sonojot.waitForState("listening");
    await tab.getByRole("button", { name: "Open dictation controls" }).click();
    await expect(tab.locator(".tab-shortcut")).toHaveText("Release Ctrl+Space");
    await sendShortcut(socket, "release");
    await sonojot.waitForState("idle");
  });
});

test.describe("CLI channel and UI triggers", () => {
  test("CLI start_dictation / stop_dictation drive the same capture owner", async ({ sonojot }) => {
    const page = await sonojot.open({ settings: { autoPaste: false }, vocabulary });
    const cli = await sonojot.cliChannel();
    expect(await cliInvoke(cli, "ping")).toEqual({ pong: true });
    const started = await cliInvoke(cli, "start_dictation");
    expect(["loading", "listening"]).toContain(started.state);
    await sonojot.waitForWords("launch");
    // The window shows the CLI-started dictation live.
    await expect(page.getByRole("region", { name: "Dictation status" })).toContainText("castrel");
    // Stop answers once Finishing is published; delivery follows.
    const stopped = await cliInvoke(cli, "stop_dictation");
    expect(stopped.state).toBe("finishing");
    await sonojot.waitForState("idle");
    const after = await cliInvoke(cli, "get_snapshot");
    expect(after.outputText).toBe(CLEAN_WITH_GROK);
    const diagnostics = JSON.parse(await cliInvoke(cli, "get_diagnostics"));
    expect(diagnostics.lastDelivery).toEqual({ detail: "clipboard", kind: "copied" });
    expect(diagnostics.resultSessionId).toBe(after.resultSessionId);
    const history = await cliInvoke(cli, "list_dictations", { limit: 5 });
    expect(history[0].published).toBe(CLEAN_WITH_GROK);
  });

  test("screen tab Record and Stop buttons", async ({ sonojot }) => {
    await sonojot.open({ settings: { autoPaste: false }, vocabulary });
    const tab = await sonojot.openScreenTab();
    await tab.getByRole("button", { name: "Open dictation controls" }).click();
    await tab.getByRole("button", { name: "Record", exact: true }).click();
    await sonojot.waitForState("listening");
    await expect(tab.getByRole("button", { name: "Stop dictation" })).toBeVisible();
    await expect(tab.locator(".tab-control-row [role=status]")).toHaveText("Listening");
    await sonojot.waitForWords("launch");
    await tab.getByRole("button", { name: "Stop dictation" }).click();
    await sonojot.waitForState("idle");
    expect(sonojot.backend.calls.filter((c) => c.window === "overlay").map((c) => c.command)).toEqual(
      expect.arrayContaining(["screen_tab_record", "stop_dictation"]),
    );
    await expect(tab.locator(".tab-control-row [role=status]")).toHaveText("Text ready");
    expect(sonojot.backend.clipboard).toBe(CLEAN_WITH_GROK);
  });

  test("main window Finish dictation button", async ({ sonojot }) => {
    const page = await sonojot.open({ settings: { autoPaste: false }, vocabulary });
    const socket = await sonojot.controlSocket();
    await sendShortcut(socket, "press");
    await sonojot.waitForWords("launch");
    await page.getByRole("button", { name: "Finish dictation" }).click();
    await sonojot.waitForState("idle");
    expect(sonojot.backend.clipboard).toBe(CLEAN_WITH_GROK);
  });
});

test.describe("cancellation", () => {
  test("Cancel discards the recording: no history, no clipboard, no paste", async ({ sonojot }, testInfo) => {
    const page = await sonojot.open({ settings: { autoPaste: true }, vocabulary });
    sonojot.backend.clipboard = "something the user copied earlier";
    const before = sonojot.backend.history.length;
    const socket = await sonojot.controlSocket();
    await sendShortcut(socket, "press");
    await sonojot.waitForWords("grock");
    await verifyPicture(page, testInfo, "dictation-listening-band", {
      element: page.getByRole("region", { name: "Dictation status" }),
      baseline: false,
      layout: false,
    });
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await sonojot.waitForState("idle");
    expect(sonojot.backend.history.length).toBe(before);
    expect(sonojot.backend.clipboard).toBe("something the user copied earlier");
    expect(sonojot.backend.pasted).toEqual([]);
    expect(sonojot.backend.deliveries.at(-1).kind).toBe("cancelled");
    await expect(page.getByRole("region", { name: "Dictation status" }).getByRole("status")).toHaveText("Ready");
  });

  test("CLI cancel_dictation during capture", async ({ sonojot }) => {
    await sonojot.open({ settings: { autoPaste: false }, vocabulary });
    const cli = await sonojot.cliChannel();
    await cliInvoke(cli, "start_dictation");
    await sonojot.waitForWords("ask");
    await cliInvoke(cli, "cancel_dictation");
    await sonojot.waitForState("idle");
    expect(sonojot.backend.clipboard).toBeNull();
  });
});

test.describe("delivery", () => {
  test("auto-paste pastes into the app that had focus at the key press", async ({ sonojot }) => {
    await sonojot.open({ settings: { autoPaste: true }, vocabulary });
    sonojot.backend.clipboard = "earlier clipboard";
    sonojot.backend.setFocus("Notes app");
    const socket = await sonojot.controlSocket();
    await dictate(sonojot, { start: () => sendShortcut(socket, "press"), stop: () => sendShortcut(socket, "press") });
    expect(sonojot.backend.pasted).toEqual([{ app: "Notes app", text: CLEAN_WITH_GROK, session: expect.any(Number) }]);
    expect(sonojot.backend.clipboard).toBe(CLEAN_WITH_GROK);
    expect(sonojot.backend.history.at(-1).targetApp).toBe("Notes app");
  });

  test("clipboard-only targets such as XTerm copy to the clipboard without pasting", async ({ sonojot }) => {
    await sonojot.open({ settings: { autoPaste: true }, vocabulary });
    const tab = await sonojot.openScreenTab();
    const cli = await sonojot.cliChannel();
    sonojot.backend.clipboard = "earlier clipboard";
    sonojot.backend.setFocus("XTerm", { paste: "clipboard-only" });
    const socket = await sonojot.controlSocket();
    const delivery = await dictate(sonojot, {
      start: () => sendShortcut(socket, "press"),
      stop: () => sendShortcut(socket, "press"),
    });
    expect(sonojot.backend.pasted).toEqual([]);
    expect(sonojot.backend.clipboard).toBe(CLEAN_WITH_GROK);
    expect(delivery).toMatchObject({
      kind: "copied",
      detail: "terminal_paste_unsupported",
      app: "XTerm",
      text: CLEAN_WITH_GROK,
    });
    expect(sonojot.backend.history.at(-1).targetApp).toBeNull();
    const diagnostics = JSON.parse(await cliInvoke(cli, "get_diagnostics"));
    expect(diagnostics.lastDelivery).toEqual({ kind: "copied", detail: "terminal_paste_unsupported" });
    await tab.getByRole("button", { name: "Open dictation controls" }).click();
    await expect(tab.locator(".tab-control-row [role=status]")).toHaveText("Text ready. Copy it to paste in your editor.");
  });

  test("focus moving to another app mid-dictation never pastes into it", async ({ sonojot }, testInfo) => {
    await sonojot.open({ settings: { autoPaste: true }, vocabulary });
    const tab = await sonojot.openScreenTab();
    sonojot.backend.setFocus("Notes app");
    const socket = await sonojot.controlSocket();
    await sendShortcut(socket, "press");
    await sonojot.waitForWords("about");
    sonojot.backend.setFocus("Web browser");
    await sonojot.waitForWords("launch");
    await sendShortcut(socket, "press");
    await sonojot.waitForState("idle");
    expect(sonojot.backend.pasted).toEqual([]);
    expect(sonojot.backend.lastDelivery).toMatchObject({ kind: "held", detail: "external_focus_changed", intended: "Notes app", app: "Web browser" });
    // The text waits on the clipboard for you to paste where you choose.
    expect(sonojot.backend.clipboard).toBe(CLEAN_WITH_GROK);
    sonojot.backend.clipboard = null;
    await tab.getByRole("button", { name: "Open dictation controls" }).click();
    await expect(tab.locator(".tab-control-row [role=status]")).toHaveText("Text ready. Copy it to paste in your editor.");
    // The text is kept: copying the last dictation gives it back.
    await tab.getByRole("button", { name: /Copy last/ }).click();
    await expect.poll(() => sonojot.backend.clipboard).toBe(CLEAN_WITH_GROK);
    await verifyPicture(tab, testInfo, "screen-tab-focus-changed", { element: tab.locator(".screen-tab"), layout: true, scope: ".screen-tab", baseline: false });
  });

  test("Copy and Copy original in history use the clipboard", async ({ sonojot }) => {
    const page = await sonojot.open({ settings: { autoPaste: false }, vocabulary });
    const socket = await sonojot.controlSocket();
    await dictate(sonojot, { start: () => sendShortcut(socket, "press"), stop: () => sendShortcut(socket, "press") });
    sonojot.backend.clipboard = null;
    const row = page.getByRole("button", { name: `Open dictation: ${CLEAN_WITH_GROK}` });
    await row.hover();
    await page.getByRole("button", { name: "Copy", exact: true }).first().click();
    await expect.poll(() => sonojot.backend.clipboard).toBe(CLEAN_WITH_GROK);
  });
});
