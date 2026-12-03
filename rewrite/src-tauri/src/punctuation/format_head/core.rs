//! Pure logic for the SonoJot Phase 10 format head, shared verbatim between the
//! desktop crate and `sonojot-core` (for Android and iOS).
//!
//! Covers vocabulary encoding (8,000 English words plus 192 FNV-1a suffix
//! buckets), per-word surface hints, inference-profile parsing, the English
//! language gate, decision decoding with Mode A / Mode B thresholds, canonical
//! passthrough guarding, the Sprint 21A span repairs, and projection onto
//! renderer words.

use super::super::{canonical, CaseThresholds, Document, Failure, Mark, Prediction, Result};
use crate::written_form::{BioLabel, Class};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

pub const VOCAB_FILE: &str = "format_head_vocab.json";
pub const PROFILES_FILE: &str = "format_head_inference_profiles.json";
pub const FHV2_GRAPH_FILE: &str = "fhv2_text_dyn_int8.onnx";
pub const FHV2_RECIPE_FILE: &str = "inference_recipe.json";
pub const FHV2_BYTE_WIDTH: usize = 20;
pub const FHV2_STYLE_READ: i64 = 0;
pub const FHV2_STYLE_PARL: i64 = 1;
pub const HINT_DIM: usize = 8;
#[allow(dead_code)]
pub const PROSODY_DIM: usize = 6;
pub const PUNCT_CLASSES: usize = 5;
pub const SPAN_CLASSES: usize = 27;
pub const CASE_CLASSES: usize = 3;
/// The reference runner splits longer inputs into 400-word pieces.
#[allow(dead_code)]
pub const MAX_WINDOW: usize = 450;
#[allow(dead_code)]
pub const WINDOW: usize = 400;
#[allow(dead_code)]
pub const MAX_VOCAB_BYTES: u64 = 1024 * 1024;
#[allow(dead_code)]
pub const MAX_PROFILES_BYTES: u64 = 64 * 1024;
#[allow(dead_code)]
pub const INPUT_NAMES: [&str; 6] = [
    "word_ids",
    "surface_hints",
    "h_audio",
    "prosody",
    "audio_on",
    "pad_mask",
];
#[allow(dead_code)]
pub const FHV2_INPUT_NAMES: [&str; 3] = [
    "byte_ids",
    "hints",
    "style_id",
];
#[allow(dead_code)]
pub const OUTPUT_NAMES: [&str; 4] = [
    "punct_logits",
    "span_logits",
    "delete_logits",
    "case_logits",
];

/// The format head graphs are trained per tier: same trunk and vocabulary,
/// different audio adapter width.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HeadTier {
    Desktop,
    Mobile,
    Micro,
}

impl HeadTier {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Desktop => "desktop",
            Self::Mobile => "mobile",
            Self::Micro => "micro",
        }
    }

    /// Width of the tier's frozen-encoder features (`h_audio`). Text-only
    /// inference feeds zeros of this width with `audio_on = 0`.
    pub fn audio_dim(self) -> usize {
        match self {
            Self::Desktop | Self::Mobile => 1024,
            Self::Micro => 512,
        }
    }
}

pub fn graph_file(tier: HeadTier) -> String {
    format!("format_head_{}_int8.onnx", tier.as_str())
}

/// How the head treats the recognizer's own marks and case.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum HeadMode {
    /// Mode B when the text already carries punctuation or capitals, else Mode A.
    Auto,
    /// Always Mode B.
    SurfacePreserving,
}

/// Which ONNX format-head family a selection runs.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HeadVariant {
    /// Phase 10 closed-vocabulary transformer (`format_head_<tier>_int8.onnx`).
    #[default]
    Phase10,
    /// Rev 2 open-vocabulary Byte-CNN (`fhv2_text_dyn_int8.onnx`, Mode C residual).
    Fhv2,
}

/// Which head a punctuation selection loads. `speech_model` is set when the
/// head is bundled with a SonoJot speech model, so loading verifies that
/// model's pinned files.
#[allow(dead_code)]
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct HeadSelection {
    pub tier: HeadTier,
    pub mode: HeadMode,
    pub speech_model: Option<String>,
    #[serde(default)]
    pub variant: HeadVariant,
}

/// The renderer's casing rules take probabilities; the head hands it a
/// decided class as a one-hot row, so any threshold just above one half
/// follows the decision exactly.
pub const CASE_THRESHOLDS: CaseThresholds = CaseThresholds {
    raise: 0.51,
    upper: 0.51,
    lower_positional: 0.51,
    lower: 0.51,
};

const FILLERS: &[&str] = &[
    "uh", "um", "ah", "er", "erm", "mm", "hmm", "hm", "mhm", "uhh", "umm",
];
const PROTECTED_ABBREVIATIONS: &[&str] = &[
    "mr.", "mrs.", "ms.", "dr.", "st.", "jr.", "sr.", "prof.", "inc.", "ltd.", "corp.", "co.",
    "vs.", "etc.", "u.s.", "u.k.", "u.n.", "e.u.", "a.m.", "p.m.", "ph.d.", "m.d.", "b.a.", "m.a.",
    "u.s.a.",
];

// ---------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------

/// 8,000 English words plus 192 suffix buckets: an unknown word hashes its
/// last four characters with 32-bit FNV-1a.
pub struct Vocab {
    words: HashMap<String, i64>,
    max_words: u32,
    total_size: u32,
}

#[derive(Deserialize)]
struct VocabFile {
    w2i: HashMap<String, i64>,
    max_words: u32,
    total_size: u32,
}

impl Vocab {
    pub fn parse(bytes: &[u8]) -> Result<Self> {
        let file: VocabFile = serde_json::from_slice(bytes).map_err(|_| Failure::Config)?;
        let valid = file.max_words > 2
            && file.total_size > file.max_words
            && file.w2i.len() <= file.max_words as usize
            && file
                .w2i
                .values()
                .all(|&id| id >= 0 && id < i64::from(file.max_words))
            && file.w2i.get("<PAD>") == Some(&0);
        if !valid {
            return Err(Failure::Config);
        }
        Ok(Self {
            words: file.w2i,
            max_words: file.max_words,
            total_size: file.total_size,
        })
    }

    pub fn known(&self, word: &str) -> bool {
        self.words.contains_key(word)
    }

    pub fn encode(&self, word: &str) -> i64 {
        if let Some(&id) = self.words.get(word) {
            return id;
        }
        let chars: Vec<char> = word.chars().collect();
        let mut hash: u32 = 2_166_136_261;
        for &ch in &chars[chars.len().saturating_sub(4)..] {
            hash = (hash ^ ch as u32).wrapping_mul(16_777_619);
        }
        i64::from(self.max_words + hash % (self.total_size - self.max_words))
    }
}

// ---------------------------------------------------------------------------
// Inference profiles
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Deserialize)]
pub struct Thresholds {
    pub tau_del_dict: f32,
    pub case_cap_bias: f32,
    pub case_upper_bias: f32,
    pub p_override_punct: f32,
    pub p_override_case: f32,
}

impl Thresholds {
    fn valid(&self) -> bool {
        let finite = [
            self.tau_del_dict,
            self.case_cap_bias,
            self.case_upper_bias,
            self.p_override_punct,
            self.p_override_case,
        ]
        .iter()
        .all(|value| value.is_finite());
        finite
            && self.tau_del_dict > 0.5
            && self.tau_del_dict <= 1.0
            && self.case_cap_bias.abs() <= 5.0
            && self.case_upper_bias.abs() <= 5.0
            && (0.0..=1.01).contains(&self.p_override_punct)
            && (0.0..=1.01).contains(&self.p_override_case)
    }
}

/// Mode A and Mode B thresholds for one tier.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Profile {
    pub full: Thresholds,
    pub surface: Thresholds,
}

pub fn parse_profiles(bytes: &[u8], tier: HeadTier) -> Result<Profile> {
    #[derive(Deserialize)]
    struct Modes {
        mode_a: Thresholds,
        mode_b: Thresholds,
    }
    #[derive(Deserialize)]
    struct File {
        schema_version: u32,
        tiers: HashMap<String, Modes>,
    }
    let file: File = serde_json::from_slice(bytes).map_err(|_| Failure::Config)?;
    let modes = file
        .tiers
        .get(tier.as_str())
        .filter(|_| file.schema_version == 1)
        .ok_or(Failure::Config)?;
    if !modes.mode_a.valid() || !modes.mode_b.valid() {
        return Err(Failure::Config);
    }
    Ok(Profile {
        full: modes.mode_a,
        surface: modes.mode_b,
    })
}

/// Mode C conservative residual thresholds for `FHv2-T` (`fhv2_text_dyn_int8.onnx`).
///
/// Mandatory inference guardrails from `sonojot-micro-en-v2/inference_recipe.json`:
/// - `style_id` MUST be `0` (`READ`) or `1` (`PARL`); `2` (`CONV`) is forbidden.
/// - `delete_logits` is always overridden to keep (`delete = false`).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Fhv2Thresholds {
    pub style_id: i64,
    pub p_punct_add: f32,
    pub p_punct_override: f32,
    pub p_itn: f32,
    pub p_case_override: f32,
    pub case_cap_bias: f32,
    pub case_upper_bias: f32,
}

impl Fhv2Thresholds {
    pub const MODE_C_DEFAULT: Self = Self {
        style_id: FHV2_STYLE_READ,
        p_punct_add: 1.01,
        p_punct_override: 1.01,
        p_itn: 0.45,
        p_case_override: 0.98,
        case_cap_bias: 0.0,
        case_upper_bias: 0.0,
    };

    fn valid(&self) -> bool {
        let finite = [
            self.p_punct_add,
            self.p_punct_override,
            self.p_itn,
            self.p_case_override,
            self.case_cap_bias,
            self.case_upper_bias,
        ]
        .iter()
        .all(|value| value.is_finite());
        finite
            && matches!(self.style_id, FHV2_STYLE_READ | FHV2_STYLE_PARL)
            && (0.0..=1.01).contains(&self.p_punct_add)
            && (0.0..=1.01).contains(&self.p_punct_override)
            && (0.0..=1.0).contains(&self.p_itn)
            && (0.0..=1.01).contains(&self.p_case_override)
            && self.case_cap_bias.abs() <= 5.0
            && self.case_upper_bias.abs() <= 5.0
    }
}

pub fn parse_fhv2_recipe(bytes: &[u8]) -> Result<Fhv2Thresholds> {
    #[derive(Deserialize)]
    struct Profile {
        style_id: i64,
        p_punct_add: f32,
        p_punct_override: f32,
        p_itn: f32,
        p_case_override: f32,
        #[serde(default)]
        case_cap_bias: f32,
        #[serde(default)]
        case_upper_bias: f32,
    }
    #[derive(Deserialize)]
    struct Runtime {
        onnx_file: String,
        dev_calibrated_mode_c_profile: Profile,
    }
    #[derive(Deserialize)]
    struct Recipe {
        format_head_runtime: Runtime,
    }
    let recipe: Recipe = serde_json::from_slice(bytes).map_err(|_| Failure::Config)?;
    if recipe.format_head_runtime.onnx_file != FHV2_GRAPH_FILE {
        return Err(Failure::Config);
    }
    let p = recipe.format_head_runtime.dev_calibrated_mode_c_profile;
    let thresholds = Fhv2Thresholds {
        style_id: p.style_id,
        p_punct_add: p.p_punct_add,
        p_punct_override: p.p_punct_override,
        p_itn: p.p_itn,
        p_case_override: p.p_case_override,
        case_cap_bias: p.case_cap_bias,
        case_upper_bias: p.case_upper_bias,
    };
    if !thresholds.valid() {
        return Err(Failure::Config);
    }
    Ok(thresholds)
}

/// Encode tokens for `FHv2-T`: `int64[L, 20]` containing UTF-8 bytes of the
/// lowercased word core plus 1, truncated to 20 bytes and 0-padded.
pub fn encode_fhv2_bytes(tokens: &[HeadToken<'_>]) -> Vec<i64> {
    let mut out = vec![0i64; tokens.len() * FHV2_BYTE_WIDTH];
    for (index, token) in tokens.iter().enumerate() {
        let lower = token.core.to_lowercase();
        let row = &mut out[index * FHV2_BYTE_WIDTH..(index + 1) * FHV2_BYTE_WIDTH];
        for (slot, &byte) in row.iter_mut().zip(lower.as_bytes().iter()) {
            *slot = i64::from(byte) + 1;
        }
    }
    out
}

// ---------------------------------------------------------------------------
// Tokens and surface hints
// ---------------------------------------------------------------------------

/// One word as the head sees it: a whitespace token of the recognizer text.
#[derive(Clone, Debug, PartialEq)]
pub struct HeadToken<'a> {
    pub start: usize,
    pub end: usize,
    pub core: &'a str,
    /// Lower-case vocabulary key.
    pub word: String,
    pub hint: [f32; HINT_DIM],
    /// The recognizer's own mark after this token.
    pub mark: Mark,
}

fn dotted_initials(core: &str) -> bool {
    let bytes = core.as_bytes();
    bytes.len() >= 4
        && bytes.len() % 2 == 0
        && bytes
            .chunks(2)
            .all(|pair| pair[0].is_ascii_alphabetic() && pair[1] == b'.')
}

/// Already written form: digits, money and unit symbols, abbreviations and
/// mixed-case names. The head never deletes these.
pub fn written_form_token(core: &str) -> bool {
    if core.is_empty() {
        return false;
    }
    if core.chars().any(|c| c.is_ascii_digit()) || core.chars().any(|c| "$%€£°&@#+/".contains(c)) {
        return true;
    }
    if PROTECTED_ABBREVIATIONS.contains(&core.to_lowercase().as_str()) || dotted_initials(core) {
        return true;
    }
    mixed_case(core)
}

fn mixed_case(core: &str) -> bool {
    core.chars().count() >= 2
        && core.chars().skip(1).any(char::is_uppercase)
        && core.chars().any(char::is_lowercase)
}

/// The vocabulary key: outer non-alphanumerics trimmed, lower case, curly
/// apostrophes straightened.
pub fn lookup_word(core: &str) -> String {
    let core = core.replace('\u{2019}', "'");
    let keep = |c: char| c.is_ascii_alphanumeric() || c == '\'';
    let trimmed = core.trim_matches(|c: char| !keep(c)).to_lowercase();
    if trimmed.is_empty() {
        core.to_lowercase()
    } else {
        trimmed
    }
}

fn trailing_mark(trail: &str) -> Mark {
    if trail.contains('?') {
        Mark::Question
    } else if trail.contains(['.', '!']) {
        Mark::Period
    } else if trail.contains(';') {
        Mark::Semicolon
    } else if trail.contains([',', ':']) {
        Mark::Comma
    } else {
        Mark::None
    }
}

/// [period, comma, question, lower, Title, UPPER, mixed, digit-or-symbol].
pub fn surface_hint(core: &str, trail: &str) -> [f32; HINT_DIM] {
    let flag = |value: bool| if value { 1.0 } else { 0.0 };
    let letters: Vec<char> = core.chars().filter(|c| c.is_alphabetic()).collect();
    let (mut lower, mut title, mut upper, mut mixed) = (0.0, 0.0, 0.0, 0.0);
    if letters.is_empty() || letters.iter().all(|c| c.is_lowercase()) {
        lower = 1.0;
    } else if letters.len() > 1 && letters.iter().all(|c| c.is_uppercase()) {
        upper = 1.0;
    } else if core.chars().next().is_some_and(char::is_uppercase)
        && core
            .chars()
            .skip(1)
            .filter(|c| c.is_alphabetic())
            .all(char::is_lowercase)
    {
        title = 1.0;
    } else if letters.len() == 1 && letters[0].is_uppercase() {
        title = 1.0;
    } else {
        mixed = 1.0;
    }
    [
        flag(trail.contains(['.', '!'])),
        flag(trail.contains([',', ';', ':'])),
        flag(trail.contains('?')),
        lower,
        title,
        upper,
        mixed,
        flag(written_form_token(core)),
    ]
}

pub fn head_tokens(text: &str) -> Vec<HeadToken<'_>> {
    canonical::tokens(text)
        .into_iter()
        .filter_map(|token| {
            let word = lookup_word(token.core);
            if word.is_empty() {
                return None;
            }
            let core_end =
                token.core.as_ptr() as usize - token.raw.as_ptr() as usize + token.core.len();
            let trail = &token.raw[core_end..];
            Some(HeadToken {
                start: token.start,
                end: token.end,
                core: token.core,
                word,
                hint: surface_hint(token.core, trail),
                mark: trailing_mark(trail),
            })
        })
        .collect()
}

/// Whether the recognizer itself already punctuated or capitalised the text,
/// so the head should keep its marks and case (Mode B). The cleanup rules run
/// first and add a capital to the first word, "I", and a final period, so those
/// are not evidence: only marks inside the text (a comma, question mark,
/// exclamation, semicolon, colon, or a period followed by more words) or at
/// least two capitalised words after the first that are not "I" forms.
pub fn has_surface(text: &str) -> bool {
    let trimmed = text.trim_end();
    if trimmed.contains([',', '?', '!', ';', ':']) {
        return true;
    }
    let bytes = trimmed.as_bytes();
    if bytes.iter().enumerate().any(|(i, &b)| b == b'.' && bytes.get(i + 1).is_some_and(u8::is_ascii_whitespace)) {
        return true;
    }
    let capitalised = trimmed
        .split_whitespace()
        .skip(1)
        .filter(|word| {
            let bare = word.trim_matches(|c: char| !c.is_alphanumeric() && c != '\'' && c != '\u{2019}');
            let i_form = matches!(bare.to_lowercase().replace('\u{2019}', "'").as_str(), "i" | "i'm" | "i'll" | "i've" | "i'd");
            !i_form && bare.chars().next().is_some_and(char::is_uppercase)
        })
        .count();
    capitalised >= 2
}

/// The head knows English only. Text whose ordinary words are mostly outside
/// its vocabulary (another language) goes to the rules instead, so a
/// multilingual recognizer is never "corrected" into English punctuation.
pub fn english_enough(tokens: &[HeadToken<'_>], vocab: &Vocab) -> bool {
    let ordinary: Vec<&HeadToken<'_>> = tokens
        .iter()
        .filter(|token| {
            token.word.chars().any(char::is_alphabetic) && !written_form_token(token.core)
        })
        .collect();
    let known = ordinary
        .iter()
        .filter(|token| vocab.known(&token.word))
        .count();
    ordinary.len() < 4 || known * 10 >= ordinary.len() * 4
}

// ---------------------------------------------------------------------------
// Decoding
// ---------------------------------------------------------------------------

/// Logits for consecutive tokens, row-major.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Logits {
    pub punct: Vec<f32>,
    pub span: Vec<f32>,
    pub delete: Vec<f32>,
    pub case: Vec<f32>,
}

impl Logits {
    pub fn rows(&self) -> Option<usize> {
        let rows = self.punct.len() / PUNCT_CLASSES;
        (self.punct.len() == rows * PUNCT_CLASSES
            && self.span.len() == rows * SPAN_CLASSES
            && self.delete.len() == rows * 2
            && self.case.len() == rows * CASE_CLASSES
            && [&self.punct, &self.span, &self.delete, &self.case]
                .iter()
                .all(|v| v.iter().all(|x| x.is_finite())))
        .then_some(rows)
    }

    #[allow(dead_code)]
    pub fn extend(&mut self, other: Logits) {
        self.punct.extend(other.punct);
        self.span.extend(other.span);
        self.delete.extend(other.delete);
        self.case.extend(other.case);
    }
}

/// The head's choice for one token after thresholds and the guard.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Decision {
    pub mark: Mark,
    pub span: BioLabel,
    pub delete: bool,
    /// None keeps the recognizer's own case.
    pub case: Option<usize>,
}

pub fn softmax(row: &[f32]) -> Vec<f32> {
    let max = row.iter().copied().fold(f32::MIN, f32::max);
    let exp: Vec<f32> = row.iter().map(|value| (value - max).exp()).collect();
    let sum: f32 = exp.iter().sum();
    exp.into_iter().map(|value| value / sum).collect()
}

/// First maximum wins, like numpy argmax.
pub fn argmax(row: &[f32]) -> usize {
    (1..row.len()).fold(0, |best, index| if row[index] > row[best] { index } else { best })
}

const MARKS: [Mark; PUNCT_CLASSES] = [
    Mark::None,
    Mark::Period,
    Mark::Comma,
    Mark::Question,
    Mark::Semicolon,
];

pub fn bio(index: usize) -> BioLabel {
    match index {
        1..=13 => BioLabel::B(Class::ALL[index - 1]),
        14..=26 => BioLabel::I(Class::ALL[index - 14]),
        _ => BioLabel::O,
    }
}

/// Mode B keeps the recognizer's own punctuation unless very confident, but a
/// mid-sentence period that the head strongly rejects (for example after a
/// dangling function word like "the." or "I.") is a segmentation artefact and
/// is dropped once P(none) reaches this floor and P(period) stays below the cap.
const FALSE_PERIOD_MIN_NONE_P: f32 = 0.85;
const FALSE_PERIOD_MAX_PERIOD_P: f32 = 0.10;
/// At an audio piece join, the recognizer often closes the piece with a period.
/// After clearing that synthetic period hint, override it only when the head
/// strongly prefers an alternative (at least `JOIN_PERIOD_MIN_ALT_P`) and gives
/// keeping the period less than `JOIN_PERIOD_MAX_KEEP_P`; genuine sentence ends
/// stay intact across piece joins.
const JOIN_PERIOD_MIN_ALT_P: f32 = 0.70;
const JOIN_PERIOD_MAX_KEEP_P: f32 = 0.15;

fn is_i_form(word: &str) -> bool {
    matches!(word, "i" | "i'm" | "i'll" | "i've" | "i'd")
}

/// Map renderer-word piece-start flags (`Document::words`) onto `HeadToken`s.
/// Token `t` is marked when `t > 0` and its first renderer word begins a
/// separately decoded audio piece.
pub fn token_piece_starts(
    document: &Document<'_>,
    tokens: &[HeadToken<'_>],
    bounds: &[bool],
) -> Vec<bool> {
    let mut starts = vec![false; tokens.len()];
    if bounds.len() != document.words.len() || !bounds.iter().any(|&b| b) {
        return starts;
    }
    let mut token = 0;
    for (index, word) in document.words.iter().enumerate() {
        while token < tokens.len() && tokens[token].end <= word.start {
            token += 1;
        }
        let Some(owner) = tokens
            .get(token)
            .filter(|t| t.start <= word.start && word.end <= t.end)
        else {
            continue;
        };
        let first = index == 0 || document.words[index - 1].start < owner.start;
        if first && token > 0 && bounds[index] {
            starts[token] = true;
        }
    }
    starts
}

/// Neutral (Mode A) surface hints for an unbiased second pass across audio
/// piece joins: the format head was trained with all-or-nothing surface hints,
/// so clearing hints on one join token inside a punctuated text biases it
/// toward "no mark", whereas running the whole sequence with neutral hints
/// gives an unbiased prediction at the join tokens.
pub fn neutral_tokens<'a>(tokens: &[HeadToken<'a>]) -> Vec<HeadToken<'a>> {
    tokens
        .iter()
        .map(|token| {
            let mut copy = token.clone();
            copy.hint = [0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, token.hint[7]];
            copy
        })
        .collect()
}

/// Replace the logits at piece-join tokens (piece-end periods and common-word
/// piece-start capitals) with the unbiased Mode A logits from `neutral`.
pub fn merge_piece_boundary_logits(
    tokens: &[HeadToken<'_>],
    piece_starts: &[bool],
    primary: &mut Logits,
    neutral: &Logits,
) {
    if piece_starts.len() != tokens.len()
        || primary.rows() != Some(tokens.len())
        || neutral.rows() != Some(tokens.len())
    {
        return;
    }
    for index in 1..tokens.len() {
        if !piece_starts[index] {
            continue;
        }
        let prev = index - 1;
        if tokens[prev].mark == Mark::Period && !written_form_token(tokens[prev].core) {
            let start = prev * PUNCT_CLASSES;
            primary.punct[start..start + PUNCT_CLASSES]
                .copy_from_slice(&neutral.punct[start..start + PUNCT_CLASSES]);
        }
        if tokens[index].hint[4] > 0.5
            && !written_form_token(tokens[index].core)
            && !is_i_form(&tokens[index].word)
            && super::super::common_lowercase(&tokens[index].word)
        {
            let start = index * CASE_CLASSES;
            primary.case[start..start + CASE_CLASSES]
                .copy_from_slice(&neutral.case[start..start + CASE_CLASSES]);
        }
    }
}

#[allow(dead_code)]
pub fn decide(
    tokens: &[HeadToken<'_>],
    logits: &Logits,
    thresholds: &Thresholds,
    surface: bool,
) -> Result<Vec<Decision>> {
    decide_with_boundaries(tokens, logits, thresholds, surface, &[])
}

pub fn decide_with_boundaries(
    tokens: &[HeadToken<'_>],
    logits: &Logits,
    thresholds: &Thresholds,
    surface: bool,
    piece_starts: &[bool],
) -> Result<Vec<Decision>> {
    if logits.rows() != Some(tokens.len()) {
        return Err(Failure::Output);
    }
    let has_bounds = piece_starts.len() == tokens.len();
    let mut out: Vec<Decision> = Vec::with_capacity(tokens.len());
    let mut previous_kept: Option<usize> = None;
    for (index, token) in tokens.iter().enumerate() {
        let is_piece_end = has_bounds && piece_starts.get(index + 1).copied().unwrap_or(false);
        let is_piece_start = has_bounds && index > 0 && piece_starts[index];
        let punct = &logits.punct[index * PUNCT_CLASSES..(index + 1) * PUNCT_CLASSES];
        let probabilities = softmax(punct);
        let best = argmax(punct);
        let suspect_join_period = is_piece_end
            && token.mark == Mark::Period
            && !written_form_token(token.core)
            && MARKS[best] != Mark::Period
            && probabilities[best] >= JOIN_PERIOD_MIN_ALT_P
            && probabilities[1] < JOIN_PERIOD_MAX_KEEP_P;
        let spliced_comma_period = token.mark == Mark::Period
            && token.hint[1] > 0.5
            && !written_form_token(token.core);
        let impossible_mid_period = surface
            && !is_piece_end
            && token.mark == Mark::Period
            && index + 1 < tokens.len()
            && !written_form_token(token.core)
            && MARKS[best] == Mark::None
            && probabilities[0] >= FALSE_PERIOD_MIN_NONE_P
            && probabilities[1] <= FALSE_PERIOD_MAX_PERIOD_P;
        let mark = if !surface
            || suspect_join_period
            || spliced_comma_period
            || impossible_mid_period
            || probabilities[best] >= thresholds.p_override_punct
        {
            MARKS[best]
        } else {
            token.mark
        };

        let span = bio(argmax(
            &logits.span[index * SPAN_CLASSES..(index + 1) * SPAN_CLASSES],
        ));

        let delete_row = softmax(&logits.delete[index * 2..index * 2 + 2]);
        let repeat = index > 0
            && token.word == tokens[index - 1].word
            && token.word.chars().all(char::is_alphabetic);
        let delete = delete_row[1] >= thresholds.tau_del_dict
            && !written_form_token(token.core)
            && (FILLERS.contains(&token.word.as_str()) || repeat);

        let removed_period_before = index > 0
            && tokens[index - 1].mark == Mark::Period
            && out[index - 1].mark != Mark::Period;
        let positional_capital = (is_piece_start || removed_period_before)
            && !written_form_token(token.core)
            && !is_i_form(&token.word)
            && surface_class(token.core) == 1
            && super::super::common_lowercase(&token.word);
        let mut case_row = logits.case[index * CASE_CLASSES..(index + 1) * CASE_CLASSES].to_vec();
        case_row[1] += thresholds.case_cap_bias;
        case_row[2] += thresholds.case_upper_bias;
        let case_best = argmax(&case_row);
        let case = if !surface
            || positional_capital
            || softmax(&case_row)[case_best] >= thresholds.p_override_case
        {
            Some(case_best)
        } else {
            None
        };

        // An I- label continues only the span of the kept word before it.
        let continues = |class| {
            previous_kept.is_some_and(|k: usize| {
                matches!(out[k].span, BioLabel::B(c) | BioLabel::I(c) if c == class)
            })
        };
        let span = match span {
            BioLabel::I(class) if !continues(class) => BioLabel::O,
            other => other,
        };
        out.push(Decision {
            mark,
            span,
            delete,
            case,
        });
        if !delete {
            previous_kept = Some(index);
        }
    }
    Ok(out)
}

/// Canonical passthrough: already-written dates, times, versions, money,
/// percentages and identifiers keep their characters, their case and the
/// marks inside them, and no written-form span may touch them.
pub fn guard(tokens: &[HeadToken<'_>], decisions: &mut [Decision]) {
    let cores: Vec<&str> = tokens.iter().map(|token| token.core).collect();
    let locks = canonical::locks(&cores);
    for (index, decision) in decisions.iter_mut().enumerate() {
        if locks.locked[index] {
            decision.delete = false;
            decision.case = None;
            if locks.inner[index] {
                decision.mark = tokens[index].mark;
            }
        }
    }
    let mut start = 0;
    while start < decisions.len() {
        let class = match decisions[start].span {
            BioLabel::B(class) | BioLabel::I(class) => class,
            BioLabel::O => {
                start += 1;
                continue;
            }
        };
        let mut end = start + 1;
        while end < decisions.len() && decisions[end].span == BioLabel::I(class) {
            end += 1;
        }
        if (start..end).any(|index| locks.locked[index]) {
            for decision in &mut decisions[start..end] {
                decision.span = BioLabel::O;
            }
        }
        start = end;
    }
}

// ---------------------------------------------------------------------------
// Sprint 21A span repairs (canonical_guard.py)
// ---------------------------------------------------------------------------

/// Spoken units ("oh" through "nineteen") and their values.
fn ones(word: &str) -> Option<u32> {
    const ONES: [&str; 20] = [
        "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten",
        "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen",
        "nineteen",
    ];
    if word == "oh" {
        return Some(0);
    }
    ONES.iter().position(|w| *w == word).map(|v| v as u32)
}

fn tens(word: &str) -> bool {
    matches!(word, "twenty" | "thirty" | "forty" | "fifty" | "sixty" | "seventy" | "eighty" | "ninety")
}

/// Words that make "pounds" money rather than weight.
const POUND_CUES: &[&str] = &[
    "british", "sterling", "gbp", "uk", "cost", "costs", "costing", "price", "priced", "paid",
    "pay", "worth", "fee", "fees", "budget", "revenue", "profit", "sales", "million", "billion",
    "thousand", "pence", "quid", "euro", "euros", "dollar", "dollars",
];

/// Three exact renderer repairs from Sprint 21A, applied after `guard`:
///
/// 1. A DATE or YEAR span ending "nineteen|twenty" + tens word takes a
///    following unit word: "october first, twenty twenty | six" is
///    October 1, 2026, not "October 1, 2020 six".
/// 2. No span crosses the recognizer's own sentence mark. Micro writes dotted
///    spoken numbers ("V three. one dot nine", "one. five"); such a span is
///    left as words, keeping each period the recognizer wrote inside it.
///    A standalone "v" before a number never gets a period of its own.
/// 3. MONEY with "pound(s)" and no dollars or euros needs a currency cue
///    within three words; otherwise only the number is written ("10 pounds").
pub fn repair_spans(tokens: &[HeadToken<'_>], decisions: &mut [Decision]) {
    let kept: Vec<usize> = (0..decisions.len()).filter(|&k| !decisions[k].delete).collect();
    let word = |k: usize| tokens[kept[k]].word.as_str();
    let mut at = 0;
    while at < kept.len() {
        let class = match decisions[kept[at]].span {
            BioLabel::B(class) => class,
            _ => {
                at += 1;
                continue;
            }
        };
        let mut end = at + 1;
        while end < kept.len() && decisions[kept[end]].span == BioLabel::I(class) {
            end += 1;
        }
        // 1. Truncated spoken year.
        if matches!(class, Class::Date | Class::Year)
            && end < kept.len()
            && end - at >= 2
            && matches!(word(end - 2), "nineteen" | "twenty")
            && tens(word(end - 1))
            && ones(word(end)).is_some_and(|v| (1..=9).contains(&v))
        {
            decisions[kept[end]].span = BioLabel::I(class);
            end += 1;
            // Whatever continued the swallowed word's own span is now orphaned.
            while end < kept.len() && matches!(decisions[kept[end]].span, BioLabel::I(c) if c != class) {
                decisions[kept[end]].span = BioLabel::O;
                end += 1;
            }
            while end < kept.len() && decisions[kept[end]].span == BioLabel::I(class) {
                end += 1;
            }
        }
        let span: Vec<usize> = kept[at..end].to_vec();
        // 2. The recognizer's own period, question or exclamation inside the span.
        let broken = span[..span.len() - 1]
            .iter()
            .any(|&k| matches!(tokens[k].mark, Mark::Period | Mark::Question));
        if broken {
            for &k in &span {
                decisions[k].span = BioLabel::O;
            }
            for &k in &span[..span.len() - 1] {
                if tokens[k].mark == Mark::Period {
                    decisions[k].mark = Mark::Period;
                }
            }
        } else if class == Class::Money {
            // 3. Pounds without a currency cue are a weight.
            let words: Vec<&str> = (at..end).map(word).collect();
            let pound = words.iter().position(|w| matches!(*w, "pound" | "pounds"));
            if let Some(pound) = pound {
                let other = words.iter().any(|w| matches!(*w, "dollar" | "dollars" | "euro" | "euros"));
                let context = (at.saturating_sub(3)..(end + 3).min(kept.len())).map(word);
                let cued = context.chain(words.iter().copied()).any(|w| POUND_CUES.contains(&w));
                if !other && !cued {
                    for (offset, &k) in span.iter().enumerate() {
                        decisions[k].span = match offset {
                            _ if offset >= pound => BioLabel::O,
                            0 => BioLabel::B(Class::Cardinal),
                            _ => BioLabel::I(Class::Cardinal),
                        };
                    }
                }
            }
        }
        at = end;
    }
    // A standalone "v" before a number: no period unless the recognizer wrote it.
    for k in 0..kept.len().saturating_sub(1) {
        let (index, next) = (kept[k], word(k + 1));
        if decisions[index].mark == Mark::Period
            && tokens[index].word == "v"
            && tokens[index].mark != Mark::Period
            && (ones(next).is_some() || tens(next) || next.starts_with(|c: char| c.is_ascii_digit()))
        {
            decisions[index].mark = Mark::None;
        }
    }
}

fn one_hot(class: usize) -> [f32; 3] {
    let mut row = [0.0; 3];
    row[class.min(2)] = 1.0;
    row
}

fn surface_class(word: &str) -> usize {
    let letters: Vec<char> = word.chars().filter(|c| c.is_alphabetic()).collect();
    if letters.is_empty() || letters.iter().all(|c| c.is_lowercase()) {
        0
    } else if letters.len() > 1 && letters.iter().all(|c| c.is_uppercase()) {
        2
    } else {
        1
    }
}

/// Spread token decisions over the renderer's words (letters and digits
/// split at symbols: "$15.20" is one token, two words). The mark goes after
/// the token's last word; a span starts at its first word and continues
/// through the rest; case applies to the first word only.
pub fn project(
    document: &Document<'_>,
    tokens: &[HeadToken<'_>],
    decisions: &[Decision],
) -> Result<Prediction> {
    if tokens.len() != decisions.len() {
        return Err(Failure::Output);
    }
    let count = document.words.len();
    let mut labels = Vec::with_capacity(count);
    let mut spans = Vec::with_capacity(count);
    let mut deletes = Vec::with_capacity(count);
    let mut cases = Vec::with_capacity(count);
    let mut token = 0;
    for (index, word) in document.words.iter().enumerate() {
        while token < tokens.len() && tokens[token].end <= word.start {
            token += 1;
        }
        let Some(owner) = tokens
            .get(token)
            .filter(|t| t.start <= word.start && word.end <= t.end)
        else {
            return Err(Failure::Output);
        };
        let decision = decisions[token];
        let first = index == 0 || document.words[index - 1].start < owner.start;
        let last = document
            .words
            .get(index + 1)
            .is_none_or(|next| next.start >= owner.end);
        labels.push(if last { decision.mark } else { Mark::None });
        spans.push(match (first, decision.span) {
            (true, span) => span,
            (false, BioLabel::B(class) | BioLabel::I(class)) => BioLabel::I(class),
            (false, BioLabel::O) => BioLabel::O,
        });
        deletes.push(decision.delete);
        cases.push(match (first, decision.case) {
            (true, Some(class)) => one_hot(class),
            _ => one_hot(surface_class(word.text)),
        });
    }
    Ok(Prediction {
        labels,
        spans: Some(spans),
        deletes: Some(deletes),
        cases: Some(cases),
        case_thresholds: Some(CASE_THRESHOLDS),
    })
}

/// Everything after the graph, for one document. Pure, so tests can drive it
/// with chosen logits.
#[allow(dead_code)]
pub fn finish(
    document: &Document<'_>,
    tokens: &[HeadToken<'_>],
    logits: &Logits,
    profile: &Profile,
    surface: bool,
) -> Result<Prediction> {
    finish_with_boundaries(document, tokens, logits, profile, surface, &[])
}

pub fn finish_with_boundaries(
    document: &Document<'_>,
    tokens: &[HeadToken<'_>],
    logits: &Logits,
    profile: &Profile,
    surface: bool,
    piece_starts: &[bool],
) -> Result<Prediction> {
    let thresholds = if surface {
        &profile.surface
    } else {
        &profile.full
    };
    let mut decisions = decide_with_boundaries(tokens, logits, thresholds, surface, piece_starts)?;
    guard(tokens, &mut decisions);
    repair_spans(tokens, &mut decisions);
    project(document, tokens, &decisions)
}

/// Mode C conservative residual decision decoding for `FHv2-T`.
///
/// Always forces `delete = false` (mandatory rule: `delete_ids = [0] * L`),
/// gates punctuation additions and overrides separately via `p_punct_add` and
/// `p_punct_override`, and gates non-O written-form spans at `p_itn`.
pub fn decide_fhv2_with_boundaries(
    tokens: &[HeadToken<'_>],
    logits: &Logits,
    thresholds: &Fhv2Thresholds,
    piece_starts: &[bool],
) -> Result<Vec<Decision>> {
    if !thresholds.valid() {
        return Err(Failure::Config);
    }
    if logits.rows() != Some(tokens.len()) {
        return Err(Failure::Output);
    }
    let has_bounds = piece_starts.len() == tokens.len();
    let mut out: Vec<Decision> = Vec::with_capacity(tokens.len());
    for (index, token) in tokens.iter().enumerate() {
        let is_piece_end = has_bounds && piece_starts.get(index + 1).copied().unwrap_or(false);
        let is_piece_start = has_bounds && index > 0 && piece_starts[index];
        let punct = &logits.punct[index * PUNCT_CLASSES..(index + 1) * PUNCT_CLASSES];
        let probabilities = softmax(punct);
        let best = argmax(punct);
        let suspect_join_period = is_piece_end
            && token.mark == Mark::Period
            && !written_form_token(token.core)
            && MARKS[best] != Mark::Period
            && probabilities[best] >= JOIN_PERIOD_MIN_ALT_P
            && probabilities[1] < JOIN_PERIOD_MAX_KEEP_P;
        let spliced_comma_period = token.mark == Mark::Period
            && token.hint[1] > 0.5
            && !written_form_token(token.core);
        let impossible_mid_period = !is_piece_end
            && token.mark == Mark::Period
            && index + 1 < tokens.len()
            && !written_form_token(token.core)
            && MARKS[best] == Mark::None
            && probabilities[0] >= FALSE_PERIOD_MIN_NONE_P
            && probabilities[1] <= FALSE_PERIOD_MAX_PERIOD_P;
        let punct_gate = if token.mark == Mark::None {
            MARKS[best] != Mark::None && probabilities[best] >= thresholds.p_punct_add
        } else {
            probabilities[best] >= thresholds.p_punct_override
        };
        let mark = if suspect_join_period
            || spliced_comma_period
            || impossible_mid_period
            || punct_gate
        {
            MARKS[best]
        } else {
            token.mark
        };

        let span_row = &logits.span[index * SPAN_CLASSES..(index + 1) * SPAN_CLASSES];
        let span_best = argmax(span_row);
        let raw_span = if span_best != 0 && softmax(span_row)[span_best] >= thresholds.p_itn {
            bio(span_best)
        } else {
            BioLabel::O
        };
        let span = match raw_span {
            BioLabel::I(class)
                if !out.last().is_some_and(|prev| {
                    matches!(prev.span, BioLabel::B(c) | BioLabel::I(c) if c == class)
                }) =>
            {
                BioLabel::O
            }
            other => other,
        };

        let removed_period_before = index > 0
            && tokens[index - 1].mark == Mark::Period
            && out[index - 1].mark != Mark::Period;
        let positional_capital = (is_piece_start || removed_period_before)
            && !written_form_token(token.core)
            && !is_i_form(&token.word)
            && surface_class(token.core) == 1
            && super::super::common_lowercase(&token.word);
        let mut case_row = logits.case[index * CASE_CLASSES..(index + 1) * CASE_CLASSES].to_vec();
        case_row[1] += thresholds.case_cap_bias;
        case_row[2] += thresholds.case_upper_bias;
        let case_best = argmax(&case_row);
        let case = if positional_capital
            || softmax(&case_row)[case_best] >= thresholds.p_case_override
        {
            Some(case_best)
        } else {
            None
        };

        out.push(Decision {
            mark,
            span,
            delete: false,
            case,
        });
    }
    Ok(out)
}

#[allow(dead_code)]
pub fn finish_fhv2(
    document: &Document<'_>,
    tokens: &[HeadToken<'_>],
    logits: &Logits,
    thresholds: &Fhv2Thresholds,
) -> Result<Prediction> {
    finish_fhv2_with_boundaries(document, tokens, logits, thresholds, &[])
}

pub fn finish_fhv2_with_boundaries(
    document: &Document<'_>,
    tokens: &[HeadToken<'_>],
    logits: &Logits,
    thresholds: &Fhv2Thresholds,
    piece_starts: &[bool],
) -> Result<Prediction> {
    let mut decisions = decide_fhv2_with_boundaries(tokens, logits, thresholds, piece_starts)?;
    guard(tokens, &mut decisions);
    repair_spans(tokens, &mut decisions);
    project(document, tokens, &decisions)
}
