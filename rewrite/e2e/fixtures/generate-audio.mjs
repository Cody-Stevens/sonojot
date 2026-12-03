#!/usr/bin/env node
// Regenerate the bundled synthetic WAV fixtures and their manifest.
//   node e2e/fixtures/generate-audio.mjs          write the files
//   node e2e/fixtures/generate-audio.mjs --check  fail if a committed file differs
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { blockLevels, dbfs, encodeWav, renderScript, SAMPLE_RATE } from "../lib/audio.mjs";
import { scripts } from "./scripts.mjs";

const here = dirname(fileURLToPath(import.meta.url));
export const audioDir = join(here, "audio");

export function buildFixtures() {
  const files = {};
  const manifest = { sampleRate: SAMPLE_RATE, format: "PCM16 mono", fixtures: {} };
  for (const script of Object.values(scripts)) {
    const samples = renderScript(script);
    const wav = encodeWav(samples);
    files[script.file] = wav;
    const levels = blockLevels(samples);
    manifest.fixtures[script.id] = {
      file: script.file,
      seconds: script.duration,
      sha256: createHash("sha256").update(wav).digest("hex"),
      peakBlockDbfs: +dbfs(Math.max(...levels)).toFixed(1),
      words: script.words.map(({ text, start, end }) => ({ text, start, end })),
      transcript: script.words.map((word) => word.text).join(" "),
    };
  }
  files["manifest.json"] = Buffer.from(JSON.stringify(manifest, null, 2) + "\n");
  return files;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const check = process.argv.includes("--check");
  const files = buildFixtures();
  mkdirSync(audioDir, { recursive: true });
  let stale = 0;
  for (const [name, bytes] of Object.entries(files)) {
    const path = join(audioDir, name);
    const same = existsSync(path) && readFileSync(path).equals(bytes);
    if (check) {
      if (!same) {
        stale++;
        console.error(`stale: ${name}`);
      }
    } else if (!same) {
      writeFileSync(path, bytes);
      console.log(`wrote ${name}`);
    }
  }
  if (check && stale) process.exit(1);
  if (check) console.log("Audio fixtures match the generator.");
}
