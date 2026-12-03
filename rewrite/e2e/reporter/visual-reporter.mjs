// Playwright reporter that writes the self-contained Layer 1 visual report:
// every test with its status, and every picture record (checks, baseline
// result, actual/baseline/diff images) attached by verifyPicture().
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import os from "node:os";
import { renderReport } from "../lib/report.mjs";
import { RECORD_TYPE } from "../visual/picture.mjs";

export default class VisualReporter {
  constructor(options = {}) {
    this.outputDir = resolve(options.outputDir ?? "e2e/output/report");
    this.entries = [];
    this.started = Date.now();
  }

  printsToStdio() {
    return false;
  }

  onTestEnd(test, result) {
    const pictures = result.attachments
      .filter((a) => a.contentType === RECORD_TYPE && a.body)
      .map((a) => JSON.parse(a.body.toString("utf8")));
    const file = test.location.file.split(/[\\/]/).at(-1);
    const existing = this.entries.findIndex((e) => e.id === test.id);
    const entry = {
      id: test.id,
      title: test.titlePath().slice(2).join(" › "),
      area: file.replace(/\.spec\.js$/, ""),
      // test.fail(): a documented defect that still reproduces is expected.
      status:
        result.status === "skipped"
          ? "skipped"
          : test.expectedStatus === "failed" && result.status === "failed"
            ? "known defect"
            : result.status === "passed" && test.expectedStatus !== "failed"
              ? "passed"
              : "failed",
      duration: result.duration,
      error: result.errors.map((e) => (e.message ?? "").replace(/\u001b\[[0-9;]*m/g, "")).join("\n\n") || undefined,
      notes: test.annotations.map((a) => `${a.type}: ${a.description ?? ""}`),
      pictures,
    };
    // Retries replace the earlier attempt.
    if (existing >= 0) this.entries[existing] = entry;
    else this.entries.push(entry);
  }

  async onEnd(result) {
    mkdirSync(this.outputDir, { recursive: true });
    this.entries.sort((a, b) => a.area.localeCompare(b.area) || a.title.localeCompare(b.title));
    const html = await renderReport({
      title: "SonoJot E2E · Layer 1 visual report",
      subtitle: `${result.status} · ${new Date(this.started).toISOString()} · ${((Date.now() - this.started) / 1000).toFixed(0)} s`,
      environment: {
        Platform: `${os.platform()} ${os.release()} (${os.arch()})`,
        Node: process.version,
        Baselines: process.env.SONOJOT_E2E_BASELINE_PLATFORM ?? process.platform,
        "Pixel threshold": process.env.SONOJOT_E2E_PIXEL_THRESHOLD ?? "0.12 (default)",
        "Max diff ratio": process.env.SONOJOT_E2E_MAX_DIFF_RATIO ?? "0.004 (default)",
      },
      entries: this.entries,
      outputDir: this.outputDir,
    });
    const file = join(this.outputDir, "index.html");
    writeFileSync(file, html);
    console.log(`\nVisual report: ${file}`);
  }
}
