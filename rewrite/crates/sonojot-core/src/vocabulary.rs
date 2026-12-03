use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct VocabularyEntry {
    #[serde(default)]
    pub kind: VocabularyKind,
    pub id: String,
    pub heard: String,
    pub written: String,
    pub enabled: bool,
    #[serde(default)]
    pub aliases: Vec<String>,
    #[serde(default)]
    pub context: Vec<String>,
    /// Optional scope for the structured cleanup trial, e.g. "model
    /// discussion". An entry with a non-empty scope is an explicit user
    /// confirmation applied only where surrounding words support it.
    #[serde(default)]
    pub scope: Option<String>,
}

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum VocabularyKind {
    #[default]
    Replace,
    Hint,
}

/// The same explicit vocabulary snapshot used at desktop capture start.
#[derive(Clone, Default)]
pub struct VocabularySnapshot {
    pub vocabulary: Vec<crate::cleanup::Vocabulary>,
    pub confirmed: Vec<crate::structured_clean::VocabularyEntry>,
}

impl VocabularySnapshot {
    pub fn from_entries(entries: Vec<VocabularyEntry>) -> Self {
        use crate::structured_clean::{VocabularyEntry as ConfirmedEntry, VocabularyProvenance, VocabularyStatus};
        let mut snapshot = Self::default();
        for entry in entries.into_iter().filter(|entry| entry.enabled) {
            if let Some(scope) = entry.scope.as_deref().map(str::trim)
                .filter(|scope| !scope.is_empty() && entry.kind != VocabularyKind::Hint)
            {
                snapshot.confirmed.push(ConfirmedEntry {
                    id: Some(entry.id.clone()), canonical: entry.written.clone(),
                    aliases: vec![entry.heard.clone()], scope: scope.into(),
                    status: VocabularyStatus::Confirmed,
                    provenance: VocabularyProvenance::ExplicitUserConfirmation,
                });
            }
            snapshot.vocabulary.push(crate::cleanup::Vocabulary {
                kind: entry.kind, aliases: entry.aliases, heard: entry.heard,
                written: entry.written, enabled: true, context: entry.context,
            });
        }
        snapshot
    }

    pub fn from_json(json: &str) -> Result<Self, serde_json::Error> {
        serde_json::from_str(json).map(Self::from_entries)
    }
}
