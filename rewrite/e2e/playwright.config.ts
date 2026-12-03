import { defineConfig } from "@playwright/test";
import { fileURLToPath } from "node:url";

// Layer 1 of the E2E harness: the full app UI against a simulated native
// backend, with picture verification. Runs the same on Linux, Windows and
// macOS (`npm run e2e`). SONOJOT_E2E_PORT keeps it off the default dev port.
const root = fileURLToPath(new URL("..", import.meta.url));
const port = Number(process.env.SONOJOT_E2E_PORT ?? 1436);
const baseURL = `http://127.0.0.1:${port}`;
const output = process.env.SONOJOT_E2E_OUTPUT ?? fileURLToPath(new URL("./output", import.meta.url));

export default defineConfig({
  testDir: "./specs",
  outputDir: `${output}/results`,
  fullyParallel: false,
  workers: Number(process.env.SONOJOT_E2E_WORKERS ?? 2),
  retries: process.env.CI ? 1 : 0,
  timeout: 60_000,
  expect: { timeout: 8_000 },
  reporter: [
    ["list"],
    ["./reporter/visual-reporter.mjs", { outputDir: `${output}/report` }],
  ],
  use: {
    baseURL,
    browserName: "chromium",
    // Edge ships with Windows; elsewhere Playwright's bundled Chromium.
    channel: process.platform === "win32" && !process.env.SONOJOT_E2E_BUNDLED_CHROMIUM ? "msedge" : undefined,
    viewport: { width: 1060, height: 760 },
    deviceScaleFactor: 1,
    locale: "en-US",
    timezoneId: "UTC",
    colorScheme: "light",
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
  },
  webServer: {
    command: `node node_modules/vite/bin/vite.js --host 127.0.0.1 --port ${port} --strictPort`,
    cwd: root,
    url: baseURL,
    reuseExistingServer: !process.env.CI,
    timeout: 60_000,
  },
});
