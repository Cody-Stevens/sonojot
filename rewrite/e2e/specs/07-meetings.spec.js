// 7. Meetings with microphone and system (desktop) audio: start and stop a
// two-source recording, dual meters, a source outage and how it shows in the
// timeline, transcription, notes and the audio export written to disk.
import { existsSync } from "node:fs";
import { test, expect } from "../bridge/harness.mjs";
import { readWav, rms, SAMPLE_RATE, VAD_RMS } from "../lib/audio.mjs";
import { scripts } from "../fixtures/scripts.mjs";
import { verifyPicture } from "../visual/picture.mjs";
import { band, passages, recordMeeting, seconds, startRecording, transcribe } from "./meeting-flows.mjs";

test("record both sources, stop, and the meeting is saved with its length", async ({ sonojot }, testInfo) => {
  const { page, meeting } = await recordMeeting(sonojot, {
    seconds: 3.0,
    during: async (page) => {
      await expect(page.getByRole("banner")).toContainText("Meeting recording");
      await expect(band(page).getByRole("img", { name: "You input trace" })).toBeVisible();
      await expect(band(page).getByRole("img", { name: "Others input trace" })).toBeVisible();
      await verifyPicture(page, testInfo, "meetings-recording", {
        theme: "fog",
        baseline: false,
        regions: [{ name: "recording band", locator: band(page), within: { top: [0.1, 0.25] } }],
      });
    },
  });
  expect(meeting.source).toBe("both");
  expect(meeting.durationSeconds).toBeGreaterThanOrEqual(3);
  await page.getByRole("button", { name: "Back to Meetings" }).click();
  await expect(page.getByRole("button", { name: /Untitled meeting/ }).first()).toBeVisible();
  expect(sonojot.backend.calls.map((c) => c.command)).toEqual(expect.arrayContaining(["start_meeting", "stop_meeting"]));
});

test("microphone-only recording leaves the system side marked not recorded", async ({ sonojot }) => {
  const page = await sonojot.open({ settings: { meetingSource: "microphone" } }, { path: "/?page=meetings" });
  await page.getByRole("button", { name: "● Record meeting" }).click();
  // Recording one side asks first.
  await expect(page.getByRole("dialog")).toContainText("Record only your microphone?");
  await page.getByRole("dialog").getByRole("button", { name: "Record microphone only" }).click();
  await expect(band(page)).toContainText("NOT RECORDED");
  await sonojot.waitForCaptured(2.4);
  // The system voice is speaking now, but it is not captured.
  expect(sonojot.backend.snapshotPatch.meetingLevels.system).toBe(0);
  await band(page).getByRole("button", { name: /Stop/ }).click();
  const recording = sonojot.backend.meetingDomain.recordings.get(sonojot.backend.meetings.at(-1).id);
  expect(rms(recording.system)).toBe(0);
  expect(rms(recording.microphone)).toBeGreaterThan(VAD_RMS);
});

test("denied system-audio permission is explained while recording", async ({ sonojot }) => {
  const page = await sonojot.open({ settings: { meetingSource: "both" }, capabilities: { systemAudio: false, systemAudioStatus: "denied" } }, { path: "/?page=meetings" });
  await startRecording(page);
  await expect(band(page).getByLabel("Recording source status")).toContainText("System audio is off");
  await band(page).getByRole("button", { name: /Stop/ }).click();
});

test("transcription keeps the timeline in order with timecodes inside the recording", async ({ sonojot }) => {
  const { page, meeting } = await recordMeeting(sonojot, { seconds: 7.0 });
  await transcribe(page);
  const rows = await passages(page);
  expect(rows.length).toBeGreaterThanOrEqual(4);
  const times = rows.map((r) => seconds(r.time));
  expect([...times].sort((a, b) => a - b)).toEqual(times);
  expect(Math.max(...times)).toBeLessThanOrEqual(meeting.durationSeconds);
  const text = rows.map((r) => r.text.toLowerCase()).join(" ");
  for (const word of ["ship", "friday", "build", "green", "notes", "agreed"]) expect(text).toContain(word);
  expect(sonojot.backend.meetings.at(-1).status).toBe("transcribed");
});

test("a microphone outage is recorded, shown as a gap, and its words are missing", async ({ sonojot }, testInfo) => {
  const mic = scripts.meetingMicrophone.words;
  const { page, meeting } = await recordMeeting(sonojot, {
    seconds: 7.0,
    during: async (page) => {
      // Drop the microphone over "agreed thanks" (4.5–5.4 s).
      await sonojot.waitForCaptured(4.3);
      sonojot.backend.meetingDomain.dropSource("microphone");
      await expect(band(page)).toContainText("LOST · RECONNECTING");
      await sonojot.waitForCaptured(5.6);
      sonojot.backend.meetingDomain.restoreSource("microphone");
      await expect(band(page)).not.toContainText("LOST · RECONNECTING");
    },
  });
  expect(meeting.audioOutages).toEqual([expect.objectContaining({ source: "microphone", reason: "Microphone disconnected" })]);
  const outage = meeting.audioOutages[0];
  expect(outage.startSeconds).toBeGreaterThanOrEqual(4.2);
  expect(outage.endSeconds).toBeLessThanOrEqual(5.9);
  expect(meeting.missingSeconds).toBeGreaterThanOrEqual(1);
  await transcribe(page);
  await expect(page.getByLabel("Transcript gap")).toBeVisible();
  const text = (await passages(page)).map((r) => r.text.toLowerCase()).join(" ");
  expect(text).toContain("friday");
  expect(text).not.toContain("agreed");
  expect(text).not.toContain("thanks");
  expect(mic.find((w) => w.text === "agreed").start).toBeGreaterThan(outage.startSeconds);
  await verifyPicture(page, testInfo, "meeting-transcript-with-gap", { theme: "fog", baseline: false });
});

test("notes are written from the transcript", async ({ sonojot }) => {
  const { page } = await recordMeeting(sonojot, { seconds: 7.0 });
  await transcribe(page);
  await page.getByRole("tab", { name: "Notes" }).click();
  await page.getByRole("main").getByRole("button", { name: "Write notes", exact: true }).click();
  await page.getByRole("dialog", { name: "Write notes" }).getByRole("button", { name: "Write notes", exact: true }).click();
  const notes = page.getByRole("region", { name: "Meeting notes" });
  await expect(notes).toContainText("You:");
  await expect(notes).toContainText(/Speaker 1:/);
  expect(sonojot.backend.meetings.at(-1).notes).toMatch(/^- /);
});

test("the original recording exports as a WAV that holds both sources", async ({ sonojot }, testInfo) => {
  const { page, meeting } = await recordMeeting(sonojot, { seconds: 4.0 });
  await page.getByRole("button", { name: "Meeting options" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Export other formats…", exact: true }).click();
  await page.evaluate(() => window.__testDialogSave("C:/Exports/team-sync.wav"));
  await page.getByRole("button", { name: "Save recording (.wav)", exact: true }).click();
  await expect(page.locator(".audio-export").getByRole("status")).toContainText("Original recording saved.");
  const exported = sonojot.backend.meetingDomain.exports.at(-1);
  expect(exported).toMatchObject({ id: meeting.id, requested: "C:/Exports/team-sync.wav" });
  expect(existsSync(exported.file)).toBe(true);
  const wav = readWav(exported.file);
  expect(wav.sampleRate).toBe(SAMPLE_RATE);
  expect(wav.samples.length / SAMPLE_RATE).toBeCloseTo(sonojot.backend.meetingDomain.recordings.get(meeting.id).microphone.length / SAMPLE_RATE, 1);
  // You speak around 1 s, the other side around 2.3 s: both are in the file.
  const at = (s) => rms(wav.samples, (s - 0.1) * SAMPLE_RATE, (s + 0.1) * SAMPLE_RATE);
  expect(at(1.0)).toBeGreaterThan(VAD_RMS);
  expect(at(2.25)).toBeGreaterThan(VAD_RMS);
  testInfo.annotations.push({ type: "export", description: exported.file });
});

test("discarding a recording removes it", async ({ sonojot }) => {
  const page = await sonojot.open({ settings: { meetingSource: "both" } }, { path: "/?page=meetings" });
  await startRecording(page);
  await sonojot.waitForCaptured(1.0);
  const count = sonojot.backend.meetings.length;
  await band(page).getByRole("button", { name: "Recording options" }).click();
  await page.getByRole("dialog").getByRole("button", { name: /Discard/ }).click();
  const confirm = page.getByRole("dialog").getByRole("button", { name: /Discard/ }).last();
  if (await confirm.isVisible().catch(() => false)) await confirm.click();
  await expect(band(page)).toHaveCount(0);
  expect(sonojot.backend.meetings.length).toBe(count - 1);
});
