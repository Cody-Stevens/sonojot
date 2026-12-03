//! Versioned meeting documents shared by mobile capture and desktop interchange.
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MeetingDocument {
    pub schema_version: u32,
    pub id: String,
    pub created_at: String,
    pub updated_at: String,
    pub duration_seconds: f64,
    pub source: Source,
    pub stems: Vec<Stem>,
    pub title: String,
    pub title_user_edited: bool,
    pub transcription_model: Option<String>,
    pub recognition_completeness: RecognitionCompleteness,
    pub audio_outages: Vec<AudioOutage>,
    pub segments: Vec<Segment>,
    pub speakers: Vec<Speaker>,
    pub notes: Option<Notes>,
    pub audio: Option<Audio>,
    pub deleted: bool,
    pub group_updated_at: GroupUpdatedAt,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Source {
    IphoneMic,
    Import,
    IphoneScreenCapture,
    Desktop,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Stem {
    Mixed,
    Mic,
    Others,
}
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RecognitionCompleteness {
    Complete,
    Incomplete,
}

// Wire-compatible with AudioOutage in the desktop domain; no desktop dependency.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AudioOutage {
    pub source: String,
    pub start_seconds: f64,
    pub end_seconds: f64,
    pub reason: String,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Segment {
    pub start_seconds: f64,
    pub end_seconds: f64,
    pub speaker: Option<String>,
    pub raw: String,
    pub text: String,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Speaker {
    pub label: String,
    pub name: String,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Notes {
    pub markdown: String,
    pub preset: String,
    pub model: String,
    pub generated_at: String,
    pub user_edited: bool,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Audio {
    pub codec: String,
    pub bytes: u64,
    pub sha256: String,
    pub duration_seconds: f64,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GroupUpdatedAt {
    pub title: String,
    pub speakers: String,
    pub notes: String,
    pub text: String,
}

fn hex(value: &str, length: usize) -> bool {
    value.len() == length
        && value
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}

// Accept the UTC subset of RFC 3339, including fractional seconds and +00:00.
fn timestamp(value: &str) -> bool {
    let Some(body) = value
        .strip_suffix('Z')
        .or_else(|| value.strip_suffix("+00:00"))
    else {
        return false;
    };
    let b = body.as_bytes();
    if b.len() < 19
        || b[4] != b'-'
        || b[7] != b'-'
        || b[10] != b'T'
        || b[13] != b':'
        || b[16] != b':'
    {
        return false;
    }
    if !b[..19]
        .iter()
        .enumerate()
        .all(|(i, c)| [4, 7, 10, 13, 16].contains(&i) || c.is_ascii_digit())
    {
        return false;
    }
    if b.len() > 19 && (b[19] != b'.' || b.len() == 20 || !b[20..].iter().all(u8::is_ascii_digit)) {
        return false;
    }
    let number = |a, b| body[a..b].parse::<u32>().unwrap_or(u32::MAX);
    let year = number(0, 4);
    let month = number(5, 7);
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let days = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if leap {
                29
            } else {
                28
            }
        }
        _ => 0,
    };
    (1..=days).contains(&number(8, 10))
        && number(11, 13) < 24
        && number(14, 16) < 60
        && number(17, 19) < 60
}

impl MeetingDocument {
    pub fn parse(json: &str) -> Result<Self, String> {
        let value: Self = serde_json::from_str(json).map_err(|e| e.to_string())?;
        value.validate()?;
        Ok(value)
    }

    pub fn to_json(&self) -> Result<String, String> {
        self.validate()?;
        serde_json::to_string_pretty(self).map_err(|e| e.to_string())
    }

    pub fn validate(&self) -> Result<(), String> {
        let ensure = |ok, message: &str| if ok { Ok(()) } else { Err(message.to_owned()) };
        ensure(
            self.schema_version == 1,
            "Unsupported meeting schemaVersion",
        )?;
        ensure(
            hex(&self.id, 32),
            "Meeting id must be 32 lowercase hex characters",
        )?;
        for date in [
            &self.created_at,
            &self.updated_at,
            &self.group_updated_at.title,
            &self.group_updated_at.speakers,
            &self.group_updated_at.notes,
            &self.group_updated_at.text,
        ] {
            ensure(timestamp(date), "Meeting timestamps must be RFC 3339 UTC")?;
        }
        ensure(
            self.duration_seconds.is_finite() && self.duration_seconds >= 0.0,
            "Invalid meeting duration",
        )?;
        ensure(
            self.stems == [Stem::Mixed]
                || (self.stems.len() == 2
                    && self.stems.contains(&Stem::Mic)
                    && self.stems.contains(&Stem::Others)),
            "Expected mixed or mic/others stems",
        )?;
        let range = |start: f64, end: f64| {
            start.is_finite()
                && end.is_finite()
                && start >= 0.0
                && end >= start
                && end <= self.duration_seconds + 0.001
        };
        let labels: HashSet<_> = self.speakers.iter().map(|s| &s.label).collect();
        ensure(
            labels.len() == self.speakers.len() && labels.iter().all(|s| !s.trim().is_empty()),
            "Speaker labels must be unique and nonempty",
        )?;
        let mut previous_end = 0.0;
        for segment in &self.segments {
            ensure(
                range(segment.start_seconds, segment.end_seconds)
                    && segment.start_seconds + 0.000_001 >= previous_end,
                "Segments must be ordered, nonoverlapping and within duration",
            )?;
            ensure(
                segment.speaker.as_ref().is_none_or(|s| labels.contains(s)),
                "Unknown speaker label",
            )?;
            previous_end = segment.end_seconds;
        }
        for outage in &self.audio_outages {
            ensure(
                range(outage.start_seconds, outage.end_seconds)
                    && !outage.source.is_empty()
                    && !outage.reason.is_empty(),
                "Invalid audio outage",
            )?;
        }
        if let Some(notes) = &self.notes {
            ensure(timestamp(&notes.generated_at), "Invalid notes timestamp")?;
        }
        if let Some(audio) = &self.audio {
            ensure(
                !audio.codec.is_empty()
                    && audio.bytes > 0
                    && hex(&audio.sha256, 64)
                    && audio.duration_seconds.is_finite()
                    && audio.duration_seconds >= 0.0,
                "Invalid audio metadata",
            )?;
        }
        Ok(())
    }

    /// Appends recognition or edits published fields without rewriting prior raw recognition.
    pub fn validate_update(&self, previous: &Self) -> Result<(), String> {
        self.validate()?;
        if self.id != previous.id
            || self.created_at != previous.created_at
            || self.source != previous.source
            || self.stems != previous.stems
        {
            return Err("Meeting identity and source are immutable".into());
        }
        if previous.deleted && !self.deleted {
            return Err("Cannot resurrect a tombstone or remove raw recognition".into());
        }
        // Deletion erases the transcript payload while retaining the identity tombstone.
        if self.deleted && self.segments.is_empty() {
            return Ok(());
        }
        if self.segments.len() < previous.segments.len() {
            return Err("Cannot remove raw recognition from a live meeting".into());
        }
        for (old, new) in previous.segments.iter().zip(&self.segments) {
            if old.raw != new.raw
                || old.start_seconds != new.start_seconds
                || old.end_seconds != new.end_seconds
            {
                return Err("Raw recognition and its timing are immutable".into());
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const FIXTURE: &str = include_str!("../fixtures/meeting.json");
    #[test]
    fn fixture_round_trip() {
        let doc = MeetingDocument::parse(FIXTURE).unwrap();
        assert_eq!(
            doc,
            MeetingDocument::parse(&doc.to_json().unwrap()).unwrap()
        );
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(FIXTURE).unwrap(),
            serde_json::to_value(doc).unwrap()
        );
    }
    #[test]
    fn raw_is_append_only_but_text_and_title_are_editable() {
        let old = MeetingDocument::parse(FIXTURE).unwrap();
        let mut doc = old.clone();
        doc.segments[0].text = "Edited text".into();
        doc.title = "Edited title".into();
        doc.validate_update(&old).unwrap();
        doc.segments[0].raw.push('!');
        assert!(doc.validate_update(&old).is_err());
        doc = old.clone();
        doc.segments.clear();
        assert!(doc.validate_update(&old).is_err());
    }
    #[test]
    fn rejects_invalid_documents() {
        for (field, value) in [
            ("schemaVersion", serde_json::json!(2)),
            ("id", serde_json::json!("../bad")),
            ("durationSeconds", serde_json::json!(-1)),
            ("createdAt", serde_json::json!("2026-02-30T10:00:00Z")),
            ("updatedAt", serde_json::json!("2026-11-08T10:00:00-06:00")),
            ("stems", serde_json::json!(["mic"])),
        ] {
            let mut json: serde_json::Value = serde_json::from_str(FIXTURE).unwrap();
            json[field] = value;
            assert!(
                MeetingDocument::parse(&json.to_string()).is_err(),
                "{field}"
            );
        }
        let mut doc = MeetingDocument::parse(FIXTURE).unwrap();
        doc.segments[0].end_seconds = f64::NAN;
        assert!(doc.to_json().is_err());
        assert!(!timestamp("2026-11-08T24:00:00Z"));
        assert!(timestamp("2024-02-29T10:00:00.123+00:00"));
    }
    #[test]
    fn rejects_unknown_fields_and_resurrection() {
        assert!(MeetingDocument::parse(&FIXTURE.replacen("{", "{\"futureField\":1,", 1)).is_err());
        let mut old = MeetingDocument::parse(FIXTURE).unwrap();
        let doc = old.clone();
        old.deleted = true;
        assert!(doc.validate_update(&old).is_err());
    }

    #[test]
    fn deletion_erases_payload_without_reusing_identity() {
        let old = MeetingDocument::parse(FIXTURE).unwrap();
        let mut deleted = old.clone();
        deleted.deleted = true;
        deleted.segments.clear();
        deleted.audio = None;
        deleted.notes = None;
        deleted.validate_update(&old).unwrap();
        assert!(old.validate_update(&deleted).is_err());
        assert_eq!(
            deleted,
            MeetingDocument::parse(&deleted.to_json().unwrap()).unwrap()
        );
    }

    #[test]
    fn notes_and_speaker_names_round_trip_without_changing_raw() {
        let old = MeetingDocument::parse(FIXTURE).unwrap();
        let mut doc = old.clone();
        doc.speakers.push(Speaker {
            label: "1".into(),
            name: "Dana".into(),
        });
        doc.segments[0].speaker = Some("1".into());
        doc.notes = Some(Notes {
            markdown: "A note.".into(),
            preset: "summary".into(),
            model: "local".into(),
            generated_at: doc.updated_at.clone(),
            user_edited: true,
        });
        doc.validate_update(&old).unwrap();
        assert_eq!(
            doc,
            MeetingDocument::parse(&doc.to_json().unwrap()).unwrap()
        );
        doc.segments[0].speaker = Some("unknown".into());
        assert!(doc.validate().is_err());
    }
}
