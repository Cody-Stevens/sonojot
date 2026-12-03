//! Opt-in parity against the Python reference, on public LibriSpeech clips.
//!
//! `SONOJOT_TEST_GRANITE_MODELS` names a folder holding the released
//! `sonojot-desktop-en-v1/` and `sonojot-mobile-en-v1/` model folders.
//! `SONOJOT_TEST_GRANITE_PARITY` names the reference dump folder: clips as
//! 16 kHz float WAVs, `manifest.json` with the Python transcripts, the Python
//! sparse CTC frames, the first clip's DSP output and features, and KenLM
//! score vectors. `SONOJOT_TEST_ORT_LIB` names the ONNX Runtime library for the
//! end-to-end test. Without them each test returns early.

use super::*;
use std::path::PathBuf;

const TIERS: [(&str, &str); 2] = [("desktop", "sonojot-desktop-en-v1"), ("mobile", "sonojot-mobile-en-v1")];

fn dirs() -> Option<(PathBuf, PathBuf)> {
    Some((
        PathBuf::from(std::env::var_os("SONOJOT_TEST_GRANITE_MODELS")?),
        PathBuf::from(std::env::var_os("SONOJOT_TEST_GRANITE_PARITY")?),
    ))
}

fn floats(path: &Path) -> Vec<f32> {
    std::fs::read(path)
        .unwrap()
        .chunks_exact(4)
        .map(|b| f32::from_le_bytes(b.try_into().unwrap()))
        .collect()
}

fn wav(path: &Path) -> Vec<f32> {
    let mut reader = hound::WavReader::open(path).unwrap();
    assert_eq!(reader.spec().sample_rate, 16_000);
    assert_eq!(reader.spec().channels, 1);
    reader.samples::<f32>().map(Result::unwrap).collect()
}

fn manifest(parity: &Path) -> serde_json::Value {
    serde_json::from_slice(&std::fs::read(parity.join("manifest.json")).unwrap()).unwrap()
}

fn tiers() -> impl Iterator<Item = (&'static str, &'static str)> {
    let only = std::env::var("SONOJOT_TEST_GRANITE_TIER").ok();
    TIERS
        .into_iter()
        .filter(move |(tier, _)| only.as_deref().is_none_or(|only| only == *tier))
}

#[test]
fn sections_split_long_audio_evenly() {
    let audio = vec![0.0; MAX_SECTION_SAMPLES * 2 + 10];
    let lengths: Vec<usize> = sections(&audio).map(<[f32]>::len).collect();
    assert_eq!(lengths.len(), 3);
    assert!(lengths.iter().all(|&n| n <= MAX_SECTION_SAMPLES));
    assert_eq!(lengths.iter().sum::<usize>(), audio.len());
    assert_eq!(sections(&[0.0; 5]).count(), 1);
}

#[test]
fn frontend_and_dsp_match_python_within_1e_4() {
    let Some((models, parity)) = dirs() else { return };
    for (tier, folder) in tiers() {
        let model = Model::load(&models.join(folder)).unwrap();
        let audio = wav(&parity.join("clip00.wav"));
        let swept = model.sweetener.unwrap().apply(&audio);
        let reference = floats(&parity.join(format!("{tier}_clip00_dsp.f32")));
        assert_eq!(swept.len(), reference.len());
        let dsp_error = swept
            .iter()
            .zip(&reference)
            .map(|(a, b)| (a - b).abs())
            .fold(0f32, f32::max);
        let features = model.features(&audio);
        let reference = floats(&parity.join(format!("{tier}_clip00_features.f32")));
        assert_eq!(features.data.len(), reference.len(), "{tier} feature count");
        let feature_error = features
            .data
            .iter()
            .zip(&reference)
            .map(|(a, b)| (a - b).abs())
            .fold(0f32, f32::max);
        println!(
            "{tier}: DSP max |error| {dsp_error:.2e}, features max |error| {feature_error:.2e} over {} rows",
            features.frames
        );
        assert!(dsp_error < 1e-4, "{tier} DSP {dsp_error}");
        assert!(feature_error < 1e-4, "{tier} features {feature_error}");
    }
}

#[test]
fn arpa_scores_match_kenlm() {
    let Some((models, parity)) = dirs() else { return };
    for (tier, folder) in tiers() {
        let model = Model::load(&models.join(folder)).unwrap();
        let vectors: Vec<serde_json::Value> =
            serde_json::from_slice(&std::fs::read(parity.join(format!("{tier}_lm_vectors.json"))).unwrap()).unwrap();
        let mut worst = 0f32;
        let mut count = 0;
        for sentence in &vectors {
            let mut state = model.lm.begin();
            let words: Vec<&str> = sentence["words"]
                .as_array()
                .unwrap()
                .iter()
                .map(|w| w.as_str().unwrap())
                .collect();
            let scores = sentence["scores"].as_array().unwrap();
            for (word, expected) in words.iter().copied().chain(["</s>"]).zip(scores) {
                let (next, score) = model.lm.score(&state, word);
                let error = (score - expected.as_f64().unwrap() as f32).abs();
                assert!(error < 1e-5, "{tier}: {words:?} at {word}: {score} vs {expected}");
                worst = worst.max(error);
                state = next;
                count += 1;
            }
        }
        println!("{tier}: {count} KenLM scores, max |error| {worst:.2e}");
    }
}

#[test]
fn beam_search_matches_python_on_python_frames() {
    let Some((models, parity)) = dirs() else { return };
    let manifest = manifest(&parity);
    for (tier, folder) in tiers() {
        let mut model = Model::load(&models.join(folder)).unwrap();
        for (index, clip) in manifest["tiers"][tier]["clips"].as_array().unwrap().iter().enumerate() {
            let read = |suffix: &str| floats(&parity.join(format!("{tier}_clip{index:02}_{suffix}")));
            let ids: Vec<u32> = std::fs::read(parity.join(format!("{tier}_clip{index:02}_ids.i32")))
                .unwrap()
                .chunks_exact(4)
                .map(|b| i32::from_le_bytes(b.try_into().unwrap()) as u32)
                .collect();
            let sparse = Sparse {
                k: model.top_k,
                ids,
                vals: read("vals.f32"),
                blank: read("blank.f32"),
                lse: read("lse.f32"),
            };
            assert_eq!(sparse.frames(), clip["sparse_frames"].as_u64().unwrap() as usize);
            for (fix, key) in [(true, "beam_sym_fix"), (false, "beam_ship")] {
                model.options.symbol_bonus = fix;
                let text = beam::decode(&sparse, &model.tokens, Some(&model.lm), model.options);
                assert_eq!(text, clip[key].as_str().unwrap(), "{tier} clip {index} {key}");
            }
        }
        println!("{tier}: beam search equals the Python decoder on every clip (ship and beta_sym_fix)");
    }
}

#[cfg(target_os = "linux")]
fn peak_rss_mib() -> Option<f64> {
    let status = std::fs::read_to_string("/proc/self/status").ok()?;
    let line = status.lines().find(|line| line.starts_with("VmHWM:"))?;
    let kib: f64 = line.split_whitespace().nth(1)?.parse().ok()?;
    Some(kib / 1024.0)
}
#[cfg(not(target_os = "linux"))]
fn peak_rss_mib() -> Option<f64> {
    None
}

/// `SONOJOT_TEST_ORT_LIB=... SONOJOT_TEST_GRANITE_MODELS=... SONOJOT_TEST_GRANITE_PARITY=...
/// SONOJOT_TEST_GRANITE_TIER=desktop cargo test --lib granite_ctc::tests::real -- --ignored --nocapture`
/// Run one tier per process so the peak RSS belongs to that tier.
#[test]
#[ignore = "needs ONNX Runtime, the released model folders and the reference dump"]
fn real_models_transcribe_librispeech_like_python() {
    let (Some((models, parity)), Some(library)) = (dirs(), std::env::var_os("SONOJOT_TEST_ORT_LIB")) else {
        panic!("set SONOJOT_TEST_ORT_LIB, SONOJOT_TEST_GRANITE_MODELS and SONOJOT_TEST_GRANITE_PARITY");
    };
    let threads: usize = std::env::var("SONOJOT_TEST_GRANITE_THREADS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(4);
    let before = peak_rss_mib();
    assert!(ort::init_from(&library).unwrap().with_telemetry(false).commit());
    let manifest = manifest(&parity);
    let clips = manifest["clips"].as_array().unwrap();
    for (tier, folder) in tiers() {
        let started = std::time::Instant::now();
        let mut engine = Engine::load(&models.join(folder), Some(threads)).unwrap();
        let load = started.elapsed();
        // Warm up once so the first clip's timing is not the session's first run.
        engine
            .transcribe(&wav(&parity.join(clips[0]["wav"].as_str().unwrap())))
            .unwrap();
        let (mut audio_seconds, mut compute, mut beam_time, mut matches) = (0.0, 0.0, 0.0, 0);
        for (index, clip) in clips.iter().enumerate() {
            let samples = wav(&parity.join(clip["wav"].as_str().unwrap()));
            let started = std::time::Instant::now();
            let (logits, frames) = engine.logits(&samples).unwrap();
            let encoded = started.elapsed().as_secs_f64();
            let text = engine.model.decode(&logits, frames);
            let total = started.elapsed().as_secs_f64();
            let python = &manifest["tiers"][tier]["clips"][index];
            assert_eq!(
                frames,
                python["frames"].as_u64().unwrap() as usize,
                "{tier} clip {index} frames"
            );
            let expected = python["beam_sym_fix"].as_str().unwrap();
            if text == expected {
                matches += 1;
            } else {
                println!("{tier} clip {index} differs:\n  rust:   {text}\n  python: {expected}");
            }
            audio_seconds += samples.len() as f64 / 16_000.0;
            compute += total;
            beam_time += total - encoded;
        }
        // The longest live section (20 s VAD cap) and the longest single call.
        let mut joined = Vec::new();
        for clip in clips.iter().cycle().take(clips.len() * 2) {
            joined.extend(wav(&parity.join(clip["wav"].as_str().unwrap())));
        }
        for seconds in [20usize, 60] {
            let audio = &joined[..(seconds * 16_000).min(joined.len())];
            let started = std::time::Instant::now();
            let text = engine.transcribe(audio).unwrap();
            let elapsed = started.elapsed().as_secs_f64();
            assert!(text.split_whitespace().count() > seconds, "{tier} {seconds}s: {text}");
            println!(
                "{tier}: {seconds}s section in {elapsed:.3}s (RTFx {:.1}), peak RSS {}",
                seconds as f64 / elapsed,
                peak_rss_mib().map_or("n/a".into(), |mib| format!("{mib:.0} MiB"))
            );
        }
        let peak = peak_rss_mib();
        println!(
            "{tier}: {matches}/{} clips match Python exactly | {threads} threads | load {:.2}s | {:.1}s audio in {:.3}s (RTFx {:.1}, beam {:.3}s) | peak RSS {} (before load {})",
            clips.len(),
            load.as_secs_f64(),
            audio_seconds,
            compute,
            audio_seconds / compute,
            beam_time,
            peak.map_or("n/a".into(), |mib| format!("{mib:.0} MiB")),
            before.map_or("n/a".into(), |mib| format!("{mib:.0} MiB")),
        );
        // The reference used ONNX Runtime 1.32.0, where every clip matches. The
        // app ships 1.28.2, whose kernels flip one Mobile word on these clips
        // ("wondered" vs Python's "wonderandled"): allow that with
        // SONOJOT_TEST_GRANITE_MAX_DIFFERENT=1.
        let allowed: usize = std::env::var("SONOJOT_TEST_GRANITE_MAX_DIFFERENT")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(0);
        assert!(
            clips.len() - matches <= allowed,
            "{tier}: {} transcripts differ from Python",
            clips.len() - matches
        );
    }
}
