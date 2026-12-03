//! SonoJot Formatting: the Phase 10 format head (Apache-2.0, 6.1 to 6.3 MB INT8 ONNX).
//!
//! Pure decoding logic lives in `core.rs`, kept byte-identical with the desktop
//! crate (`rewrite/src-tauri/src/punctuation/format_head/core.rs`). Hosts supply
//! ONNX Runtime execution through [`FormatHeadBackend`].

mod core;
pub use core::*;

use super::{check, Document, Failure, Prediction, Result};
use std::{path::Path, sync::atomic::AtomicBool};

/// One window of inputs for the Phase 10 format head ONNX graph.
///
/// The graph takes six tensors:
/// - `word_ids`: int64 `[1, S]` (`word_ids`)
/// - `surface_hints`: float32 `[1, S, 8]` (`surface_hints`, row-major)
/// - `h_audio`: float32 `[1, S, audio_dim]` (zeros for text-only inference)
/// - `prosody`: float32 `[1, S, prosody_dim]` (zeros for text-only inference; `prosody_dim == 6`)
/// - `audio_on`: float32 `[1, 1]` containing `[audio_on]` (`0.0` for text-only)
/// - `pad_mask`: bool `[1, S]` (`pad_mask`, all false)
#[derive(Clone, Debug, PartialEq)]
pub struct FormatHeadInputs {
    pub word_ids: Vec<i64>,
    pub surface_hints: Vec<f32>,
    pub audio_dim: usize,
    pub prosody_dim: usize,
    pub audio_on: f32,
    pub pad_mask: Vec<bool>,
}

pub trait FormatHeadBackend {
    fn run(&mut self, inputs: &FormatHeadInputs) -> Result<Logits>;
}

/// Validated format head metadata (vocabulary, per-tier thresholds, tier and
/// surface mode); contains no inference runtime.
pub struct FormatHead {
    vocab: Vocab,
    profile: Profile,
    tier: HeadTier,
    mode: HeadMode,
}

impl FormatHead {
    /// True when `directory` contains a format head package directly.
    pub fn is_format_head_dir(directory: &Path) -> bool {
        directory.join(VOCAB_FILE).is_file()
    }

    /// Infer the tier from whichever pinned graph file exists in `directory`.
    /// Defaults to [`HeadTier::Desktop`] when no `.onnx` file is present (for
    /// example in unit-test fixtures that mock the ONNX backend).
    pub fn detect_tier(directory: &Path) -> HeadTier {
        for tier in [HeadTier::Micro, HeadTier::Mobile, HeadTier::Desktop] {
            if directory.join(graph_file(tier)).is_file() {
                return tier;
            }
        }
        HeadTier::Desktop
    }

    pub fn load(directory: &Path, tier: HeadTier, mode: HeadMode) -> Result<Self> {
        let read = |name: &str, limit: u64| -> Result<Vec<u8>> {
            let path = directory.join(name);
            let meta = std::fs::metadata(&path).map_err(|_| Failure::Config)?;
            if !meta.is_file() || meta.len() > limit {
                return Err(Failure::Config);
            }
            std::fs::read(path).map_err(|_| Failure::Config)
        };
        let vocab_bytes = read(VOCAB_FILE, MAX_VOCAB_BYTES)?;
        let profiles_bytes = read(PROFILES_FILE, MAX_PROFILES_BYTES)?;
        Self::load_from_bytes(&vocab_bytes, &profiles_bytes, tier, mode)
    }

    pub fn load_from_bytes(
        vocab_bytes: &[u8],
        profiles_bytes: &[u8],
        tier: HeadTier,
        mode: HeadMode,
    ) -> Result<Self> {
        let vocab = Vocab::parse(vocab_bytes)?;
        let profile = parse_profiles(profiles_bytes, tier)?;
        Ok(Self {
            vocab,
            profile,
            tier,
            mode,
        })
    }

    pub fn tier(&self) -> HeadTier {
        self.tier
    }

    pub fn mode(&self) -> HeadMode {
        self.mode
    }

    pub fn audio_dim(&self) -> usize {
        self.tier.audio_dim()
    }

    pub fn graph_file(&self) -> String {
        graph_file(self.tier)
    }

    pub fn expected_inputs(&self) -> &'static [&'static str] {
        &INPUT_NAMES
    }

    pub fn expected_outputs(&self) -> &'static [&'static str] {
        &OUTPUT_NAMES
    }

    pub fn predict(
        &self,
        document: &Document<'_>,
        cancel: &AtomicBool,
        backend: &mut dyn FormatHeadBackend,
    ) -> Result<Prediction> {
        self.predict_with_bounds(document, &[], cancel, backend)
    }

    fn run_all(
        &self,
        tokens: &[HeadToken<'_>],
        cancel: &AtomicBool,
        backend: &mut dyn FormatHeadBackend,
    ) -> Result<Logits> {
        let mut logits = Logits::default();
        let pieces: Vec<&[HeadToken<'_>]> = if tokens.len() > MAX_WINDOW {
            tokens.chunks(WINDOW).collect()
        } else {
            vec![tokens]
        };
        for piece in pieces {
            check(cancel)?;
            let inputs = FormatHeadInputs {
                word_ids: piece.iter().map(|token| self.vocab.encode(&token.word)).collect(),
                surface_hints: piece.iter().flat_map(|token| token.hint).collect(),
                audio_dim: self.tier.audio_dim(),
                prosody_dim: PROSODY_DIM,
                audio_on: 0.0,
                pad_mask: vec![false; piece.len()],
            };
            let part = backend.run(&inputs)?;
            check(cancel)?;
            if part.rows() != Some(piece.len()) {
                return Err(Failure::Output);
            }
            logits.extend(part);
        }
        check(cancel)?;
        Ok(logits)
    }

    pub fn predict_with_bounds(
        &self,
        document: &Document<'_>,
        bounds: &[bool],
        cancel: &AtomicBool,
        backend: &mut dyn FormatHeadBackend,
    ) -> Result<Prediction> {
        let tokens = head_tokens(document.text);
        if tokens.is_empty() {
            return Err(Failure::Missing);
        }
        if !english_enough(&tokens, &self.vocab) {
            return Err(Failure::Unsupported);
        }
        let piece_starts = token_piece_starts(document, &tokens, bounds);
        let mut logits = self.run_all(&tokens, cancel, backend)?;
        let surface = self.mode == HeadMode::SurfacePreserving || has_surface(document.text);
        if surface && piece_starts.iter().any(|&start| start) {
            let neutral = self.run_all(&neutral_tokens(&tokens), cancel, backend)?;
            merge_piece_boundary_logits(&tokens, &piece_starts, &mut logits, &neutral);
        }
        finish_with_boundaries(document, &tokens, &logits, &self.profile, surface, &piece_starts)
    }
}

/// One window of inputs for the Rev 2 `FHv2-T` Byte-CNN formatter (`fhv2_text_dyn_int8.onnx`).
///
/// The graph takes three tensors:
/// - `byte_ids`: int64 `[1, L, 20]` (UTF-8 bytes of lowercased word core + 1, 0-padded)
/// - `hints`: float32 `[1, L, 8]` (row-major surface hints)
/// - `style_id`: int64 `[1]` (`0` = READ, `1` = PARL; `2` is forbidden)
#[derive(Clone, Debug, PartialEq)]
pub struct Fhv2Inputs {
    pub byte_ids: Vec<i64>,
    pub hints: Vec<f32>,
    pub style_id: i64,
}

pub trait Fhv2Backend {
    fn run(&mut self, inputs: &Fhv2Inputs) -> Result<Logits>;
}

/// Validated `FHv2-T` Mode C metadata (`inference_recipe.json`); contains no inference runtime.
pub struct Fhv2Head {
    thresholds: Fhv2Thresholds,
}

impl Fhv2Head {
    /// True when `directory` directly holds `fhv2_text_dyn_int8.onnx` and `inference_recipe.json`.
    pub fn is_fhv2_dir(directory: &Path) -> bool {
        directory.join(FHV2_GRAPH_FILE).is_file() && directory.join(FHV2_RECIPE_FILE).is_file()
    }

    pub fn load(directory: &Path) -> Result<Self> {
        let path = directory.join(FHV2_RECIPE_FILE);
        let meta = std::fs::metadata(&path).map_err(|_| Failure::Config)?;
        if !meta.is_file() || meta.len() > MAX_PROFILES_BYTES {
            return Err(Failure::Config);
        }
        let recipe_bytes = std::fs::read(path).map_err(|_| Failure::Config)?;
        Self::load_from_bytes(&recipe_bytes)
    }

    pub fn load_from_bytes(recipe_bytes: &[u8]) -> Result<Self> {
        let thresholds = parse_fhv2_recipe(recipe_bytes)?;
        Ok(Self { thresholds })
    }

    pub fn thresholds(&self) -> Fhv2Thresholds {
        self.thresholds
    }

    pub fn graph_file(&self) -> &'static str {
        FHV2_GRAPH_FILE
    }

    pub fn expected_inputs(&self) -> &'static [&'static str] {
        &FHV2_INPUT_NAMES
    }

    pub fn expected_outputs(&self) -> &'static [&'static str] {
        &OUTPUT_NAMES
    }

    pub fn predict(
        &self,
        document: &Document<'_>,
        cancel: &AtomicBool,
        backend: &mut dyn Fhv2Backend,
    ) -> Result<Prediction> {
        self.predict_with_bounds(document, &[], cancel, backend)
    }

    fn run_all(
        &self,
        tokens: &[HeadToken<'_>],
        cancel: &AtomicBool,
        backend: &mut dyn Fhv2Backend,
    ) -> Result<Logits> {
        let mut logits = Logits::default();
        let pieces: Vec<&[HeadToken<'_>]> = if tokens.len() > MAX_WINDOW {
            tokens.chunks(WINDOW).collect()
        } else {
            vec![tokens]
        };
        for piece in pieces {
            check(cancel)?;
            let inputs = Fhv2Inputs {
                byte_ids: encode_fhv2_bytes(piece),
                hints: piece.iter().flat_map(|token| token.hint).collect(),
                style_id: self.thresholds.style_id,
            };
            let part = backend.run(&inputs)?;
            check(cancel)?;
            if part.rows() != Some(piece.len()) {
                return Err(Failure::Output);
            }
            logits.extend(part);
        }
        check(cancel)?;
        Ok(logits)
    }

    pub fn predict_with_bounds(
        &self,
        document: &Document<'_>,
        bounds: &[bool],
        cancel: &AtomicBool,
        backend: &mut dyn Fhv2Backend,
    ) -> Result<Prediction> {
        let tokens = head_tokens(document.text);
        if tokens.is_empty() {
            return Err(Failure::Missing);
        }
        let piece_starts = token_piece_starts(document, &tokens, bounds);
        let mut logits = self.run_all(&tokens, cancel, backend)?;
        if piece_starts.iter().any(|&start| start) {
            let neutral = self.run_all(&neutral_tokens(&tokens), cancel, backend)?;
            merge_piece_boundary_logits(&tokens, &piece_starts, &mut logits, &neutral);
        }
        finish_fhv2_with_boundaries(document, &tokens, &logits, &self.thresholds, &piece_starts)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::punctuation::{run_format_head_cleanup, Mark, WrittenFormMode};
    use crate::written_form::{BioLabel, Class};
    use std::sync::atomic::AtomicBool;

    const PROFILES: &str = r#"{"schema_version":1,"tiers":{
        "desktop":{"mode_a":{"description":"a","tau_del_dict":0.85,"tau_del_meet":0.8,"case_cap_bias":-0.3,"case_upper_bias":-0.3,"p_override_punct":0.0,"p_override_case":0.0},
                   "mode_b":{"description":"b","tau_del_dict":0.85,"tau_del_meet":0.8,"case_cap_bias":-0.3,"case_upper_bias":-0.3,"p_override_punct":0.95,"p_override_case":0.98}},
        "mobile":{"mode_a":{"tau_del_dict":0.85,"case_cap_bias":-0.3,"case_upper_bias":-0.3,"p_override_punct":0.0,"p_override_case":0.0},
                  "mode_b":{"tau_del_dict":0.85,"case_cap_bias":-0.3,"case_upper_bias":-0.3,"p_override_punct":0.95,"p_override_case":0.98}},
        "micro":{"mode_a":{"tau_del_dict":0.85,"case_cap_bias":-0.3,"case_upper_bias":-0.3,"p_override_punct":0.0,"p_override_case":0.0},
                 "mode_b":{"tau_del_dict":0.85,"case_cap_bias":0.0,"case_upper_bias":0.0,"p_override_punct":1.01,"p_override_case":1.01}}}}"#;

    const VOCAB: &str = r#"{"w2i":{"<PAD>":0,"<UNK>":1,"the":2,"we":3,"send":4,"it":5,"to":6,"bob":7,"twenty":8,"five":9,"dollars":10,"released":11,"on":12,"today":13,"shipped":14,"may":15,"everyone":16,"due":17,"ok":18,"upgrade":19,"version":20,"now":21,"python":22,"is":23,"installed":24,"run":25,"please":26,"costs":27,"pay":28,"code":29,"four":30,"eight":31,"two":32,"one":33,"call":34,"in":35,"about":36,"percent":37,"um":38,"hello":39,"there":40,"sam":41,"team":42,"word":43},"max_words":8000,"total_size":8192}"#;

    /// (mark, span, delete, case) per token.
    type Row = (usize, usize, bool, usize);

    fn make_logits(rows: &[Row]) -> Logits {
        let mut out = Logits::default();
        for &(punct, span, delete, case) in rows {
            let mut p = vec![0.0; PUNCT_CLASSES];
            p[punct] = 9.0;
            let mut s = vec![0.0; SPAN_CLASSES];
            s[span] = 9.0;
            let d = if delete { vec![0.0, 9.0] } else { vec![9.0, 0.0] };
            let mut c = vec![0.0; CASE_CLASSES];
            c[case] = 9.0;
            out.punct.extend(p);
            out.span.extend(s);
            out.delete.extend(d);
            out.case.extend(c);
        }
        out
    }

    const O: usize = 0;
    fn b(class: Class) -> usize {
        Class::ALL.iter().position(|c| *c == class).unwrap() + 1
    }
    fn i(class: Class) -> usize {
        Class::ALL.iter().position(|c| *c == class).unwrap() + 14
    }

    struct FixedBackend {
        rows: Vec<Row>,
        offset: usize,
        seen: Vec<FormatHeadInputs>,
    }

    impl FixedBackend {
        fn new(rows: &[Row]) -> Self {
            Self {
                rows: rows.to_vec(),
                offset: 0,
                seen: Vec::new(),
            }
        }
    }

    impl FormatHeadBackend for FixedBackend {
        fn run(&mut self, inputs: &FormatHeadInputs) -> Result<Logits> {
            let count = inputs.word_ids.len();
            assert_eq!(inputs.surface_hints.len(), count * HINT_DIM);
            assert_eq!(inputs.prosody_dim, PROSODY_DIM);
            assert_eq!(inputs.audio_on, 0.0);
            assert_eq!(inputs.pad_mask, vec![false; count]);
            self.seen.push(inputs.clone());
            let slice = &self.rows[self.offset..self.offset + count];
            self.offset += count;
            Ok(make_logits(slice))
        }
    }

    fn head(tier: HeadTier, mode: HeadMode) -> FormatHead {
        FormatHead::load_from_bytes(VOCAB.as_bytes(), PROFILES.as_bytes(), tier, mode).unwrap()
    }

    fn render(text: &str, rows: &[Row]) -> String {
        let cancel = AtomicBool::new(false);
        let head = head(HeadTier::Desktop, HeadMode::Auto);
        let mut backend = FixedBackend::new(rows);
        let outcome = run_format_head_cleanup(
            text,
            &[],
            &cancel,
            WrittenFormMode::Model,
            true,
            true,
            Some((&head, &mut backend)),
        );
        assert_eq!(outcome.stage, "punctuation_model");
        outcome.text
    }

    #[test]
    fn vocabulary_hashes_unknown_words_like_the_reference() {
        let vocab = Vocab::parse(VOCAB.as_bytes()).unwrap();
        assert_eq!(vocab.encode("the"), 2);
        let fnv = |word: &str| {
            let chars: Vec<char> = word.chars().collect();
            let mut h: u64 = 2_166_136_261;
            for &c in &chars[chars.len().saturating_sub(4)..] {
                h = ((h ^ c as u64) * 16_777_619) & 0xFFFF_FFFF;
            }
            8000 + (h % 192) as i64
        };
        for word in ["sonojot", "2024-03-15", "zz", "café"] {
            assert_eq!(vocab.encode(word), fnv(word), "{word}");
            assert!((8000..8192).contains(&vocab.encode(word)));
        }
    }

    #[test]
    fn tokens_carry_reference_surface_hints() {
        let tokens = head_tokens("Hello, $15.20 iPhone NASA ok? U.S. um");
        let words: Vec<&str> = tokens.iter().map(|t| t.word.as_str()).collect();
        assert_eq!(words, ["hello", "15.20", "iphone", "nasa", "ok", "u.s", "um"]);
        assert_eq!(tokens[0].hint, [0.0, 1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0]);
        assert_eq!(tokens[1].hint, [0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0]);
        assert_eq!(tokens[2].hint, [0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0, 1.0]);
        assert_eq!(tokens[3].hint, [0.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0]);
        assert_eq!(tokens[4].mark, Mark::Question);
        assert_eq!(tokens[5].core, "U.S.");
        assert_eq!(tokens[5].hint[7], 1.0);
    }

    #[test]
    fn mode_a_decides_marks_spans_and_case_end_to_end() {
        let out = render(
            "send it to bob twenty five dollars",
            &[
                (O, O, false, 0),
                (O, O, false, 0),
                (O, O, false, 0),
                (O, O, false, 1),
                (O, b(Class::Money), false, 0),
                (O, i(Class::Money), false, 0),
                (1, i(Class::Money), false, 0),
            ],
        );
        assert_eq!(out, "Send it to Bob $25.");
    }

    #[test]
    fn mode_b_keeps_recognizer_marks_and_case_unless_confident() {
        let cancel = AtomicBool::new(false);
        let text = "Hello there, Sam";
        let document = Document::new(text, &[], &cancel).unwrap();
        let tokens = head_tokens(text);
        let mut unsure = make_logits(&[(O, O, false, 0), (O, O, false, 0), (O, O, false, 0)]);
        unsure.punct = vec![1.0; 15];
        unsure.case = vec![1.0; 9];
        let profile_desktop = parse_profiles(PROFILES.as_bytes(), HeadTier::Desktop).unwrap();
        let kept = finish(&document, &tokens, &unsure, &profile_desktop, true).unwrap();
        assert_eq!(kept.labels, [Mark::None, Mark::Comma, Mark::None]);
        assert_eq!(
            kept.cases.unwrap(),
            [[0.0, 1.0, 0.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0]]
        );

        let profile_micro = parse_profiles(PROFILES.as_bytes(), HeadTier::Micro).unwrap();
        let micro = finish(
            &document,
            &tokens,
            &make_logits(&[(1, O, false, 0), (O, O, false, 2), (3, O, false, 0)]),
            &profile_micro,
            true,
        )
        .unwrap();
        assert_eq!(micro.labels, [Mark::None, Mark::Comma, Mark::None]);
        assert_eq!(
            micro.cases.unwrap(),
            [[0.0, 1.0, 0.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0]]
        );
    }

    #[test]
    fn canonical_passthrough_keeps_dates_versions_currency_and_digit_runs() {
        // ISO and written dates (2024-03-15, May 12, 2024)
        assert_eq!(
            render(
                "released on 2024-03-15 today",
                &[
                    (O, O, false, 0),
                    (O, b(Class::Date), false, 0),
                    (O, i(Class::Date), false, 0),
                    (1, O, false, 0),
                ]
            ),
            "Released on 2024-03-15 today.",
        );
        assert_eq!(
            render(
                "we shipped May 12, 2024 to everyone",
                &[
                    (O, O, false, 0),
                    (O, O, false, 0),
                    (O, b(Class::Date), false, 1),
                    (O, i(Class::Date), false, 0),
                    (O, i(Class::Date), false, 0),
                    (O, O, false, 0),
                    (1, O, false, 0),
                ]
            ),
            "We shipped May 12, 2024 to everyone.",
        );
        assert_eq!(
            render(
                "due May 12, 2024 ok",
                &[
                    (O, O, false, 0),
                    (O, O, false, 0),
                    (O, O, false, 0),
                    (O, O, false, 0),
                    (1, O, false, 0),
                ]
            ),
            "Due May 12, 2024 ok.",
        );

        // Versions (v2.4.1, 3.11.2)
        assert_eq!(
            render(
                "upgrade to version v2.4.1 now",
                &[
                    (O, O, false, 0),
                    (O, O, false, 0),
                    (O, b(Class::Version), false, 0),
                    (O, i(Class::Version), false, 0),
                    (1, O, false, 0),
                ]
            ),
            "Upgrade to version v2.4.1 now.",
        );
        assert_eq!(
            render(
                "python 3.11.2 is installed",
                &[
                    (O, b(Class::Model), false, 1),
                    (O, i(Class::Model), false, 0),
                    (O, O, false, 0),
                    (1, O, false, 0),
                ]
            ),
            "Python 3.11.2 is installed.",
        );
        assert_eq!(
            render(
                "run 3.11.2 please",
                &[(O, O, false, 0), (O, b(Class::Version), false, 0), (1, O, false, 0)]
            ),
            "Run 3.11.2 please.",
        );

        // Currency ($15.20)
        assert_eq!(
            render(
                "it costs $15.20 dollars",
                &[
                    (O, O, false, 0),
                    (O, O, false, 0),
                    (O, b(Class::Money), false, 0),
                    (1, i(Class::Money), false, 0),
                ]
            ),
            "It costs $15.20 dollars.",
        );
        assert_eq!(
            render(
                "pay $15.20 today",
                &[(O, O, false, 0), (O, b(Class::Money), false, 0), (1, O, false, 0)]
            ),
            "Pay $15.20 today.",
        );

        // Spoken digit runs are not locked (renderer keeps bare runs as words, never sums)
        let spoken = "the code is four eight two one";
        let spoken_rows = [
            (O, O, false, 0),
            (O, O, false, 0),
            (O, O, false, 0),
            (O, b(Class::Cardinal), false, 0),
            (O, i(Class::Cardinal), false, 0),
            (O, i(Class::Cardinal), false, 0),
            (1, i(Class::Cardinal), false, 0),
        ];
        let tokens = head_tokens(spoken);
        let profile = parse_profiles(PROFILES.as_bytes(), HeadTier::Desktop).unwrap();
        let mut decisions = decide(&tokens, &make_logits(&spoken_rows), &profile.full, false).unwrap();
        guard(&tokens, &mut decisions);
        assert_eq!(decisions[3].span, BioLabel::B(Class::Cardinal));
        assert!(decisions[4..].iter().all(|d| d.span == BioLabel::I(Class::Cardinal)));
        assert_eq!(render(spoken, &spoken_rows), "The code is four eight two one.");

        // Written digit runs stay unmerged
        assert_eq!(
            render(
                "call 555 0134 now",
                &[
                    (O, O, false, 0),
                    (O, b(Class::Cardinal), false, 0),
                    (O, i(Class::Cardinal), false, 0),
                    (1, O, false, 0),
                ]
            ),
            "Call 555 0134 now.",
        );
        assert_eq!(
            render(
                "in 1 2026 please",
                &[
                    (O, O, false, 0),
                    (O, b(Class::Cardinal), false, 0),
                    (O, i(Class::Cardinal), false, 0),
                    (1, O, false, 0),
                ]
            ),
            "In 1 2026 please.",
        );

        // Plain numbers still combine with spoken units
        assert_eq!(
            render(
                "about 25 percent",
                &[
                    (O, O, false, 0),
                    (O, b(Class::Percent), false, 0),
                    (1, i(Class::Percent), false, 0),
                ]
            ),
            "About 25%.",
        );
    }

    #[test]
    fn non_english_text_falls_back_to_rules_without_calling_backend() {
        let cancel = AtomicBool::new(false);
        let head = head(HeadTier::Desktop, HeadMode::Auto);
        let mut backend = FixedBackend::new(&[]);
        let outcome = run_format_head_cleanup(
            "nosotros enviamos el informe mañana temprano",
            &[],
            &cancel,
            WrittenFormMode::Model,
            true,
            true,
            Some((&head, &mut backend)),
        );
        assert_eq!(outcome.stage, "punctuation_rules");
        assert_eq!(outcome.reason, Some(Failure::Unsupported));
        assert!(backend.seen.is_empty());
    }

    #[test]
    fn inputs_over_450_words_run_in_400_word_windows_with_tier_audio_dim() {
        let cancel = AtomicBool::new(false);
        let text = vec!["word"; 460].join(" ");
        let rows: Vec<Row> = (0..460)
            .map(|k| (if k == 459 { 1 } else { O }, O, false, 0))
            .collect();
        let micro = head(HeadTier::Micro, HeadMode::SurfacePreserving);
        let mut backend = FixedBackend::new(&rows);
        let outcome = run_format_head_cleanup(
            &text,
            &[],
            &cancel,
            WrittenFormMode::Model,
            true,
            true,
            Some((&micro, &mut backend)),
        );
        assert_eq!(outcome.stage, "punctuation_model");
        assert_eq!(backend.seen.len(), 2);
        assert_eq!(backend.seen[0].word_ids.len(), 400);
        assert_eq!(backend.seen[1].word_ids.len(), 60);
        assert_eq!(backend.seen[0].audio_dim, 512);
        assert_eq!(backend.seen[1].audio_dim, 512);
    }

    #[test]
    fn detect_tier_finds_the_bundled_graph_file() {
        let dir = std::env::temp_dir().join(format!("sonojot-fh-tier-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        assert_eq!(FormatHead::detect_tier(&dir), HeadTier::Desktop);
        std::fs::write(dir.join("format_head_mobile_int8.onnx"), b"").unwrap();
        assert_eq!(FormatHead::detect_tier(&dir), HeadTier::Mobile);
        std::fs::write(dir.join("format_head_micro_int8.onnx"), b"").unwrap();
        assert_eq!(FormatHead::detect_tier(&dir), HeadTier::Micro);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
