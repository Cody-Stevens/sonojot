//! Convert only full multiword Turkish cardinals, as in the browser decoder.
use regex::Regex;
use std::sync::LazyLock;

const UNITS: [&str; 10] = ["", "bir", "iki", "üç", "dört", "beş", "altı", "yedi", "sekiz", "dokuz"];
const TENS: [&str; 10] = [
    "", "on", "yirmi", "otuz", "kırk", "elli", "altmış", "yetmiş", "seksen", "doksan",
];
const SCALES: [(&str, u64); 4] = [
    ("bin", 1000),
    ("milyon", 1_000_000),
    ("milyar", 1_000_000_000),
    ("trilyon", 1_000_000_000_000),
];

fn value(words: &[String]) -> Option<u64> {
    if words.len() < 2 {
        return None;
    }
    let mut total = 0;
    let mut previous = u64::MAX;
    let mut remaining = words;
    while !remaining.is_empty() {
        let mut group = 0;
        if remaining[0] == "yüz" {
            group = 100;
            remaining = &remaining[1..];
        } else if remaining.get(1).is_some_and(|w| w == "yüz") {
            let n = UNITS.iter().position(|&s| s == remaining[0])?;
            if n < 2 {
                return None;
            }
            group = n as u64 * 100;
            remaining = &remaining[2..];
        }
        for (vocab, factor) in [(&TENS, 10), (&UNITS, 1)] {
            if let Some(index) = remaining.first().and_then(|word| vocab.iter().position(|&s| s == word)) {
                group += index as u64 * factor;
                remaining = &remaining[1..];
            }
        }
        let Some(word) = remaining.first() else {
            return Some(total + group);
        };
        let &(_, scale) = SCALES.iter().find(|(s, _)| s == word)?;
        if scale >= previous || (group == 0 && scale != 1000) || (group == 1 && scale == 1000) {
            return None;
        }
        total += group.max(1) * scale;
        previous = scale;
        remaining = &remaining[1..];
    }
    Some(total)
}

pub(crate) fn format(text: &str) -> String {
    static WORD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[\p{L}\p{M}\p{N}_]+").unwrap());
    static INFLECTED: LazyLock<Regex> = LazyLock::new(|| {
        let stems = UNITS[1..]
            .iter()
            .chain(&TENS[1..])
            .copied()
            .chain(SCALES.iter().map(|&(word, _)| word))
            .chain(["yüz", "dörd"])
            .collect::<Vec<_>>();
        Regex::new(&format!(
            "^(?:{})(?:[ıiuüae]|[dt][ae]|nc[ıiuü]|y[ıiuüae])",
            stems.join("|")
        ))
        .unwrap()
    });
    let mut words = Vec::new();
    let mut start = 0;
    let mut end = 0;
    let mut copied = 0;
    let mut output = String::new();
    let mut flush = |words: &mut Vec<String>, start, end| {
        if let Some(n) = value(words) {
            output.push_str(&text[copied..start]);
            output.push_str(&n.to_string());
            copied = end;
        }
        words.clear();
    };
    for token in WORD.find_iter(text) {
        let word = token.as_str().replace('İ', "i").replace('I', "ı").to_lowercase();
        if !words.is_empty() && !text[end..token.start()].bytes().all(|c| matches!(c, b' ' | b'\t')) {
            flush(&mut words, start, end);
        }
        if UNITS.contains(&word.as_str())
            || TENS.contains(&word.as_str())
            || word == "yüz"
            || SCALES.iter().any(|&(w, _)| w == word)
        {
            if words.is_empty() {
                start = token.start();
            }
            end = token.end();
            words.push(word);
        } else if INFLECTED.is_match(&word) {
            words.clear();
        } else {
            flush(&mut words, start, end);
        }
    }
    flush(&mut words, start, end);
    output.push_str(&text[copied..]);
    output
}

#[test]
fn complete_cardinals_only() {
    assert_eq!(format("İKİ BİN yirmi dört'te, otuz dört kişi."), "2024'te, 34 kişi.");
    assert_eq!(format("Bir milyon üç yüz bin kırk altı lira"), "1300046 lira");
    for phrase in [
        "bir yüz",
        "iki bin yirmi dörtte",
        "iki bin birinci",
        "yüz on ikinci",
        "bir bin",
        "on iki üç",
        "iki bin üç milyon",
    ] {
        assert_eq!(format(phrase), phrase);
    }
}
