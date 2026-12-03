// 5. Audio level meters. Real (synthetic) audio frames are streamed at the
// app's cadence; every meter is read twice at the same audio instant — from
// the DOM (lit bars, bar geometry, aria value) and from the screenshot (which
// bars are painted in the meter colour) — and both must agree. Meters must
// rise on speech and stay calm on silence.
import { test, expect } from "../bridge/harness.mjs";
import { sendShortcut } from "../lib/wire.mjs";
import { normalizeRms } from "../lib/audio.mjs";
import { scripts } from "../fixtures/scripts.mjs";
import { meterReading, readBars, readTrace } from "../visual/meter.mjs";
import { verifyPicture } from "../visual/picture.mjs";

const word = (text) => scripts.dictation.words.find((w) => w.text === text);
const middle = (w) => w.start + (w.end - w.start) * 0.5;

/** Freeze the audio clock at `seconds`, read the meter both ways, resume. */
async function readAt(sonojot, meter, seconds) {
  await sonojot.waitForCaptured(seconds);
  sonojot.backend.freeze();
  try {
    await meter.page().waitForTimeout(180);
    const reading = await meterReading(meter);
    const published = sonojot.backend.snapshotPatch.audioLevel ?? 0;
    return { ...reading, at: +sonojot.backend.capturedSeconds().toFixed(2), published, expectedValue: Math.round(normalizeRms(published) * 100) };
  } finally {
    sonojot.backend.thaw();
  }
}

function expectAgreement(reading) {
  expect(reading.count, "a meter has 28 bars").toBe(28);
  expect(reading.barHeights.length, "every bar has the same height").toBe(1);
  const thinnest = Math.min(...reading.bars.map((b) => b.width));
  expect(thinnest, `every bar is wide enough to see (meter is ${reading.box.width}px for 28 bars)`).toBeGreaterThanOrEqual(1);
  expect(reading.valueNow, `aria value follows the published level at ${reading.at}s`).toBe(reading.expectedValue);
  expect(reading.agree, `DOM lit ${reading.lit} vs painted ${reading.pixels.litBars} (${reading.pixels.litPattern}) at ${reading.at}s`).toBe(true);
}

async function speechAndSilence(sonojot, meter, start, stop) {
  const readings = [];
  await start();
  readings.push({ label: "before speech", ...(await readAt(sonojot, meter, 0.3)) });
  readings.push({ label: "on 'grock'", ...(await readAt(sonojot, meter, middle(word("grock")))) });
  readings.push({ label: "on 'castrel'", ...(await readAt(sonojot, meter, middle(word("castrel")))) });
  readings.push({ label: "after speech", ...(await readAt(sonojot, meter, scripts.dictation.duration - 0.25)) });
  await stop();
  await sonojot.waitForState("idle");
  for (const reading of readings) expectAgreement(reading);
  const [before, grock, castrel, after] = readings;
  expect(before.lit, "calm before the first word").toBeLessThanOrEqual(1);
  expect(grock.lit, "rises on speech").toBeGreaterThanOrEqual(14);
  expect(castrel.lit, "rises on speech").toBeGreaterThanOrEqual(14);
  expect(after.lit, "falls back after speech").toBeLessThanOrEqual(1);
  expect(grock.litExtentPx).toBeGreaterThan(grock.box.width * 0.45);
  expect(grock.valueText).toMatch(/^-\d+ dBFS$/);
  return readings;
}

async function silenceOnly(sonojot, meter, start, stop) {
  sonojot.backend.useAudio("silence");
  await start();
  const readings = [];
  for (const at of [0.4, 0.9, 1.4]) readings.push(await readAt(sonojot, meter, at));
  await stop();
  await sonojot.waitForState("idle");
  for (const reading of readings) {
    expectAgreement(reading);
    expect(reading.lit, `silence keeps the meter calm at ${reading.at}s`).toBe(0);
    expect(reading.pixels.litBars).toBe(0);
  }
}

test.describe("screen tab meter", () => {
  test("rises with speech and stays calm around it", async ({ sonojot }, testInfo) => {
    await sonojot.open({ settings: { autoPaste: false } });
    const tab = await sonojot.openScreenTab();
    await tab.getByRole("button", { name: "Open dictation controls" }).click();
    const socket = await sonojot.controlSocket();
    const meter = tab.locator(".tab-control-row .meter");
    const readings = await speechAndSilence(sonojot, meter, () => sendShortcut(socket, "press"), () => sendShortcut(socket, "press"));
    testInfo.annotations.push({ type: "meter", description: readings.map((r) => `${r.label}: ${r.lit}/28 ${r.pixels.litPattern}`).join(" | ") });
  });

  test("silence never lights a bar", async ({ sonojot }) => {
    await sonojot.open({ settings: { autoPaste: false } });
    const tab = await sonojot.openScreenTab();
    await tab.getByRole("button", { name: "Open dictation controls" }).click();
    const socket = await sonojot.controlSocket();
    await silenceOnly(sonojot, tab.locator(".tab-control-row .meter"), () => sendShortcut(socket, "press"), () => sendShortcut(socket, "press"));
  });

  test("picture: a lit meter in Basalt", async ({ sonojot }, testInfo) => {
    await sonojot.open({ settings: { autoPaste: false, theme: "slate" } }, { theme: "slate" });
    const tab = await sonojot.openScreenTab();
    await tab.getByRole("button", { name: "Open dictation controls" }).click();
    const socket = await sonojot.controlSocket();
    await sendShortcut(socket, "press");
    const meter = tab.locator(".tab-control-row .meter");
    const reading = await readAt(sonojot, meter, middle(word("grock")));
    expectAgreement(reading);
    expect(reading.lit).toBeGreaterThanOrEqual(14);
    sonojot.backend.freeze();
    await verifyPicture(tab, testInfo, "screen-tab-meter-lit-basalt", { element: tab.locator(".screen-tab"), scope: ".screen-tab", baseline: false });
    sonojot.backend.thaw();
    await sendShortcut(socket, "press");
    await sonojot.waitForState("idle");
  });
});

test.describe("main window meters", () => {
  test("dictation band meter rises and falls", async ({ sonojot }) => {
    const page = await sonojot.open({ settings: { autoPaste: false } });
    const socket = await sonojot.controlSocket();
    await speechAndSilence(sonojot, page.locator(".band-meter .meter"), () => sendShortcut(socket, "press"), () => sendShortcut(socket, "press"));
  });

  // Found by this harness: at 90px with 4px gaps the 28 bars were 0px wide.
  test("Shortcut and mic: the input meter's bars are visible", async ({ sonojot }, testInfo) => {
    const page = await sonojot.open({ settings: { autoPaste: false } });
    await sonojot.navigate({ tab: "dictation", stage: "input" });
    const reading = await meterReading(page.locator(".input-meter .meter"));
    testInfo.annotations.push({ type: "measure", description: `input meter ${reading.box.width}px wide; bar widths ${[...new Set(reading.bars.map((b) => b.width))].join(", ")}px` });
    expect(Math.min(...reading.bars.map((b) => b.width))).toBeGreaterThanOrEqual(1);
  });

  test("Shortcut and mic: Test with a dictation drives the input meter's level", async ({ sonojot }) => {
    const page = await sonojot.open({ settings: { autoPaste: false } });
    await sonojot.navigate({ tab: "dictation", stage: "input" });
    const meter = page.locator(".input-meter .meter");
    await expect(meter).toHaveAttribute("aria-valuetext", "Audio input inactive");
    await page.locator("summary").filter({ hasText: "Test microphone" }).click();
    await page.getByRole("button", { name: "Test with a dictation" }).click();
    // DOM only here (see the defect above): lit classes and aria value follow the frames.
    const level = async (at) => {
      await sonojot.waitForCaptured(at);
      sonojot.backend.freeze();
      await page.waitForTimeout(180);
      const dom = await readBars(meter);
      const expected = Math.round(normalizeRms(sonojot.backend.snapshotPatch.audioLevel ?? 0) * 100);
      sonojot.backend.thaw();
      return { ...dom, expected };
    };
    const quiet = await level(0.3);
    const loud = await level(middle(word("grock")));
    for (const r of [quiet, loud]) expect(r.valueNow).toBe(r.expected);
    expect(quiet.lit).toBeLessThanOrEqual(1);
    expect(loud.lit).toBeGreaterThanOrEqual(14);
    await sonojot.waitForWords("launch");
    await page.getByRole("button", { name: "Finish dictation", exact: true }).click();
    await sonojot.waitForState("idle");
    // "The test uses your dictation settings, including automatic paste and history."
    expect(sonojot.backend.lastDelivery).toMatchObject({ kind: "copied", text: "Please ask grock about the castrel launch." });
    expect(sonojot.backend.history.at(-1).published).toBe("Please ask grock about the castrel launch.");
  });
});

test.describe("setup microphone meter", () => {
  async function toMicrophoneStep(sonojot) {
    const page = await sonojot.open({ firstRun: true, settings: { autoPaste: false } }, { expectShell: false });
    const primary = page.locator(".onboarding-footer button.continue");
    for (let step = 0; step < 6; step++) {
      if (await page.getByRole("heading", { name: "Your microphone" }).isVisible()) return page;
      const terms = page.getByRole("checkbox", { name: "I agree to the SonoJot Terms of Use" });
      if ((await terms.isVisible()) && !(await terms.isChecked())) await terms.check();
      await expect(primary).toBeEnabled({ timeout: 8000 });
      await primary.click();
    }
    await expect(page.getByRole("heading", { name: "Your microphone" })).toBeVisible();
    return page;
  }

  test("the first-run microphone check rises with speech and confirms it", async ({ sonojot }, testInfo) => {
    const page = await toMicrophoneStep(sonojot);
    const meter = page.locator(".microphone-well .meter");
    const readings = [];
    for (const at of [0.3, middle(word("grock")), middle(word("castrel"))]) {
      await sonojot.waitForCaptured(at);
      sonojot.backend.freeze();
      await page.waitForTimeout(450); // the step polls every 200 ms
      readings.push(await meterReading(meter));
      sonojot.backend.thaw();
    }
    for (const r of readings) {
      expect(r.agree, `DOM ${r.lit} vs painted ${r.pixels.litBars} ${r.pixels.litPattern}`).toBe(true);
      expect(Math.min(...r.bars.map((b) => b.width))).toBeGreaterThanOrEqual(1);
    }
    expect(readings[0].lit).toBeLessThanOrEqual(1);
    expect(readings[1].lit).toBeGreaterThanOrEqual(14);
    expect(readings[2].lit).toBeGreaterThanOrEqual(14);
    await verifyPicture(page, testInfo, "setup-microphone-step", { theme: "fog", baseline: false, layout: true });
  });

  test("the first-run microphone check stays calm on silence", async ({ sonojot }) => {
    sonojot.backend.useAudio("silence");
    const page = await toMicrophoneStep(sonojot);
    const meter = page.locator(".microphone-well .meter");
    for (const at of [0.5, 1.2]) {
      await sonojot.waitForCaptured(at);
      sonojot.backend.freeze();
      await page.waitForTimeout(450);
      const r = await meterReading(meter);
      sonojot.backend.thaw();
      expect(r.lit).toBe(0);
      expect(r.pixels.litBars).toBe(0);
    }
  });
});

test.describe("meeting meters", () => {
  const mic = scripts.meetingMicrophone.words;
  const sys = scripts.meetingSystem.words;

  async function startMeeting(sonojot) {
    const page = await sonojot.open({ settings: { meetingSource: "both" } }, { path: "/?page=meetings" });
    await page.getByRole("button", { name: "● Record meeting" }).click();
    await expect(page.getByRole("region", { name: "Recording this meeting" })).toBeVisible();
    return page;
  }

  /** Freeze at `seconds` and read both ink traces. */
  async function tracesAt(sonojot, page, seconds) {
    await sonojot.waitForCaptured(seconds);
    sonojot.backend.freeze();
    try {
      await page.waitForTimeout(600); // the band samples levels every 250 ms
      return {
        at: seconds,
        levels: structuredClone(sonojot.backend.snapshotPatch.meetingLevels),
        you: await readTrace(page.getByRole("img", { name: "You input trace" })),
        others: await readTrace(page.getByRole("img", { name: "Others input trace" })),
      };
    } finally {
      sonojot.backend.thaw();
    }
  }

  test("each source's trace follows its own audio", async ({ sonojot }, testInfo) => {
    const page = await startMeeting(sonojot);
    const youSpeaking = await tracesAt(sonojot, page, middle(mic[2]));
    const othersSpeaking = await tracesAt(sonojot, page, middle(sys[1]));
    await verifyPicture(page, testInfo, "meeting-recording-band", { element: page.getByRole("region", { name: "Recording this meeting" }), baseline: false, layout: true, scope: ".recording-band" });
    await page.getByRole("button", { name: /Stop/ }).first().click();
    await expect(page.getByRole("region", { name: "Recording this meeting" })).toHaveCount(0);
    testInfo.annotations.push({ type: "traces", description: JSON.stringify({ youSpeaking: { you: youSpeaking.you.current, others: youSpeaking.others.current }, othersSpeaking: { you: othersSpeaking.you.current, others: othersSpeaking.others.current } }) });
    // Levels in the snapshot come from the two captured streams.
    expect(normalizeRms(youSpeaking.levels.microphone)).toBeGreaterThan(0.5);
    expect(normalizeRms(youSpeaking.levels.system)).toBeLessThan(0.05);
    expect(normalizeRms(othersSpeaking.levels.system)).toBeGreaterThan(0.5);
    expect(normalizeRms(othersSpeaking.levels.microphone)).toBeLessThan(0.05);
    // Geometry: the speaking side's recent strokes are tall, the quiet side's flat.
    expect(youSpeaking.you.current).toBeGreaterThan(youSpeaking.others.current + 0.05);
    expect(othersSpeaking.others.current).toBeGreaterThan(othersSpeaking.you.current + 0.02);
    // Pixels: the painted ink is taller where the voice is.
    expect(youSpeaking.you.inkHeightPx).toBeGreaterThan(3);
    expect(othersSpeaking.others.inkHeightPx).toBeGreaterThan(3);
  });

  test("screen tab shows one meter per source during a meeting", async ({ sonojot }) => {
    await startMeeting(sonojot);
    const tab = await sonojot.openScreenTab();
    await tab.getByRole("button", { name: "Open dictation controls" }).click();
    const stems = tab.locator(".tab-stems .meter");
    await expect(stems).toHaveCount(2);
    await sonojot.waitForCaptured(middle(mic[3]));
    sonojot.backend.freeze();
    await tab.waitForTimeout(200);
    const you = await meterReading(stems.nth(0));
    const others = await meterReading(stems.nth(1));
    sonojot.backend.thaw();
    expect(you.agree && others.agree).toBe(true);
    expect(you.lit).toBeGreaterThan(others.lit + 8);
    expect(others.lit).toBeLessThanOrEqual(1);
  });

  test("a lost microphone flattens its meter and is labelled", async ({ sonojot }) => {
    const page = await startMeeting(sonojot);
    await sonojot.waitForCaptured(0.6);
    sonojot.backend.meetingDomain.dropSource("microphone");
    const band = page.getByRole("region", { name: "Recording this meeting" });
    await expect(band).toContainText("LOST · RECONNECTING");
    await expect(band.getByLabel("Recording source status")).toContainText("Microphone lost");
    const reading = await tracesAt(sonojot, page, middle(mic[3]));
    expect(reading.levels.microphone).toBe(0);
    sonojot.backend.meetingDomain.restoreSource("microphone");
    await expect(band).not.toContainText("LOST · RECONNECTING");
    await page.getByRole("button", { name: /Stop/ }).first().click();
  });
});
