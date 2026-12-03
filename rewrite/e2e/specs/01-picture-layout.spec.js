// 1. Picture and layout verification. Every main screen in Fog and Basalt
// is captured and checked for region placement, overlap, clipping, window
// scroll, no flat white and paper brightness; a set of screens is compared
// with committed baselines. The second half proves the engine itself catches
// each kind of problem, so a green run means something.
import { readFileSync } from "node:fs";
import { test, expect } from "../bridge/harness.mjs";
import { decodePng, encodePng } from "../lib/png.mjs";
import { diffImages } from "../lib/pixel-diff.mjs";
import { renderReport } from "../lib/report.mjs";
import { probeLayout } from "../visual/layout-probe.js";
import { readTrace } from "../visual/meter.mjs";
import { capture, verifyPicture } from "../visual/picture.mjs";

const shell = (page) => [
  { name: "title bar", locator: page.getByRole("banner"), within: { top: [0, 0.01], bottom: [0.03, 0.1] }, distinct: true },
  { name: "rail", locator: page.getByRole("navigation", { name: "Main navigation" }), within: { left: [0, 0.02], right: [0.04, 0.09] }, distinct: true },
  { name: "page", locator: page.getByRole("main"), within: { left: [0.07, 0.2], top: [0.08, 0.2], right: [0.85, 1] }, distinct: true },
];

const screens = [
  { name: "dictation", route: { tab: "dictation" }, baseline: true },
  { name: "meetings", route: { tab: "meetings" }, baseline: true },
  { name: "words", route: { tab: "words" }, baseline: true },
  { name: "settings", route: { tab: "settings" }, baseline: true },
  { name: "shortcut-and-mic", route: { tab: "dictation", stage: "input" } },
  { name: "doubtful-words", route: { tab: "dictation", stage: "trust" } },
  { name: "look-and-startup", route: { tab: "settings", stage: "look" } },
  { name: "meeting-notes-settings", route: { tab: "meetings", stage: "notes" } },
];

for (const theme of ["fog", "slate"]) {
  const label = theme === "slate" ? "Basalt" : "Fog";
  test.describe(`${label}`, () => {
    for (const screen of screens) {
      test(`${screen.name} screen`, async ({ sonojot }, testInfo) => {
        const page = await sonojot.open({ settings: { theme }, vocabulary: [{ id: "w1", kind: "replace", heard: "grock", written: "Grok", enabled: true, scope: null, aliases: ["grock"], context: [] }] }, { theme });
        await sonojot.navigate(screen.route);
        await expect(page.locator(".page-content")).toBeVisible();
        // Wait for the native-backed list before photographing its loaded state.
        if (screen.name === "words")
          await expect(page.getByRole("button", { name: "grock becomes Grok" })).toBeVisible();
        if (screen.name === "dictation")
          await expect(page.getByRole("button", { name: "Open dictation: First, keep Grok 4.6." })).toBeVisible();
        if (screen.name === "meetings")
          await expect(page.getByRole("button", { name: /Client call/ }).first()).toBeVisible();
        await verifyPicture(page, testInfo, `${theme}-${screen.name}`, {
          theme,
          regions: shell(page),
          baseline: screen.baseline ?? false,
        });
      });
    }

    test("open meeting transcript", async ({ sonojot }, testInfo) => {
      const page = await sonojot.open({ settings: { theme } }, { theme, path: "/?page=meetings" });
      await page.getByRole("button", { name: /Client call/ }).first().click();
      await page.getByRole("tab", { name: "Transcript" }).click();
      await expect(page.locator(".transcript-passage").first()).toBeVisible();
      await verifyPicture(page, testInfo, `${theme}-meeting-transcript`, {
        theme,
        regions: [
          ...shell(page),
          { name: "meeting title", locator: page.locator(".meeting-heading"), within: { top: [0.1, 0.2] } },
          { name: "first passage", locator: page.locator(".transcript-passage").first(), distinct: "passages" },
          { name: "second passage", locator: page.locator(".transcript-passage").nth(1), distinct: "passages" },
        ],
        baseline: true,
      });
    });

    test("screen tab, idle and expanded", async ({ sonojot }, testInfo) => {
      await sonojot.open({ settings: { theme } }, { theme });
      const tab = await sonojot.openScreenTab();
      await tab.getByRole("button", { name: "Open dictation controls" }).click();
      await expect(tab.getByRole("button", { name: "Record", exact: true })).toBeVisible();
      await verifyPicture(tab, testInfo, `${theme}-screen-tab-idle`, {
        element: tab.locator(".screen-tab"),
        scope: ".screen-tab",
        baseline: true,
        regions: [
          { name: "record button", locator: tab.getByRole("button", { name: "Record", exact: true }), distinct: true },
          { name: "tab lip", locator: tab.getByRole("button", { name: "Open dictation controls" }), distinct: true },
        ],
      });
    });
  });
}

test.describe("the engine catches problems", () => {
  test("overlapping controls are reported", async ({ sonojot }) => {
    const page = await sonojot.open();
    expect((await page.evaluate(probeLayout, {})).findings.overlaps).toEqual([]);
    await page.addStyleTag({ content: "nav[aria-label='Main navigation'] [data-nav='meetings']{position:relative;top:-60px}" });
    const findings = (await page.evaluate(probeLayout, {})).findings;
    expect(findings.overlaps.join("\n")).toMatch(/Meetings.*overlaps.*Dictation|Dictation.*overlaps.*Meetings/);
  });

  test("clipped text and controls past the edge are reported", async ({ sonojot }) => {
    const page = await sonojot.open();
    await page.addStyleTag({ content: "main h1{width:40px;overflow:hidden;white-space:nowrap}" });
    expect((await page.evaluate(probeLayout, {})).findings.truncated.join("\n")).toMatch(/h1/);
    await page.addStyleTag({ content: "[aria-label='Close window']{transform:translateX(60px) !important}" });
    expect((await page.evaluate(probeLayout, {})).findings.clipped.join("\n")).toMatch(/Close window/);
  });

  test("a window that scrolls is reported", async ({ sonojot }) => {
    const page = await sonojot.open();
    await page.evaluate(() => {
      const wide = document.createElement("div");
      wide.style.cssText = "width:3000px;height:10px";
      document.body.append(wide);
    });
    expect((await page.evaluate(probeLayout, {})).findings.pageScroll.join("\n")).toMatch(/past the window horizontally/);
  });

  test("a flat white fill is reported", async ({ sonojot }) => {
    const page = await sonojot.open();
    await page.addStyleTag({ content: ".studio main h1{background:#fff !important;background-image:none !important}" });
    expect((await page.evaluate(probeLayout, {})).findings.white.join("\n")).toMatch(/flat rgb\(255, 255, 255\)/);
  });

  test("the wrong theme fails the paper check", async ({ sonojot }, testInfo) => {
    const page = await sonojot.open({ settings: { theme: "fog" } }, { theme: "fog" });
    await expect(verifyPicture(page, testInfo, "wrong-theme-probe", { theme: "slate", layout: false, baseline: false, expectFailure: true })).rejects.toThrow(/Basalt paper is dark/);
  });

  test("the pixel diff measures changes, tolerates identical renders and writes a diff image", async ({ sonojot }, testInfo) => {
    const page = await sonojot.open();
    const before = await capture(page);
    const again = await capture(page);
    const same = diffImages(before, again);
    expect(same.ratio).toBe(0);
    await page.evaluate(() => {
      document.querySelector("main h1").textContent = "Something else entirely";
    });
    const after = await capture(page);
    const changed = diffImages(before, after);
    expect(changed.ratio).toBeGreaterThan(0.001);
    const heading = await page.locator("main h1").boundingBox();
    expect(changed.bounds.x).toBeLessThanOrEqual(heading.x + 2);
    expect(changed.bounds.y).toBeLessThanOrEqual(heading.y + heading.height);
    expect(changed.bounds.y + changed.bounds.height).toBeGreaterThanOrEqual(heading.y);
    // Masking the changed region makes it pass.
    const masked = diffImages(before, after, { masks: [{ x: 0, y: heading.y - 4, width: before.width, height: heading.height + 8 }] });
    expect(masked.ratio).toBeLessThan(changed.ratio / 5);
    // The diff image is a valid PNG of the same size.
    const png = encodePng(changed.diff);
    const decoded = decodePng(png);
    expect([decoded.width, decoded.height]).toEqual([before.width, before.height]);
    await testInfo.attach("diff-example", { body: png, contentType: "image/png" });
  });

  test("sparse meter strokes need painted ink, not just SVG geometry", async ({ page }) => {
    await page.setContent(`<svg width="600" height="34" viewBox="0 0 600 34"
      role="img" aria-label="Trace probe" style="background:rgb(242,235,214)">
      <path d="M596,9 L596,25" fill="none" stroke="rgb(50,72,54)" stroke-width="1.4" />
    </svg>`);
    const trace = page.getByRole("img", { name: "Trace probe" });
    const painted = await readTrace(trace);
    expect(painted.maxStroke).toBe(16);
    expect(painted.inkHeightPx).toBeGreaterThanOrEqual(16);
    await trace.locator("path").evaluate((path) => { path.style.opacity = "0"; });
    const hidden = await readTrace(trace);
    expect(hidden.maxStroke).toBe(painted.maxStroke);
    expect(hidden.inkHeightPx).toBe(0);
  });

  test("PNG codec round-trips pixels exactly", async ({ sonojot }) => {
    const page = await sonojot.open();
    const image = await capture(page);
    const round = decodePng(encodePng(image));
    expect(round.width).toBe(image.width);
    expect(Buffer.from(round.data).equals(Buffer.from(image.data))).toBe(true);
  });

  test("the HTML report is self-contained", async ({ sonojot }, testInfo) => {
    const page = await sonojot.open();
    const path = testInfo.outputPath("shot.png");
    await page.screenshot({ path });
    const html = await renderReport({
      title: "Probe report",
      outputDir: testInfo.outputPath(),
      entries: [{ title: "probe", status: "passed", pictures: [{ name: "probe", ok: true, checks: [{ label: "probe check", ok: true }], images: { actual: path } }] }],
    });
    expect(html).toContain("data:image/jpeg;base64,");
    expect(html).not.toMatch(/<(script|link)[^>]+(src|href)="https?:/);
    expect(html).toContain("probe check");
    expect(readFileSync(path).length).toBeGreaterThan(1000);
  });
});
