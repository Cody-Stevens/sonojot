//! The phone vocabulary file: import, validation, merge and the recognition word list.
//!
//! Mirrors `ios/SonoJot/Vocabulary/VocabularyImport.swift` so Android and iOS accept, reject and
//! merge the same files with the same messages. Unknown fields on an entry survive every edit.
use regex::Regex;
use serde_json::{Map, Value};
use std::{collections::HashMap, collections::HashSet, sync::OnceLock};

pub const BYTE_LIMIT: usize = 1_048_576;
pub const ENTRY_LIMIT: usize = 2_000;
pub const RECOGNITION_TERM_LIMIT: usize = 230;

/// Fields with a typed meaning; anything else on an entry is kept as is.
pub const KNOWN_FIELDS: [&str; 9] = ["id", "kind", "heard", "written", "enabled", "aliases", "context", "scope", "editedAt"];
const UNREADABLE: &str =
    "Choose a desktop vocabulary.json file or settings JSON with a vocabulary array. Nothing was imported.";

/// One entry in the desktop schema plus the phone's `editedAt` ordering field.
#[derive(Clone, Debug, PartialEq)]
pub struct Entry {
    pub id: String,
    pub kind: String,
    pub heard: String,
    pub written: String,
    pub enabled: bool,
    pub aliases: Vec<String>,
    pub context: Vec<String>,
    pub scope: Option<String>,
    pub edited_at: Option<f64>,
    pub extra: Map<String, Value>,
}

impl Entry {
    fn from_value(value: Value) -> Result<Self, String> {
        let Value::Object(mut object) = value else { return Err(UNREADABLE.into()) };
        let mut take = |key: &str| object.remove(key);
        let string = |value: Option<Value>| match value {
            Some(Value::String(text)) => Ok(text),
            _ => Err(UNREADABLE.to_owned()),
        };
        let optional_string = |value: Option<Value>| match value {
            None | Some(Value::Null) => Ok(None),
            Some(Value::String(text)) => Ok(Some(text)),
            _ => Err(UNREADABLE.to_owned()),
        };
        let strings = |value: Option<Value>| match value {
            None | Some(Value::Null) => Ok(Vec::new()),
            Some(Value::Array(items)) => items
                .into_iter()
                .map(|item| match item {
                    Value::String(text) => Ok(text),
                    _ => Err(UNREADABLE.to_owned()),
                })
                .collect(),
            _ => Err(UNREADABLE.to_owned()),
        };
        let id = string(take("id"))?;
        let kind = optional_string(take("kind"))?.unwrap_or_else(|| "replace".into());
        let heard = string(take("heard"))?;
        let written = string(take("written"))?;
        let enabled = match take("enabled") {
            Some(Value::Bool(enabled)) => enabled,
            _ => return Err(UNREADABLE.into()),
        };
        let aliases = strings(take("aliases"))?;
        let context = strings(take("context"))?;
        let scope = optional_string(take("scope"))?;
        let edited_at = match take("editedAt") {
            None | Some(Value::Null) => None,
            Some(Value::Number(n)) => n.as_f64(),
            _ => return Err(UNREADABLE.into()),
        };
        Ok(Self { id, kind, heard, written, enabled, aliases, context, scope, edited_at, extra: object })
    }

    fn to_value(&self) -> Value {
        let mut object = self.extra.clone();
        object.insert("id".into(), self.id.clone().into());
        object.insert("kind".into(), self.kind.clone().into());
        object.insert("heard".into(), self.heard.clone().into());
        object.insert("written".into(), self.written.clone().into());
        object.insert("enabled".into(), self.enabled.into());
        object.insert("aliases".into(), self.aliases.clone().into());
        object.insert("context".into(), self.context.clone().into());
        if let Some(scope) = &self.scope {
            object.insert("scope".into(), scope.clone().into());
        }
        if let Some(edited) = self.edited_at.and_then(serde_json::Number::from_f64) {
            object.insert("editedAt".into(), Value::Number(edited));
        }
        Value::Object(object)
    }
}

/// Reads a desktop `vocabulary.json` (`{schemaVersion: 1, entries}`), desktop settings JSON
/// (`vocabulary` or `settings.vocabulary`) or a bare entry array, then validates it.
pub fn decode(json: &str) -> Result<Vec<Entry>, String> {
    if json.len() > BYTE_LIMIT {
        return Err("Vocabulary must be smaller than 1 MB. Nothing was imported.".into());
    }
    let value: Value = serde_json::from_str(json).map_err(|_| UNREADABLE.to_owned())?;
    let list = match value {
        Value::Object(mut object) => {
            if object.contains_key("entries") {
                if object.get("schemaVersion").and_then(Value::as_i64) != Some(1) {
                    return Err("This vocabulary version is not supported. Nothing was imported.".into());
                }
                object.remove("entries")
            } else {
                match object.remove("vocabulary") {
                    Some(Value::Null) | None => object
                        .remove("settings")
                        .and_then(|settings| match settings {
                            Value::Object(mut settings) => settings.remove("vocabulary"),
                            _ => None,
                        }),
                    words => words,
                }
            }
        }
        array @ Value::Array(_) => Some(array),
        _ => None,
    };
    let Some(Value::Array(items)) = list else { return Err(UNREADABLE.into()) };
    let entries = items.into_iter().map(Entry::from_value).collect::<Result<Vec<_>, _>>()?;
    validate(&entries)?;
    Ok(entries)
}

/// The saved phone file: a JSON array of entries, as the keyboard and `Cleaner` read it.
pub fn encode(entries: &[Entry]) -> Result<String, String> {
    serde_json::to_string(&Value::Array(entries.iter().map(Entry::to_value).collect()))
        .map_err(|error| error.to_string())
}

/// Parses a saved phone file (an entry array) without the import fallbacks.
pub fn parse_saved(json: &str) -> Result<Vec<Entry>, String> {
    let value: Value = serde_json::from_str(json).map_err(|_| UNREADABLE.to_owned())?;
    let Value::Array(items) = value else { return Err(UNREADABLE.into()) };
    let entries = items.into_iter().map(Entry::from_value).collect::<Result<Vec<_>, _>>()?;
    validate(&entries)?;
    Ok(entries)
}

pub struct Merge {
    pub entries: Vec<Entry>,
    pub added: u32,
    pub updated: u32,
}

impl Merge {
    pub fn summary(&self) -> String {
        format!("Added {}, updated {}", self.added, self.updated)
    }
}

/// Adds new entries and replaces changed ones by `id`. Importing identical content changes nothing.
pub fn merge(incoming: Vec<Entry>, current: Vec<Entry>, now: f64) -> Result<Merge, String> {
    validate(&incoming)?;
    validate(&current)?;
    let mut positions: HashMap<String, usize> =
        current.iter().enumerate().map(|(i, e)| (e.id.clone(), i)).collect();
    let mut result = current;
    let (mut added, mut updated) = (0, 0);
    for mut entry in incoming {
        if let Some(&position) = positions.get(&entry.id) {
            let mut previous = result[position].clone();
            let mut extra = previous.extra.clone();
            extra.extend(std::mem::take(&mut entry.extra));
            entry.extra = extra;
            // Desktop exports have no edit timestamp.
            previous.edited_at = None;
            entry.edited_at = None;
            if previous != entry {
                entry.edited_at = Some(now);
                result[position] = entry;
                updated += 1;
            }
        } else {
            entry.edited_at = Some(now);
            positions.insert(entry.id.clone(), result.len());
            result.push(entry);
            added += 1;
        }
    }
    validate(&result)?;
    if encode(&result)?.len() > BYTE_LIMIT {
        return Err("The merged vocabulary exceeds 1 MB. Nothing was imported.".into());
    }
    Ok(Merge { entries: result, added, updated })
}

fn control() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| Regex::new(r"[\p{Cc}\p{Cf}]").expect("control regex"))
}

fn alias_shape() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| Regex::new(r"^[\p{L}\p{N}](?:[\p{L}\p{N} .-]*[\p{L}\p{N}])?$").expect("alias regex"))
}

fn context_shape() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| Regex::new(r"^[\p{L}\p{M}\p{N}]+$").expect("context regex"))
}

/// 1–4 words of letters, numbers, spaces, dots or hyphens, up to 250 bytes.
pub fn valid_alias(value: &str) -> bool {
    value.len() <= 250 && value.split_whitespace().count() <= 4 && alias_shape().is_match(value)
}

pub fn validate(entries: &[Entry]) -> Result<(), String> {
    fn require(condition: bool, message: &str) -> Result<(), String> {
        if condition { Ok(()) } else { Err(message.into()) }
    }
    require(entries.len() <= ENTRY_LIMIT, "Vocabulary is limited to 2,000 entries. Nothing was removed.")?;
    let mut ids = HashSet::new();
    for entry in entries {
        require(
            !entry.id.is_empty()
                && entry.id.len() <= 128
                && entry.id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'),
            "An entry has an invalid identifier. Nothing was saved.",
        )?;
        require(ids.insert(entry.id.as_str()), "Duplicate entry identifiers found. Nothing was saved.")?;
        require(matches!(entry.kind.as_str(), "replace" | "hint"), "An entry uses an unsupported kind. Nothing was saved.")?;
        for text in [&entry.heard, &entry.written] {
            require(
                !text.trim().is_empty() && text.len() <= 4096 && !control().is_match(text),
                "Enter both Heard and Written forms without control characters (up to 4,096 bytes).",
            )?;
        }
        require(
            entry.aliases.len() <= 32 && entry.context.len() <= 32,
            "Use at most 32 aliases and 32 context words per entry.",
        )?;
        require(
            entry.aliases.iter().all(|a| valid_alias(a)),
            "Each alias needs 1–4 words, letters, numbers, spaces, dots or hyphens (up to 250 bytes).",
        )?;
        require(
            entry.context.iter().all(|c| c.len() <= 128 && context_shape().is_match(c)),
            "Near words need only letters or numbers, up to 128 bytes each.",
        )?;
        if let Some(scope) = &entry.scope {
            require(
                scope.len() <= 1024 && !control().is_match(scope),
                "Keep Topic within 1,024 bytes without control characters.",
            )?;
        }
        if entry.kind == "hint" {
            require(
                entry.heard == entry.written && entry.aliases.is_empty() && entry.context.is_empty() && entry.scope.is_none(),
                "A hint needs identical Heard and Written forms, without aliases or context rules.",
            )?;
        }
    }
    Ok(())
}

/// Spoken forms for recognition boosting, most recently edited first, deduplicated without case.
/// Replacements and topic rules still belong to cleanup.
pub fn recognition_terms(entries: &[Entry], limit: usize) -> Vec<String> {
    let mut order: Vec<_> = entries.iter().enumerate().collect();
    order.sort_by(|(li, l), (ri, r)| {
        let (lhs, rhs) = (l.edited_at.unwrap_or(0.0), r.edited_at.unwrap_or(0.0));
        rhs.partial_cmp(&lhs).unwrap_or(std::cmp::Ordering::Equal).then(li.cmp(ri))
    });
    let mut seen = HashSet::new();
    let mut terms = Vec::new();
    for (_, entry) in order.into_iter().filter(|(_, e)| e.enabled) {
        for term in std::iter::once(&entry.heard).chain(&entry.aliases) {
            let text = term.trim();
            if text.is_empty() || text.len() > 250 || !seen.insert(text.to_lowercase()) {
                continue;
            }
            terms.push(text.to_owned());
            if terms.len() == limit {
                return terms;
            }
        }
    }
    terms
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(id: &str, heard: &str, written: &str) -> String {
        format!(r#"{{"id":"{id}","heard":"{heard}","written":"{written}","enabled":true}}"#)
    }

    #[test]
    fn reads_all_three_desktop_shapes() {
        let one = entry("a", "sono jot", "SonoJot");
        for json in [
            format!(r#"{{"schemaVersion":1,"entries":[{one}]}}"#),
            format!(r#"{{"vocabulary":[{one}]}}"#),
            format!(r#"{{"settings":{{"vocabulary":[{one}]}}}}"#),
            format!("[{one}]"),
        ] {
            let entries = decode(&json).unwrap();
            assert_eq!(entries.len(), 1);
            assert_eq!(entries[0].kind, "replace");
            assert_eq!(entries[0].written, "SonoJot");
        }
    }

    #[test]
    fn rejects_unsupported_versions_and_bad_entries_with_the_ios_messages() {
        assert!(decode(r#"{"schemaVersion":2,"entries":[]}"#).unwrap_err().contains("version is not supported"));
        assert_eq!(decode(r#"{"other":1}"#).unwrap_err(), UNREADABLE);
        assert!(decode(&format!("[{},{}]", entry("a", "x", "y"), entry("a", "z", "w")))
            .unwrap_err()
            .starts_with("Duplicate"));
        assert!(decode(&format!("[{}]", entry("bad id", "x", "y"))).unwrap_err().contains("invalid identifier"));
        assert!(decode(r#"[{"id":"h","kind":"hint","heard":"a","written":"b","enabled":true}]"#)
            .unwrap_err()
            .starts_with("A hint"));
        assert!(decode(&"x".repeat(BYTE_LIMIT + 1)).unwrap_err().contains("1 MB"));
    }

    #[test]
    fn aliases_and_near_words_follow_the_ios_rules() {
        assert!(valid_alias("Sono Jot"));
        assert!(valid_alias("v2.1-beta"));
        assert!(!valid_alias("one two three four five"));
        assert!(!valid_alias(" leading"));
        assert!(!valid_alias("trailing."));
        assert!(!valid_alias("semi;colon"));
        let bad_context = r#"[{"id":"c","heard":"a","written":"b","enabled":true,"context":["two words"]}]"#;
        assert!(decode(bad_context).unwrap_err().starts_with("Near words"));
    }

    #[test]
    fn merge_is_idempotent_and_keeps_unknown_fields() {
        let current = parse_saved(r#"[{"id":"a","heard":"x","written":"X","enabled":true,"color":"green","editedAt":5}]"#).unwrap();
        let same = decode(&format!("[{}]", entry("a", "x", "X"))).unwrap();
        let merged = merge(same, current.clone(), 10.0).unwrap();
        assert_eq!((merged.added, merged.updated), (0, 0));
        assert_eq!(merged.entries[0].edited_at, Some(5.0));

        let incoming = decode(&format!("[{},{}]", entry("a", "x", "Ex"), entry("b", "y", "Y"))).unwrap();
        let merged = merge(incoming, current, 10.0).unwrap();
        assert_eq!(merged.summary(), "Added 1, updated 1");
        assert_eq!(merged.entries[0].extra.get("color"), Some(&Value::from("green")));
        assert_eq!(merged.entries[0].edited_at, Some(10.0));
        let saved = encode(&merged.entries).unwrap();
        let reread = parse_saved(&saved).unwrap();
        assert_eq!(reread, merged.entries);
        // Cleaner reads the same file.
        assert_eq!(crate::vocabulary::VocabularySnapshot::from_json(&saved).unwrap().vocabulary.len(), 2);
    }

    #[test]
    fn recognition_terms_put_recent_edits_first_and_skip_duplicates() {
        let entries = parse_saved(
            r#"[{"id":"old","heard":"Alpha","written":"A","enabled":true,"aliases":["beta"]},
                {"id":"new","heard":"gamma","written":"G","enabled":true,"aliases":["ALPHA"],"editedAt":9},
                {"id":"off","heard":"delta","written":"D","enabled":false}]"#,
        )
        .unwrap();
        assert_eq!(recognition_terms(&entries, 230), ["gamma", "ALPHA", "beta"]);
        assert_eq!(recognition_terms(&entries, 1), ["gamma"]);
    }
}
