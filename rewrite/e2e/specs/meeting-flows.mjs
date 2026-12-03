// Meeting flows shared by the meetings and speaker specs.
import { expect } from "@playwright/test";

export const band = (page) => page.getByRole("region", { name: "Recording this meeting" });

/** Record a two-source meeting for `seconds` of fixture audio, then stop. */
export async function recordMeeting(sonojot, { seconds = 7.0, source = "both", during } = {}) {
  const page = await sonojot.open({ settings: { meetingSource: source, autoPaste: false } }, { path: "/?page=meetings" });
  await startRecording(page);
  if (during) await during(page);
  await sonojot.waitForCaptured(seconds);
  await band(page).getByRole("button", { name: /Stop/ }).click();
  await expect(band(page)).toHaveCount(0);
  // The app opens the meeting it just saved.
  await expect(page.locator(".meeting-heading")).toContainText("Untitled meeting");
  const meeting = sonojot.backend.meetings.at(-1);
  expect(meeting.status).toBe("ready");
  return { page, meeting };
}

/** Press Record meeting and accept a one-sided-recording confirmation if asked. */
export async function startRecording(page, choice = /Record microphone only|Record anyway|Start anyway/) {
  await page.getByRole("button", { name: "● Record meeting" }).click();
  const confirm = page.getByRole("dialog").getByRole("button", { name: choice });
  await expect(band(page).or(confirm).first()).toBeVisible();
  if (await confirm.isVisible()) await confirm.first().click();
  await expect(band(page)).toBeVisible();
}

/** Open a meeting from the list and transcribe it through the Transcribe sheet. */
export async function transcribe(page, title = "Untitled meeting") {
  if (!(await page.locator(".meeting-heading").isVisible())) {
    await page.getByRole("button", { name: new RegExp(title) }).first().click();
  }
  await expect(page.locator(".meeting-heading")).toBeVisible();
  await page.getByRole("tab", { name: "Transcript" }).click();
  await page.getByRole("button", { name: "Transcribe recording" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Transcribe", exact: true }).click();
  await expect(page.locator(".transcript-passage").first()).toBeVisible({ timeout: 10_000 });
}

/** Passages as rendered: [{ speaker, time, text }]. */
export function passages(page) {
  return page.locator(".transcript-passage").evaluateAll((rows) =>
    rows.map((row) => ({
      speaker: row.querySelector(".speaker-label")?.textContent.trim() ?? null,
      time: row.querySelector("time")?.textContent.trim() ?? null,
      text: row.querySelector(".passage-text, textarea")?.textContent.trim() ?? "",
    })),
  );
}

export const seconds = (clock) => clock.split(":").reduce((total, part) => total * 60 + Number(part), 0);
