// Picture verification: one call captures a screenshot and checks it four ways.
//   1. Structure: expected regions sit where they should, named regions don't
//      overlap, no control overlaps another, nothing is clipped, the window
//      doesn't scroll, no flat white (layout-probe.js).
//   2. Pixels: the capture is not blank, each named region actually has ink
//      in it, and the theme's paper brightness matches (Fog light, Basalt dark).
//   3. Baseline: a perceptual pixel diff against e2e/baselines/<platform>/,
//      with a diff image and configurable tolerance.
//   4. Record: a JSON record plus images attached to the test, which the
//      visual reporter turns into a self-contained HTML report.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "@playwright/test";
import { crop, decodePng, encodePng, stats } from "../lib/png.mjs";
import { diffImages } from "../lib/pixel-diff.mjs";
import { probeLayout } from "./layout-probe.js";

const e2eRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
export const baselineRoot = join(e2eRoot, "baselines", process.env.SONOJOT_E2E_BASELINE_PLATFORM ?? process.platform);
export const RECORD_TYPE = "application/vnd.sonojot.picture+json";

const envNumber = (name, fallback) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && process.env[name] !== "" && process.env[name] !== undefined ? value : fallback;
};
export const defaults = {
  threshold: envNumber("SONOJOT_E2E_PIXEL_THRESHOLD", 0.12),
  maxDiffRatio: envNumber("SONOJOT_E2E_MAX_DIFF_RATIO", 0.004),
  update: process.env.SONOJOT_E2E_UPDATE_BASELINES === "1",
  strict: process.env.SONOJOT_E2E_STRICT_BASELINES === "1",
};

/** Box-filter downscale (integer factor) for full-window baselines. */
export function downscale(image, factor) {
  if (factor <= 1) return image;
  const width = Math.floor(image.width / factor);
  const height = Math.floor(image.height / factor);
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++)
      for (let c = 0; c < 4; c++) {
        let sum = 0;
        for (let dy = 0; dy < factor; dy++)
          for (let dx = 0; dx < factor; dx++) sum += image.data[((y * factor + dy) * image.width + x * factor + dx) * 4 + c];
        data[(y * width + x) * 4 + c] = Math.round(sum / (factor * factor));
      }
  return { width, height, data };
}

const intersects = (a, b) =>
  Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x) > 1 &&
  Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y) > 1;

/**
 * @param {import('@playwright/test').Page} page
 * @param {import('@playwright/test').TestInfo} testInfo
 * @param {string} name file-safe picture name
 * @param {object} options
 * @param {import('@playwright/test').Locator} [options.element] capture just this element
 * @param {Array<{name:string, locator:import('@playwright/test').Locator, within?:{left?:[number,number],top?:[number,number],right?:[number,number],bottom?:[number,number]}, distinct?:boolean, ink?:boolean}>} [options.regions]
 * @param {'fog'|'slate'} [options.theme]
 * @param {boolean} [options.layout] run the structural probe (default true)
 * @param {boolean|string} [options.baseline] compare to a baseline (default true; a string renames it)
 * @param {number} [options.scale] baseline downscale factor (default 2 for full window, 1 for elements)
 * @param {import('@playwright/test').Locator[]} [options.mask] regions painted out before diffing
 */
export async function verifyPicture(page, testInfo, name, options = {}) {
  const {
    element,
    regions = [],
    theme,
    layout = true,
    scope = "body",
    ignore = [],
    baseline = true,
    threshold = defaults.threshold,
    maxDiffRatio = defaults.maxDiffRatio,
    mask = [],
    allowEllipsis = true,
  } = options;
  const scale = options.scale ?? (element ? 1 : 2);
  await page.evaluate(() => document.fonts?.ready);
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const failures = [];
  const record = { name, test: testInfo.titlePath.join(" › "), theme: theme ?? null, checks: [], images: {}, layout: null, baseline: null };
  const check = (label, ok, detail = "") => {
    record.checks.push({ label, ok, detail });
    if (!ok) failures.push(`${label}${detail ? `: ${detail}` : ""}`);
  };

  // 1. Structure.
  if (layout) {
    const report = await page.evaluate(probeLayout, { scope, ignore });
    record.layout = report;
    const f = report.findings;
    check("no overlapping controls", f.overlaps.length === 0, f.overlaps.join("; "));
    check("no clipped controls or text", f.clipped.length === 0 && f.truncated.length === 0, [...f.clipped, ...f.truncated].join("; "));
    if (!allowEllipsis) check("no ellipsis truncation", f.ellipsis.length === 0, f.ellipsis.join("; "));
    check("content fits the window", f.pageScroll.length === 0, f.pageScroll.join("; "));
    check("no flat white", f.white.length === 0, f.white.join("; "));
  }
  const viewport = page.viewportSize();
  const origin = element ? await element.boundingBox() : { x: 0, y: 0, width: viewport.width, height: viewport.height };
  if (!origin) throw new Error(`${name}: the element to capture is not visible.`);
  const placed = [];
  for (const region of regions) {
    await expect(region.locator, `${name}: region "${region.name}" should be visible`).toBeVisible();
    const box = await region.locator.boundingBox();
    const fractions = {
      left: box.x / viewport.width,
      top: box.y / viewport.height,
      right: (box.x + box.width) / viewport.width,
      bottom: (box.y + box.height) / viewport.height,
    };
    placed.push({ ...region, box, fractions });
    for (const [edge, range] of Object.entries(region.within ?? {})) {
      const value = fractions[edge];
      check(`${region.name} ${edge} edge in [${range[0]}, ${range[1]}]`, value >= range[0] - 1e-3 && value <= range[1] + 1e-3, `at ${value.toFixed(3)}`);
    }
  }
  // `distinct: true` or a group name: regions in the same group must not overlap.
  const distinct = placed.filter((r) => r.distinct);
  const group = (r) => (r.distinct === true ? "default" : r.distinct);
  for (let i = 0; i < distinct.length; i++)
    for (let j = i + 1; j < distinct.length; j++)
      if (group(distinct[i]) === group(distinct[j]))
        check(`${distinct[i].name} and ${distinct[j].name} do not overlap`, !intersects(distinct[i].box, distinct[j].box));

  // 2. Pixels.
  const masks = [];
  for (const locator of mask) {
    for (const item of await locator.all()) {
      const box = await item.boundingBox();
      if (box) masks.push({ x: box.x - origin.x, y: box.y - origin.y, width: box.width, height: box.height });
    }
  }
  const buffer = element
    ? await element.screenshot({ animations: "disabled", caret: "hide" })
    : await page.screenshot({ animations: "disabled", caret: "hide" });
  const actualPath = testInfo.outputPath(`${name}.actual.png`);
  writeFileSync(actualPath, buffer);
  record.images.actual = actualPath;
  const image = decodePng(buffer);
  const whole = stats(image);
  check("capture has visible content", whole.spread > 0.015, `luminance spread ${whole.spread.toFixed(3)}`);
  if (theme) {
    // Sample the window's paper: the rail column under the brand, away from controls.
    const paper = element ? whole : stats(crop(image, { x: 0, y: Math.round(image.height * 0.55), width: 70, height: Math.round(image.height * 0.3) }));
    record.paperLuminance = +paper.luminance.toFixed(3);
    if (theme === "fog") check("Fog paper is light", paper.luminance > 0.7, `luminance ${paper.luminance.toFixed(3)}`);
    else check("Basalt paper is dark", paper.luminance < 0.3, `luminance ${paper.luminance.toFixed(3)}`);
  }
  for (const region of placed) {
    if (region.ink === false) continue;
    const local = crop(image, { x: region.box.x - origin.x, y: region.box.y - origin.y, width: region.box.width, height: region.box.height });
    const s = stats(local);
    check(`${region.name} has rendered ink`, s.spread > 0.02 || local.count === 0, `spread ${s.spread.toFixed(3)}`);
  }

  // 3. Baseline.
  if (baseline) {
    const baseName = typeof baseline === "string" ? baseline : name;
    const path = join(baselineRoot, `${baseName}.png`);
    const scaled = downscale(image, scale);
    const scaledMasks = masks.map((m) => ({ x: m.x / scale, y: m.y / scale, width: m.width / scale, height: m.height / scale }));
    record.baseline = { path: relative(e2eRoot, path), scale, threshold, maxDiffRatio };
    if (defaults.update) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, encodePng(scaled));
      record.baseline.status = "updated";
      record.images.baseline = path;
    } else if (!existsSync(path)) {
      const candidate = testInfo.outputPath(`${baseName}.candidate.png`);
      writeFileSync(candidate, encodePng(scaled));
      record.baseline.status = "missing";
      record.images.candidate = candidate;
      check("baseline exists", !defaults.strict, `run npm run e2e:update-baselines to create ${record.baseline.path}`);
    } else {
      const expected = decodePng(readFileSync(path));
      const result = diffImages(expected, scaled, { threshold, masks: scaledMasks });
      record.images.baseline = path;
      record.baseline.status = result.sizeMismatch ? "size-mismatch" : result.ratio <= maxDiffRatio ? "match" : "differs";
      record.baseline.ratio = +result.ratio.toFixed(5);
      record.baseline.differentPixels = result.differentPixels;
      record.baseline.shiftedPixels = result.shiftedPixels;
      record.baseline.bounds = result.bounds;
      if (result.diff) {
        const diffPath = testInfo.outputPath(`${baseName}.diff.png`);
        writeFileSync(diffPath, encodePng(result.diff));
        record.images.diff = diffPath;
      }
      check(
        `matches baseline within ${(maxDiffRatio * 100).toFixed(2)}%`,
        !result.sizeMismatch && result.ratio <= maxDiffRatio,
        result.sizeMismatch
          ? `size ${scaled.width}×${scaled.height} vs baseline ${expected.width}×${expected.height}`
          : `${(result.ratio * 100).toFixed(3)}% of pixels differ (${result.differentPixels} px)`,
      );
    }
  }

  record.ok = failures.length === 0;
  // Engine self-tests capture deliberately broken pictures.
  if (options.expectFailure) record.expectedFailure = true;
  await testInfo.attach(`picture: ${name}`, { body: JSON.stringify(record), contentType: RECORD_TYPE });
  expect(failures, `Picture "${name}" failed:\n  ${failures.join("\n  ")}`).toEqual([]);
  return { record, image, origin, placed };
}

/** Capture without assertions (for before/after pixel comparisons). */
export async function capture(page, element) {
  const buffer = element ? await element.screenshot({ animations: "disabled" }) : await page.screenshot({ animations: "disabled" });
  return decodePng(buffer);
}
