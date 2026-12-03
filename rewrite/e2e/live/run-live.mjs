#!/usr/bin/env node
// Layer 2: run the real compiled SonoJot with a synthetic WAV as its
// microphone (SONOJOT_TEST_AUDIO), drive it the way the OS and agents do,
// and check what it does.
//
//   npm run e2e:live -- [--binary PATH] [--models DIR] [--speech-wav PATH]
//                       [--out DIR] [--keep] [--asr-model ID] [--allow-running]
//
// Steps: isolated environment → launch → CLI channel ready → window
// screenshots → dictation started by `SonoJot --shortcut press` (Linux control
// socket) or the CLI (Windows/macOS) → audio levels sampled while it plays →
// stop → transcript, diagnostics JSON and the test-audio diagnostics event →
// vocabulary round-trip → quit_app → every process in the tree gone.
// Writes report.json and a self-contained report.html in the run folder.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import os from "node:os";
import { normalizeRms, readWav, writeWav } from "../lib/audio.mjs";
import { decodePng, stats } from "../lib/png.mjs";
import { diffImages } from "../lib/pixel-diff.mjs";
import { renderReport } from "../lib/report.mjs";
import { appCliEndpoint, appControlEndpoint, cliInvoke } from "../lib/wire.mjs";
import { audioDir } from "../fixtures/paths.mjs";
import {
  alive, captureWindows, clipboardGuard, findBinary, forceKillTree, isolatedEnv, killTree, launch,
  platform, processTree, stageModels, synthesizeSpeech, userDataDir,
} from "./platform.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));
const argv = process.argv.slice(2);
const option = (name, fallback = null) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : fallback;
};
const flag = (name) => argv.includes(`--${name}`);
if (flag("help")) {
  console.log(readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(1, 15).map((l) => l.replace(/^\/\/ ?/, "")).join("\n"));
  process.exit(0);
}

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const outDir = resolve(option("out", join(here, "..", "output", "live", stamp)));
mkdirSync(outDir, { recursive: true });
const runDir = join(outDir, "run");
const logLines = [];
const log = (line) => {
  const text = `[${new Date().toISOString().slice(11, 19)}] ${line}`;
  logLines.push(text);
  console.log(text);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = [];
const check = (area, label, ok, detail = "") => {
  checks.push({ area, label, ok: !!ok, detail: String(detail) });
  log(`${ok ? "PASS" : "FAIL"} ${area}: ${label}${detail ? ` — ${detail}` : ""}`);
  return !!ok;
};
const skip = (area, label, why) => {
  checks.push({ area, label, ok: true, skipped: true, detail: why });
  log(`SKIP ${area}: ${label} — ${why}`);
};

let app = null;
let guard = null;
const pictures = [];
const data = { platform: `${os.platform()} ${os.release()} ${os.arch()}`, node: process.version };

async function main() {
  // ----- binary and fixtures ------------------------------------------------
  const binary = findBinary(option("binary"));
  if (!binary) {
    check("setup", "a SonoJot binary was found", false, "pass --binary, set SONOJOT_BINARY, build src-tauri, or install SonoJot");
    return;
  }
  data.binary = binary;
  const version = spawnSync(binary, ["--version"], { encoding: "utf8", timeout: 10_000 });
  data.version = (version.stdout || version.stderr || "").trim().split("\n")[0];
  check("setup", "binary runs --version", version.status === 0, data.version);

  // Linux isolates the copy (private D-Bus and runtime folder); elsewhere a
  // second copy would hand over to the running app.
  if (platform !== "linux" && !flag("allow-running")) {
    const running = platform === "win32"
      ? /SonoJot\.exe/i.test(spawnSync("tasklist", ["/FI", "IMAGENAME eq SonoJot.exe"], { encoding: "utf8" }).stdout ?? "")
      : /\d/.test(spawnSync("pgrep", ["-x", "SonoJot"], { encoding: "utf8" }).stdout ?? "");
    if (running) {
      check("setup", "no other SonoJot is running", false, "Quit SonoJot first: on Windows and macOS a second copy hands over to the running one (single instance, shared CLI pipe). Use --allow-running to try anyway.");
      return;
    }
  }

  mkdirSync(runDir, { recursive: true });
  let testAudio = join(runDir, "test-audio.wav");
  let expectedWords = [];
  const speech = option("speech-wav");
  if (speech) {
    copyFileSync(speech, testAudio);
    expectedWords = (option("speech-text") ?? "").toLowerCase().split(/\W+/).filter(Boolean);
    data.audio = { source: speech, kind: "speech (provided)" };
  } else {
    const phrase = "please ask about the launch on friday";
    const engine = flag("no-tts") ? null : synthesizeSpeech(phrase, join(runDir, "speech.wav"));
    if (engine) {
      testAudio = join(runDir, "speech.wav");
      expectedWords = phrase.split(" ");
      data.audio = { source: engine, kind: "speech (text-to-speech)", phrase };
    } else {
      // Three passes of the speech-like clip, then 2 s of silence: long enough
      // to observe levels even if the app stalls while a model loads.
      const clip = readWav(join(audioDir, "dictation-speechlike.wav"));
      const silence = new Float32Array(clip.sampleRate * 2);
      const joined = new Float32Array(clip.samples.length * 3 + silence.length);
      for (let i = 0; i < 3; i++) joined.set(clip.samples, i * clip.samples.length);
      writeWav(testAudio, joined, clip.sampleRate);
      data.audio = { source: "e2e/fixtures/audio/dictation-speechlike.wav ×3 + 2 s silence", kind: "synthetic speech-like tones (no TTS engine found)" };
    }
  }
  const wav = readWav(testAudio);
  data.audio.seconds = +(wav.samples.length / wav.sampleRate).toFixed(2);
  data.audio.sampleRate = wav.sampleRate;
  log(`Test audio: ${data.audio.kind}, ${data.audio.seconds}s at ${wav.sampleRate} Hz`);

  // ----- isolated environment ------------------------------------------------
  const modelsDir = join(runDir, "models");
  const source = option("models", join(userDataDir(), "models", "rewrite"));
  log(`Staging models from ${source}`);
  const staged = stageModels(source, modelsDir, log);
  const { env, dirs } = isolatedEnv(runDir, { testAudio, modelsDir });
  const appData = join(dirs.data, "SonoJot");
  mkdirSync(appData, { recursive: true });
  // Settings: the user's settings as a template (terms, model choice), with
  // everything that reaches outside the run turned off.
  let template = { schemaVersion: 1, settings: {} };
  const userSettings = join(userDataDir(), "settings.json");
  if (existsSync(userSettings)) {
    try {
      template = JSON.parse(readFileSync(userSettings, "utf8"));
    } catch {}
  }
  const settings = {
    ...template.settings,
    termsAcceptedVersion: template.settings?.termsAcceptedVersion ?? 1,
    termsAcceptedAt: template.settings?.termsAcceptedAt ?? new Date().toISOString(),
    setupProfile: template.settings?.setupProfile ?? "custom",
    meetingConsentAcknowledged: true,
    punctuationRecommendationAcknowledged: true,
    punctuationV2RecommendationAcknowledged: true,
    punctuationV3RecommendationAcknowledged: true,
    autoPaste: false,
    audioCues: false,
    launchAtLogin: false,
    hotkeyMode: "toggle",
    livePreview: true,
    startTabHidden: false,
    proofreader: false,
    localProofreader: false,
    cleanupModel: "local-rules",
    learnFromCorrections: false,
    keepDictationAudio: false,
    ...(option("asr-model") ? { asrModel: option("asr-model") } : {}),
  };
  writeFileSync(join(appData, "settings.json"), JSON.stringify({ ...template, settings }, null, 2));
  for (const name of ["setup-seen.json", "model-policy.json"]) {
    const file = join(userDataDir(), name);
    if (existsSync(file)) copyFileSync(file, join(appData, name));
  }
  data.isolation = { dataParent: dirs.data, runtime: platform === "linux" ? dirs.runtime : null, models: staged ? modelsDir : null, asrModel: settings.asrModel };

  // ----- launch ---------------------------------------------------------------
  guard = clipboardGuard(log);
  app = launch(binary, env, join(outDir, "app.log"));
  data.privateBus = app.privateBus;
  log(`Launched pid ${app.child.pid}${app.privateBus ? " in a private D-Bus session" : ""}`);
  const cli = appCliEndpoint({ dataParent: dirs.data });
  let ready = false;
  for (let i = 0; i < 120 && !ready && app.child.exitCode === null; i++) {
    await sleep(500);
    ready = await cliInvoke(cli, "ping", {}, { timeoutMs: 1500 }).then(() => true, () => false);
  }
  if (!check("launch", "CLI channel answers ping", ready, cli)) return;
  // The app can be briefly busy (loading a model); allow slow replies.
  const getSnapshot = () => cliInvoke(cli, "get_snapshot", {}, { timeoutMs: 20_000 });
  let snapshot = await getSnapshot();
  check("launch", "app starts idle with setup complete", snapshot.state === "idle" && snapshot.settings.setupProfile !== null, `state ${snapshot.state}, profile ${snapshot.settings.setupProfile}`);
  check("launch", "isolated settings are in effect", snapshot.settings.autoPaste === false && snapshot.settings.audioCues === false, `asrModel ${snapshot.settings.asrModel}`);
  // `models[].ready` means loaded in memory; installation is in the library.
  // A model is "checking" while its files are verified after launch.
  let asr = null;
  for (let i = 0; i < 120; i++) {
    const library = await cliInvoke(cli, "get_model_library").catch(() => null);
    asr = library?.models?.find((m) => m.id === snapshot.settings.asrModel);
    if (!asr || !["checking", "queued", "verifying"].includes(asr.state)) break;
    await sleep(500);
  }
  check("launch", "selected speech model is installed", asr && ["installed", "ready", "unloaded"].includes(asr.state), asr ? `${asr.name}: ${asr.state}` : `model ${snapshot.settings.asrModel} not in the library`);

  // ----- window screenshots ---------------------------------------------------
  await cliInvoke(cli, "show_page", { page: "dictation" }).catch((e) => log(`show_page: ${e.message}`));
  await cliInvoke(cli, "set_screen_tab", { visible: true, expanded: true, pinned: true }).catch((e) => log(`set_screen_tab: ${e.message}`));
  await sleep(2500);
  const shoot = (name) => {
    const pids = processTree(app.child.pid).map((p) => p.pid);
    const shots = captureWindows(pids, join(outDir, "screens", name));
    return shots;
  };
  const idleShots = shoot("idle");
  check("screens", "captured the app's windows", idleShots.length > 0, idleShots.map((s) => `${s.title} via ${s.method}`).join("; ") || "no capture tool worked");
  for (const shot of idleShots) {
    const image = decodePng(readFileSync(shot.path));
    const s = stats(image);
    check("screens", `"${shot.title}" capture has content`, s.spread > 0.02, `${image.width}×${image.height}, luminance ${s.luminance.toFixed(2)} ± ${s.spread.toFixed(3)}`);
  }

  // ----- dictation --------------------------------------------------------------
  const control = platform === "linux" ? appControlEndpoint({ runtimeDir: dirs.runtime }) : null;
  const trigger = async (what) => {
    if (control && existsSync(control)) {
      const r = spawnSync(binary, ["--shortcut", "press"], { env, encoding: "utf8", timeout: 10_000 });
      return { via: "SonoJot --shortcut press (control socket)", ok: r.status === 0, detail: (r.stderr || r.stdout || "").trim() };
    }
    const result = await cliInvoke(cli, what === "start" ? "start_dictation" : "stop_dictation").then(() => true, (e) => e.message);
    return { via: `CLI ${what === "start" ? "start_dictation" : "stop_dictation"}`, ok: result === true, detail: result === true ? "" : result };
  };
  if (platform === "linux") check("dictation", "control socket exists in the private runtime folder", control && existsSync(control), control);
  // Warm-up dictation: the first start loads the speech model (cold cache
  // in a fresh run folder) and the app can stop answering for a while.
  // Measure that, then test a second dictation with the model resident.
  {
    const warm = await trigger("start");
    check("dictation", `warm-up start via ${warm.via}`, warm.ok, warm.detail);
    let longest = 0;
    let state = null;
    const until = Date.now() + 90_000;
    while (Date.now() < until && state !== "listening") {
      const asked = Date.now();
      state = await cliInvoke(cli, "get_snapshot", {}, { timeoutMs: 60_000 }).then((s) => s.state, () => null);
      longest = Math.max(longest, Date.now() - asked);
      if (state !== "listening") await sleep(100);
    }
    data.warmupLongestCliStallMs = longest;
    check("dictation", "warm-up dictation reaches Listening", state === "listening", `longest CLI reply while the model loaded: ${(longest / 1000).toFixed(1)} s`);
    await trigger("stop");
    for (let i = 0; i < 300 && state !== "idle"; i++) {
      state = await cliInvoke(cli, "get_snapshot", {}, { timeoutMs: 60_000 }).then((s) => s.state, () => null);
      if (state !== "idle") await sleep(200);
    }
    check("dictation", "warm-up dictation finishes", state === "idle", `state ${state}`);
  }
  const started = await trigger("start");
  check("dictation", `start via ${started.via}`, started.ok, started.detail);
  const samples = [];
  const begin = Date.now();
  let listeningShots = [];
  let listeningAt = null;
  const listenFor = (data.audio.seconds + 2.5) * 1000;
  while (Date.now() - begin < listenFor + 30_000) {
    try {
      snapshot = await cliInvoke(cli, "get_snapshot", {}, { timeoutMs: 3000 });
    } catch {
      data.missedSnapshots = (data.missedSnapshots ?? 0) + 1;
      continue;
    }
    const t = (Date.now() - begin) / 1000;
    samples.push({ t: +t.toFixed(2), state: snapshot.state, level: snapshot.audioLevel, interim: snapshot.interimText, preview: snapshot.previewText ?? "" });
    if (snapshot.state === "listening" && listeningAt === null) listeningAt = Date.now();
    if (listeningAt && !listeningShots.length && Date.now() - listeningAt > 1200) listeningShots = shoot("listening");
    if (listeningAt && Date.now() - listeningAt > listenFor) break;
    if (snapshot.state === "error") break;
    await sleep(100);
  }
  const live = samples.filter((s) => ["listening", "loading"].includes(s.state));
  check("dictation", "reached Listening", listeningAt !== null, `${samples.length} snapshots`);
  const levels = live.map((s) => normalizeRms(s.level));
  const peak = Math.max(0, ...levels);
  const lastSecond = live.filter((s) => s.t > (samples.at(-1)?.t ?? 0) - 1).map((s) => normalizeRms(s.level));
  check("levels", "meter level rises while the test audio plays", peak > 0.35, `peak ${peak.toFixed(2)} (normalised)`);
  check("levels", "meter level falls back in the silence after it", lastSecond.length > 0 && Math.max(...lastSecond) < 0.15, `last second max ${Math.max(0, ...lastSecond).toFixed(2)}`);
  const interims = [...new Set(live.map((s) => s.interim).filter(Boolean))];
  data.interims = interims;
  data.previews = [...new Set(live.map((s) => s.preview).filter(Boolean))];
  const stopped = await trigger("stop");
  check("dictation", `stop via ${stopped.via}`, stopped.ok, stopped.detail);
  let final = null;
  for (let i = 0; i < 300; i++) {
    final = await getSnapshot();
    if (["idle", "error"].includes(final.state)) break;
    await sleep(200);
  }
  check("dictation", "returns to idle after stop", final.state === "idle", `state ${final.state}${final.error ? `, error ${final.error}` : ""}`);
  data.result = { originalText: final.originalText, outputText: final.outputText, resultSessionId: final.resultSessionId, deliveryNotice: final.deliveryNotice };
  if (expectedWords.length) {
    const heard = new Set(`${final.originalText} ${final.outputText}`.toLowerCase().split(/\W+/).filter(Boolean));
    const found = expectedWords.filter((w) => heard.has(w));
    check("transcription", "spoken words were recognised", found.length / expectedWords.length >= 0.5, `${found.length}/${expectedWords.length}: "${final.outputText}"`);
    check("transcription", "interim text streamed during capture", interims.length > 0, interims.slice(-3).join(" | "));
  } else {
    skip("transcription", "spoken words were recognised", `synthetic tones carry no words; recognised "${final.outputText || "(nothing)"}". Pass --speech-wav with --speech-text, or install espeak-ng`);
  }
  if (final.outputText) {
    const history = await cliInvoke(cli, "list_dictations", { limit: 3 });
    check("transcription", "the result is saved in history", history.some((h) => h.published === final.outputText), `${history.length} entries`);
  }
  const listeningShot = listeningShots[0];
  const idleShot = idleShots.find((s) => s.title === listeningShot?.title) ?? idleShots[0];
  if (listeningShot && idleShot) {
    const a = decodePng(readFileSync(idleShot.path));
    const b = decodePng(readFileSync(listeningShot.path));
    const d = a.width === b.width && a.height === b.height ? diffImages(a, b) : { ratio: 1, sizeMismatch: true };
    check("screens", "the window changes while listening", d.ratio > 0.0005, `${(d.ratio * 100).toFixed(2)}% of pixels changed${d.sizeMismatch ? " (window resized)" : ""}`);
  }

  // ----- diagnostics --------------------------------------------------------------
  const diagnostics = JSON.parse(await cliInvoke(cli, "get_diagnostics", {}, { timeoutMs: 20_000 }));
  data.diagnostics = { version: diagnostics.version, state: diagnostics.state, asrModel: diagnostics.asrModel, resultSessionId: diagnostics.resultSessionId, lastDelivery: diagnostics.lastDelivery, runtime: diagnostics.runtime, microphoneCount: diagnostics.microphoneCount };
  check("diagnostics", "diagnostics JSON describes this run", diagnostics.state === "idle" && diagnostics.asrModel === final.settings.asrModel && typeof diagnostics.version === "string", `version ${diagnostics.version}, runtime ${diagnostics.runtime}`);
  check("diagnostics", "result session matches the snapshot", diagnostics.resultSessionId === final.resultSessionId, `${diagnostics.resultSessionId}`);
  const recognitionLog = join(appData, "diagnostics", "recognition.jsonl");
  const events = existsSync(recognitionLog) ? readFileSync(recognitionLog, "utf8") : "";
  check("diagnostics", "capture used the test WAV, not a microphone", events.includes("microphone-test-file"), existsSync(recognitionLog) ? "microphone-test-file event logged" : "no recognition.jsonl");

  // ----- vocabulary round trip ----------------------------------------------------
  const word = { id: "e2e-live-word", kind: "replace", heard: "kastrel", written: "Kestrel", enabled: true, scope: null, aliases: [], context: [] };
  const vocabBefore = await cliInvoke(cli, "get_vocabulary");
  await cliInvoke(cli, "save_vocabulary", { entries: [...vocabBefore, word] });
  const vocabAfter = await cliInvoke(cli, "get_vocabulary");
  check("vocabulary", "a word saved over the CLI reads back", vocabAfter.some((w) => w.id === word.id && w.written === "Kestrel"), `${vocabAfter.length} entries`);
  const onDisk = existsSync(join(appData, "vocabulary.json")) ? readFileSync(join(appData, "vocabulary.json"), "utf8") : "";
  check("vocabulary", "the word is persisted in the isolated data folder", onDisk.includes("Kestrel"), join(appData, "vocabulary.json"));

  // ----- clean exit -----------------------------------------------------------------
  const tree = processTree(app.child.pid);
  data.processes = tree.map((p) => `${p.name}(${p.pid})`);
  log(`Process tree before quit: ${data.processes.join(", ")}`);
  await cliInvoke(cli, "quit_app", {}, { timeoutMs: 5000 }).catch((e) => log(`quit_app: ${e.message}`));
  const quitStart = Date.now();
  while (app.child.exitCode === null && Date.now() - quitStart < 20_000) await sleep(200);
  const exitCode = app.child.exitCode;
  check("exit", "app exits after quit_app", exitCode !== null, `exit code ${exitCode} after ${((Date.now() - quitStart) / 1000).toFixed(1)}s`);
  await sleep(1000);
  const survivors = tree.filter((p) => alive(p.pid) && processTree(p.pid).length);
  check("exit", "no worker or helper process survives", survivors.length === 0, survivors.map((p) => `${p.name}(${p.pid})`).join(", ") || `${tree.length} processes all gone`);
  check("exit", "exit code is 0", exitCode === 0, `${exitCode}`);
  data.samples = samples.map(({ t, state, level }) => ({ t, state, level: +normalizeRms(level).toFixed(3) }));
  pictures.push(...[...idleShots, ...listeningShots].map((shot) => ({ name: `${basename(shot.path, ".png")} · ${shot.title}`, ok: true, checks: [{ label: shot.method, ok: true }], images: { actual: shot.path } })));
}

async function finish() {
  if (app && app.child.exitCode === null) {
    log("Stopping the app's process tree.");
    killTree(app.child.pid);
    await sleep(2000);
    if (app.child.exitCode === null) forceKillTree(app.child.pid);
  }
  app?.flush?.();
  if (guard?.restore()) log("Restored the clipboard text from before the run.");
  if (!flag("keep") && existsSync(runDir)) rmSync(join(runDir, "models"), { recursive: true, force: true });
  const failed = checks.filter((c) => !c.ok);
  const report = { ok: failed.length === 0, checks, data, log: logLines };
  writeFileSync(join(outDir, "report.json"), JSON.stringify(report, null, 2));
  const areas = [...new Set(checks.map((c) => c.area))];
  const html = await renderReport({
    title: "SonoJot E2E · Layer 2 live run",
    subtitle: `${data.version ?? "unknown version"} · ${data.platform} · ${report.ok ? "passed" : `${failed.length} failed`}`,
    environment: { Binary: data.binary ?? "-", "Test audio": data.audio?.kind ?? "-", "Private D-Bus": String(data.privateBus ?? "-"), "Run folder": runDir },
    outputDir: outDir,
    entries: [
      ...areas.map((area) => {
        const items = checks.filter((c) => c.area === area);
        return {
          title: area,
          area: "live",
          status: items.some((c) => !c.ok) ? "failed" : items.every((c) => c.skipped) ? "skipped" : "passed",
          notes: items.map((c) => `${c.skipped ? "SKIP" : c.ok ? "PASS" : "FAIL"} ${c.label}${c.detail ? ` — ${c.detail}` : ""}`),
        };
      }),
      { title: "Window screenshots", area: "live", status: pictures.length ? "passed" : "skipped", pictures },
      { title: "Run data", area: "live", status: "passed", data: { ...data, samples: undefined, levelTimeline: data.samples } },
    ],
  });
  writeFileSync(join(outDir, "report.html"), html);
  log(`Report: ${join(outDir, "report.html")}`);
  process.exitCode = report.ok ? 0 : 1;
}

process.on("SIGINT", async () => {
  log("Interrupted.");
  await finish();
  process.exit(130);
});

try {
  await main();
} catch (error) {
  check("runner", "the run completed without an exception", false, error.stack ?? error.message);
} finally {
  await finish();
}
