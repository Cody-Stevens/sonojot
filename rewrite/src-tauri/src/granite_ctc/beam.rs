//! CTC prefix beam search over sparse top-k frames with word n-gram scoring.
//!
//! A port of `ctc_prefix_beam_decode_utt` (sprint7_oracles_beam_lm.py) at
//! temperature 1 without hotwords, plus Sprint 21A's `beta_sym_fix`: a
//! completed word with no letters for the LM (`$420`, `3.5`) still earns the
//! word bonus `beta`, so numbers and symbols are not penalised against prose.
//! Beams keep insertion order and are pruned with a stable descending sort, so
//! ties break exactly as Python's `sorted(..., reverse=True)` does.

use super::lm::{Lm, State};
use std::collections::HashMap;

/// Frames whose blank probability exceeds this are dropped before decoding;
/// the first blank frame after speech stays, so repeated tokens still split.
const SPARSE_BLANK_KEEP: f32 = 0.9995;
/// Tokens below this log-probability never extend a beam.
const MIN_TOKEN_LOGPROB: f64 = -14.0;
const LN_10: f64 = std::f64::consts::LN_10;
const STRUCT_CHARS: &str = "$@/:_~=#+%";

/// The model's token table.
pub(crate) struct Tokens {
    pub pieces: Vec<String>,
    pub special: Vec<bool>,
    pub blank: u32,
}

impl Tokens {
    fn skip(&self, id: u32) -> bool {
        id == self.blank || self.special.get(id as usize).copied().unwrap_or(true)
    }

    /// Greedy CTC collapse, used for display-only live preview and tests.
    pub(crate) fn greedy(&self, logits: &[f32], frames: usize) -> String {
        let vocab = self.pieces.len();
        let mut previous = u32::MAX;
        let mut text = String::new();
        for row in logits.chunks_exact(vocab).take(frames) {
            let best = (1..vocab).fold(0, |best, k| if row[k] > row[best] { k } else { best }) as u32;
            if best != previous && !self.skip(best) {
                text.push_str(&self.pieces[best as usize]);
            }
            previous = best;
        }
        text.replace('\u{2581}', " ").trim().to_owned()
    }
}

/// Top-k logits of the frames that carry speech.
#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct Sparse {
    pub k: usize,
    pub ids: Vec<u32>,
    pub vals: Vec<f32>,
    pub blank: Vec<f32>,
    pub lse: Vec<f32>,
}

impl Sparse {
    pub(crate) fn frames(&self) -> usize {
        self.blank.len()
    }

    /// `logits` holds `frames` rows of `vocab` values.
    pub(crate) fn from_logits(logits: &[f32], frames: usize, vocab: usize, k: usize, blank: u32) -> Self {
        let k = k.min(vocab);
        let mut rows: Vec<(Vec<u32>, Vec<f32>, f32, f32)> = Vec::with_capacity(frames);
        let mut order: Vec<u32> = (0..vocab as u32).collect();
        for row in logits.chunks_exact(vocab).take(frames) {
            let max = row.iter().copied().fold(f32::NEG_INFINITY, f32::max);
            let sum: f64 = row.iter().map(|&v| f64::from(v - max).exp()).sum();
            let lse = (f64::from(max) + sum.ln()) as f32;
            for (i, id) in order.iter_mut().enumerate() {
                *id = i as u32;
            }
            let descending = |a: &u32, b: &u32| row[*b as usize].total_cmp(&row[*a as usize]).then(a.cmp(b));
            if k < vocab {
                order.select_nth_unstable_by(k - 1, descending);
            }
            let mut top = order[..k].to_vec();
            top.sort_by(descending);
            let vals = top.iter().map(|&id| row[id as usize]).collect();
            rows.push((top, vals, row[blank as usize], lse));
        }
        let active: Vec<bool> = rows.iter().map(|r| (r.2 - r.3).exp() < SPARSE_BLANK_KEEP).collect();
        let mut keep = active.clone();
        for t in 1..keep.len() {
            keep[t] |= active[t - 1] && !active[t];
        }
        if !keep.is_empty() && !keep.iter().any(|&kept| kept) {
            keep[0] = true;
        }
        let mut sparse = Self { k, ..Self::default() };
        for (row, kept) in rows.into_iter().zip(keep) {
            if kept {
                sparse.ids.extend(row.0);
                sparse.vals.extend(row.1);
                sparse.blank.push(row.2);
                sparse.lse.push(row.3);
            }
        }
        sparse
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Options {
    pub beam_width: usize,
    pub alpha: f64,
    pub beta: f64,
    pub blank_skip_prob: f64,
    /// Sprint 21A `beta_sym_fix`.
    pub symbol_bonus: bool,
}

#[derive(Clone)]
struct Beam {
    prefix: Vec<u32>,
    pb: f64,
    pnb: f64,
    lm: f64,
    state: Option<State>,
    word: String,
}

fn logaddexp(a: f64, b: f64) -> f64 {
    if a == f64::NEG_INFINITY {
        return b;
    }
    if b == f64::NEG_INFINITY {
        return a;
    }
    if a > b {
        a + (b - a).exp().ln_1p()
    } else {
        b + (a - b).exp().ln_1p()
    }
}

/// `[a-z]+(?:'[a-z]+)?` over the lower-cased text, like `tokenize_lm_words`.
pub(crate) fn lm_words(text: &str) -> Vec<String> {
    let lower: Vec<char> = text.to_lowercase().chars().collect();
    let letter = |c: char| c.is_ascii_lowercase();
    let mut words = Vec::new();
    let mut i = 0;
    while i < lower.len() {
        if !letter(lower[i]) {
            i += 1;
            continue;
        }
        let start = i;
        while i < lower.len() && letter(lower[i]) {
            i += 1;
        }
        if i + 1 < lower.len() && lower[i] == '\'' && letter(lower[i + 1]) {
            i += 1;
            while i < lower.len() && letter(lower[i]) {
                i += 1;
            }
        }
        words.push(lower[start..i].iter().collect());
    }
    words
}

struct Scorer<'a> {
    lm: Option<&'a Lm>,
    options: Options,
}

impl Scorer<'_> {
    /// LM score and word bonus for one completed surface word.
    fn word(&self, word: &str, state: Option<State>) -> (Option<State>, f64) {
        let Some(lm) = self.lm else { return (state, 0.0) };
        let Some(mut state) = state else { return (None, 0.0) };
        let words = lm_words(word);
        let mut score = 0.0;
        for w in &words {
            let (next, log10) = lm.score(&state, w);
            score += self.options.alpha * (f64::from(log10) * LN_10) + self.options.beta;
            state = next;
        }
        if words.is_empty()
            && self.options.symbol_bonus
            && word.chars().any(|c| c.is_alphanumeric() || STRUCT_CHARS.contains(c))
        {
            score += self.options.beta;
        }
        (Some(state), score)
    }

    fn end(&self, state: Option<State>) -> f64 {
        match (self.lm, state) {
            (Some(lm), Some(state)) => self.options.alpha * (f64::from(lm.score(&state, "</s>").1) * LN_10),
            _ => 0.0,
        }
    }
}

/// The best transcript for these frames.
pub(crate) fn decode(sparse: &Sparse, tokens: &Tokens, lm: Option<&Lm>, options: Options) -> String {
    let lm = lm.filter(|_| options.alpha != 0.0 || options.beta != 0.0);
    let scorer = Scorer { lm, options };
    let skip_logprob = options.blank_skip_prob.ln();
    let mut beams = vec![Beam {
        prefix: Vec::new(),
        pb: 0.0,
        pnb: f64::NEG_INFINITY,
        lm: 0.0,
        state: lm.map(Lm::begin),
        word: String::new(),
    }];
    let mut candidates: Vec<(u32, f64)> = Vec::with_capacity(sparse.k);
    for t in 0..sparse.frames() {
        let lse = f64::from(sparse.lse[t]);
        let lp_blank = f64::from(sparse.blank[t]) - lse;
        if lp_blank > skip_logprob {
            for beam in &mut beams {
                beam.pb = logaddexp(beam.pb, beam.pnb) + lp_blank;
                beam.pnb = f64::NEG_INFINITY;
            }
            continue;
        }
        candidates.clear();
        for k in 0..sparse.k {
            let id = sparse.ids[t * sparse.k + k];
            if tokens.skip(id) {
                continue;
            }
            let lp = f64::from(sparse.vals[t * sparse.k + k]) - lse;
            if lp < MIN_TOKEN_LOGPROB {
                continue;
            }
            candidates.push((id, lp));
        }
        let mut next: Vec<Beam> = Vec::with_capacity(beams.len() * (candidates.len() + 1));
        let mut index: HashMap<Vec<u32>, usize> = HashMap::with_capacity(next.capacity());
        for beam in &beams {
            let total = logaddexp(beam.pb, beam.pnb);
            match index.get(&beam.prefix) {
                Some(&i) => next[i].pb = logaddexp(next[i].pb, total + lp_blank),
                None => {
                    index.insert(beam.prefix.clone(), next.len());
                    next.push(Beam {
                        pb: total + lp_blank,
                        pnb: f64::NEG_INFINITY,
                        ..beam.clone()
                    });
                }
            }
            let last = beam.prefix.last().copied();
            for &(id, lp) in &candidates {
                let source = if Some(id) == last {
                    match index.get(&beam.prefix) {
                        Some(&i) => next[i].pnb = logaddexp(next[i].pnb, beam.pnb + lp),
                        None => {
                            index.insert(beam.prefix.clone(), next.len());
                            next.push(Beam {
                                pb: f64::NEG_INFINITY,
                                pnb: beam.pnb + lp,
                                ..beam.clone()
                            });
                        }
                    }
                    if beam.pb == f64::NEG_INFINITY {
                        continue;
                    }
                    beam.pb + lp
                } else {
                    total + lp
                };
                let mut prefix = beam.prefix.clone();
                prefix.push(id);
                if let Some(&i) = index.get(&prefix) {
                    next[i].pnb = logaddexp(next[i].pnb, source);
                    continue;
                }
                let piece = &tokens.pieces[id as usize];
                let (state, lm_score, word) = match piece.strip_prefix('\u{2581}') {
                    Some(rest) => {
                        let (state, score) = if beam.word.is_empty() {
                            (beam.state, 0.0)
                        } else {
                            scorer.word(&beam.word, beam.state)
                        };
                        (state, beam.lm + score, rest.to_owned())
                    }
                    None => (beam.state, beam.lm, format!("{}{piece}", beam.word)),
                };
                index.insert(prefix.clone(), next.len());
                next.push(Beam {
                    prefix,
                    pb: f64::NEG_INFINITY,
                    pnb: source,
                    lm: lm_score,
                    state,
                    word,
                });
            }
        }
        if next.len() > options.beam_width {
            next.sort_by(|a, b| {
                let score = |beam: &Beam| logaddexp(beam.pb, beam.pnb) + beam.lm;
                score(b).total_cmp(&score(a))
            });
            next.truncate(options.beam_width);
        }
        beams = next;
    }
    let mut finals: Vec<(f64, String)> = beams
        .into_iter()
        .map(|beam| {
            let mut score = beam.lm;
            let mut state = beam.state;
            if !beam.word.is_empty() {
                let (after, word_score) = scorer.word(&beam.word, state);
                state = after;
                score += word_score;
            }
            score += scorer.end(state);
            let text: String = beam
                .prefix
                .iter()
                .map(|&id| tokens.pieces[id as usize].as_str())
                .collect();
            (
                logaddexp(beam.pb, beam.pnb) + score,
                text.replace('\u{2581}', " ").trim().to_owned(),
            )
        })
        .collect();
    finals.sort_by(|a, b| b.0.total_cmp(&a.0));
    finals.into_iter().next().map(|(_, text)| text).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lm_words_match_the_reference_tokenizer() {
        assert_eq!(lm_words("Don't's U.S. $420, ok!"), ["don't", "s", "u", "s", "ok"]);
        assert!(lm_words("3.5 $20").is_empty());
    }

    fn tokens() -> Tokens {
        let pieces: Vec<String> = ["<blank>", "<x>", "\u{2581}hi", "\u{2581}there", "!", "\u{2581}42"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        Tokens {
            special: vec![false, true, false, false, false, false],
            pieces,
            blank: 0,
        }
    }

    /// One-hot-ish logits: `path` names the winning id per frame.
    fn logits(path: &[u32]) -> Vec<f32> {
        path.iter()
            .flat_map(|&id| (0..6).map(move |k| if k == id { 8.0 } else { 0.0 }))
            .collect()
    }

    #[test]
    fn greedy_and_beam_agree_on_clear_frames_and_split_repeats() {
        let path = [2, 2, 0, 0, 3, 0, 3, 4, 0];
        let logits = logits(&path);
        let t = tokens();
        assert_eq!(t.greedy(&logits, path.len()), "hi there there!");
        let sparse = Sparse::from_logits(&logits, path.len(), 6, 4, 0);
        let options = Options {
            beam_width: 4,
            alpha: 0.0,
            beta: 0.0,
            blank_skip_prob: 0.99,
            symbol_bonus: false,
        };
        assert_eq!(decode(&sparse, &t, None, options), "hi there there!");
    }

    #[test]
    fn sparse_keeps_top_k_in_order_and_drops_long_blank_runs() {
        let path = [0, 0, 2, 0, 0, 0];
        let logits: Vec<f32> = path
            .iter()
            .flat_map(|&id| (0..6).map(move |k| if k == id { 20.0 } else { -(k as f32) }))
            .collect();
        let sparse = Sparse::from_logits(&logits, path.len(), 6, 3, 0);
        // The leading blanks are dropped; speech and the first blank after it stay.
        assert_eq!(sparse.frames(), 2);
        assert_eq!(&sparse.ids[..3], &[2, 0, 1]);
        assert_eq!(&sparse.ids[3..], &[0, 1, 2]);
    }

    #[test]
    fn symbol_words_earn_the_word_bonus_only_with_the_fix() {
        let arpa = "\\data\\\nngram 1=4\n\n\\1-grams:\n-5\t<unk>\n-99\t<s>\n-1\t</s>\n-1\thi\n\n\\end\\\n";
        let lm = Lm::from_arpa(arpa).unwrap();
        let scorer = |symbol_bonus| Scorer {
            lm: Some(&lm),
            options: Options {
                beam_width: 4,
                alpha: 0.5,
                beta: 1.5,
                blank_skip_prob: 0.99,
                symbol_bonus,
            },
        };
        let start = Some(lm.begin());
        assert_eq!(scorer(false).word("42", start).1, 0.0);
        assert_eq!(scorer(true).word("42", start).1, 1.5);
        assert_eq!(scorer(true).word("...", start).1, 0.0);
        let (_, hi) = scorer(true).word("Hi!", start);
        assert!((hi - (0.5 * -1.0 * LN_10 + 1.5)).abs() < 1e-9);
    }
}
