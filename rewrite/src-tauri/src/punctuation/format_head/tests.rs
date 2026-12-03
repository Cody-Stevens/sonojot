use super::super::Mark;
use super::*;
use crate::written_form::{BioLabel, Class};
use std::sync::atomic::AtomicBool;

const PROFILES: &str = r#"{"schema_version":1,"tiers":{
    "desktop":{"mode_a":{"description":"a","tau_del_dict":0.85,"tau_del_meet":0.8,"case_cap_bias":-0.3,"case_upper_bias":-0.3,"p_override_punct":0.0,"p_override_case":0.0},
               "mode_b":{"description":"b","tau_del_dict":0.85,"tau_del_meet":0.8,"case_cap_bias":-0.3,"case_upper_bias":-0.3,"p_override_punct":0.95,"p_override_case":0.98}},
    "micro":{"mode_a":{"tau_del_dict":0.85,"case_cap_bias":-0.3,"case_upper_bias":-0.3,"p_override_punct":0.0,"p_override_case":0.0},
             "mode_b":{"tau_del_dict":0.85,"case_cap_bias":0.0,"case_upper_bias":0.0,"p_override_punct":1.01,"p_override_case":1.01}}}}"#;

fn profile(tier: HeadTier) -> Profile {
    parse_profiles(PROFILES.as_bytes(), tier).unwrap()
}

/// (mark, span, delete, case) per token.
type Row = (usize, usize, bool, usize);

/// Logits that make the head choose exactly these labels, confidently.
fn logits(rows: &[Row]) -> Logits {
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

/// The real renderer (Clean, model written forms) on chosen head labels,
/// exactly as `run_cleanup` hands a prediction to it.
fn render(text: &str, rows: &[Row]) -> String {
    let cancel = AtomicBool::new(false);
    let tokens = head_tokens(text);
    assert_eq!(tokens.len(), rows.len(), "{text}: {tokens:?}");
    let mut document = Document::new(text, &[], &cancel).unwrap();
    let mut prediction = finish(&document, &tokens, &logits(rows), &profile(HeadTier::Desktop), false).unwrap();
    let texts: Vec<&str> = document.words.iter().map(|w| w.text).collect();
    let bounds = super::super::casing::piece_bounds(&texts);
    document.casing = Some(super::super::Casing {
        probs: prediction.cases.take().unwrap(),
        bounds,
        thresholds: prediction.case_thresholds.unwrap(),
    });
    super::super::finish_prediction(text, Ok(&document), Ok(prediction), &[], &cancel,
        super::super::WrittenFormMode::Model, true).0
}

#[test]
fn vocabulary_hashes_unknown_words_like_the_reference() {
    let vocab = Vocab::parse(br#"{"w2i":{"<PAD>":0,"<UNK>":1,"the":2},"max_words":8000,"total_size":8192}"#).unwrap();
    assert_eq!(vocab.encode("the"), 2);
    // FNV-1a over the last four characters, as WordVocab.encode_word.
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
    assert!(Vocab::parse(br#"{"w2i":{"<PAD>":3},"max_words":8000,"total_size":8192}"#).is_err());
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
fn profiles_parse_per_tier_and_reject_bad_values() {
    let desktop = profile(HeadTier::Desktop);
    assert_eq!(desktop.surface.p_override_punct, 0.95);
    assert_eq!(desktop.full.case_cap_bias, -0.3);
    assert_eq!(profile(HeadTier::Micro).surface.p_override_case, 1.01);
    assert!(parse_profiles(PROFILES.as_bytes(), HeadTier::Mobile).is_err());
    let bad = PROFILES.replacen("\"tau_del_dict\":0.85", "\"tau_del_dict\":1.5", 1);
    assert!(parse_profiles(bad.as_bytes(), HeadTier::Desktop).is_err());
}

#[test]
fn released_profiles_and_vocabulary_parse_when_present() {
    // The pinned files are not in the repository. When
    // SONOJOT_TEST_FORMAT_HEAD_DIR names a folder holding them, check those too.
    let Some(vault) = std::env::var_os("SONOJOT_TEST_FORMAT_HEAD_DIR") else { return };
    let vault = std::path::Path::new(&vault);
    if let Ok(bytes) = std::fs::read(vault.join(PROFILES_FILE)) {
        for tier in [HeadTier::Desktop, HeadTier::Mobile, HeadTier::Micro] {
            parse_profiles(&bytes, tier).unwrap();
        }
    }
    if let Ok(bytes) = std::fs::read(vault.join(VOCAB_FILE)) {
        let vocab = Vocab::parse(&bytes).unwrap();
        assert!(vocab.known("the") && vocab.known("it's"));
    }
}

#[test]
fn mode_a_decides_marks_spans_and_case() {
    let out = render("send it to bob twenty five dollars", &[
        (O, O, false, 0), (O, O, false, 0), (O, O, false, 0), (O, O, false, 1),
        (O, b(Class::Money), false, 0), (O, i(Class::Money), false, 0), (1, i(Class::Money), false, 0),
    ]);
    assert_eq!(out, "Send it to Bob $25.");
}

#[test]
fn mode_b_keeps_recognizer_marks_and_case_unless_confident() {
    let cancel = AtomicBool::new(false);
    let text = "Hello there, Sam";
    let document = Document::new(text, &[], &cancel).unwrap();
    let tokens = head_tokens(text);
    // Unsure (ties everywhere): the recognizer's comma and capitals stand.
    let mut unsure = logits(&[(O, O, false, 0), (O, O, false, 0), (O, O, false, 0)]);
    unsure.punct = vec![1.0; 15];
    unsure.case = vec![1.0; 9];
    let kept = finish(&document, &tokens, &unsure, &profile(HeadTier::Desktop), true).unwrap();
    assert_eq!(kept.labels, [Mark::None, Mark::Comma, Mark::None]);
    assert_eq!(kept.cases.unwrap(), [[0.0, 1.0, 0.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0]]);
    // Confident: the head overrides (desktop Mode B: 0.95 marks, 0.98 case).
    let sure = finish(&document, &tokens, &logits(&[(O, O, false, 1), (O, O, false, 0), (3, O, false, 1)]), &profile(HeadTier::Desktop), true).unwrap();
    assert_eq!(sure.labels, [Mark::None, Mark::None, Mark::Question]);
    // Micro Mode B never overrides marks or case (1.01).
    let micro = finish(&document, &tokens, &logits(&[(1, O, false, 0), (O, O, false, 2), (3, O, false, 0)]), &profile(HeadTier::Micro), true).unwrap();
    assert_eq!(micro.labels, [Mark::None, Mark::Comma, Mark::None]);
    assert_eq!(micro.cases.unwrap(), [[0.0, 1.0, 0.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0]]);
}

#[test]
fn deletion_is_limited_to_fillers_and_repeats_and_never_written_forms() {
    let tokens = head_tokens("um the the 2024 report");
    let rows = [(O, O, true, 0); 5];
    let decisions = decide(&tokens, &logits(&rows), &profile(HeadTier::Desktop).full, false).unwrap();
    let deleted: Vec<bool> = decisions.iter().map(|d| d.delete).collect();
    assert_eq!(deleted, [true, false, true, false, false]);
}

#[test]
fn orphan_inside_labels_become_outside() {
    let tokens = head_tokens("pay twenty dollars");
    let rows = [(O, O, false, 0), (O, i(Class::Money), false, 0), (O, i(Class::Money), false, 0)];
    let decisions = decide(&tokens, &logits(&rows), &profile(HeadTier::Desktop).full, false).unwrap();
    assert!(decisions.iter().all(|d| d.span == BioLabel::O));
}

#[test]
fn symbols_inside_a_token_project_onto_every_renderer_word() {
    let cancel = AtomicBool::new(false);
    let text = "pay $15.20 now";
    let document = Document::new(text, &[], &cancel).unwrap();
    let tokens = head_tokens(text);
    assert_eq!(document.words.len(), 4);
    let prediction = finish(&document, &tokens, &logits(&[(O, O, false, 0), (2, O, false, 0), (1, O, false, 0)]), &profile(HeadTier::Desktop), false).unwrap();
    assert_eq!(prediction.labels, [Mark::None, Mark::None, Mark::Comma, Mark::Period]);
}

// --- Canonical passthrough (VoiceCodeBench: Micro + head dropped 64 of 80
// dates and 18 of 24 versions by re-rendering already canonical spans) ---

#[test]
fn already_canonical_iso_and_written_dates_pass_through() {
    assert_eq!(
        render("released on 2024-03-15 today", &[
            (O, O, false, 0), (O, b(Class::Date), false, 0), (O, i(Class::Date), false, 0), (1, O, false, 0),
        ]),
        "Released on 2024-03-15 today.",
    );
    assert_eq!(
        render("we shipped May 12, 2024 to everyone", &[
            (O, O, false, 0), (O, O, false, 0), (O, b(Class::Date), false, 1), (O, i(Class::Date), false, 0),
            (O, i(Class::Date), false, 0), (O, O, false, 0), (1, O, false, 0),
        ]),
        "We shipped May 12, 2024 to everyone.",
    );
    // Even when the head wants "May" lower case and no comma after "12".
    assert_eq!(
        render("due May 12, 2024 ok", &[(O, O, false, 0), (O, O, false, 0), (O, O, false, 0), (O, O, false, 0), (1, O, false, 0)]),
        "Due May 12, 2024 ok.",
    );
}

#[test]
fn already_canonical_versions_pass_through() {
    assert_eq!(
        render("upgrade to version v2.4.1 now", &[
            (O, O, false, 0), (O, O, false, 0), (O, b(Class::Version), false, 0), (O, i(Class::Version), false, 0), (1, O, false, 0),
        ]),
        "Upgrade to version v2.4.1 now.",
    );
    assert_eq!(
        render("python 3.11.2 is installed", &[(O, b(Class::Model), false, 1), (O, i(Class::Model), false, 0), (O, O, false, 0), (1, O, false, 0)]),
        "Python 3.11.2 is installed.",
    );
    assert_eq!(
        render("run 3.11.2 please", &[(O, O, false, 0), (O, b(Class::Version), false, 0), (1, O, false, 0)]),
        "Run 3.11.2 please.",
    );
}

#[test]
fn already_canonical_currency_passes_through() {
    assert_eq!(
        render("it costs $15.20 dollars", &[(O, O, false, 0), (O, O, false, 0), (O, b(Class::Money), false, 0), (1, i(Class::Money), false, 0)]),
        "It costs $15.20 dollars.",
    );
    assert_eq!(
        render("pay $15.20 today", &[(O, O, false, 0), (O, b(Class::Money), false, 0), (1, O, false, 0)]),
        "Pay $15.20 today.",
    );
}

#[test]
fn spoken_digit_runs_are_not_locked_and_written_runs_stay() {
    // Spoken digits are not canonical: the guard leaves the head's span alone
    // and the written-form renderer decides. Today's renderer keeps a bare
    // digit-by-digit run as words rather than guessing a number; it must never
    // sum or partially merge it ("4 8 21", "20").
    let text = "the code is four eight two one";
    let rows = [(O, O, false, 0), (O, O, false, 0), (O, O, false, 0),
        (O, b(Class::Cardinal), false, 0), (O, i(Class::Cardinal), false, 0), (O, i(Class::Cardinal), false, 0), (1, i(Class::Cardinal), false, 0)];
    let tokens = head_tokens(text);
    let mut decisions = decide(&tokens, &logits(&rows), &profile(HeadTier::Desktop).full, false).unwrap();
    guard(&tokens, &mut decisions);
    assert_eq!(decisions[3].span, BioLabel::B(Class::Cardinal));
    assert!(decisions[4..].iter().all(|d| d.span == BioLabel::I(Class::Cardinal)));
    assert_eq!(render(text, &rows), "The code is four eight two one.");
    // Already-written runs are never merged or summed.
    assert_eq!(
        render("call 555 0134 now", &[(O, O, false, 0), (O, b(Class::Cardinal), false, 0), (O, i(Class::Cardinal), false, 0), (1, O, false, 0)]),
        "Call 555 0134 now.",
    );
    assert_eq!(
        render("in 1 2026 please", &[(O, O, false, 0), (O, b(Class::Cardinal), false, 0), (O, i(Class::Cardinal), false, 0), (1, O, false, 0)]),
        "In 1 2026 please.",
    );
}

// --- Sprint 21A renderer fixes (canonical_guard.py). On Micro VoiceCodeBench
// they took dates 16 -> 80 of 80 and versions 4/6 -> 24 of 24. ---

#[test]
fn a_spoken_year_cut_after_twenty_twenty_takes_its_last_word() {
    // The head tagged DATE = october first twenty twenty and left "six" outside.
    let rows = [(O, b(Class::Date), false, 1), (2, i(Class::Date), false, 0), (O, i(Class::Date), false, 0),
        (O, i(Class::Date), false, 0), (1, O, false, 0)];
    assert_eq!(render("october first, twenty twenty six", &rows), "October 1, 2026.");
    let tokens = head_tokens("october first, twenty twenty six");
    let mut decisions = decide(&tokens, &logits(&rows), &profile(HeadTier::Desktop).full, false).unwrap();
    guard(&tokens, &mut decisions);
    repair_spans(&tokens, &mut decisions);
    assert_eq!(decisions[4].span, BioLabel::I(Class::Date));
    // A YEAR span alone.
    assert_eq!(
        render("back in twenty twenty six", &[(O, O, false, 0), (O, O, false, 0), (O, b(Class::Year), false, 0),
            (O, i(Class::Year), false, 0), (1, O, false, 0)]),
        "Back in 2026.",
    );
    // "twenty twenty" followed by something that is not a unit digit stays as tagged.
    assert_eq!(
        render("october first, twenty twenty please", &[(O, b(Class::Date), false, 1), (2, i(Class::Date), false, 0),
            (O, i(Class::Date), false, 0), (O, i(Class::Date), false, 0), (1, O, false, 0)]),
        "October 1, 2020 please.",
    );
}

#[test]
fn spans_never_merge_across_the_recognizers_own_period() {
    // Micro writes dotted spoken numbers: "V three. one dot nine". The head's
    // VERSION span must not fuse "three. one" into 31; the words stay as said.
    let text = "V three. one dot nine";
    let rows = [(O, b(Class::Version), false, 2), (O, i(Class::Version), false, 0), (O, i(Class::Version), false, 0),
        (O, i(Class::Version), false, 0), (1, i(Class::Version), false, 0)];
    let out = render(text, &rows);
    assert!(!out.contains("31") && !out.contains("3.1.9") || out.contains("three."), "{out}");
    assert_eq!(out, "V three. One dot nine.");
    // CARDINAL "one. five" must not become 15.
    let out = render("pick one. five more", &[(O, O, false, 0), (O, b(Class::Cardinal), false, 0),
        (O, i(Class::Cardinal), false, 0), (1, O, false, 0)]);
    assert!(!out.contains("15"), "{out}");
    // Without the recognizer's period the spoken version still renders. (This
    // renderer reads "point" between version parts; "dot" stays spoken.)
    assert_eq!(
        render("upgrade to version three point one point nine", &[(O, O, false, 0), (O, O, false, 0),
            (O, b(Class::Version), false, 0), (O, i(Class::Version), false, 0), (O, i(Class::Version), false, 0),
            (O, i(Class::Version), false, 0), (O, i(Class::Version), false, 0), (1, i(Class::Version), false, 0)]),
        "Upgrade to version 3.1.9.",
    );
    assert_eq!(
        render("install v three point one point nine", &[(O, O, false, 0), (O, b(Class::Version), false, 0),
            (O, i(Class::Version), false, 0), (O, i(Class::Version), false, 0), (O, i(Class::Version), false, 0),
            (O, i(Class::Version), false, 0), (1, i(Class::Version), false, 0)]),
        "Install v3.1.9.",
    );
}

#[test]
fn a_standalone_v_before_a_number_gets_no_period() {
    let tokens = head_tokens("V three dot one dot nine");
    let rows = [(1, O, false, 2), (O, O, false, 0), (O, O, false, 0), (O, O, false, 0), (O, O, false, 0), (1, O, false, 0)];
    let mut decisions = decide(&tokens, &logits(&rows), &profile(HeadTier::Desktop).full, false).unwrap();
    repair_spans(&tokens, &mut decisions);
    assert_eq!(decisions[0].mark, Mark::None);
    // The recognizer's own "V." stays; a "v" before a word keeps the head's period.
    let tokens = head_tokens("V. three");
    let mut decisions = decide(&tokens, &logits(&[(1, O, false, 2), (1, O, false, 0)]), &profile(HeadTier::Desktop).full, false).unwrap();
    repair_spans(&tokens, &mut decisions);
    assert_eq!(decisions[0].mark, Mark::Period);
    let tokens = head_tokens("plan v done");
    let mut decisions = decide(&tokens, &logits(&[(O, O, false, 0), (1, O, false, 0), (1, O, false, 0)]), &profile(HeadTier::Desktop).full, false).unwrap();
    repair_spans(&tokens, &mut decisions);
    assert_eq!(decisions[1].mark, Mark::Period);
}

#[test]
fn pounds_stay_money_only_with_a_currency_cue() {
    let money = [(O, O, false, 0), (O, O, false, 0), (O, b(Class::Money), false, 0), (1, i(Class::Money), false, 0)];
    let spans = |text: &str| {
        let tokens = head_tokens(text);
        let mut decisions = decide(&tokens, &logits(&money), &profile(HeadTier::Desktop).full, false).unwrap();
        guard(&tokens, &mut decisions);
        repair_spans(&tokens, &mut decisions);
        decisions.iter().map(|d| d.span).collect::<Vec<_>>()
    };
    // A weight: only the number is a written form.
    assert_eq!(spans("it weighs ten pounds")[2..], [BioLabel::B(Class::Cardinal), BioLabel::O]);
    assert_eq!(render("it weighs ten pounds", &money), "It weighs 10 pounds.");
    // A price keeps its MONEY span. This renderer never guesses the pound
    // sign (`numbers::money` writes only $ and €), so "ten pounds" is
    // "10 pounds" either way: the Python renderer's "£10" for a weight cannot happen.
    assert_eq!(spans("it costs ten pounds")[2..], [BioLabel::B(Class::Money), BioLabel::I(Class::Money)]);
    assert_eq!(render("it costs ten pounds", &money), "It costs 10 pounds.");
    // Dollars never needed a cue.
    assert_eq!(spans("it weighs ten dollars")[2..], [BioLabel::B(Class::Money), BioLabel::I(Class::Money)]);
    assert_eq!(render("it weighs ten dollars", &money), "It weighs $10.");
}

#[test]
fn plain_numbers_still_combine_with_spoken_units() {
    assert_eq!(
        render("about 25 percent", &[(O, O, false, 0), (O, b(Class::Percent), false, 0), (1, i(Class::Percent), false, 0)]),
        "About 25%.",
    );
}

#[test]
fn non_english_text_is_left_to_the_rules() {
    let vocab = Vocab::parse(br#"{"w2i":{"<PAD>":0,"<UNK>":1,"the":2,"we":3,"send":4,"it":5,"to":6,"team":7},"max_words":8000,"total_size":8192}"#).unwrap();
    assert!(english_enough(&head_tokens("we send it to the team"), &vocab));
    assert!(!english_enough(&head_tokens("nosotros enviamos el informe mañana temprano"), &vocab));
    assert!(english_enough(&head_tokens("hola amigo"), &vocab));
}

/// Opt-in check of the real graph through ONNX Runtime, in this process:
/// `SONOJOT_TEST_ORT_LIB=<libonnxruntime> SONOJOT_TEST_FORMAT_HEAD_DIR=<folder with
/// format_head_desktop_int8.onnx, the vocabulary and profiles> cargo test --lib
/// real_format_head -- --ignored --nocapture`
#[test]
#[ignore = "needs ONNX Runtime and the format head files"]
fn real_format_head_runs_text_only_and_keeps_canonical_spans() {
    let (Some(library), Some(directory)) = (std::env::var_os("SONOJOT_TEST_ORT_LIB"), std::env::var_os("SONOJOT_TEST_FORMAT_HEAD_DIR")) else {
        panic!("set SONOJOT_TEST_ORT_LIB and SONOJOT_TEST_FORMAT_HEAD_DIR");
    };
    assert!(ort::init_from(&library).unwrap().with_telemetry(false).commit());
    let head = HeadSelection { tier: HeadTier::Desktop, mode: HeadMode::Auto, speech_model: None, variant: HeadVariant::Phase10 };
    let mut engine = HeadEngine::load(std::path::Path::new(&directory), &head, 4).unwrap();
    let cancel = AtomicBool::new(false);
    // Parity dump against the Python reference (ids, hints, argmax labels).
    if let (Some(texts), Some(dump)) = (std::env::var_os("SONOJOT_TEST_TEXTS"), std::env::var_os("SONOJOT_TEST_DUMP")) {
        let texts: Vec<String> = serde_json::from_slice(&std::fs::read(texts).unwrap()).unwrap();
        let mut rows = Vec::new();
        for text in &texts {
            let tokens = head_tokens(text);
            let logits = engine.run(&tokens).unwrap();
            let arg = |values: &[f32], width: usize, bias: [f32; 3]| -> Vec<usize> {
                values.chunks(width).map(|row| {
                    let row: Vec<f32> = row.iter().enumerate().map(|(k, v)| v + if width == 3 { bias[k] } else { 0.0 }).collect();
                    argmax(&row)
                }).collect()
            };
            rows.push(serde_json::json!({
                "words": tokens.iter().map(|t| t.word.clone()).collect::<Vec<_>>(),
                "ids": tokens.iter().map(|t| engine.vocab().unwrap().encode(&t.word)).collect::<Vec<_>>(),
                "hints": tokens.iter().map(|t| t.hint.to_vec()).collect::<Vec<_>>(),
                "punct": arg(&logits.punct, 5, [0.0; 3]),
                "span": arg(&logits.span, 27, [0.0; 3]),
                "case": arg(&logits.case, 3, [0.0, -0.3, -0.3]),
                "delete_p": logits.delete.chunks(2).map(|row| softmax(row)[1]).collect::<Vec<_>>(),
                "punct_logits": logits.punct.chunks(5).map(|row| row.to_vec()).collect::<Vec<_>>(),
            }));
        }
        std::fs::write(dump, serde_json::to_vec(&rows).unwrap()).unwrap();
    }
    for text in [
        "um so i think we should ship version two point four on may twelfth and uh tell sarah from nasa",
        "hello my name is sam this is a test of local punctuation can you hear me",
        "we released 2024-03-15 and v2.4.1 then python 3.11.2 it costs $15.20 due May 12, 2024",
        "Okay, so the meeting is at 10:30 AM. Call 555 0134 if you're late.",
    ] {
        let started = std::time::Instant::now();
        let prediction = engine.predict(&Document::new(text, &[], &cancel).unwrap(), &[], &cancel).unwrap();
        let elapsed = started.elapsed();
        let mut document = Document::new(text, &[], &cancel).unwrap();
        let mut prediction = prediction;
        let texts: Vec<&str> = document.words.iter().map(|w| w.text).collect();
        document.casing = Some(super::super::Casing {
            probs: prediction.cases.take().unwrap(),
            bounds: super::super::casing::piece_bounds(&texts),
            thresholds: prediction.case_thresholds.unwrap(),
        });
        let output = super::super::finish_prediction(text, Ok(&document), Ok(prediction), &[], &cancel,
            super::super::WrittenFormMode::Model, true).0;
        println!("{elapsed:?}\n  in:  {text}\n  out: {output}");
        for canonical in ["2024-03-15", "v2.4.1", "3.11.2", "$15.20", "May 12, 2024", "10:30 AM", "555 0134"] {
            if text.contains(canonical) {
                assert!(output.contains(canonical), "{canonical} changed: {output}");
            }
        }
    }
}

/// Opt-in: each Granite model's bundled head, in Mode B, on that model's own
/// transcripts (the Python reference dump). `SONOJOT_TEST_ORT_LIB`,
/// `SONOJOT_LIVE_GRANITE_ROOT` (models root with both SonoJot Granite models) and
/// `SONOJOT_TEST_GRANITE_PARITY` (folder with manifest.json).
#[test]
#[ignore = "needs ONNX Runtime, the SonoJot Granite models and the reference transcripts"]
fn real_bundled_heads_format_granite_transcripts_in_mode_b() {
    let (Some(library), Some(root), Some(parity)) = (std::env::var_os("SONOJOT_TEST_ORT_LIB"),
        std::env::var_os("SONOJOT_LIVE_GRANITE_ROOT"), std::env::var_os("SONOJOT_TEST_GRANITE_PARITY")) else {
        panic!("set SONOJOT_TEST_ORT_LIB, SONOJOT_LIVE_GRANITE_ROOT and SONOJOT_TEST_GRANITE_PARITY");
    };
    assert!(ort::init_from(&library).unwrap().with_telemetry(false).commit());
    let manifest: serde_json::Value =
        serde_json::from_slice(&std::fs::read(std::path::Path::new(&parity).join("manifest.json")).unwrap()).unwrap();
    let words = |text: &str| -> Vec<String> {
        text.to_lowercase().split(|c: char| !(c.is_alphanumeric() || c == '\''))
            .filter(|w| !w.is_empty()).map(str::to_owned).collect()
    };
    let cancel = AtomicBool::new(false);
    for (tier, model, name) in [(HeadTier::Desktop, crate::sonojot_models::DESKTOP_EN_V1, "desktop"),
        (HeadTier::Mobile, crate::sonojot_models::MOBILE_EN_V1, "mobile")] {
        let crate::sonojot_models::Route::Bundled { directory, tier: routed } =
            crate::sonojot_models::route(std::path::Path::new(&root), model) else { panic!("{model} bundles a head") };
        assert_eq!(routed, tier);
        let head = HeadSelection { tier, mode: HeadMode::SurfacePreserving, speech_model: Some(model.into()), variant: HeadVariant::Phase10 };
        let mut engine = HeadEngine::load(&directory, &head, 2).unwrap();
        for clip in manifest["tiers"][name]["clips"].as_array().unwrap() {
            let text = clip["beam_sym_fix"].as_str().unwrap();
            let mut document = Document::new(text, &[], &cancel).unwrap();
            let mut prediction = engine.predict(&document, &[], &cancel).unwrap();
            let texts: Vec<&str> = document.words.iter().map(|w| w.text).collect();
            document.casing = Some(super::super::Casing {
                probs: prediction.cases.take().unwrap(),
                bounds: super::super::casing::piece_bounds(&texts),
                thresholds: prediction.case_thresholds.unwrap(),
            });
            let output = super::super::finish_prediction(text, Ok(&document), Ok(prediction), &[], &cancel,
                super::super::WrittenFormMode::Model, true).0;
            println!("{name}\n  asr:  {text}\n  head: {output}");
            // Mode B on read prose changes marks and case at most, never the words.
            assert_eq!(words(&output), words(text), "{name}: {output}");
        }
    }
}

#[test]
fn the_mobile_core_carries_the_same_canonical_guard() {
    assert_eq!(
        include_str!("../canonical.rs"),
        include_str!("../../../../crates/sonojot-core/src/punctuation/canonical.rs"),
        "copy rewrite/src-tauri/src/punctuation/canonical.rs to crates/sonojot-core/src/punctuation/",
    );
}

#[test]
fn the_mobile_core_carries_the_same_format_head_core() {
    assert_eq!(
        include_str!("core.rs"),
        include_str!("../../../../crates/sonojot-core/src/punctuation/format_head/core.rs"),
        "copy rewrite/src-tauri/src/punctuation/format_head/core.rs to crates/sonojot-core/src/punctuation/format_head/",
    );
}

#[test]
fn the_mobile_core_carries_the_same_casing_word_lists() {
    assert_eq!(
        include_str!("../../punctuation_mixed_case.txt"),
        include_str!("../../../../crates/sonojot-core/src/punctuation_mixed_case.txt"),
        "copy rewrite/src-tauri/src/punctuation_mixed_case.txt to crates/sonojot-core/src/",
    );
    assert_eq!(
        include_str!("../../punctuation_function_words.txt"),
        include_str!("../../../../crates/sonojot-core/src/punctuation_function_words.txt"),
        "copy rewrite/src-tauri/src/punctuation_function_words.txt to crates/sonojot-core/src/",
    );
}

#[test]
fn what_the_cleanup_rules_add_is_not_recognizer_punctuation() {
    // The rules capitalise the first word and "I" and add a final period
    // before the head runs: lower-case recognizer text still gets Mode A.
    for prepared in ["Hello my name is sam this is a test.", "I think i'm sure I'll go.", "Send it to SonoJot now."] {
        assert!(!has_surface(prepared), "{prepared}");
    }
    // Real recognizer marks and capitals get Mode B.
    for raw in ["Hello, my name is Sam.", "Is it ready? Yes.", "We met. Then we left.", "Ask Sarah and Tom today."] {
        assert!(has_surface(raw), "{raw}");
    }
    // Decimals and versions are not sentence ends.
    assert!(!has_surface("Pay 4.50 for v2.4.1 today."));
}

#[test]
fn piece_boundary_merge_uses_neutral_logits_for_cut_artefacts_and_protects_names() {
    let cancel = AtomicBool::new(false);
    let text = "Concord. Returned to. Sarah in v2.4. Smith's office.";
    let document = Document::new(text, &[], &cancel).unwrap();
    let tokens = head_tokens(text);
    // Piece starts at "Returned" (word 1), "Sarah" (word 3), and "Smith's".
    let mut bounds = vec![false; document.words.len()];
    bounds[1] = true;
    bounds[3] = true;
    let smith_word = document.words.iter().position(|w| w.text == "Smith's").unwrap();
    bounds[smith_word] = true;
    let piece_starts = token_piece_starts(&document, &tokens, &bounds);
    assert_eq!(piece_starts, [false, true, false, true, false, false, true, false]);
    let neutral_toks = neutral_tokens(&tokens);
    assert!(neutral_toks.iter().all(|t| t.hint[0] == 0.0 && t.hint[3] == 1.0 && t.hint[4] == 0.0));
    assert_eq!(neutral_toks[5].hint[7], 1.0, "written-form bit stays on v2.4.");
    let mut primary = logits(&[(1, O, false, 1); 8]);
    let neutral = logits(&[(O, O, false, 0); 8]);
    merge_piece_boundary_logits(&tokens, &piece_starts, &mut primary, &neutral);
    // Cut-end period logits merged on "Concord." (0) and "to." (2), untouched on "v2.4." (5).
    assert_eq!(argmax(&primary.punct[0..5]), 0);
    assert_eq!(argmax(&primary.punct[10..15]), 0);
    assert_eq!(argmax(&primary.punct[25..30]), 1);
    // Common piece-start "Returned" (1) gets neutral case logits; proper noun "Sarah" (3) keeps primary.
    assert_eq!(argmax(&primary.case[3..6]), 0);
    assert_eq!(argmax(&primary.case[9..12]), 1);
}

#[test]
fn mode_b_repairs_piece_joins_spliced_marks_and_blatant_mid_periods() {
    let cancel = AtomicBool::new(false);
    // 1. False period at piece join (P(.) < 0.25) is removed even on Micro (p_override_punct=1.01),
    //    and the following common word lowers, while a real sentence end (P(.) >= 0.25) stays.
    let text = "Concord. Returned home. Then left.";
    let document = Document::new(text, &[], &cancel).unwrap();
    let tokens = head_tokens(text);
    let piece_starts = [false, true, false, true, false];
    let mut out = Logits::default();
    // Concord: P(none) ~0.95, P(.) ~0.01 -> remove period
    out.punct.extend([4.0, -0.5, -0.5, -0.5, -0.5]);
    // Returned: P(none) ~0.99
    out.punct.extend([4.0, 0.0, 0.0, 0.0, 0.0]);
    // home: P(,) ~0.55, P(.) ~0.35 (>= 0.25) -> keep period
    out.punct.extend([0.0, 1.5, 2.0, 0.0, 0.0]);
    // Then, left
    out.punct.extend([4.0, 0.0, 0.0, 0.0, 0.0]);
    out.punct.extend([0.0, 4.0, 0.0, 0.0, 0.0]);
    out.span.extend(vec![0.0; 5 * SPAN_CLASSES]);
    out.delete.extend(vec![0.0; 5 * 2]);
    // Case: prefer lower everywhere
    for _ in 0..5 {
        out.case.extend([3.0, 0.0, 0.0]);
    }
    let micro = finish_with_boundaries(&document, &tokens, &out, &profile(HeadTier::Micro), true, &piece_starts).unwrap();
    assert_eq!(micro.labels, [Mark::None, Mark::None, Mark::Period, Mark::None, Mark::Period]);
    assert_eq!(micro.cases.unwrap()[1], [1.0, 0.0, 0.0], "positional piece-start common word lowers");

    // 2. Blatant mid-phrase period inside a single piece (P(none) >= 0.85, P(.) <= 0.10) is dropped,
    //    spliced ",." resolves via best mark, and the common word after the removed period lowers.
    let single = "However,. in the. Simple test.";
    let doc2 = Document::new(single, &[], &cancel).unwrap();
    let toks2 = head_tokens(single);
    let mut out2 = Logits::default();
    // However,. -> comma
    out2.punct.extend([0.0, 0.0, 4.0, 0.0, 0.0]);
    // in -> none
    out2.punct.extend([4.0, 0.0, 0.0, 0.0, 0.0]);
    // the. -> P(none) ~0.93, P(.) ~0.02 (below Desktop's 0.95 override, caught by false-period guard)
    out2.punct.extend([3.8, 0.0, 0.0, 0.0, 0.0]);
    // Simple -> none
    out2.punct.extend([4.0, 0.0, 0.0, 0.0, 0.0]);
    // test. -> period
    out2.punct.extend([0.0, 4.0, 0.0, 0.0, 0.0]);
    out2.span.extend(vec![0.0; 5 * SPAN_CLASSES]);
    out2.delete.extend(vec![0.0; 5 * 2]);
    for _ in 0..5 {
        out2.case.extend([3.0, 0.0, 0.0]);
    }
    let pred2 = finish(&doc2, &toks2, &out2, &profile(HeadTier::Desktop), true).unwrap();
    assert_eq!(pred2.labels, [Mark::Comma, Mark::None, Mark::None, Mark::None, Mark::Period]);
    assert_eq!(pred2.cases.unwrap()[3], [1.0, 0.0, 0.0], "common word after removed period lowers");
}

/// Opt-in check of Mode B piece-join repair and false-period removal on real
/// ONNX weights: `SONOJOT_TEST_ORT_LIB=... SONOJOT_TEST_FORMAT_HEAD_DIR=...
/// cargo test --lib real_format_head_repairs_piece_joins -- --ignored --nocapture`
#[test]
#[ignore = "needs ONNX Runtime and the format head files"]
fn real_format_head_repairs_piece_joins() {
    let (Some(library), Some(directory)) = (
        std::env::var_os("SONOJOT_TEST_ORT_LIB"),
        std::env::var_os("SONOJOT_TEST_FORMAT_HEAD_DIR"),
    ) else {
        panic!("set SONOJOT_TEST_ORT_LIB and SONOJOT_TEST_FORMAT_HEAD_DIR");
    };
    assert!(ort::init_from(&library).unwrap().with_telemetry(false).commit());
    let head = HeadSelection {
        tier: HeadTier::Desktop,
        mode: HeadMode::SurfacePreserving,
        speech_model: None,
        variant: HeadVariant::Phase10,
    };
    let mut engine = HeadEngine::load(std::path::Path::new(&directory), &head, 4).unwrap();
    let cancel = AtomicBool::new(false);
    let run = |engine: &mut HeadEngine, segments: &[&str]| -> String {
        let joined = segments.join(" ");
        let mut document = Document::new(&joined, &[], &cancel).unwrap();
        let texts: Vec<&str> = document.words.iter().map(|w| w.text).collect();
        let bounds = if segments.len() > 1 {
            super::super::casing::bounds_for(
                &texts,
                &segments.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>(),
            )
        } else {
            vec![false; texts.len()]
        };
        let mut prediction = engine.predict(&document, &bounds, &cancel).unwrap();
        document.casing = Some(super::super::Casing {
            probs: prediction.cases.take().unwrap(),
            bounds,
            thresholds: prediction.case_thresholds.unwrap(),
        });
        super::super::finish_prediction(
            &joined,
            Ok(&document),
            Ok(prediction),
            &[],
            &cancel,
            super::super::WrittenFormMode::Model,
            true,
        )
        .0
    };

    assert_eq!(
        run(&mut engine, &["Concord.", "Returned to its place amidst the tents."]),
        "Concord returned to its place amidst the tents.",
    );
    assert_eq!(
        run(
            &mut engine,
            &[
                "This outward mutability indicated, and did not more than",
                "Fairly express the various properties of her inner life.",
            ],
        ),
        "This outward mutability indicated, and did not more than fairly express the various properties of her inner life.",
    );
    assert_eq!(
        run(
            &mut engine,
            &[
                "We plan to run field trials.",
                "In Portland, Oregon, and in Tacoma, Washington over the summer.",
            ],
        ),
        "We plan to run field trials in Portland, Oregon, and in Tacoma, Washington over the summer.",
    );
    assert_eq!(
        run(&mut engine, &["I sent the note to.", "Sarah yesterday afternoon."]),
        "I sent the note to Sarah yesterday afternoon.",
    );
    let multi_piece = run(
        &mut engine,
        &[
            "The new billing schedule.",
            "Is ready.",
            "And I wonder if the weekly summary.",
            "Was posted yet.",
            "I was checking whether the.",
            "Billing schedule ran this week.",
            "Before copying it into the ledger.",
            "so I can review the totals and follow up tomorrow.",
        ],
    );
    assert!(multi_piece.contains("billing schedule is ready"), "{multi_piece}");
    assert!(multi_piece.contains("weekly summary was posted yet."), "{multi_piece}");
    assert!(multi_piece.contains("whether the"), "{multi_piece}");
    assert!(multi_piece.contains("into the ledger. So I can review"), "{multi_piece}");
    // Genuine sentence ends across piece joins stay periods instead of becoming run-ons.
    let multi = run(
        &mut engine,
        &[
            "Concord returned to its place amidst the tents.",
            "A new member of the family circle, who instantly attracted my attention, entered the room.",
            "This outward mutability indicated, and did not more than fairly express, the various properties of her inner life.",
        ],
    );
    assert!(multi.contains("amidst the tents. A new member"), "{multi}");
    assert!(multi.contains("entered the room. This outward"), "{multi}");
    assert_eq!(
        run(
            &mut engine,
            &["However,. I. think when we tried it in the. Calendar window today it was slow."],
        ),
        "However, I think when we tried it in the Calendar window today it was slow.",
    );
}

#[test]
fn fhv2_recipe_parsing_enforces_style_and_threshold_guardrails() {
    let valid = br#"{
        "format_head_runtime": {
            "onnx_file": "fhv2_text_dyn_int8.onnx",
            "dev_calibrated_mode_c_profile": {
                "style_id": 0,
                "p_punct_add": 1.01,
                "p_punct_override": 1.01,
                "p_itn": 0.45,
                "p_case_override": 0.98,
                "case_cap_bias": 0.0
            }
        }
    }"#;
    let parsed = parse_fhv2_recipe(valid).unwrap();
    assert_eq!(parsed, Fhv2Thresholds::MODE_C_DEFAULT);

    // Forbidden style_id = 2 MUST be rejected.
    let poisoned = String::from_utf8_lossy(valid).replace("\"style_id\": 0", "\"style_id\": 2");
    assert!(parse_fhv2_recipe(poisoned.as_bytes()).is_err());

    // Wrong onnx_file MUST be rejected.
    let wrong_file = String::from_utf8_lossy(valid).replace("fhv2_text_dyn_int8.onnx", "other.onnx");
    assert!(parse_fhv2_recipe(wrong_file.as_bytes()).is_err());
}

#[test]
fn fhv2_byte_encoding_and_mode_c_decisions_preserve_prose_and_never_delete() {
    let text = "Um, twenty five dollars.";
    let tokens = head_tokens(text);
    assert_eq!(tokens.len(), 4);
    let bytes = encode_fhv2_bytes(&tokens);
    assert_eq!(bytes.len(), 4 * FHV2_BYTE_WIDTH);
    // "um" -> 'u'=117+1=118, 'm'=109+1=110, then zero-padded.
    assert_eq!(&bytes[0..4], &[118, 110, 0, 0]);

    // Even with maximal delete_logits on "Um", FHv2-T Mode C MUST NOT delete.
    // Span logits: "twenty" -> B-MONEY (3) high, "five" -> I-MONEY (16) high, "dollars" -> I-MONEY (16) below p_itn (0.45).
    let mut logits = Logits::default();
    for i in 0..4 {
        let mut p = [0.0f32; PUNCT_CLASSES];
        p[1] = 20.0; // high period logit, still blocked by p_punct_add/override = 1.01
        logits.punct.extend(p);
        let mut s = [0.0f32; SPAN_CLASSES];
        match i {
            1 => s[3] = 8.0,  // B-MONEY (~0.99)
            2 => s[16] = 8.0, // I-MONEY (~0.99)
            3 => s[16] = 2.0, // softmax ~0.22 < p_itn (0.45) -> O
            _ => s[0] = 8.0,
        }
        logits.span.extend(s);
        logits.delete.extend([-10.0f32, 20.0f32]); // extreme delete logit
        logits.case.extend([0.0f32, 0.0, 0.0]);
    }
    let decisions = decide_fhv2_with_boundaries(&tokens, &logits, &Fhv2Thresholds::MODE_C_DEFAULT, &[]).unwrap();
    assert!(decisions.iter().all(|d| !d.delete), "FHv2-T must never delete words");
    assert_eq!(decisions[0].mark, Mark::Comma, "keeps recognizer comma under 1.01 override gate");
    assert_eq!(decisions[1].mark, Mark::None, "does not add mark under 1.01 add gate");
    assert_eq!(decisions[1].span, BioLabel::B(Class::Money));
    assert_eq!(decisions[2].span, BioLabel::I(Class::Money));
    assert_eq!(decisions[3].span, BioLabel::O, "sub-p_itn span is gated off");
}

#[test]
#[ignore = "needs ONNX Runtime and fhv2_text_dyn_int8.onnx + inference_recipe.json"]
fn real_fhv2_formats_numbers_without_deleting_words() {
    let (Some(library), Some(directory)) = (
        std::env::var_os("SONOJOT_TEST_ORT_LIB"),
        std::env::var_os("SONOJOT_TEST_FHV2_DIR"),
    ) else {
        panic!("set SONOJOT_TEST_ORT_LIB and SONOJOT_TEST_FHV2_DIR");
    };
    assert!(ort::init_from(&library).unwrap().with_telemetry(false).commit());
    let head = HeadSelection {
        tier: HeadTier::Micro,
        mode: HeadMode::SurfacePreserving,
        speech_model: None,
        variant: HeadVariant::Fhv2,
    };
    let mut engine = HeadEngine::load(std::path::Path::new(&directory), &head, 4).unwrap();
    let cancel = AtomicBool::new(false);
    let text = "Um, meet John on October first twenty twenty six for twenty five dollars.";
    let mut document = Document::new(text, &[], &cancel).unwrap();
    let mut prediction = engine.predict(&document, &[], &cancel).unwrap();
    assert!(prediction.deletes.as_ref().unwrap().iter().all(|&d| !d));
    let texts: Vec<&str> = document.words.iter().map(|w| w.text).collect();
    document.casing = Some(super::super::Casing {
        probs: prediction.cases.take().unwrap(),
        bounds: super::super::casing::piece_bounds(&texts),
        thresholds: prediction.case_thresholds.unwrap(),
    });
    let output = super::super::finish_prediction(
        text,
        Ok(&document),
        Ok(prediction),
        &[],
        &cancel,
        super::super::WrittenFormMode::Model,
        true,
    )
    .0;
    println!("FHv2-T real output: {output}");
    assert!(output.contains("$25"), "{output}");
    assert!(output.contains("October 1"), "{output}");
    assert!(output.contains("2026"), "{output}");
    assert!(output.starts_with("Um,"), "FHv2-T never deletes words: {output}");
}
