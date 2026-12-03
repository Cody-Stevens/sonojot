//! Canonical-passthrough guard: text that is already in written form is never
//! re-rendered.
//!
//! A release check on VoiceCodeBench found the Phase 10 renderer re-processing
//! spans that were already canonical (`2024-03-15`, `v2.4.1`): Micro plus the
//! format head kept 16 of 80 date matches and 6 of 24 version matches. Every
//! written-form path now asks this module first. A token, or a run of tokens
//! such as "May 12, 2024", that already parses as a canonical date, time,
//! version, currency amount, percentage or structured identifier keeps its
//! exact characters and case; no written-form span may include it and no
//! deletion may remove it.
//!
//! Plain numbers ("25", "1,500", "4.2") are deliberately not canonical: they
//! legitimately combine with a spoken unit ("25 percent" becomes "25%").

use regex::Regex;
use std::sync::OnceLock;

/// One whitespace-delimited token: its byte range in the text and its core,
/// the token without surrounding quotes, brackets or sentence punctuation.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Token<'a> {
    pub start: usize,
    pub end: usize,
    pub raw: &'a str,
    pub core: &'a str,
}

const PROTECTED_ABBREVIATIONS: &[&str] = &[
    "mr.", "mrs.", "ms.", "dr.", "st.", "jr.", "sr.", "prof.", "inc.", "ltd.", "corp.", "co.", "vs.",
    "etc.", "u.s.", "u.k.", "u.n.", "e.u.", "a.m.", "p.m.", "ph.d.", "m.d.", "b.a.", "m.a.", "u.s.a.",
];

fn regex(cell: &'static OnceLock<Regex>, pattern: &str) -> &'static Regex {
    cell.get_or_init(|| Regex::new(pattern).expect("static canonical pattern"))
}

fn dotted_initials(core: &str) -> bool {
    static R: OnceLock<Regex> = OnceLock::new();
    regex(&R, r"^(?:[A-Za-z]\.){2,}$").is_match(core)
}

/// Split one raw token into (leading marks, core, trailing marks), keeping
/// written-form symbols in the core: `"$15.20,"` -> `$15.20` and `,`.
/// Mirrors `split_raw_word` in the reference `itn_renderer_p10.py`, except that
/// it returns byte offsets into the original token.
pub(crate) fn split(raw: &str) -> (usize, usize) {
    let bytes = raw.as_bytes();
    let mut start = 0;
    while start < raw.len() {
        let ch = raw[start..].chars().next().unwrap();
        if !"\"'([{`\u{201c}\u{2018}".contains(ch) {
            break;
        }
        // A leading apostrophe stays for contractions like 'cause.
        if (ch == '\'' || ch == '\u{2019}' || ch == '\u{2018}')
            && raw[start + ch.len_utf8()..].chars().next().is_some_and(char::is_alphabetic)
        {
            break;
        }
        start += ch.len_utf8();
    }
    let mut end = raw.len();
    while end > start {
        let ch = raw[..end].chars().next_back().unwrap();
        let core = &raw[start..end];
        if "\"')]}`\u{201d}\u{2019}?!,;:".contains(ch) {
            end -= ch.len_utf8();
            continue;
        }
        if ch == '.' {
            if !core.ends_with("..")
                && (PROTECTED_ABBREVIATIONS.contains(&core.to_lowercase().as_str()) || dotted_initials(core))
            {
                break;
            }
            end -= 1;
            continue;
        }
        if ch == '-' && bytes.get(end.wrapping_sub(2)) == Some(&b'-') {
            end -= 1;
            continue;
        }
        break;
    }
    (start, end)
}

/// Whitespace tokens of `text` with their cores. Tokens without a core
/// (a lone dash) are skipped.
pub(crate) fn tokens(text: &str) -> Vec<Token<'_>> {
    let mut out = Vec::new();
    let mut search = 0;
    for raw in text.split_whitespace() {
        let start = search + text[search..].find(raw).unwrap_or(0);
        search = start + raw.len();
        let (left, right) = split(raw);
        if left < right {
            out.push(Token { start, end: search, raw, core: &raw[left..right] });
        }
    }
    out
}

fn month(word: &str) -> bool {
    const MONTHS: &[&str] = &[
        "January", "February", "March", "April", "May", "June", "July", "August", "September",
        "October", "November", "December", "Jan", "Feb", "Mar", "Apr", "Jun", "Jul", "Aug", "Sep",
        "Sept", "Oct", "Nov", "Dec", "Jan.", "Feb.", "Mar.", "Apr.", "Jun.", "Jul.", "Aug.", "Sep.",
        "Sept.", "Oct.", "Nov.", "Dec.",
    ];
    // Capitalised only: "may 12 people" is not a date.
    MONTHS.contains(&word)
}

fn day(core: &str) -> bool {
    static R: OnceLock<Regex> = OnceLock::new();
    regex(&R, r"^(?:0?[1-9]|[12]\d|3[01])(?:st|nd|rd|th)?$").is_match(core)
}

fn year(core: &str) -> bool {
    static R: OnceLock<Regex> = OnceLock::new();
    regex(&R, r"^(?:1[0-9]|20)\d\d$").is_match(core)
}

fn plain_number(core: &str) -> bool {
    static R: OnceLock<Regex> = OnceLock::new();
    regex(&R, r"^\d{1,3}(?:,\d{3})+(?:\.\d+)?$|^\d+(?:\.\d+)?$").is_match(core)
}

/// A digit-only token with a leading zero ("0134", "007") is an identifier,
/// not a quantity.
fn leading_zero(core: &str) -> bool {
    core.len() > 1 && core.starts_with('0') && core.bytes().all(|b| b.is_ascii_digit())
}

/// Already-canonical single token: ISO and numeric dates, clock times,
/// versions, currency amounts, percentages, and structured identifiers
/// (anything mixing digits with letters or `-_/:#@.` that is not a plain
/// number), plus URLs and e-mail addresses.
pub(crate) fn canonical_token(core: &str) -> bool {
    static DATE: OnceLock<Regex> = OnceLock::new();
    static TIME: OnceLock<Regex> = OnceLock::new();
    static VERSION: OnceLock<Regex> = OnceLock::new();
    static MONEY: OnceLock<Regex> = OnceLock::new();
    static PERCENT: OnceLock<Regex> = OnceLock::new();
    if core.is_empty() {
        return false;
    }
    let date = regex(&DATE, r"^\d{4}-\d{1,2}-\d{1,2}$|^\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}$|^\d{4}/\d{1,2}/\d{1,2}$");
    let time = regex(&TIME, r"^(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?(?:[aApP][mM])?$");
    let version = regex(&VERSION, r"^[vV]\d+(?:\.\d+){0,3}(?:[-+][0-9A-Za-z.]+)?$|^\d+(?:\.\d+){2,3}(?:[-+][0-9A-Za-z.]+)?$");
    let money = regex(&MONEY, r"^[-+]?[$€£¥][\d,]*\d(?:\.\d+)?(?:[kKmMbB]n?)?$|^\d[\d,]*(?:\.\d+)?[€£]$");
    let percent = regex(&PERCENT, r"^[-+]?\d[\d,]*(?:\.\d+)?%$");
    if date.is_match(core) || time.is_match(core) || version.is_match(core) || money.is_match(core) || percent.is_match(core) {
        return true;
    }
    if core.contains("://") || core.starts_with("www.") || (core.contains('@') && core.contains('.')) {
        return true;
    }
    if leading_zero(core) {
        return true;
    }
    let digit = core.chars().any(|c| c.is_ascii_digit());
    let other = core.chars().any(|c| c.is_alphabetic() || "-_/:#@.+".contains(c));
    // Written ordinals ("21st") fall under this rule as well.
    digit && other && !plain_number(core)
}

/// Which tokens are locked, and for each locked token whether another locked
/// token of the same canonical group follows it (its trailing punctuation is
/// part of the written form, like the comma in "May 12, 2024").
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Locks {
    pub locked: Vec<bool>,
    pub inner: Vec<bool>,
}

/// Locks for the cores of consecutive tokens. Multi-token groups:
/// "May 12, 2024", "May 12", "12 May 2024", "March 2024", "10:30 AM", and two
/// or more adjacent written digit groups ("555 0134"), which must never be
/// summed or merged.
pub(crate) fn locks(cores: &[&str]) -> Locks {
    let n = cores.len();
    let mut locks = Locks { locked: vec![false; n], inner: vec![false; n] };
    let group = |locks: &mut Locks, from: usize, to: usize| {
        for k in from..to {
            locks.locked[k] = true;
            locks.inner[k] = k + 1 < to;
        }
    };
    let mut i = 0;
    while i < n {
        let core = cores[i];
        // Month Day[,] [Year]  /  Month Year
        if month(core) && i + 1 < n {
            let next = cores[i + 1];
            if day(next) {
                let to = if i + 2 < n && year(cores[i + 2]) { i + 3 } else { i + 2 };
                group(&mut locks, i, to);
                i = to;
                continue;
            }
            if year(next) {
                group(&mut locks, i, i + 2);
                i += 2;
                continue;
            }
        }
        // Day Month [Year]
        if day(core) && i + 1 < n && month(cores[i + 1]) {
            let to = if i + 2 < n && year(cores[i + 2]) { i + 3 } else { i + 2 };
            group(&mut locks, i, to);
            i = to;
            continue;
        }
        // Clock time followed by its meridiem.
        if canonical_token(core) && i + 1 < n
            && matches!(cores[i + 1], "AM" | "PM" | "am" | "pm" | "a.m." | "p.m." | "A.M." | "P.M.")
            && core.contains(':')
        {
            group(&mut locks, i, i + 2);
            i += 2;
            continue;
        }
        // Adjacent written digit groups: phone numbers, codes, "1 2026". A
        // number spaced in thousands ("4 000", "12 500 000") is not a run: the
        // written-form renderer joins it.
        let digits = |core: &str| !core.is_empty() && core.bytes().all(|b| b.is_ascii_digit());
        if digits(core) && i + 1 < n && digits(cores[i + 1]) {
            let mut to = i + 1;
            while to < n && digits(cores[to]) {
                to += 1;
            }
            let thousands = (1..=3).contains(&core.len()) && !core.starts_with('0')
                && cores[i + 1..to].iter().all(|group| group.len() == 3);
            if !thousands {
                group(&mut locks, i, to);
            }
            i = to;
            continue;
        }
        if canonical_token(core) {
            group(&mut locks, i, i + 1);
        }
        i += 1;
    }
    locks
}

/// Byte ranges of already-canonical text, for renderers that work on a
/// string rather than on tokens.
pub(crate) fn spans(text: &str) -> Vec<(usize, usize)> {
    let tokens = tokens(text);
    let cores: Vec<&str> = tokens.iter().map(|token| token.core).collect();
    let locks = locks(&cores);
    let mut out: Vec<(usize, usize)> = Vec::new();
    for (index, token) in tokens.iter().enumerate() {
        if !locks.locked[index] {
            continue;
        }
        let core_start = token.start + (token.core.as_ptr() as usize - token.raw.as_ptr() as usize);
        let core_end = core_start + token.core.len();
        match out.last_mut() {
            Some(last) if index > 0 && locks.locked[index - 1] && locks.inner[index - 1] => last.1 = core_end,
            _ => out.push((core_start, core_end)),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn locked(text: &str) -> Vec<&str> {
        spans(text).into_iter().map(|(start, end)| &text[start..end]).collect()
    }

    #[test]
    fn already_canonical_dates_versions_currency_and_identifiers_are_locked() {
        for token in [
            "2024-03-15", "03/15/2024", "15.03.2024", "v2.4.1", "V3", "3.11.2", "1.2.3-beta.1", "$15.20",
            "$4,000", "€12", "£3.50", "$4.2M", "25%", "12.5%", "10:30", "09:05:59", "ABC-123", "Q3", "M3",
            "GPT-4", "RFC-9110", "#42", "user@example.com", "https://sonojot.com", "0134", "sha256", "x86_64", "21st",
        ] {
            assert!(canonical_token(token), "{token}");
        }
        for token in ["25", "1,500", "4.2", "hello", "May", "it's", "U.S.", "", "twenty", "2024"] {
            assert!(!canonical_token(token), "{token}");
        }
    }

    #[test]
    fn written_dates_and_digit_runs_are_locked_as_groups() {
        assert_eq!(locked("we shipped on May 12, 2024 and again"), ["May 12, 2024"]);
        assert_eq!(locked("due May 12 at noon"), ["May 12"]);
        assert_eq!(locked("on 12 March 2024."), ["12 March 2024"]);
        assert_eq!(locked("since March 2024, we"), ["March 2024"]);
        assert_eq!(locked("call 555 0134 today"), ["555 0134"]);
        assert!(locked("about 4 000 people").is_empty(), "spaced thousands stay a number");
        assert_eq!(locked("meet at 10:30 AM."), ["10:30 AM"]);
        assert_eq!(locked("released 2024-03-15, then v2.4.1."), ["2024-03-15", "v2.4.1"]);
        // Lower-case "may" is a verb; a plain number is a quantity.
        assert!(locked("we may 12 people").is_empty());
        assert!(locked("about 25 percent").is_empty());
        let locks = locks(&["May", "12", "2024", "and"]);
        assert_eq!(locks.locked, [true, true, true, false]);
        assert_eq!(locks.inner, [true, true, false, false]);
    }

    #[test]
    fn split_keeps_symbols_and_abbreviations_in_the_core() {
        for (raw, core) in [("$15.20,", "$15.20"), ("25%.", "25%"), ("Apple?", "Apple"), ("Dr.", "Dr."),
            ("U.S.,", "U.S."), ("\"hello!\"", "hello"), ("'cause", "'cause"), ("v2.4.1.", "v2.4.1"),
            ("(2024-03-15)", "2024-03-15")] {
            let (start, end) = split(raw);
            assert_eq!(&raw[start..end], core, "{raw}");
        }
    }
}
