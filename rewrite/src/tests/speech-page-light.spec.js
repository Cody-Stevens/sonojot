import { expect, test } from "@playwright/test";
import { installDesktopFixture } from "./desktop-fixture.js";
import { speechProfiles, ft2 } from "./speech-page-fixture.js";

// November 13 light Speech page: information buttons and Compare models.
async function open(page, hw = "nvidia", size = { width: 1060, height: 760 }) {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.setViewportSize(size);
  await installDesktopFixture(page, speechProfiles(false)[hw]);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/?page=setup&theme=fog");
  await expect(
    page.getByRole("heading", { name: "Speech", exact: true }),
  ).toBeVisible();
  return errors;
}

test("the Speech page has no chart and one short line per card", async ({
  page,
}) => {
  const errors = await open(page);
  await expect(page.locator(".speech-screen svg")).toHaveCount(0);
  for (const line of await page
    .locator(".card-choose .model-copy > small")
    .allTextContents())
    expect(line.trim().split(/\s+/).length).toBeLessThanOrEqual(8);
  expect(errors).toEqual([]);
});

test("information buttons open on click or Enter and Space, not on focus, and close on Escape or outside", async ({
  page,
}) => {
  await open(page);
  const button = page.getByRole("button", { name: "About SonoJot Parakeet" });
  const note = page.getByRole("note", { name: "About SonoJot Parakeet" });
  await expect(note).toBeHidden();
  await button.click();
  await expect(note).toBeVisible();
  await expect(button).toHaveAttribute("aria-expanded", "true");
  // One line per kind of speech, each naming its test, plus meetings.
  await expect(note).toContainText(
    "7.54 per 100 words (People's Speech, Common Voice)",
  );
  await expect(note).toContainText("16.28 per 100 words (VoxPopuli)");
  await expect(note).toContainText("3.89 per 100 words (12 TED talks)");
  await expect(note).toContainText(
    "10.14 per 100 words (AMI, NOTSOFAR, DiPCo, pooled)",
  );
  await expect(note).toContainText("ParakeetMeetingsFp16.md");
  // The note never chooses the card under it.
  await expect(
    page.locator(`[data-model-id="${ft2}"] .card-choose`),
  ).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Escape");
  await expect(note).toBeHidden();
  await expect(button).toBeFocused();
  await button.click();
  await page.mouse.click(5, 400);
  await expect(note).toBeHidden();
  // Keyboard focus alone does not open it; Enter and Space do.
  await page.locator(`[data-model-id="${ft2}"] .card-choose`).focus();
  await page.keyboard.press("Tab");
  const focused = await page.evaluate(() =>
    document.activeElement?.getAttribute("aria-label"),
  );
  expect(focused).toBe("About SonoJot Parakeet");
  await expect(note).toBeHidden();
  await page.keyboard.press("Enter");
  await expect(note).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(note).toBeHidden();
  await page.keyboard.press("Space");
  await expect(note).toBeVisible();
  // Moving on closes it.
  await page.keyboard.press("Tab");
  await expect(note).toBeHidden();
});

test("Compare models plots live research benchmarks without clipping, marks Unreleased models, and offers a table", async ({
  page,
}) => {
  const base = speechProfiles(false).nvidia;
  const v1Model = (id, name, diskBytes, installed = false) => ({
    id,
    name,
    kind: "asr",
    roles: ["asr"],
    family: "SonoJot",
    languages: ["en"],
    older: false,
    deprecated: false,
    diskBytes,
    ramMinBytes: 1e9,
    ramMaxBytes: 1.3e9,
    vramMinBytes: 0,
    vramMaxBytes: 0,
    memoryBasis: "Fixture",
    guidance: "SonoJot v1",
    evidence: "Same-Harness",
    backend: "granite-ctc-cpu",
    compatibility: "CPU",
    state: installed ? "installed" : "available",
    downloadedBytes: installed ? diskBytes : 0,
    totalBytes: diskBytes,
    error: null,
    installable: !installed,
    removable: installed,
    usedBy: installed ? ["asr"] : [],
    revision: "v1",
    quantization: "int4",
    contextTokens: null,
    supported: true,
    stage: null,
  });
  const fixture = {
    ...base,
    settings: { ...base.settings, asrModel: "sonojot-desktop-en-v1" },
    hardwareProfile: {
      ...base.hardwareProfile,
      recommendations: {
        ...base.hardwareProfile.recommendations,
        balanced: {
          ...base.hardwareProfile.recommendations.balanced,
          asrModel: "sonojot-desktop-en-v1",
        },
      },
      frontier: {
        ...base.hardwareProfile.frontier,
        dictation: ["sonojot-desktop-en-v1", "sonojot-micro-en-v1"],
      },
    },
    libraryModels: [
      v1Model("sonojot-desktop-en-v1", "SonoJot Desktop Live", 270e6, true),
      v1Model("sonojot-mobile-en-v1", "SonoJot Mobile", 144e6, false),
      v1Model("sonojot-micro-en-v1", "SonoJot Micro", 75e6, false),
      ...base.libraryModels,
    ],
  };
  await page.setViewportSize({ width: 1060, height: 760 });
  await installDesktopFixture(page, fixture);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/?page=setup&theme=fog");
  await expect(
    page.getByRole("heading", { name: "Speech", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Compare models" }).click();
  const sheet = page.getByRole("dialog", { name: "Compare models" });
  const marks = sheet.locator("[data-chart-model]");
  const bench = sheet.getByRole("group", { name: "Benchmark" });
  await expect(bench.getByRole("button", { name: "Fast-5" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(marks).toHaveCount(12);
  await expect(sheet.locator(".frontier")).toHaveCount(1);
  await expect(sheet).toContainText("SonoJot Open ASR Research");
  await expect(
    sheet.locator('[data-research-key="sonojot-desktop-en-v1"]'),
  ).toHaveAttribute("data-availability", "in-app");
  await expect(
    sheet.locator('[data-research-key="sonojot-ultra-en-v1"]'),
  ).toHaveAttribute("data-availability", "unreleased");

  // Mathematical geometry check across every benchmark tab: no label clips
  // outside the SVG viewport and no two labels overlap each other.
  for (const tab of ["Fast-5", "OpenASR-7", "Accented", "Meetings"]) {
    await bench.getByRole("button", { name: tab }).click();
    await page.evaluate(() => document.fonts.ready);
    const geometry = await sheet.locator(".pareto svg").evaluate((svg) => {
      const sb = svg.getBoundingClientRect();
      const labels = [...svg.querySelectorAll(".label")].map((g) => {
        const b = g.getBoundingClientRect();
        return {
          key: g.getAttribute("data-label-key"),
          left: b.left - sb.left,
          right: b.right - sb.left,
          top: b.top - sb.top,
          bottom: b.bottom - sb.top,
          width: sb.width,
          height: sb.height,
        };
      });
      return labels;
    });
    expect(geometry.length).toBeGreaterThanOrEqual(4);
    for (const label of geometry) {
      expect(label.left, `${tab} ${label.key} left`).toBeGreaterThanOrEqual(-1);
      expect(label.right, `${tab} ${label.key} right`).toBeLessThanOrEqual(
        label.width + 1,
      );
      expect(label.top, `${tab} ${label.key} top`).toBeGreaterThanOrEqual(-1);
      expect(label.bottom, `${tab} ${label.key} bottom`).toBeLessThanOrEqual(
        label.height + 1,
      );
    }
    for (let i = 0; i < geometry.length; i++) {
      for (let j = i + 1; j < geometry.length; j++) {
        const a = geometry[i];
        const b = geometry[j];
        const overlap =
          a.left < b.right &&
          a.right > b.left &&
          a.top < b.bottom &&
          a.bottom > b.top;
        expect(overlap, `${tab} ${a.key} overlaps ${b.key}`).toBe(false);
      }
    }
  }

  await bench.getByRole("button", { name: "Fast-5" }).click();
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({
    path: "artifacts/compare-models/chart-fog-1060.png",
  });

  // Every mark is a keyboard stop with the exact numbers.
  await marks.first().focus();
  await expect(sheet.locator(".readout")).toContainText("word errors per 100");
  await sheet.getByRole("button", { name: "Table", exact: true }).click();
  const table = sheet.getByRole("table");
  await expect(table).toBeVisible();
  await expect(
    table.locator('[data-research-key="sonojot-desktop-en-v1"]'),
  ).toContainText("5.33%");
  await expect(
    table.locator('[data-research-key="sonojot-ultra-en-v1"]'),
  ).toContainText("Unreleased");
  await page.screenshot({
    path: "artifacts/compare-models/table-fog-1060.png",
  });
});

test("Compare models marks future online research versions Unreleased and fits the minimum window", async ({
  page,
}) => {
  const fixture = {
    ...speechProfiles(false).mac,
    researchBenchmarks: {
      source: "live",
      fetchedAt: 1796220000,
      sourceUrl: "https://sonojot.com/research/research-data.json",
      data: {
        meta: {
          schemaVersion: 2,
          updatedAt: "2027-06-01T00:00:00Z",
          pagesUrl: "https://sonojot.com/research",
          repoUrl: "https://github.com/Cody-Stevens/sonojot-research",
          provenanceNote: "Fixture live research update",
        },
        benchmarks: {
          english: [
            {
              id: "sonojot-desktop-en-v4",
              name: "SonoJot Desktop Live EN v4",
              shortName: "Desktop Live v4",
              kind: "sonojot",
              version: "v4",
              device: "cpu",
              appIds: ["sonojot-desktop-en-v4"],
              sizeMb: 245,
              fast5: 4.12,
              oa7: 4.35,
              edacc: 11.2,
              amiSdm: 17.8,
              speed: "95× CPU",
              src: "Same-Harness",
            },
            {
              id: "sonojot-desktop-en-v1",
              name: "SonoJot Desktop Live EN v1",
              shortName: "Desktop Live",
              kind: "sonojot",
              version: "v1",
              device: "cpu",
              appIds: ["sonojot-desktop-en-v1"],
              sizeMb: 263.5,
              fast5: 5.33,
              oa7: 5.54,
              edacc: 14.71,
              amiSdm: 21.99,
              speed: "68–86× CPU",
              src: "Same-Harness",
            },
            {
              id: "qwen3-asr-1.7b",
              name: "Qwen3-ASR-1.7B (Stock BF16)",
              shortName: "Qwen3-ASR 1.7B",
              kind: "permissive",
              device: "gpu",
              appIds: ["qwen3-asr-1.7b-q4-metal", "qwen3-asr-1.7b-q8-metal"],
              sizeMb: 3800,
              fast5: 6.26,
              oa7: 5.76,
              edacc: 12.63,
              amiSdm: 29.4,
              speed: "GPU BF16",
              src: "Same-Harness",
            },
          ],
        },
      },
    },
  };
  await page.setViewportSize({ width: 740, height: 540 });
  await installDesktopFixture(page, fixture);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/?page=setup&theme=fog");
  await expect(
    page.getByRole("heading", { name: "Speech", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Compare models" }).click();
  const sheet = page.getByRole("dialog", { name: "Compare models" });
  await expect(sheet).toContainText("Updated Jun 1, 2027");
  const v4 = sheet.locator('[data-research-key="sonojot-desktop-en-v4"]');
  await expect(v4).toHaveAttribute("data-availability", "unreleased");
  await v4.click();
  await expect(sheet.locator(".readout")).toContainText(
    "Desktop Live v4 (Unreleased, not in this build yet)",
  );
  const box = await sheet.locator(".pareto svg").boundingBox();
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(740);
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({
    path: "artifacts/compare-models/chart-mac-740.png",
  });
});
