//! Word n-gram language model read from a (gzipped) ARPA file, scored the way
//! KenLM's `Model.BaseScore` scores it.
//!
//! KenLM finds the longest n-gram ending in the new word by extending the
//! context one word at a time, takes that n-gram's log10 probability, then
//! adds (in float) the backoff weights of the longer contexts it did not
//! match. Unknown words score as `<unk>`. State minimisation in KenLM only
//! drops context words whose n-grams cannot match and whose backoff is zero,
//! so keeping the full `order - 1` words here gives identical scores.

use super::Error;
use std::collections::HashMap;
use std::io::Read;

/// Highest order supported (the shipped models are 4- and 5-gram).
pub(crate) const MAX_ORDER: usize = 6;
/// Decompressed ARPA text larger than this is refused.
const MAX_ARPA_BYTES: usize = 512 * 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) struct State {
    /// Most recent word last.
    words: [u32; MAX_ORDER - 1],
    len: u8,
}

impl State {
    fn context(&self) -> &[u32] {
        &self.words[..self.len as usize]
    }
}

pub(crate) struct Lm {
    order: usize,
    bits: u32,
    vocab: HashMap<String, u32>,
    unk: u32,
    bos: u32,
    /// `grams[n - 1]`: n-gram key -> (log10 prob, log10 backoff).
    grams: Vec<HashMap<u128, (f32, f32)>>,
}

impl Lm {
    pub(crate) fn from_gzip(compressed: &[u8]) -> Result<Self, Error> {
        let mut text = String::new();
        flate2::read::GzDecoder::new(compressed)
            .take(MAX_ARPA_BYTES as u64 + 1)
            .read_to_string(&mut text)
            .map_err(|_| Error::Assets("language model is not gzip ARPA text"))?;
        if text.len() > MAX_ARPA_BYTES {
            return Err(Error::Assets("language model is too large"));
        }
        Self::from_arpa(&text)
    }

    pub(crate) fn from_arpa(text: &str) -> Result<Self, Error> {
        let bad = |what: &'static str| Error::Assets(what);
        let mut lines = text.lines();
        lines
            .by_ref()
            .find(|line| line.trim() == "\\data\\")
            .ok_or(bad("ARPA header"))?;
        let mut counts = Vec::new();
        for line in lines.by_ref() {
            let line = line.trim();
            if line.is_empty() {
                if counts.is_empty() {
                    continue;
                }
                break;
            }
            let (order, count) = line
                .strip_prefix("ngram ")
                .and_then(|rest| rest.split_once('='))
                .ok_or(bad("ARPA counts"))?;
            let order: usize = order.trim().parse().map_err(|_| bad("ARPA counts"))?;
            let count: usize = count.trim().parse().map_err(|_| bad("ARPA counts"))?;
            if order != counts.len() + 1 || count == 0 || count > 50_000_000 {
                return Err(bad("ARPA counts"));
            }
            counts.push(count);
        }
        let order = counts.len();
        if !(1..=MAX_ORDER).contains(&order) {
            return Err(bad("ARPA order"));
        }
        let mut vocab: HashMap<String, u32> = HashMap::with_capacity(counts[0]);
        let mut grams: Vec<HashMap<u128, (f32, f32)>> = counts.iter().map(|&c| HashMap::with_capacity(c)).collect();
        // Unigrams first: they fix the vocabulary and the key width.
        let mut section = 0usize;
        let mut unigrams: Vec<(f32, f32)> = Vec::with_capacity(counts[0]);
        let mut bits = 0u32;
        let mut ids: Vec<u32> = Vec::with_capacity(order);
        for line in lines {
            let line = line.trim_end();
            if line.is_empty() {
                continue;
            }
            if line.starts_with('\\') {
                if line == "\\end\\" {
                    break;
                }
                let n: usize = line
                    .strip_prefix('\\')
                    .and_then(|rest| rest.strip_suffix("-grams:"))
                    .and_then(|n| n.parse().ok())
                    .ok_or(bad("ARPA section"))?;
                if n != section + 1 || n > order {
                    return Err(bad("ARPA section order"));
                }
                if section == 1 {
                    if unigrams.len() != counts[0] {
                        return Err(bad("ARPA unigram count"));
                    }
                    bits = (u32::BITS - (vocab.len() as u32 + 1).leading_zeros()).max(1);
                    if bits as usize * order > 128 {
                        return Err(bad("ARPA vocabulary too large for its order"));
                    }
                    let table = &mut grams[0];
                    for (id, weights) in unigrams.iter().enumerate() {
                        table.insert(key_bits(&[id as u32], bits), *weights);
                    }
                } else if section > 1 && grams[section - 1].len() != counts[section - 1] {
                    return Err(bad("ARPA n-gram count"));
                }
                section = n;
                continue;
            }
            if section == 0 {
                return Err(bad("ARPA entry outside a section"));
            }
            let mut fields = line.split('\t');
            let prob: f32 = fields
                .next()
                .and_then(|v| v.trim().parse().ok())
                .ok_or(bad("ARPA probability"))?;
            let words = fields.next().ok_or(bad("ARPA words"))?;
            let backoff: f32 = match fields.next() {
                Some(value) => value.trim().parse().map_err(|_| bad("ARPA backoff"))?,
                None => 0.0,
            };
            if !prob.is_finite() || !backoff.is_finite() {
                return Err(bad("ARPA weight"));
            }
            if section == 1 {
                let word = words.trim();
                if word.contains(' ') || vocab.insert(word.to_owned(), unigrams.len() as u32).is_some() {
                    return Err(bad("ARPA unigram"));
                }
                unigrams.push((prob, backoff));
                continue;
            }
            ids.clear();
            for word in words.split(' ') {
                ids.push(*vocab.get(word).ok_or(bad("ARPA n-gram word missing from unigrams"))?);
            }
            if ids.len() != section {
                return Err(bad("ARPA n-gram length"));
            }
            grams[section - 1].insert(key_bits(&ids, bits), (prob, backoff));
        }
        if order == 1 && section == 1 {
            bits = (u32::BITS - (vocab.len() as u32 + 1).leading_zeros()).max(1);
            for (id, weights) in unigrams.iter().enumerate() {
                grams[0].insert(key_bits(&[id as u32], bits), *weights);
            }
        }
        if section != order || grams[order - 1].len() != counts[order - 1] {
            return Err(bad("ARPA is truncated"));
        }
        let bos = *vocab.get("<s>").ok_or(bad("ARPA lacks <s>"))?;
        vocab.get("</s>").ok_or(bad("ARPA lacks </s>"))?;
        let unk = match vocab.get("<unk>") {
            Some(&id) => id,
            None => {
                // KenLM adds <unk> at log10 p = -100 when an ARPA lacks it.
                let id = vocab.len() as u32;
                if (u32::BITS - (id + 1).leading_zeros()) > bits {
                    return Err(bad("ARPA lacks <unk>"));
                }
                vocab.insert("<unk>".into(), id);
                grams[0].insert(key_bits(&[id], bits), (-100.0, 0.0));
                id
            }
        };
        Ok(Self {
            order,
            bits,
            vocab,
            unk,
            bos,
            grams,
        })
    }

    pub(crate) fn order(&self) -> usize {
        self.order
    }

    /// `<s>` as the context, like `BeginSentenceWrite`.
    pub(crate) fn begin(&self) -> State {
        let mut words = [0; MAX_ORDER - 1];
        let len = if self.order > 1 {
            words[0] = self.bos;
            1
        } else {
            0
        };
        State { words, len }
    }

    fn key(&self, ids: &[u32]) -> u128 {
        key_bits(ids, self.bits)
    }

    /// log10 p(word | state) and the state after it.
    pub(crate) fn score(&self, state: &State, word: &str) -> (State, f32) {
        let id = self.vocab.get(word).copied().unwrap_or(self.unk);
        let context = state.context();
        // Unigrams always exist for vocabulary ids (OOV maps to <unk>).
        let mut prob = self.grams[0].get(&self.key(&[id])).map_or(-100.0, |w| w.0);
        let mut matched = 1usize;
        // Extend leftwards one context word at a time while the n-gram exists.
        while matched <= context.len() && matched < self.order {
            // gram = context[len - matched ..] + [id]
            let mut ids: [u32; MAX_ORDER] = [0; MAX_ORDER];
            let n = matched + 1;
            ids[..matched].copy_from_slice(&context[context.len() - matched..]);
            ids[matched] = id;
            match self.grams[n - 1].get(&self.key(&ids[..n])) {
                Some(&(p, _)) => {
                    prob = p;
                    matched = n;
                }
                None => break,
            }
        }
        // Backoffs of the unmatched longer contexts, shortest first.
        for length in matched..=context.len() {
            if length == 0 || length >= self.order {
                continue;
            }
            let suffix = &context[context.len() - length..];
            if let Some(&(_, backoff)) = self.grams[length - 1].get(&self.key(suffix)) {
                prob += backoff;
            }
        }
        let keep = (self.order - 1).min(MAX_ORDER - 1);
        let mut next = [0; MAX_ORDER - 1];
        let mut len = 0usize;
        if keep > 0 {
            let carried = context.len().min(keep - 1);
            next[..carried].copy_from_slice(&context[context.len() - carried..]);
            next[carried] = id;
            len = carried + 1;
        }
        (
            State {
                words: next,
                len: len as u8,
            },
            prob,
        )
    }
}

fn key_bits(ids: &[u32], bits: u32) -> u128 {
    ids.iter().fold(0u128, |key, &id| (key << bits) | u128::from(id + 1))
}

#[cfg(test)]
mod tests {
    use super::*;

    const ARPA: &str = "\n\\data\\\nngram 1=6\nngram 2=4\nngram 3=2\n\n\\1-grams:\n-6.0\t<unk>\n-99\t<s>\t-0.5\n-1.0\t</s>\n-1.2\tthe\t-0.3\n-1.5\tcat\t-0.2\n-1.7\tsat\t-0.1\n\n\\2-grams:\n-0.4\t<s> the\t-0.25\n-0.6\tthe cat\t-0.15\n-0.7\tcat sat\n-0.2\tsat </s>\n\n\\3-grams:\n-0.1\t<s> the cat\n-0.05\tthe cat sat\n\n\\end\\\n";

    fn close(a: f32, b: f32) -> bool {
        (a - b).abs() < 1e-6
    }

    #[test]
    fn scores_follow_arpa_backoff_like_kenlm() {
        let lm = Lm::from_arpa(ARPA).unwrap();
        assert_eq!(lm.order(), 3);
        let s = lm.begin();
        let (s, p) = lm.score(&s, "the");
        assert!(close(p, -0.4), "{p}");
        let (s, p) = lm.score(&s, "cat");
        assert!(close(p, -0.1), "{p}");
        let (s, p) = lm.score(&s, "sat");
        assert!(close(p, -0.05), "{p}");
        // "cat sat the": no "sat the" bigram -> bo(cat sat)=0 + bo(sat)=-0.1 + p(the)=-1.2
        let (s2, p) = lm.score(&s, "the");
        assert!(close(p, -1.3), "{p}");
        // OOV scores as <unk> plus backoffs.
        let (_, p) = lm.score(&s2, "zebra");
        assert!(close(p, -0.3 - 6.0), "{p}");
        let (_, p) = lm.score(&s, "</s>");
        assert!(close(p, -0.2), "{p}");
    }

    #[test]
    fn rejects_malformed_arpa() {
        assert!(Lm::from_arpa("nothing").is_err());
        assert!(Lm::from_arpa(&ARPA.replace("ngram 3=2", "ngram 3=3")).is_err());
        assert!(Lm::from_arpa(&ARPA.replace("-0.05\tthe cat sat", "-0.05\tthe dog sat")).is_err());
        assert!(Lm::from_arpa(&ARPA.replace("-1.0\t</s>", "-1.0\t<\\s>")).is_err());
    }
}
