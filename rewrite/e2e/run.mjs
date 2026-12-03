#!/usr/bin/env node
// Cross-platform entry for the npm scripts (no shell-specific env syntax).
//   node e2e/run.mjs                      Layer 1 suite
//   node e2e/run.mjs --update-baselines   rewrite baselines for this platform
//   node e2e/run.mjs --strict             fail when a baseline is missing
// Any other arguments go to `playwright test` (e.g. a spec path or --grep).
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const args = process.argv.slice(2);
const env = { ...process.env };
const pass = [];
for (const arg of args) {
  if (arg === "--update-baselines") env.SONOJOT_E2E_UPDATE_BASELINES = "1";
  else if (arg === "--strict") env.SONOJOT_E2E_STRICT_BASELINES = "1";
  else pass.push(arg);
}
// Chromium writes large temp files; keep them off small tmpfs mounts on Linux.
if (process.platform === "linux" && !env.TMPDIR) {
  env.TMPDIR = join(tmpdir(), "sonojot-e2e");
  mkdirSync(env.TMPDIR, { recursive: true });
}
const cli = join(root, "node_modules", "@playwright", "test", "cli.js");
const result = spawnSync(process.execPath, [cli, "test", "-c", join(root, "e2e", "playwright.config.ts"), ...pass], {
  cwd: root,
  env,
  stdio: "inherit",
});
process.exit(result.status ?? 1);
