// Playwright fixtures for the Layer 1 harness.
//
//   import { test, expect } from "../bridge/harness.mjs";
//   test("…", async ({ sonojot }) => { await sonojot.open(); … });
//
// `sonojot` is one simulated computer: a SimBackend plus its windows. Use
// `sonojot.device("b")` for a second computer in its own browser context
// (sync tests); both share one SyncRelay.
import { mkdirSync } from "node:fs";
import { test as base, expect } from "@playwright/test";
import { installDesktopFixture } from "../../src/tests/desktop-fixture.js";
import { expectAppShell } from "../../src/tests/app-helpers.js";
import { privateEndpoint, serveCli, serveControlSocket } from "../lib/wire.mjs";
import { CORE_COMMANDS, SimBackend } from "./backend.mjs";
import { appShim, trustShim } from "./page-shim.js";
import { SyncRelay } from "./sync.mjs";

export { expect };

export const CONTEXT_OPTIONS = {
  viewport: { width: 1060, height: 760 },
  deviceScaleFactor: 1,
  locale: "en-US",
  timezoneId: "UTC",
  colorScheme: "light",
};

class Device {
  constructor({ name, context, testInfo, relay, page = null }) {
    this.name = name;
    this.context = context;
    this.testInfo = testInfo;
    this.relay = relay;
    this.page = page;
    this.servers = [];
    const outputDir = testInfo.outputPath(`${name}-files`);
    mkdirSync(outputDir, { recursive: true });
    this.backend = new SimBackend({ name, outputDir, relay, platform: process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux" });
    this.bound = false;
    this.fixtureOptions = {};
  }

  async bind() {
    if (this.bound) return;
    this.bound = true;
    await this.context.exposeBinding("__sonojotBridge", async ({ page }, message) => {
      if (message?.shortcut) {
        await this.backend.shortcut(message.shortcut, message.context);
        return { result: null };
      }
      return this.backend.handle(page, message);
    });
  }

  /**
   * Open the main window. `options` go to the desktop fixture (settings,
   * capabilities, syncEnabled…); `vocabulary` seeds the simulated backend.
   */
  async open(options = {}, { path = "/", theme, motion = "reduce", expectShell = true } = {}) {
    await this.bind();
    const { vocabulary, ...fixture } = options;
    if (vocabulary) this.backend.vocabulary = structuredClone(vocabulary);
    this.fixtureOptions = fixture;
    this.page ??= await this.context.newPage();
    const page = this.page;
    await page.emulateMedia({ reducedMotion: motion });
    await installDesktopFixture(page, fixture);
    await page.addInitScript(appShim, { core: CORE_COMMANDS });
    this.backend.attach(page, "main");
    const url = theme ? `${path}${path.includes("?") ? "&" : "?"}theme=${theme}` : path;
    await page.goto(url, { waitUntil: "domcontentloaded" });
    if (expectShell) await expectAppShell(page);
    return page;
  }

  /**
   * The always-on screen tab, as its own window sharing this computer's
   * backend. The native window is 600 logical px wide (windows.rs TAB_WIDTH).
   */
  async openScreenTab({ motion = "reduce", viewport = { width: 600, height: 240 } } = {}) {
    await this.bind();
    const page = await this.context.newPage();
    await page.setViewportSize(viewport);
    await page.emulateMedia({ reducedMotion: motion });
    await installDesktopFixture(page, this.fixtureOptions);
    await page.addInitScript(appShim, { core: CORE_COMMANDS });
    this.backend.attach(page, "overlay");
    await page.goto("/?view=overlay", { waitUntil: "domcontentloaded" });
    await expect(page.locator(".screen-tab")).toBeVisible();
    return page;
  }

  /** The doubtful-words overlay over a simulated host editor. */
  async openTrustOverlay() {
    await this.bind();
    const page = await this.context.newPage();
    await page.addInitScript(trustShim);
    this.backend.attach(page, "trust");
    await page.goto("/index.html?view=trust", { waitUntil: "domcontentloaded" });
    await expect.poll(() => (this.backend.trustEvents ?? []).some((e) => e.type === "ready")).toBe(true);
    return page;
  }

  /** A real control socket (control.rs protocol) feeding this backend. */
  async controlSocket() {
    const server = await serveControlSocket(privateEndpoint("control"), (action) => this.backend.shortcut(action));
    this.servers.push(server);
    return server.endpoint;
  }

  /** A real CLI channel (cli_protocol.rs) feeding this backend and its fixture. */
  async cliChannel() {
    const server = await serveCli(privateEndpoint("cli"), async (command, args) => {
      if (command === "ping") return { pong: true };
      if (CORE_COMMANDS.includes(command)) {
        const context = await this.backend.readContext();
        const reply = await this.backend.dispatch(command, args, context);
        if (reply?.snapshot) return this.page.evaluate(() => window.__testSnapshot());
        return reply?.result ?? null;
      }
      return this.page.evaluate(([c, a]) => window.__TAURI_INTERNALS__.invoke(c, a), [command, args]);
    });
    this.servers.push(server);
    return server.endpoint;
  }

  // ----- conveniences -------------------------------------------------------
  navigate(route) {
    return this.page.evaluate((r) => window.__testNavigatePage(r), route);
  }
  snapshot() {
    return this.page.evaluate(() => window.__testSnapshot());
  }
  async waitForState(state, timeout = 10_000) {
    await expect.poll(() => this.backend.snapshotPatch.state ?? "idle", { timeout }).toBe(state);
  }
  /** Wait (5 ms resolution) until `seconds` of audio have been captured. */
  async waitForCaptured(seconds, timeout = 15_000) {
    const end = Date.now() + timeout;
    while (this.backend.capturedSeconds() < seconds) {
      if (Date.now() > end) throw new Error(`Capture never reached ${seconds}s (at ${this.backend.capturedSeconds().toFixed(2)}s).`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
  async waitForWords(text, timeout = 10_000) {
    await expect.poll(() => this.backend.snapshotPatch.interimText ?? "", { timeout }).toContain(text);
  }
  async setSettings(patch) {
    await this.page.evaluate(async (p) => {
      const snapshot = window.__testSnapshot();
      await window.__TAURI_INTERNALS__.invoke("save_settings", { settings: { ...snapshot.settings, ...p } });
    }, patch);
  }

  async close() {
    this.backend.dispose();
    for (const server of this.servers) await server.close();
    this.servers = [];
  }
}

export const test = base.extend({
  sonojot: async ({ browser, context, page }, use, testInfo) => {
    const relay = new SyncRelay();
    const devices = [];
    const main = new Device({ name: "device-a", context, testInfo, relay, page });
    devices.push(main);
    main.device = async (name) => {
      const other = await browser.newContext({ ...CONTEXT_OPTIONS, baseURL: testInfo.project.use.baseURL });
      const device = new Device({ name, context: other, testInfo, relay });
      device.ownsContext = true;
      devices.push(device);
      return device;
    };
    main.relay = relay;
    await use(main);
    for (const device of devices) {
      await device.close();
      if (device.ownsContext) await device.context.close();
    }
  },
});
