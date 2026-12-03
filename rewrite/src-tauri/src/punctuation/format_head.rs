//! SonoJot Phase 10 format head (Apache-2.0, 6.1 to 6.3 MB INT8 ONNX).
//!
//! One small transformer over whitespace words predicts, per word, the same
//! four things the older punctuation packages do, in the same label order:
//! the mark after the word (none . , ? ;), a 27-way BIO written-form label
//! over the 13 classes in `written_form::Class`, keep/delete, and casing
//! (lower, Capitalised, UPPER). This module turns those predictions into a
//! `Prediction` for the app's existing renderer, which already writes house
//! style, casing and written forms for every punctuation package.
//!
//! The head can also read the recognizer's audio features; this build always
//! runs it text-only (`audio_on = 0`, zero audio and prosody), the mode it was
//! trained for with `audio_drop_p = 0.30`.
//!
//! Two inference profiles come from `format_head_inference_profiles.json`:
//! - Mode A (full): the head decides every mark and case. Used for lower-case,
//!   unpunctuated recognizer text.
//! - Mode B (surface-preserving): the recognizer's own marks and case stand
//!   unless the head is very confident (`p_override_*`); written forms and
//!   filler removal always apply. Used for SonoJot's own models and for any
//!   recognizer that already punctuates.
//!
//! Reference: `itn_renderer_p10.py` and `train_format_head_p10.py` in the
//! SonoJot/sonojot-format-head-en-v1 repository.

mod core;
pub(crate) use core::*;

#[cfg(any(windows, all(target_os = "linux", target_arch = "x86_64"), all(target_os = "macos", target_arch = "aarch64")))]
use super::{Document, Failure, Prediction, Result};

// ---------------------------------------------------------------------------
// ONNX Runtime session (punctuation helper process only)
// ---------------------------------------------------------------------------

#[cfg(any(windows, all(target_os = "linux", target_arch = "x86_64"), all(target_os = "macos", target_arch = "aarch64")))]
pub(super) struct HeadEngine {
    session: ort::session::Session,
    vocab: Vocab,
    profile: Profile,
    mode: HeadMode,
    audio_dim: usize,
}

#[cfg(any(windows, all(target_os = "linux", target_arch = "x86_64"), all(target_os = "macos", target_arch = "aarch64")))]
impl HeadEngine {
    pub(super) fn load(directory: &std::path::Path, head: &HeadSelection, threads: usize) -> Result<Self> {
        let read = |name: &str, limit: u64| -> Result<Vec<u8>> {
            let path = directory.join(name);
            if super::stamp(&path).is_none_or(|stamp| stamp.bytes > limit) {
                return Err(Failure::Config);
            }
            std::fs::read(path).map_err(|_| Failure::Config)
        };
        let vocab = Vocab::parse(&read(VOCAB_FILE, MAX_VOCAB_BYTES)?)?;
        let profile = parse_profiles(&read(PROFILES_FILE, MAX_PROFILES_BYTES)?, head.tier)?;
        let session = ort::session::Session::builder()
            .map_err(|_| Failure::Load)?
            .with_logger(std::sync::Arc::new(|_, _, _, _, _| {}))
            .map_err(|_| Failure::Load)?
            .with_execution_providers([ort::ep::CPU::default().build().error_on_failure()])
            .map_err(|_| Failure::Load)?
            .with_intra_threads(threads)
            .map_err(|_| Failure::Load)?
            .with_inter_threads(1)
            .map_err(|_| Failure::Load)?
            .commit_from_file(directory.join(graph_file(head.tier)))
            .map_err(|_| Failure::Load)?;
        if session.inputs().len() != INPUT_NAMES.len()
            || session.outputs().len() != OUTPUT_NAMES.len()
            || !INPUT_NAMES.iter().all(|name| session.inputs().iter().any(|input| input.name() == *name))
            || !OUTPUT_NAMES.iter().all(|name| session.outputs().iter().any(|output| output.name() == *name))
        {
            return Err(Failure::Load);
        }
        Ok(Self { session, vocab, profile, mode: head.mode, audio_dim: head.tier.audio_dim() })
    }

    fn run(&mut self, tokens: &[HeadToken<'_>]) -> Result<Logits> {
        use ort::value::Tensor;
        let length = tokens.len();
        let failed = |_| Failure::Inference;
        let ids: Vec<i64> = tokens.iter().map(|token| self.vocab.encode(&token.word)).collect();
        let hints: Vec<f32> = tokens.iter().flat_map(|token| token.hint).collect();
        let word_ids = Tensor::from_array(([1, length], ids)).map_err(failed)?;
        let surface_hints = Tensor::from_array(([1, length, HINT_DIM], hints)).map_err(failed)?;
        let h_audio = Tensor::from_array(([1, length, self.audio_dim], vec![0.0f32; length * self.audio_dim])).map_err(failed)?;
        let prosody = Tensor::from_array(([1, length, PROSODY_DIM], vec![0.0f32; length * PROSODY_DIM])).map_err(failed)?;
        let audio_on = Tensor::from_array(([1, 1], vec![0.0f32])).map_err(failed)?;
        let pad_mask = Tensor::from_array(([1, length], vec![false; length])).map_err(failed)?;
        let values = self.session
            .run(ort::inputs![
                "word_ids" => word_ids, "surface_hints" => surface_hints, "h_audio" => h_audio,
                "prosody" => prosody, "audio_on" => audio_on, "pad_mask" => pad_mask,
            ])
            .map_err(|_| Failure::Inference)?;
        let read = |name: &str, classes: usize| -> Result<Vec<f32>> {
            let (shape, data) = values.get(name).ok_or(Failure::Output)?
                .try_extract_tensor::<f32>().map_err(|_| Failure::Output)?;
            if shape.as_ref() != [1, length as i64, classes as i64] {
                return Err(Failure::Output);
            }
            Ok(data.to_vec())
        };
        Ok(Logits {
            punct: read("punct_logits", PUNCT_CLASSES)?,
            span: read("span_logits", SPAN_CLASSES)?,
            delete: read("delete_logits", 2)?,
            case: read("case_logits", CASE_CLASSES)?,
        })
    }

    fn run_all(&mut self, tokens: &[HeadToken<'_>], cancel: &std::sync::atomic::AtomicBool) -> Result<Logits> {
        let mut logits = Logits::default();
        let pieces: Vec<&[HeadToken<'_>]> = if tokens.len() > MAX_WINDOW { tokens.chunks(WINDOW).collect() } else { vec![tokens] };
        for piece in pieces {
            super::check(cancel)?;
            logits.extend(self.run(piece)?);
        }
        super::check(cancel)?;
        Ok(logits)
    }

    pub(super) fn predict(
        &mut self,
        document: &Document<'_>,
        bounds: &[bool],
        cancel: &std::sync::atomic::AtomicBool,
    ) -> Result<Prediction> {
        let tokens = head_tokens(document.text);
        if tokens.is_empty() {
            return Err(Failure::Missing);
        }
        if !english_enough(&tokens, &self.vocab) {
            return Err(Failure::Unsupported);
        }
        let piece_starts = token_piece_starts(document, &tokens, bounds);
        let mut logits = self.run_all(&tokens, cancel)?;
        let surface = self.mode == HeadMode::SurfacePreserving || has_surface(document.text);
        if surface && piece_starts.iter().any(|&start| start) {
            let neutral = self.run_all(&neutral_tokens(&tokens), cancel)?;
            merge_piece_boundary_logits(&tokens, &piece_starts, &mut logits, &neutral);
        }
        finish_with_boundaries(document, &tokens, &logits, &self.profile, surface, &piece_starts)
    }
}

#[cfg(test)]
mod tests;
