// 8. Speaker labelling: the diarizer tells the two system-audio voices apart
// by pitch, every turn is labelled distinctly, renaming one speaker updates
// every passage and survives a reload, a single passage can be reassigned,
// search filters meetings and jumps to the matching one, and turning speaker
// names off and on keeps the names you gave.
import { test, expect } from "../bridge/harness.mjs";
import { verifyPicture } from "../visual/picture.mjs";
import { passages, recordMeeting, transcribe } from "./meeting-flows.mjs";

async function transcribedMeeting(sonojot) {
  const { page, meeting } = await recordMeeting(sonojot, { seconds: 7.0 });
  await transcribe(page);
  return { page, meeting: sonojot.backend.meetings.find((m) => m.id === meeting.id) };
}

async function rename(page, from, to, scope = "all") {
  await page.getByRole("button", { name: `Rename speaker ${from}` }).first().click();
  const sheet = page.getByRole("dialog", { name: `Rename “${from}”` });
  await sheet.getByRole("textbox", { name: "Speaker name" }).fill(to);
  await sheet.getByRole("button", { name: scope === "all" ? /^(All \d+ passages|Rename)$/ : "Only this one" }).click();
  await expect(sheet).toHaveCount(0);
}

test("speaker turns are distinct and follow the voices in the audio", async ({ sonojot }, testInfo) => {
  const { page, meeting } = await transcribedMeeting(sonojot);
  const rows = await passages(page);
  expect(rows.map((r) => r.speaker)).toEqual(["You", "Speaker 1", "Speaker 2", "You", "Speaker 1"]);
  expect(rows[1].text).toBe("The build is green.");
  expect(rows[2].text).toBe("I will send notes.");
  // The diarizer's evidence: two separate pitch clusters on the system side.
  const pitches = meeting.diarization.filter((t) => t.pitch).map((t) => [t.speaker, t.pitch]);
  const byVoice = Object.groupBy(pitches, ([speaker]) => speaker);
  expect(Object.keys(byVoice).sort()).toEqual(["Speaker 1", "Speaker 2"]);
  expect(Math.abs(byVoice["Speaker 2"][0][1] - byVoice["Speaker 1"][0][1])).toBeGreaterThan(50);
  await expect(page.locator(".meeting-heading").locator("..")).toContainText("3 speakers");
  await verifyPicture(page, testInfo, "meeting-speaker-turns", {
    theme: "fog",
    baseline: false,
    regions: [
      { name: "first passage", locator: page.locator(".transcript-passage").first(), distinct: "passages" },
      { name: "second passage", locator: page.locator(".transcript-passage").nth(1), distinct: "passages" },
      { name: "third passage", locator: page.locator(".transcript-passage").nth(2), distinct: "passages" },
    ],
  });
});

test("renaming a speaker updates every passage, the saved meeting and survives a reload", async ({ sonojot }) => {
  const { page, meeting } = await transcribedMeeting(sonojot);
  await rename(page, "Speaker 1", "Dana Ortiz");
  let rows = await passages(page);
  expect(rows.map((r) => r.speaker)).toEqual(["You", "Dana Ortiz", "Speaker 2", "You", "Dana Ortiz"]);
  expect(meeting.transcript).not.toContain("Speaker 1:");
  expect(meeting.transcript.match(/Dana Ortiz:/g)).toHaveLength(2);
  expect(sonojot.backend.calls.filter((c) => c.command === "rename_meeting_speaker").map((c) => c.args)).toEqual([
    expect.objectContaining({ id: meeting.id, from: "Speaker 1", to: "Dana Ortiz" }),
  ]);
  // Reload the window: the native side kept the change.
  await page.reload();
  await page.getByRole("navigation", { name: "Main navigation" }).getByRole("button", { name: "Meetings", exact: true }).click();
  await page.getByRole("button", { name: /Untitled meeting/ }).first().click();
  await page.getByRole("tab", { name: "Transcript" }).click();
  rows = await passages(page);
  expect(rows.filter((r) => r.speaker === "Dana Ortiz")).toHaveLength(2);
  // Notes written afterwards use the new name.
  await page.getByRole("tab", { name: "Notes" }).click();
  await page.getByRole("main").getByRole("button", { name: "Write notes", exact: true }).click();
  await page.getByRole("dialog", { name: "Write notes" }).getByRole("button", { name: "Write notes", exact: true }).click();
  await expect(page.getByRole("region", { name: "Meeting notes" })).toContainText("Dana Ortiz:");
});

test("Only this one reassigns a single passage to an existing speaker", async ({ sonojot }) => {
  const { page, meeting } = await transcribedMeeting(sonojot);
  // The last passage was the first voice; give it to Speaker 2.
  await page.locator(".transcript-passage").nth(4).getByRole("button", { name: "Rename speaker Speaker 1" }).click();
  const sheet = page.getByRole("dialog", { name: "Rename “Speaker 1”" });
  await sheet.getByRole("group", { name: "Existing speakers" }).getByRole("button", { name: "Speaker 2" }).click();
  await expect(sheet.getByRole("textbox", { name: "Speaker name" })).toHaveValue("Speaker 2");
  await sheet.getByRole("button", { name: "Only this one" }).click();
  const rows = await passages(page);
  expect(rows.map((r) => r.speaker)).toEqual(["You", "Speaker 1", "Speaker 2", "You", "Speaker 2"]);
  expect(meeting.transcript.match(/Speaker 1:/g)).toHaveLength(1);
});

test("search filters the meeting list and jumps to the matching meeting", async ({ sonojot }) => {
  const { page } = await transcribedMeeting(sonojot);
  await rename(page, "Speaker 2", "Priya");
  await page.getByRole("button", { name: "Back to Meetings" }).click();
  const search = page.getByRole("searchbox", { name: "Search meetings" });
  await search.fill("send notes");
  await expect(page.getByRole("button", { name: /Untitled meeting/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /Design review/ })).toHaveCount(0);
  await expect(page.getByRole("main")).toContainText("Priya: I will send notes.");
  await search.fill("March");
  await expect(page.getByRole("button", { name: /Client call/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /Untitled meeting/ })).toHaveCount(0);
  await search.fill("Priya");
  await page.getByRole("button", { name: /Untitled meeting/ }).first().click();
  await page.getByRole("tab", { name: "Transcript" }).click();
  await expect(page.locator(".transcript-passage").filter({ hasText: "I will send notes." })).toContainText("Priya");
});

test("turning speaker names off merges other voices; turning them on restores your names", async ({ sonojot }) => {
  const { page } = await transcribedMeeting(sonojot);
  await rename(page, "Speaker 1", "Dana");
  const menu = async () => {
    await page.getByRole("button", { name: "Meeting options" }).click();
    return page.getByRole("dialog", { name: "Meeting", exact: true });
  };
  let sheet = await menu();
  await sheet.getByRole("switch", { name: "Speaker names" }).click();
  await expect.poll(async () => (await passages(page)).map((r) => r.speaker)).toEqual(["You", "Other speakers", "You", "Other speakers"]);
  if (await sheet.isVisible()) await sheet.getByRole("button", { name: "Close sheet" }).click();
  sheet = await menu();
  await sheet.getByRole("switch", { name: "Speaker names" }).click();
  await expect.poll(async () => (await passages(page)).map((r) => r.speaker)).toEqual(["You", "Dana", "Speaker 2", "You", "Dana"]);
});
