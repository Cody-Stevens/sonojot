use super::*;

fn possible_address(text: &str, tokens: &[Token], first: usize, next: usize) -> bool {
    let cue = (first.saturating_sub(6)..first).any(|i| {
        matches!(
            core_lower(text, &tokens[i]).as_str(),
            "email" | "address" | "website" | "url" | "visit"
        ) && !sentence_break_between(text, tokens, i, first)
    });
    cue && (next..(next + 12).min(tokens.len())).any(|i| {
        matches!(
            core_lower(text, &tokens[i]).as_str(),
            "at" | "dot" | "slash"
        ) && !sentence_break_between(text, tokens, first, i)
    })
}

/// Only whitelisted function-word repetitions with an unquoted continuation.
/// No punctuation/newline may separate their tokens. Existing host protection
/// for incomplete addresses is applied afterwards by the caller.
pub fn mark_repetitions(
    text: &str,
    tokens: &[Token],
    removed: &mut [Option<&'static str>],
    control: Option<&dyn Checkpoint>,
) -> Result<(), String> {
    for first in 0..tokens.len() {
        check_budget(control)?;
        for width in [2, 1] {
            let next = first + width * 2;
            if next >= tokens.len() {
                continue;
            }
            let span = &tokens[first..=next];
            // A repeated component can stop the structured address parser
            // before it reaches `at`; do not repair such candidate identifiers.
            if possible_address(text, tokens, first, next) {
                continue;
            }
            if span
                .iter()
                .any(|t| t.literal || t.protected || !pause_prose(text, t))
                || span[..span.len() - 1].iter().any(|t| t.core_end != t.end)
                || span.windows(2).any(|p| {
                    !text[p[0].end..p[1].start]
                        .chars()
                        .all(|c| matches!(c, ' ' | '\t'))
                })
            {
                continue;
            }
            let words: Vec<_> = span.iter().map(|t| core_lower(text, t)).collect();
            if span[..width * 2].iter().enumerate().any(|(offset, t)| {
                let word = &text[t.core_start..t.core_end];
                word != words[offset]
                    && !(first == 0 && offset == 0 && word == capitalize(&words[offset]))
            }) {
                continue;
            }
            let allowed = if width == 1 {
                words[0] == "the"
            } else {
                matches!(
                    words[0].as_str(),
                    "in" | "on" | "at" | "to" | "for" | "of" | "with" | "from" | "by"
                ) && words[1] == "the"
            };
            if allowed && words[..width] == words[width..width * 2] {
                for flag in &mut removed[first..first + width] {
                    *flag = Some("targeted_function_word_repetition");
                }
                break;
            }
        }
    }
    Ok(())
}

fn small_number(word: &str) -> bool {
    matches!(
        word,
        "zero"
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
            | "eleven"
            | "twelve"
            | "thirteen"
            | "fourteen"
            | "fifteen"
            | "sixteen"
            | "seventeen"
            | "eighteen"
            | "nineteen"
    )
}
fn tens(word: &str) -> bool {
    matches!(
        word,
        "twenty" | "thirty" | "forty" | "fifty" | "sixty" | "seventy" | "eighty" | "ninety"
    )
}
fn numeric_phrase(words: &[String]) -> bool {
    match words {
        [word] => {
            small_number(word)
                || tens(word)
                || (!word.is_empty()
                    && word.len() <= 12
                    && word.bytes().all(|c| c.is_ascii_digit()))
        }
        [left, right] => {
            tens(left)
                && matches!(
                    right.as_str(),
                    "one" | "two" | "three" | "four" | "five" | "six" | "seven" | "eight" | "nine"
                )
        }
        _ => false,
    }
}
fn ambiguous_numeric_neighbor(word: &str) -> bool {
    small_number(word)
        || tens(word)
        || word.chars().any(|c| c.is_ascii_digit())
        || matches!(
            word,
            "minus"
                | "negative"
                | "plus"
                | "positive"
                | "-"
                | "+"
                | "not"
                | "no"
                | "never"
                | "neither"
                | "nor"
                | "and"
                | "or"
                | "hundred"
                | "thousand"
                | "million"
                | "billion"
                | "point"
                | "decimal"
                | "between"
        )
}

/// A deliberately small numeric grammar; never mirror units or prefixes.
pub fn numeric_groups(
    source: &str,
    tokens: &[Token],
    control: Option<&dyn Checkpoint>,
) -> Result<Vec<(usize, usize, usize)>, String> {
    let mut groups = Vec::new();
    let words: Vec<_> = tokens.iter().map(|t| core_lower(source, t)).collect();
    for marker in 1..tokens.len() {
        check_budget(control)?;
        let end = match words[marker].as_str() {
            "actually" | "sorry" | "no" => marker + 1,
            "or" if words.get(marker + 1).is_some_and(|w| w == "rather") => marker + 2,
            _ => continue,
        };
        if end >= tokens.len()
            || !comma_before(source, tokens, marker)
            || !comma_after(source, tokens, end - 1)
        {
            continue;
        }
        let Some(start) =
            (marker.saturating_sub(2)..marker).find(|start| numeric_phrase(&words[*start..marker]))
        else {
            continue;
        };
        let Some(revised_end) = (end + 1..=(end + 2).min(tokens.len()))
            .rev()
            .find(|last| numeric_phrase(&words[end..*last]))
        else {
            continue;
        };
        if tokens[start..revised_end]
            .iter()
            .any(|t| t.literal || t.start != t.core_start)
            || sentence_break_between(source, tokens, start, revised_end - 1)
            || tokens[start..marker - 1]
                .iter()
                .any(|t| t.end != t.core_end)
            || tokens[end..revised_end - 1]
                .iter()
                .any(|t| t.end != t.core_end)
        {
            continue;
        }
        if start > 0
            && !sentence_break_between(source, tokens, start - 1, start)
            && ambiguous_numeric_neighbor(&words[start - 1])
        {
            continue;
        }
        if revised_end < tokens.len()
            && !sentence_break_between(source, tokens, revised_end - 1, revised_end)
            && ambiguous_numeric_neighbor(&words[revised_end])
        {
            continue;
        }
        groups.push((start, end, revised_end));
    }
    Ok(groups)
}

pub fn numeric_retirements(
    source: &str,
    tokens: &[Token],
    control: Option<&dyn Checkpoint>,
) -> Result<Vec<(usize, usize)>, String> {
    Ok(numeric_groups(source, tokens, control)?
        .into_iter()
        .map(|(start, marker, _)| (start, marker))
        .collect())
}

/// Host application uses the same numeric proof as model validation. Veto a
/// whole group if any retired/revised token is protected as an identifier;
/// clearing individual deletion flags afterwards must never leave half a
/// correction retired. All edits retain the caller's immutable coordinates.
pub fn mark_numeric_retirements(
    text: &str,
    tokens: &[Token],
    preserved: &[(usize, usize)],
    removed: &mut [Option<&'static str>],
    control: Option<&dyn Checkpoint>,
) -> Result<(), String> {
    for (first, marker_end, revised_end) in numeric_groups(text, tokens, control)? {
        check_budget(control)?;
        let start = tokens[first].start;
        let end = tokens[revised_end - 1].end;
        if preserved.iter().any(|(s, e)| start < *e && *s < end)
            || tokens[first..revised_end].iter().any(|token| token.literal)
            || possible_address(text, tokens, first, revised_end)
        {
            continue;
        }
        for flag in &mut removed[first..marker_end] {
            *flag = Some("host_explicit_numeric_correction");
        }
    }
    Ok(())
}
