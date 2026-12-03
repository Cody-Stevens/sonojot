// Meetings for the simulated capture owner: two-source recording (microphone
// and system audio streamed from the synthetic WAVs in real time), source
// outages, transcription that only "hears" words whose audio was captured and
// voiced, a pitch-based diarizer for the system side, speaker renaming,
// notes, search and a real WAV export of what was recorded.
import { writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { encodeWav, estimatePitch, rms, SAMPLE_RATE, VAD_RMS } from "../lib/audio.mjs";

const clock = (seconds) => {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
};

const SPEAKER_LINE = /^\[([\d:]+)\] ([^:]+):(.*)$/;

export function seedMeetings() {
  return [
    {
      id: "meeting-one",
      title: "Design review",
      createdAt: "2026-09-10T20:00:00Z",
      durationSeconds: 300,
      status: "ready",
      hasAudio: true,
      hasTranscript: true,
      audioOutages: [],
      missingSeconds: 0,
      cleanedTranscript: null,
      transcriptionStoppedAtSeconds: null,
      transcript: "Keep 4.6. Do not replace the backup.",
      notes: "",
      source: "microphone",
      audioPath: "fixture://design-review.wav",
      error: null,
      speakerCount: 0,
      speakerLabels: true,
    },
    {
      id: "meeting-outage",
      title: "Client call",
      createdAt: "2026-09-09T20:00:00Z",
      durationSeconds: 2892,
      status: "transcribed",
      hasAudio: true,
      hasTranscript: true,
      source: "both",
      speakerCount: 3,
      speakerLabels: true,
      transcript:
        "[12:31] Speaker 1: The main thing for us is the timeline in March.\n\n[12:55] You: Sorry, I lost you for a second. You were saying March?\n\n[13:10] Speaker 2: Yes, the March launch.\n\n[13:24] Speaker 1: And the budget review after that.",
      cleanedTranscript: null,
      notes: "Discuss the March timeline.",
      audioOutages: [{ source: "microphone", startSeconds: 760, endSeconds: 774, reason: "Microphone disconnected" }],
      missingSeconds: 14,
      recordingWarnings: [],
      recognitionWarnings: [],
      transcriptionStoppedAtSeconds: null,
      audioPath: "fixture://client-call.wav",
      error: null,
    },
  ];
}

export class MeetingDomain {
  constructor(backend, { microphone, system }) {
    this.backend = backend;
    this.sources = { microphone, system };
    this.meetings = seedMeetings();
    this.recordings = new Map();
    this.capture = null;
    this.transcriptions = new Map();
    this.exports = [];
  }

  find(id) {
    const meeting = this.meetings.find((m) => m.id === id);
    if (!meeting) throw new Error("This meeting is no longer in the library.");
    return meeting;
  }

  touch() {
    this.backend.patch({ meetingsRevision: ++this.backend.meetingsRevision });
  }

  start(command, args, context) {
    const settings = context.settings ?? {};
    if (!settings.meetingConsentAcknowledged)
      throw new Error("MEETING_CONSENT_REQUIRED: Review the recording reminder before starting a meeting.");
    if (this.capture) throw new Error("A meeting is already recording.");
    if (this.backend.dictation.active) throw new Error("Finish the dictation before recording a meeting.");
    const saved = settings.meetingSource ?? "both";
    if (command === "start_meeting" && args.source && args.source !== saved)
      throw new Error("Meeting audio source changed. Review Record from before starting.");
    const systemStatus = context.capabilities?.systemAudioStatus ?? "ready";
    const recorded = saved === "both" && systemStatus === "unsupported" ? "microphone" : saved;
    const id = `meeting-${Date.now().toString(36)}`;
    const meeting = {
      id,
      title: args.title || "Untitled meeting",
      createdAt: new Date().toISOString(),
      durationSeconds: 0,
      status: "recording",
      hasAudio: true,
      hasTranscript: false,
      audioOutages: [],
      missingSeconds: 0,
      cleanedTranscript: null,
      transcriptionStoppedAtSeconds: null,
      transcript: "",
      notes: "",
      source: recorded,
      audioPath: null,
      error: null,
      speakerCount: 0,
      speakerLabels: settings.meetingSpeakerLabels ?? true,
      autoNamed: false,
    };
    this.meetings.push(meeting);
    const total = Math.max(this.sources.microphone.samples.length, this.sources.system.samples.length);
    this.capture = {
      id,
      startedAt: performance.now(),
      recorded,
      total,
      captured: { microphone: new Float32Array(total), system: new Float32Array(total) },
      position: 0,
      lost: { microphone: null, system: null },
      outages: [],
      lastPublish: 0,
      timer: setInterval(() => this.tick(), 20),
    };
    const systemNotice = recorded !== saved ? "unsupported" : recorded !== "microphone" && ["notDetermined", "denied"].includes(systemStatus) ? "permission" : null;
    this.backend.patch({
      meetingRecording: true,
      activeMeetingId: id,
      meetingLevels: null,
      meetingSystemAudio: systemNotice,
      meetingSourceStatus: systemNotice === "permission" ? ["System audio is off. Allow it in System Settings."] : [],
      meetingsRevision: ++this.backend.meetingsRevision,
    });
    return meeting;
  }

  tick() {
    const capture = this.capture;
    if (!capture || this.backend.frozen) return;
    const now = performance.now();
    const target = Math.min(capture.total, Math.floor(((now - capture.startedAt) / 1000) * SAMPLE_RATE));
    for (const source of ["microphone", "system"]) {
      const off = capture.recorded !== "both" && capture.recorded !== source;
      if (off || capture.lost[source] !== null) continue;
      capture.captured[source].set(this.sources[source].samples.subarray(capture.position, target), capture.position);
    }
    capture.position = target;
    if (now - capture.lastPublish >= 100) {
      capture.lastPublish = now;
      const block = Math.ceil(SAMPLE_RATE / 100);
      const level = (source) => {
        const off = capture.recorded !== "both" && capture.recorded !== source;
        if (off || capture.lost[source] !== null) return 0;
        return Math.min(1, rms(capture.captured[source], target - block, target));
      };
      this.backend.patch({ meetingLevels: { microphone: level("microphone"), system: level("system") } });
    }
    if (target >= capture.total) {
      // The fixture ran out: keep recording silence like a quiet room.
      capture.total += SAMPLE_RATE * 5;
      for (const source of ["microphone", "system"]) {
        const grown = new Float32Array(capture.total);
        grown.set(capture.captured[source]);
        capture.captured[source] = grown;
      }
    }
  }

  /** Simulate a device dropping out (unplugged mic, stopped system audio). */
  dropSource(source) {
    const capture = this.capture;
    if (!capture || capture.lost[source] !== null) return;
    capture.lost[source] = capture.position / SAMPLE_RATE;
    const label = source === "microphone" ? "Microphone" : "System audio";
    this.backend.patch({
      meetingSourceStatus: [...(this.backend.snapshotPatch.meetingSourceStatus ?? []), `${label} lost — reconnecting`],
      ...(source === "system" ? { meetingSystemAudio: "lost" } : {}),
    });
  }

  restoreSource(source) {
    const capture = this.capture;
    if (!capture || capture.lost[source] === null) return;
    const start = capture.lost[source];
    const end = capture.position / SAMPLE_RATE;
    capture.outages.push({
      source,
      startSeconds: +start.toFixed(2),
      endSeconds: +end.toFixed(2),
      reason: source === "microphone" ? "Microphone disconnected" : "System audio stopped",
    });
    capture.lost[source] = null;
    const label = source === "microphone" ? "Microphone" : "System audio";
    this.backend.patch({
      meetingSourceStatus: (this.backend.snapshotPatch.meetingSourceStatus ?? []).filter((line) => !line.startsWith(label)),
      ...(source === "system" ? { meetingSystemAudio: null } : {}),
    });
  }

  stop() {
    const capture = this.capture;
    if (!capture) throw new Error("No meeting is recording.");
    this.tick();
    clearInterval(capture.timer);
    for (const source of ["microphone", "system"]) if (capture.lost[source] !== null) this.restoreSource(source);
    const seconds = capture.position / SAMPLE_RATE;
    const meeting = this.find(capture.id);
    const trim = (samples) => samples.slice(0, capture.position);
    this.recordings.set(capture.id, {
      microphone: trim(capture.captured.microphone),
      system: trim(capture.captured.system),
      recorded: capture.recorded,
    });
    const missing = capture.outages.reduce((sum, o) => sum + (o.endSeconds - o.startSeconds), 0);
    Object.assign(meeting, {
      status: "ready",
      durationSeconds: Math.max(1, Math.round(seconds)),
      audioOutages: capture.outages,
      missingSeconds: Math.round(missing),
      audioPath: `sim://${capture.id}.wav`,
    });
    this.capture = null;
    this.backend.patch({
      meetingRecording: false,
      activeMeetingId: null,
      meetingLevels: null,
      meetingSystemAudio: null,
      meetingSourceStatus: [],
      meetingsRevision: ++this.backend.meetingsRevision,
    });
    return meeting;
  }

  discard(args) {
    if (!args.confirmed) throw new Error("Confirm before discarding the recording.");
    const capture = this.capture;
    if (!capture || capture.id !== args.id) throw new Error("The recording changed.");
    clearInterval(capture.timer);
    this.capture = null;
    this.meetings = this.meetings.filter((m) => m.id !== args.id);
    this.backend.patch({
      meetingRecording: false,
      activeMeetingId: null,
      meetingLevels: null,
      meetingSystemAudio: null,
      meetingSourceStatus: [],
      meetingsRevision: ++this.backend.meetingsRevision,
    });
    return null;
  }

  /**
   * Words the recognizer can hear: the script word lies inside the captured
   * audio and that stretch is voiced in the recording (not lost to an outage).
   */
  heardWords(id) {
    const recording = this.recordings.get(id);
    if (!recording) return null;
    const words = [];
    for (const source of ["microphone", "system"]) {
      const samples = recording[source];
      for (const word of this.sources[source].script.words) {
        const start = Math.round(word.start * SAMPLE_RATE);
        const end = Math.round(word.end * SAMPLE_RATE);
        if (end > samples.length) continue;
        if (rms(samples, start, end) < VAD_RMS) continue;
        words.push({ ...word, source });
      }
    }
    return words.sort((a, b) => a.start - b.start);
  }

  /**
   * Cluster system-audio words by estimated pitch (one cluster per voice),
   * then group consecutive words of the same speaker into turns.
   */
  diarize(id, words) {
    const recording = this.recordings.get(id);
    const clusters = [];
    const labelled = words.map((word) => {
      if (word.source === "microphone") return { ...word, speaker: "You", pitch: null };
      const pitch = estimatePitch(recording.system, SAMPLE_RATE, word.start, word.end) ?? 0;
      let index = clusters.findIndex((center) => Math.abs(center - pitch) < 40);
      if (index < 0) {
        clusters.push(pitch);
        index = clusters.length - 1;
      }
      return { ...word, speaker: `Speaker ${index + 1}`, pitch: Math.round(pitch) };
    });
    const turns = [];
    for (const word of labelled) {
      const last = turns.at(-1);
      if (last && last.speaker === word.speaker && word.start - last.end < 0.6) {
        last.words.push(word.text);
        last.end = word.end;
        continue;
      }
      turns.push({ source: word.source, speaker: word.speaker, pitch: word.pitch, start: word.start, end: word.end, words: [word.text] });
    }
    return { turns, voices: clusters.length };
  }

  transcribe(args) {
    const meeting = this.find(args.id);
    const words = this.heardWords(args.id);
    meeting.status = "transcribing";
    this.touch();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.transcriptions.delete(args.id);
        if (!words) {
          meeting.status = "transcribed";
          resolve(meeting);
          return;
        }
        const { turns, voices } = this.diarize(args.id, words);
        const labels = meeting.speakerLabels !== false;
        const names = meeting.speakerNames ?? {};
        // Without speaker names the other side is one voice, so adjacent
        // turns from it join into one passage.
        const passages = [];
        for (const turn of turns) {
          let who = labels || turn.speaker === "You" ? turn.speaker : "Other speakers";
          who = names[who] ?? who;
          const last = passages.at(-1);
          if (last && last.who === who && turn.start - last.end < 0.6) {
            last.words.push(...turn.words);
            last.end = turn.end;
          } else passages.push({ who, start: turn.start, end: turn.end, words: [...turn.words] });
        }
        const lines = passages.map(({ who, start, words }) => {
          const text = words.join(" ");
          return `[${clock(start)}] ${who}: ${text.charAt(0).toUpperCase()}${text.slice(1)}.`;
        });
        Object.assign(meeting, {
          status: "transcribed",
          hasTranscript: true,
          transcript: lines.join("\n\n"),
          rawTranscript: lines.join("\n\n"),
          cleanedTranscript: null,
          speakerCount: (turns.some((t) => t.speaker === "You") ? 1 : 0) + (labels ? voices : voices ? 1 : 0),
          transcriptionModel: args.model ?? "sim-recognizer",
          diarization: turns.map(({ speaker, start, end, pitch }) => ({ speaker, start, end, pitch: pitch ?? null })),
        });
        this.touch();
        resolve(meeting);
      }, 400);
      this.transcriptions.set(args.id, () => {
        clearTimeout(timer);
        meeting.status = "cancelled";
        this.touch();
        resolve(meeting);
      });
    });
  }

  cancel() {
    for (const cancel of this.transcriptions.values()) cancel();
    this.transcriptions.clear();
    return null;
  }

  speakers(id) {
    const meeting = this.find(id);
    const counts = new Map();
    for (const line of (meeting.transcript ?? "").split("\n")) {
      const match = line.match(SPEAKER_LINE);
      if (match) counts.set(match[2], (counts.get(match[2]) ?? 0) + 1);
    }
    return [...counts.entries()].map(([label, passages]) => ({ label, passages }));
  }

  renameSpeaker(args) {
    const meeting = this.find(args.id);
    const to = String(args.to ?? "").trim();
    if (!to) throw new Error("Enter a speaker name.");
    const rename = (text) =>
      text?.split("\n").map((line) => {
        const match = line.match(SPEAKER_LINE);
        return match && match[2] === args.from ? `[${match[1]}] ${to}:${match[3]}` : line;
      }).join("\n");
    meeting.transcript = rename(meeting.transcript);
    meeting.cleanedTranscript = rename(meeting.cleanedTranscript);
    meeting.rawTranscript = rename(meeting.rawTranscript);
    const names = meeting.speakerNames ?? {};
    for (const key of Object.keys(names)) if (names[key] === args.from) names[key] = to;
    names[args.from] = to;
    meeting.speakerNames = names;
    meeting.speakerCount = this.speakers(args.id).length;
    this.touch();
    return meeting;
  }

  reassign(args) {
    const meeting = this.find(args.id);
    const relabel = (text, from) =>
      text?.split("\n").map((line) => {
        const match = line.match(SPEAKER_LINE);
        return match && match[1] === args.clock && (!from || match[2] === from) ? `[${match[1]}] ${args.to}:${match[3]}` : line;
      }).join("\n");
    meeting.transcript = relabel(meeting.transcript, args.from);
    meeting.cleanedTranscript = relabel(meeting.cleanedTranscript);
    meeting.speakerCount = this.speakers(args.id).length;
    this.touch();
    return meeting;
  }

  setSpeakerLabels(args) {
    const meeting = this.find(args.id);
    if (!args.confirmed && meeting.cleanedTranscript != null)
      throw new Error("Changing speaker labels rebuilds the transcript and replaces your edits.");
    meeting.speakerLabels = args.enabled;
    if (this.recordings.has(args.id)) return this.transcribe({ id: args.id });
    this.touch();
    return meeting;
  }

  generateNotes(id) {
    const meeting = this.find(id);
    const passages = (meeting.cleanedTranscript ?? meeting.transcript ?? "")
      .split("\n")
      .map((line) => line.match(SPEAKER_LINE))
      .filter(Boolean);
    if (!passages.length) throw new Error("Transcribe the meeting before generating notes.");
    const bySpeaker = new Map();
    for (const [, , who, text] of passages) bySpeaker.set(who, [...(bySpeaker.get(who) ?? []), text.trim()]);
    meeting.notes = [...bySpeaker.entries()].map(([who, texts]) => `- ${who}: ${texts.join(" ")}`).join("\n");
    this.touch();
    return meeting;
  }

  clean(id) {
    const meeting = this.find(id);
    meeting.cleanedTranscript = (meeting.transcript ?? "").replace(/\b(\w+), \1\b/g, "$1");
    this.touch();
    return meeting;
  }

  search(query) {
    const q = String(query ?? "").trim().toLowerCase();
    if (!q) return [];
    return this.meetings.flatMap((meeting) => {
      const line = [meeting.title, meeting.notes, meeting.transcript]
        .flatMap((text) => (text ?? "").split("\n"))
        .find((line) => line.toLowerCase().includes(q));
      return line ? [{ id: meeting.id, line }] : [];
    });
  }

  /**
   * Write the captured recording as WAV. Paths from the save dialog are
   * mapped into the test output folder; the harness never writes elsewhere.
   */
  exportAudio(args, outputDir) {
    const meeting = this.find(args.id);
    const recording = this.recordings.get(args.id);
    let samples;
    if (recording) {
      samples = new Float32Array(recording.microphone.length);
      for (let i = 0; i < samples.length; i++) samples[i] = Math.max(-1, Math.min(1, recording.microphone[i] + recording.system[i]));
    } else samples = new Float32Array(Math.round(SAMPLE_RATE * 0.5));
    const name = basename(String(args.path ?? `${meeting.title}.wav`).replace(/\\/g, "/")) || "meeting.wav";
    const file = join(outputDir, name);
    writeFileSync(file, encodeWav(samples));
    this.exports.push({ id: args.id, requested: args.path, file, seconds: samples.length / SAMPLE_RATE });
    return null;
  }
}
