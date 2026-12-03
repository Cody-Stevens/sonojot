//! Conservative rules and vocabulary preparation shared by dictation hosts.
#[path = "cleanup_context.rs"]
pub mod context;
#[path = "cleanup_aliases.rs"]
mod aliases;
#[path = "cleanup_targeted.rs"]
#[doc(hidden)]
pub mod targeted;
pub use aliases::{valid_alias, guard_alias_written_forms};
use aliases::confirmed_alias_edits;
use serde::{Deserialize, Serialize};
use std::{collections::HashSet, sync::atomic::{AtomicBool, Ordering}, time::{Duration, Instant}};

/// Normal dictation's conservative rules pass, before punctuation or written form.
pub fn prepare_dictation(
    raw: &str, mode: Mode, vocabulary: &[Vocabulary],
    confirmed: &[crate::structured_clean::VocabularyEntry], cancel: &AtomicBool,
) -> ResultText {
    let source = if mode == Mode::Clean {
        let stage = structured_stage(raw, confirmed, None, cancel);
        if stage.cancelled { return unchanged(raw, "cancelled"); }
        if stage.error.is_none() { stage.text } else { raw.into() }
    } else { raw.into() };
    let control = WorkControl { budget: None, cancel, stop_cleanup: None };
    safe_format_with_policy(&source, mode, vocabulary, Some(&control), true)
        .unwrap_or_else(|_| unchanged(raw, "cancelled"))
}

/// Protect both explicit vocabulary and confirmed scoped names during punctuation.
pub fn punctuation_vocabulary(vocabulary: &[Vocabulary], confirmed: &[crate::structured_clean::VocabularyEntry]) -> Vec<Vocabulary> {
    let mut protected = vocabulary.to_vec();
    protected.extend(confirmed.iter().filter(|entry| {
        entry.status == crate::structured_clean::VocabularyStatus::Confirmed
            && entry.provenance == crate::structured_clean::VocabularyProvenance::ExplicitUserConfirmation
    }).flat_map(|entry| std::iter::once(&entry.canonical).chain(entry.aliases.iter()))
    .map(|name| Vocabulary {
        kind: crate::vocabulary::VocabularyKind::Replace, aliases: Vec::new(),
        heard: name.clone(), written: name.clone(), enabled: true, context: Vec::new(),
    }));
    protected
}

#[doc(hidden)]
pub const DEADLINE_ERROR: &str = "Local cleanup reached its deadline.";
#[doc(hidden)]
pub const CANCEL_ERROR: &str = "Local generation cancelled.";
#[doc(hidden)]
pub const STOP_ERROR: &str = "Local cleanup stopped.";

#[doc(hidden)]
pub trait Checkpoint {
    fn check(&self) -> Result<(), String>;
}

#[doc(hidden)]
pub trait Clock {
    fn now(&self) -> Instant;
}
#[doc(hidden)]
pub struct SystemClock;
impl Clock for SystemClock {
    fn now(&self) -> Instant {
        Instant::now()
    }
}
#[doc(hidden)]
pub struct Budget<'a> {
    pub expires: Instant,
    pub clock: &'a dyn Clock,
}
impl<'a> Budget<'a> {
    pub fn new(duration: Duration, clock: &'a dyn Clock) -> Self {
        Self {
            expires: clock.now() + duration,
            clock,
        }
    }
    pub fn remaining(&self) -> Result<Duration, String> {
        self.expires
            .checked_duration_since(self.clock.now())
            .filter(|remaining| !remaining.is_zero())
            .ok_or_else(|| DEADLINE_ERROR.into())
    }
    pub fn check(&self) -> Result<(), String> {
        self.remaining().map(|_| ())
    }
}
impl Checkpoint for Budget<'_> {
    fn check(&self) -> Result<(), String> {
        Budget::check(self)
    }
}

#[doc(hidden)]
pub struct WorkControl<'a> {
    pub budget: Option<&'a Budget<'a>>,
    pub cancel: &'a AtomicBool,
    pub stop_cleanup: Option<&'a AtomicBool>,
}
impl Checkpoint for WorkControl<'_> {
    fn check(&self) -> Result<(), String> {
        // Cancel wins if both actions arrive together. Neither flag is reset here.
        if self.cancel.load(Ordering::Acquire) {
            return Err(CANCEL_ERROR.into());
        }
        if self
            .stop_cleanup
            .is_some_and(|stop| stop.load(Ordering::Acquire))
        {
            return Err(STOP_ERROR.into());
        }
        self.budget.map_or(Ok(()), Budget::check)
    }
}
impl WorkControl<'_> {
    pub fn timeout(&self) -> Result<Option<Duration>, String> {
        self.check()?;
        self.budget.map(Budget::remaining).transpose()
    }
}

#[doc(hidden)]
pub fn check_budget(budget: Option<&dyn Checkpoint>) -> Result<(), String> {
    budget.map_or(Ok(()), Checkpoint::check)
}
#[doc(hidden)]
pub fn unchanged(original: &str, status: &str) -> ResultText {
    ResultText {
        text: original.to_owned(),
        status: status.into(),
        edits: Vec::new(),
        model_plan: None,
        backend: None,
        policy_version: String::new(),
        structured_edit_count: 0,
        pre_model_text: None,
        publication_stage: None,
        punctuation_stage: None,
        punctuation_ms: None,
        guard_reason: None,
    }
}

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    #[default]
    Clean,
    Original,
    Format,
}
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Vocabulary {
    #[serde(default)]
    pub kind: crate::vocabulary::VocabularyKind,
    pub heard: String,
    pub written: String,
    pub enabled: bool,
    /// Human-confirmed local context words. Empty context permits casing-only
    /// corrections, never an ambiguous real-word substitution such as Jason.
    #[serde(default)]
    pub context: Vec<String>,
    #[serde(default)]
    pub aliases: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppliedEdit {
    pub start_byte: usize,
    pub end_byte: usize,
    pub source: String,
    pub replacement: String,
    pub origin: String,
    pub source_revision: String,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResultText {
    pub text: String,
    pub status: String,
    pub edits: Vec<AppliedEdit>,
    pub model_plan: Option<String>,
    pub backend: Option<String>,
    /// Cleanup policy version that produced this result, e.g. `legacy-v4`.
    /// Set by explicit policy routes, including smart dictation.
    #[serde(default)]
    pub policy_version: String,
    /// Structured-stage edits applied to the raw text before host formatting.
    #[serde(default)]
    pub structured_edit_count: usize,
    /// Conservative rules output, before an optional smart proposal.
    #[serde(default)]
    pub pre_model_text: Option<String>,
    #[serde(default)]
    pub publication_stage: Option<String>,
    /// Dictation-only punctuation evidence, retained through optional cleanup.
    #[serde(default)]
    pub punctuation_stage: Option<String>,
    #[serde(default)]
    pub punctuation_ms: Option<f64>,
    /// Stable metadata only; never includes a rejected proposal or transcript.
    #[serde(default)]
    pub guard_reason: Option<String>,
}

/// One deterministic structured pass over raw recognition, shared by the
/// desktop trial and the evaluation CLI. `text` is always complete: on error
/// or cancellation it is the unmodified source, and the caller must still
/// honor cancellation before publishing. Edits use raw-source coordinates.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StructuredStage {
    pub text: String,
    /// Address edits accepted by the structured grammar.
    pub edits: Vec<crate::structured_clean::Edit>,
    /// Confirmed scoped-vocabulary edits with their scope evidence.
    pub vocabulary_edits: Vec<crate::structured_clean::VocabularyEdit>,
    /// SHA-256 of the raw source; none when normalization failed.
    pub source_revision: Option<String>,
    pub cancelled: bool,
    pub error: Option<String>,
    pub elapsed_ms: f64,
}

pub fn structured_stage(
    raw: &str,
    entries: &[crate::structured_clean::VocabularyEntry],
    active_scope: Option<&str>,
    cancel: &AtomicBool,
) -> StructuredStage {
    let started = Instant::now();
    match crate::structured_clean::normalize_with_vocabulary(raw, entries, active_scope, cancel) {
        Ok(normalized) => StructuredStage {
            text: normalized.text,
            edits: normalized.edits,
            vocabulary_edits: normalized.vocabulary_edits,
            source_revision: Some(normalized.source_revision),
            cancelled: normalized.cancelled,
            error: None,
            elapsed_ms: started.elapsed().as_secs_f64() * 1000.0,
        },
        Err(error) => StructuredStage {
            text: raw.into(),
            edits: Vec::new(),
            vocabulary_edits: Vec::new(),
            source_revision: None,
            cancelled: cancel.load(Ordering::Acquire),
            error: Some(error),
            elapsed_ms: started.elapsed().as_secs_f64() * 1000.0,
        },
    }
}

#[derive(Clone, Debug)]
#[doc(hidden)]
pub struct Token {
    pub start: usize,
    pub end: usize,
    pub core_start: usize,
    pub core_end: usize,
    pub protected: bool,
    pub literal: bool,
}

#[doc(hidden)]
pub fn tokens_with_budget(text: &str, budget: Option<&dyn Checkpoint>) -> Result<Vec<Token>, String> {
    check_budget(budget)?;
    let mut spans = Vec::new();
    let mut start = None;
    let mut quoted = false;
    let mut single_quoted = false;
    let mut code = false;
    let mut token_protected = false;
    for (step, (index, ch)) in text.char_indices().enumerate() {
        if step % 256 == 0 {
            check_budget(budget)?;
        }
        if ch.is_whitespace() {
            if let Some(begin) = start.take() {
                spans.push((begin, index, token_protected));
            }
            token_protected = quoted || single_quoted || code;
            continue;
        }
        if start.is_none() {
            start = Some(index);
            token_protected = quoted || single_quoted || code;
        }
        if matches!(ch, '"' | '“' | '”') {
            quoted = !quoted;
            token_protected = true;
        }
        if matches!(ch, '\'' | '‘' | '’') {
            let previous = text[..index].chars().next_back();
            let next = text[index + ch.len_utf8()..].chars().next();
            if single_quoted
                && ch != '‘'
                && next.is_none_or(|c| {
                    c.is_whitespace() || matches!(c, '.' | ',' | ';' | ':' | '!' | '?')
                })
            {
                single_quoted = false;
                token_protected = true;
            } else if !single_quoted
                && ch != '’'
                && previous.is_none_or(|c| c.is_whitespace() || matches!(c, '(' | ':'))
            {
                single_quoted = true;
                token_protected = true;
            }
        }
        if ch == '`' {
            code = !code;
            token_protected = true;
        }
    }
    if let Some(begin) = start {
        spans.push((begin, text.len(), token_protected));
    }
    spans
        .into_iter()
        .map(|(start, end, quoted)| {
            check_budget(budget)?;
            let raw = &text[start..end];
            let core = raw.trim_matches(|c: char| {
                matches!(c, '.' | '…' | ',' | '!' | '?' | ';' | ':' | '(' | ')')
            });
            let core_start = start + raw.len()
                - raw
                    .trim_start_matches(|c: char| {
                        matches!(c, '.' | '…' | ',' | '!' | '?' | ';' | ':' | '(' | ')')
                    })
                    .len();
            let protected = quoted
                || core.is_empty()
                || !core
                    .chars()
                    .all(|c| c.is_alphabetic() || c == '\'' || c == '’')
                || core.starts_with('\'')
                || core.ends_with('\'')
                || core.contains('_')
                || core.chars().skip(1).any(char::is_uppercase);
            check_budget(budget)?;
            Ok(Token {
                start,
                end,
                core_start,
                core_end: core_start + core.len(),
                protected,
                literal: quoted,
            })
        })
        .collect()
}
#[doc(hidden)]
pub fn edit_with_revision(
    text: &str,
    start: usize,
    end: usize,
    replacement: String,
    origin: &str,
    source_revision: String,
) -> AppliedEdit {
    AppliedEdit {
        start_byte: start,
        end_byte: end,
        source: text[start..end].to_owned(),
        replacement,
        origin: origin.into(),
        source_revision,
    }
}
#[doc(hidden)]
pub fn apply_edits(text: &str, edits: &[AppliedEdit]) -> Result<String, String> {
    apply_edits_with_budget(text, edits, None)
}
#[doc(hidden)]
pub fn apply_edits_with_budget(
    text: &str,
    edits: &[AppliedEdit],
    budget: Option<&dyn Checkpoint>,
) -> Result<String, String> {
    check_budget(budget)?;
    let mut order: Vec<_> = edits.iter().collect();
    order.sort_by_key(|e| (e.start_byte, e.end_byte));
    let mut result = String::new();
    let mut cursor = 0;
    for e in order {
        check_budget(budget)?;
        if e.start_byte < cursor
            || e.end_byte < e.start_byte
            || text.get(e.start_byte..e.end_byte) != Some(e.source.as_str())
        {
            return Err("Cleanup edit does not match its immutable source occurrence.".into());
        }
        result.push_str(&text[cursor..e.start_byte]);
        result.push_str(&e.replacement);
        cursor = e.end_byte;
    }
    result.push_str(&text[cursor..]);
    check_budget(budget)?;
    Ok(result)
}
fn typo(word: &str) -> Option<&'static str> {
    match word {
        "teh" => Some("the"),
        "recieve" => Some("receive"),
        "recieved" => Some("received"),
        "seperate" => Some("separate"),
        "definately" => Some("definitely"),
        "occured" => Some("occurred"),
        "becuase" => Some("because"),
        "thier" => Some("their"),
        _ => None,
    }
}
fn spelling_alias(heard: &str, written: &str, nearby: &[String]) -> bool {
    // An explicit mapping supplies orthography, but a real-word collision
    // still needs local evidence. These are identity-preserving model aliases,
    // not a catalog that substitutes a known product for an unknown one.
    let pair = (heard.to_lowercase(), written.to_lowercase());
    let model_context = nearby.iter().any(|word| {
        matches!(
            word.as_str(),
            "model" | "models" | "recognizer" | "recognition" | "asr" | "use" | "using" | "replace"
        ) || word.chars().next().is_some_and(|c| c.is_ascii_digit())
    });
    model_context
        && matches!(
            (pair.0.as_str(), pair.1.as_str()),
            ("grock", "grok") | ("moonshien", "moonshine") | ("nemotorn", "nemotron")
        )
}
#[doc(hidden)]
pub fn protected_lexeme(word: &str) -> bool {
    matches!(
        word.to_lowercase().as_str(),
        "no" | "not"
            | "never"
            | "none"
            | "neither"
            | "nor"
            | "cannot"
            | "can't"
            | "don't"
            | "doesn't"
            | "didn't"
            | "won't"
            | "wouldn't"
            | "isn't"
            | "wasn't"
            | "must"
            | "mustn't"
            | "may"
            | "might"
            | "can"
            | "could"
            | "should"
            | "would"
            | "if"
            | "unless"
            | "until"
            | "before"
            | "after"
            | "only"
            | "except"
            | "without"
            | "maybe"
            | "perhaps"
            | "probably"
            | "possibly"
            | "zero"
            | "one"
            | "two"
            | "three"
            | "four"
            | "five"
            | "six"
            | "seven"
            | "eight"
            | "nine"
            | "ten"
            | "hundred"
            | "thousand"
            | "million"
    )
}

#[doc(hidden)]
pub fn capitalize(word: &str) -> String {
    let mut chars = word.chars();
    chars.next().map_or_else(String::new, |first| {
        first.to_uppercase().collect::<String>() + chars.as_str()
    })
}
fn pronoun_i(word: &str) -> bool {
    matches!(
        word.to_ascii_lowercase().as_str(),
        "i" | "i'm" | "i'll" | "i've" | "i'd"
    )
}
#[doc(hidden)]
pub fn function_word(word: &str) -> bool {
    // Closed-class prose words, not a dictionary of names, nouns or jargon.
    matches!(
        word.to_ascii_lowercase().as_str(),
        "a" | "an"
            | "the"
            | "and"
            | "but"
            | "or"
            | "nor"
            | "for"
            | "of"
            | "to"
            | "in"
            | "on"
            | "at"
            | "by"
            | "with"
            | "from"
            | "into"
            | "our"
            | "your"
            | "my"
            | "their"
            | "its"
            | "this"
            | "that"
            | "these"
            | "those"
            | "we"
            | "you"
            | "it"
            | "he"
            | "she"
            | "they"
            | "what"
            | "how"
            | "when"
            | "where"
            | "why"
            | "which"
            | "who"
            | "whose"
            | "if"
            | "then"
            | "than"
            | "since"
            | "because"
            | "as"
            | "is"
            | "are"
            | "was"
            | "were"
            | "be"
            | "been"
            | "being"
    )
}
#[doc(hidden)]
pub fn abbreviation(word: &str) -> bool {
    matches!(
        word.to_ascii_lowercase().as_str(),
        "mr" | "mrs" | "ms" | "dr" | "prof" | "sr" | "jr" | "st" | "vs" | "etc"
    ) || (word.chars().count() == 1 && word != "a" && word != "A" && word != "I" && word != "i")
}
fn pause_suffix(suffix: &str) -> bool {
    !suffix.is_empty()
        && suffix.chars().all(|c| c == '.' || c == '…')
        && (suffix.contains('…') || suffix.len() >= 2)
}
#[doc(hidden)]
pub fn pause_prose(text: &str, token: &Token) -> bool {
    let core = &text[token.core_start..token.core_end];
    !token.literal
        && !core.is_empty()
        && (core
            .chars()
            .all(|c| c.is_alphabetic() || c == '\'' || c == '’')
            || core.parse::<f64>().is_ok())
}

#[derive(PartialEq, Eq)]
enum SentenceBoundary {
    None,
    External,
    Quotation,
}

fn sentence_boundary(text: &str, token: &Token) -> SentenceBoundary {
    // Protection owns the token's spelling, not the sentence after it. Read
    // punctuation outside identifiers/code and before closing quotation marks
    // without editing the token. A period inside a closing backtick stays code.
    let raw = &text[token.start..token.end];
    let quotation = raw
        .trim_end_matches([')', ']', '}'])
        .ends_with(['"', '”', '\'', '’']);
    let ending = raw.trim_end_matches(['"', '”', '\'', '’', ')', ']', '}']);
    let content = ending.trim_end_matches(['.', '?', '!']);
    let punctuation = &ending[content.len()..];
    if !content.is_empty()
        && !punctuation.is_empty()
        && !pause_suffix(punctuation)
        && !abbreviation(&text[token.core_start..token.core_end])
    {
        if quotation {
            // A quoted sentence can end an utterance or be a literal within
            // continuing prose. Preserve the next word's source case in this
            // ambiguous position, including both 'You' and a continuing 'or'.
            SentenceBoundary::Quotation
        } else {
            SentenceBoundary::External
        }
    } else {
        SentenceBoundary::None
    }
}

#[doc(hidden)]
pub fn removable_tokens(
    original: &str,
    all: &[Token],
    mode: Mode,
    budget: Option<&dyn Checkpoint>,
) -> Result<Vec<Option<&'static str>>, String> {
    let mut removed = vec![None; all.len()];
    for (index, token) in all.iter().enumerate() {
        check_budget(budget)?;
        let raw = &original[token.start..token.end];
        let previous = index.checked_sub(1).and_then(|id| all.get(id));
        let next = all.get(index + 1);
        if pause_suffix(raw)
            && (previous.is_some() || next.is_some())
            && previous.is_none_or(|token| pause_prose(original, token))
            && next.is_none_or(|token| pause_prose(original, token))
        {
            removed[index] = Some("spoken_pause_punctuation");
        }
    }
    if mode != Mode::Clean {
        return Ok(removed);
    }
    // ASR sometimes emits a restarted "the" as separate one-word sentences.
    // Require the full-stop cue and a following word; keep ordinary emphasis,
    // negation, names, quotes and repetition across paragraphs untouched.
    for index in 0..all.len().saturating_sub(2) {
        check_budget(budget)?;
        let first = &all[index];
        let next = &all[index + 1];
        let word = &original[first.core_start..first.core_end];
        if !first.protected
            && !next.protected
            && word.eq_ignore_ascii_case("the")
            && word.eq_ignore_ascii_case(&original[next.core_start..next.core_end])
            && &original[first.core_end..first.end] == "."
            && &original[next.core_end..next.end] == "."
            && !original[first.start..all[index + 2].start].contains(['\r', '\n'])
        {
            removed[index] = Some("restarted_spoken_article");
        }
    }
    for (index, token) in all.iter().enumerate() {
        check_budget(budget)?;
        let word = &original[token.core_start..token.core_end];
        // Lowercase 'um' after a number may be a unit. Uppercase UM/UH and
        // quoted occurrences are protected by the tokenizer.
        let next_is_filler = all.get(index + 1).is_some_and(|next| {
            let next = &original[next.core_start..next.core_end];
            next.eq_ignore_ascii_case("um") || next.eq_ignore_ascii_case("uh")
        });
        let follows_number = index > 0
            && !next_is_filler
            && token.core_end == token.end
            && original[all[index - 1].core_start..all[index - 1].core_end]
                .chars()
                .any(|c| c.is_ascii_digit());
        if !token.protected
            && !follows_number
            && (word.eq_ignore_ascii_case("um") || word.eq_ignore_ascii_case("uh"))
        {
            removed[index] = Some("obvious_spoken_filler");
        }
    }
    // Collapse only immediately repeated discourse fillers, retaining one
    // occurrence. Ordinary repetition and single 'you know' phrases survive.
    for index in 0..all.len().saturating_sub(3) {
        check_budget(budget)?;
        let span = &all[index..index + 4];
        if span.iter().any(|token| token.protected)
            || original[span[0].start..span[3].end].contains('\n')
        {
            continue;
        }
        let words: Vec<_> = span
            .iter()
            .map(|token| original[token.core_start..token.core_end].to_ascii_lowercase())
            .collect();
        if words[0..2] == words[2..4]
            && matches!(
                (words[0].as_str(), words[1].as_str()),
                ("you", "know") | ("i", "mean") | ("sort", "of") | ("kind", "of")
            )
        {
            removed[index] = Some("repeated_spoken_filler");
            removed[index + 1] = Some("repeated_spoken_filler");
        }
    }
    Ok(removed)
}

pub fn safe_format(original: &str, mode: Mode, vocabulary: &[Vocabulary]) -> ResultText {
    // Notes formatting remains host-only and is not a dictation deadline.
    safe_format_with_budget(original, mode, vocabulary, None)
        .unwrap_or_else(|_| unchanged(original, "safe_formatting"))
}
#[doc(hidden)]
pub fn safe_format_with_budget(
    original: &str,
    mode: Mode,
    vocabulary: &[Vocabulary],
    budget: Option<&dyn Checkpoint>,
) -> Result<ResultText, String> {
    safe_format_with_policy(original, mode, vocabulary, budget, false)
}

#[doc(hidden)]
pub fn safe_format_with_policy(
    original: &str,
    mode: Mode,
    vocabulary: &[Vocabulary],
    budget: Option<&dyn Checkpoint>,
    targeted: bool,
) -> Result<ResultText, String> {
    if mode == Mode::Original {
        return Ok(unchanged(original, "original"));
    }
    let all = tokens_with_budget(original, budget)?;
    // Hash once per immutable source, not once for every corrected occurrence.
    let source_revision = revision_with_budget(original, budget)?;
    // Cued but incomplete address-like runs ("Email sam at comet.") are not
    // ordinary names; host typo, vocabulary and case edits stay out of them.
    let incomplete = crate::structured_clean::preserved_candidate_spans(original, &|| {
        budget.is_some_and(|checkpoint| checkpoint.check().is_err())
    });
    check_budget(budget)?;
    let incomplete = incomplete?;
    let mut edits = confirmed_alias_edits(original, vocabulary, &source_revision, budget)?;
    let alias_ranges: Vec<_> = edits.iter().map(|e| e.start_byte..e.end_byte).collect();
    let mut removed = removable_tokens(original, &all, mode, budget)?;
    if targeted && mode == Mode::Clean {
        targeted::mark_repetitions(original, &all, &mut removed, budget)?;
        targeted::mark_numeric_retirements(original, &all, &incomplete, &mut removed, budget)?;
    }
    for (index, flag) in removed.iter_mut().enumerate() {
        if alias_ranges.iter().any(|r| r.start < all[index].core_end && r.end > all[index].core_start) { *flag = None; }
    }
    // A filler or restart inside an incomplete address-like run is part of the
    // as-heard span, not prose to clean.
    for (index, flag) in removed.iter_mut().enumerate() {
        if flag.is_some()
            && incomplete
                .iter()
                .any(|(start, end)| all[index].core_start >= *start && all[index].core_end <= *end)
        {
            *flag = None;
        }
    }
    let retained: Vec<_> = all
        .iter()
        .enumerate()
        .filter(|(i, _)| removed[*i].is_none())
        .collect();
    let mut index = 0;
    while index < all.len() {
        check_budget(budget)?;
        let Some(origin) = removed[index] else {
            index += 1;
            continue;
        };
        let first = index;
        while index < all.len() && removed[index].is_some() {
            index += 1;
        }
        let start = if index == all.len() && first > 0 {
            all[first - 1].end
        } else {
            all[first].start
        };
        let end = if index < all.len() {
            all[index].start
        } else {
            all[index - 1].end
        };
        edits.push(edit_with_revision(
            original,
            start,
            end,
            String::new(),
            origin,
            source_revision.clone(),
        ));
    }
    let mut boundary = SentenceBoundary::External;
    for (index, token) in all.iter().enumerate() {
        check_budget(budget)?;
        if removed[index].is_some() {
            continue;
        }
        let word = &original[token.core_start..token.core_end];
        let suffix = &original[token.core_end..token.end];
        let protected_incomplete = incomplete
            .iter()
            .any(|(start, end)| token.core_start >= *start && token.core_end <= *end);
        let pause = !protected_incomplete && pause_prose(original, token) && pause_suffix(suffix);
        let last = retained.last().is_some_and(|(last, _)| *last == index);
        if pause {
            edits.push(edit_with_revision(
                original,
                token.core_end,
                token.end,
                if last { ".".into() } else { String::new() },
                "spoken_pause_punctuation",
                source_revision.clone(),
            ));
        }
        let at_start = boundary == SentenceBoundary::External;
        let after_quotation = boundary == SentenceBoundary::Quotation;
        boundary = if pause {
            SentenceBoundary::None
        } else {
            sentence_boundary(original, token)
        };
        if alias_ranges.iter().any(|r| r.start < token.core_end && r.end > token.core_start) { continue; }
        if token.protected || protected_incomplete {
            continue;
        }
        let mut replacement = None;
        let mut origin = "";
        if mode == Mode::Clean {
            if let Some(corrected) = typo(word) {
                replacement = Some(corrected.to_owned());
                origin = "obvious_nonword_typo";
            }
            let nearby: Vec<_> = all[index.saturating_sub(4)..(index + 5).min(all.len())]
                .iter()
                .map(|t| original[t.core_start..t.core_end].to_lowercase())
                .collect();
            let mut matches = Vec::new();
            for v in vocabulary {
                check_budget(budget)?;
                if v.enabled && v.kind != crate::vocabulary::VocabularyKind::Hint
                    && (v.aliases.is_empty() || v.heard.eq_ignore_ascii_case(&v.written))
                    && (!protected_lexeme(word) || v.heard.eq_ignore_ascii_case(&v.written))
                    && (!protected_lexeme(&v.written) || v.heard.eq_ignore_ascii_case(&v.written))
                    && v.heard.eq_ignore_ascii_case(word)
                    && !v.written.is_empty()
                    && v.written.chars().all(char::is_alphabetic)
                    && (v.heard.eq_ignore_ascii_case(&v.written)
                        || spelling_alias(&v.heard, &v.written, &nearby)
                        || (!v.context.is_empty()
                            && v.context.iter().any(|c| nearby.contains(&c.to_lowercase()))))
                {
                    matches.push(v);
                }
            }
            let distinct: HashSet<_> = matches.iter().map(|v| v.written.as_str()).collect();
            if distinct.len() == 1 {
                replacement = Some(matches[0].written.clone());
                origin = "confirmed_vocabulary_occurrence";
            }
        }
        let current = replacement.as_deref().unwrap_or(word);
        if at_start || pronoun_i(current) {
            replacement = Some(capitalize(current));
            if origin.is_empty() {
                origin = "sentence_capitalization";
            }
        } else if !after_quotation
            && origin != "confirmed_vocabulary_occurrence"
            && function_word(current)
            // Keep recognizer case after a standalone initial/letter. The
            // punctuation stage needs this evidence for "R and D. But ..."
            // when its model keeps the period without predicting a terminal.
            // Glued acronyms and longer abbreviations keep their old behavior.
            && !index.checked_sub(1).is_some_and(|previous| {
                let raw = &original[all[previous].start..all[previous].end];
                raw.len() == 2 && raw.as_bytes()[0].is_ascii_uppercase() && raw.ends_with('.')
            })
        {
            replacement = Some(current.to_lowercase());
            if origin.is_empty() {
                origin = "prose_function_word_case";
            }
        }
        if let Some(replacement) = replacement {
            if replacement != word {
                edits.push(edit_with_revision(
                    original,
                    token.core_start,
                    token.core_end,
                    replacement,
                    origin,
                    source_revision.clone(),
                ));
            }
        }
    }
    if let Some((_, last)) = retained.last() {
        let ending = &original[last.start..last.end];
        if (!last.protected || alias_ranges.iter().any(|r| r.end == last.core_end)) && ending.chars().last().is_some_and(char::is_alphabetic) {
            edits.push(edit_with_revision(
                original,
                last.end,
                last.end,
                ".".into(),
                "terminal_period",
                source_revision.clone(),
            ));
        }
    }
    let text = apply_edits_with_budget(original, &edits, budget)?;
    check_budget(budget)?;
    Ok(ResultText {
        text,
        status: "safe_formatting".into(),
        edits,
        model_plan: None,
        backend: None,
        policy_version: String::new(),
        structured_edit_count: 0,
        pre_model_text: None,
        publication_stage: None,
        punctuation_stage: None,
        punctuation_ms: None,
        guard_reason: None,
    })
}

#[doc(hidden)]
pub fn revision(text: &str) -> String {
    revision_with_budget(text, None).expect("An unlimited revision has no deadline")
}
#[doc(hidden)]
pub fn revision_with_budget(text: &str, budget: Option<&dyn Checkpoint>) -> Result<String, String> {
    // Revision identity only, not a security checksum.
    let mut hash = 0xcbf29ce484222325u64;
    for chunk in text.as_bytes().chunks(256) {
        check_budget(budget)?;
        for byte in chunk {
            hash = (hash ^ *byte as u64).wrapping_mul(0x100000001b3);
        }
    }
    check_budget(budget)?;
    Ok(format!("r{hash:016x}"))
}

#[doc(hidden)]
pub fn core_lower(text: &str, token: &Token) -> String {
    text[token.core_start..token.core_end].to_lowercase()
}

/// Comma immediately before `idx`: previous token's suffix or the gap holds `,`.
#[doc(hidden)]
pub fn comma_before(source: &str, tokens: &[Token], idx: usize) -> bool {
    if idx == 0 {
        return false;
    }
    let prev = &tokens[idx - 1];
    if source[prev.core_end..prev.end].contains(',') {
        return true;
    }
    source
        .get(prev.end..tokens[idx].start)
        .is_some_and(|gap| gap.contains(','))
}

/// Comma immediately after token `idx`: its suffix or the following gap holds `,`.
#[doc(hidden)]
pub fn comma_after(source: &str, tokens: &[Token], idx: usize) -> bool {
    let cur = &tokens[idx];
    if source[cur.core_end..cur.end].contains(',') {
        return true;
    }
    tokens.get(idx + 1).is_some_and(|next| {
        source
            .get(cur.end..next.start)
            .is_some_and(|gap| gap.contains(','))
    })
}

/// Sentence end between `a` (inclusive) and `b` (exclusive start): any token
/// suffix with `.?!` or any gap with newline/sentence punct.
#[doc(hidden)]
pub fn sentence_break_between(source: &str, tokens: &[Token], from: usize, to: usize) -> bool {
    for k in from..to {
        if k < tokens.len() && source[tokens[k].core_end..tokens[k].end].contains(['.', '?', '!']) {
            return true;
        }
        if k + 1 < tokens.len() && k + 1 <= to {
            if let Some(gap) = source.get(tokens[k].end..tokens[k + 1].start) {
                if gap.contains(['.', '?', '!', '\n', '\r']) {
                    return true;
                }
            }
        }
    }
    false
}


#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn protected_internal_punctuation_does_not_start_an_external_sentence() {
        for (source, expected) in [
            ("Keep 10-Q And all words.", "Keep 10-Q and all words."),
            (
                "Keep a@example.com And all words.",
                "Keep a@example.com and all words.",
            ),
            (
                "Keep https://a/... And all words.",
                "Keep https://a/... and all words.",
            ),
            (
                "Keep https://a/?q=1 And all words.",
                "Keep https://a/?q=1 and all words.",
            ),
            (
                "Keep `inner. You And teh.` And all words.",
                "Keep `inner. You And teh.` and all words.",
            ),
            (
                "Keep \"inner. You And teh\" And all words.",
                "Keep \"inner. You And teh\" and all words.",
            ),
            (
                "Keep 'inner. You And teh' And all words.",
                "Keep 'inner. You And teh' and all words.",
            ),
            ("Ask Dr. And Mr. Bean.", "Ask Dr. and Mr. Bean."),
        ] {
            assert_eq!(safe_format(source, Mode::Clean, &[]).text, expected);
        }
    }
    #[test]
    fn punctuation_prepass_keeps_source_case_after_standalone_letters() {
        for mode in [Mode::Clean, Mode::Format] {
            for source in [
                "It did R and D. But the sign was missing.",
                "It did R and D. but the sign was missing.",
                "Ask J. Smith about the sign.",
                "Ask J. A. Smith about the sign.",
            ] {
                assert_eq!(safe_format(source, mode, &[]).text, source);
            }
            assert_eq!(
                safe_format("Bring etc. The rest.", mode, &[]).text,
                "Bring etc. the rest."
            );
        }
    }
    #[test]
    fn fillers_pause_marks_and_case_have_separate_mode_contracts() {
        let source = "Um, i need uh. The CAD to check 1.5, not 15... And then you know, you know, keep 'um uh ...' and `uh...` plus https://example.com/a... and MapForge.";
        let clean = safe_format(source, Mode::Clean, &[]);
        assert_eq!(clean.text, "I need the CAD to check 1.5, not 15 and then you know, keep 'um uh ...' and `uh...` plus https://example.com/a... and MapForge.");
        let formatted = safe_format(source, Mode::Format, &[]);
        assert!(formatted.text.starts_with("Um, I need uh. The CAD"));
        assert!(formatted.text.contains("you know, you know,"));
        assert_eq!(safe_format(source, Mode::Original, &[]).text, source);
        assert!(clean
            .edits
            .iter()
            .all(
                |edit| source.get(edit.start_byte..edit.end_byte) == Some(edit.source.as_str())
                    && edit.source_revision == revision(source)
            ));
        assert_eq!(apply_edits(source, &clean.edits).unwrap(), clean.text);
        assert_eq!(
            safe_format("um um don't don't use 5 um uh", Mode::Clean, &[]).text,
            "Don't don't use 5"
        );
        assert_eq!(
            safe_format("keep 5 um as the unit", Mode::Clean, &[]).text,
            "Keep 5 um as the unit."
        );
    }
    #[test]
    fn pause_ellipses_are_prose_only_and_never_change_raw() {
        let source = "i can... And then … finish… keep 1...3 and 'wait ... now' and `x...y` and https://a/...";
        for mode in [Mode::Clean, Mode::Format] {
            assert_eq!(
                safe_format(source, mode, &[]).text,
                "I can and then finish keep 1...3 and 'wait ... now' and `x...y` and https://a/..."
            );
        }
        assert_eq!(safe_format(source, Mode::Original, &[]).text, source);
        assert_eq!(safe_format("finish ...", Mode::Format, &[]).text, "Finish.");
        let quoted = "keep ‘um uh ... as spoken’ and don’t change “um uh…”";
        assert_eq!(
            safe_format(quoted, Mode::Clean, &[]).text,
            "Keep ‘um uh ... as spoken’ and don’t change “um uh…”"
        );
    }
    fn alias_entry(written: &str, aliases: &[&str]) -> Vocabulary {
        Vocabulary {
            kind: crate::vocabulary::VocabularyKind::Replace, heard: written.into(), written: written.into(), enabled: true,
            aliases: aliases.iter().map(|s| (*s).into()).collect(), context: vec![] }
    }
    #[test]
    fn confirmed_heard_forms_in_both_modes() {
        for (heard, written) in [("tax sheet", "Tacksheet"), ("Tackett", "Tacksheet"),
            ("tacket sheet", "Tacksheet"), ("north wind", "Northwind"), ("work O S", "WorkOS"),
            ("Cloud Code", "Claude Code"), ("11 Labs", "ElevenLabs"),
            ("Kessel Marketing", "Kestrel Marketing"), ("pocket-based", "PocketBase"),
            ("auth.taxsheet.com", "auth.tacksheet.com")] {
            let v = alias_entry(written, &[heard]);
            for mode in [Mode::Format, Mode::Clean] {
                let source = format!("please open {heard} today");
                let result = safe_format(&source, mode, &[v.clone()]);
                assert_eq!(result.text, format!("Please open {written} today."), "{heard} {mode:?}");
                assert!(result.edits.iter().any(|e| e.origin == "confirmed_vocabulary_occurrence"));
            }
        }
    }
    #[test]
    fn aliases_spacing_boundaries_and_conflicts() {
        let v = alias_entry("Tacksheet", &["tax sheet"]);
        for heard in ["TAX SHEET", "tax-sheet", "taxsheet", "tax   sheet"] {
            assert_eq!(safe_format(&format!("open {heard}"), Mode::Format, &[v.clone()]).text, "Open Tacksheet.");
        }
        for source in ["tax. Sheet", "tax! Sheet", "tax\nsheet", "taxsheeting", "overtax sheet", "`tax sheet`", "\"tax sheet\""] {
            assert!(!safe_format(source, Mode::Clean, &[v.clone()]).text.contains("Tacksheet"), "{source}");
        }
        let other = alias_entry("Other", &["tax sheet"]);
        assert!(!safe_format("open tax sheet", Mode::Clean, &[v.clone(), other]).text.contains("Tacksheet"));
        assert_eq!(safe_format("tax sheet", Mode::Original, &[v]).text, "tax sheet");
        let url = alias_entry("auth.tacksheet.com", &["auth.taxsheet.com"]);
        assert_eq!(safe_format("open auth dot tax sheet dot com", Mode::Clean, &[url]).text, "Open auth.tacksheet.com.");
    }
    #[test]
    fn common_aliases_need_nearby_same_sentence_context() {
        for heard in ["Soul", "Quinn", "Seoul"] {
            let mut v = alias_entry("Qwen", &[heard]);
            v.context = vec!["model".into()];
            v.heard = heard.into();
            assert_eq!(safe_format(&format!("use {heard} model"), Mode::Format, &[v.clone()]).text, "Use Qwen model.");
            for source in [format!("ask {heard} today"), format!("model. Ask {heard}"), format!("model a b c d e {heard}")] {
                assert!(!safe_format(&source, Mode::Clean, &[v.clone()]).text.contains("Qwen"), "{source}");
            }
        }
    }
    #[test]
    fn unscoped_real_word_vocabulary_is_inactive_even_near_model_words() {
        let vocabulary = Vocabulary {
            heard: "jason".into(),
            written: "JSON".into(),
            enabled: true,
            ..Default::default()
        };
        assert_eq!(
            safe_format("use the jason model parser", Mode::Clean, &[vocabulary]).text,
            "Use the jason model parser."
        );
    }
    #[test]
    fn original_is_exact() {
        let s = "  teh 1.5\r\ncan't ";
        assert_eq!(safe_format(s, Mode::Original, &[]).text, s);
    }
    #[test]
    fn obvious_typo_and_confirmed_casing() {
        let v = Vocabulary {
            heard: "nemotron".into(),
            written: "Nemotron".into(),
            enabled: true,
            ..Default::default()
        };
        assert_eq!(
            safe_format("please open teh nemotron settings", Mode::Clean, &[v]).text,
            "Please open the Nemotron settings."
        );
    }
    #[test]
    fn preserve_negation_numbers_order_and_repetition() {
        let s = "don't change 1.5 to 15 um um unless I approve";
        let out = safe_format(s, Mode::Clean, &[]).text;
        assert_eq!(out, "Don't change 1.5 to 15 unless I approve.");
    }
    #[test]
    fn protect_literals_and_ambiguous_glossary() {
        let v = Vocabulary {
            heard: "Jason".into(),
            written: "JSON".into(),
            enabled: true,
            ..Default::default()
        };
        let s = "Ask Jason about \"teh\" and `teh --force`";
        assert_eq!(safe_format(s, Mode::Clean, &[v]).text, s);
    }
    #[test]
    fn scoped_glossary_matches_occurrence() {
        let v = Vocabulary {
            kind: crate::vocabulary::VocabularyKind::Replace,
            aliases: Vec::new(),
            heard: "jason".into(),
            written: "JSON".into(),
            enabled: true,
            context: vec!["parser".into()],
        };
        assert_eq!(
            safe_format("the jason parser rejected teh payload", Mode::Clean, &[v]).text,
            "The JSON parser rejected the payload."
        );
    }
    #[test]
    fn format_mode_does_not_correct_words() {
        assert_eq!(
            safe_format("please open teh settings", Mode::Format, &[]).text,
            "Please open teh settings."
        );
    }
    #[test]
    fn preserve_multitoken_single_quoted_literal() {
        let source = "keep 'the teh text as written' and teh rest";
        assert_eq!(
            safe_format(source, Mode::Clean, &[]).text,
            "Keep 'the teh text as written' and the rest."
        );
    }
    #[test]
    fn explicit_alias_keeps_model_version() {
        let v = Vocabulary {
            heard: "grock".into(),
            written: "Grok".into(),
            enabled: true,
            ..Default::default()
        };
        assert_eq!(
            safe_format("don't replace grock 4.6 with GPT-4o", Mode::Clean, &[v]).text,
            "Don't replace Grok 4.6 with GPT-4o"
        );
    }
    #[test]
    fn glossary_cannot_change_negation_even_with_context() {
        let v = Vocabulary {
            kind: crate::vocabulary::VocabularyKind::Replace,
            aliases: Vec::new(),
            heard: "not".into(),
            written: "now".into(),
            enabled: true,
            context: vec!["must".into()],
        };
        assert_eq!(
            safe_format("we must not change it", Mode::Clean, &[v]).text,
            "We must not change it."
        );
    }
    #[test]
    fn structured_stage_reports_edits_revision_and_cancellation() {
        let cancel = AtomicBool::new(false);
        let stage = structured_stage("Email me at alex at example dot com.", &[], None, &cancel);
        assert_eq!(stage.text, "Email me at alex@example.com.");
        assert_eq!(stage.edits.len(), 1);
        assert!(stage.vocabulary_edits.is_empty());
        assert!(!stage.cancelled);
        assert!(stage.error.is_none());
        assert_eq!(
            stage.source_revision.as_deref(),
            Some(
                crate::structured_clean::source_revision("Email me at alex at example dot com.")
                    .as_str()
            )
        );
        cancel.store(true, Ordering::Release);
        let cancelled =
            structured_stage("Email me at alex at example dot com.", &[], None, &cancel);
        assert!(cancelled.cancelled);
        assert_eq!(cancelled.text, "Email me at alex at example dot com.");
        assert!(cancelled.edits.is_empty());
    }
    #[test]
    fn incomplete_address_spans_stay_byte_exact_through_host_format() {
        for source in ["Email sam at comet.", "Email lee at maple."] {
            for mode in [Mode::Clean, Mode::Format] {
                assert_eq!(
                    safe_format(source, mode, &[]).text,
                    source,
                    "{mode:?} {source}"
                );
            }
        }
        // Host typo and case edits stay out of the span; ordinary prose
        // outside it still formats.
        assert_eq!(
            safe_format("Email teh at comet.", Mode::Clean, &[]).text,
            "Email teh at comet."
        );
        assert_eq!(
            safe_format("email sam at comet. teh report failed", Mode::Clean, &[]).text,
            "Email sam at comet. The report failed."
        );
        // Complete addresses are still normalized by the structured stage and
        // their literal form is already protected downstream.
        assert_eq!(
            safe_format("Email sam at comet dot io.", Mode::Clean, &[]).text,
            "Email sam at comet dot io."
        );
    }
}
