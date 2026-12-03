//! Live meeting transcription windows and capture budgets, shared by the phone recorders.
//!
//! Mirrors `MeetingMath` in `ios/SonoJot/Meetings/MeetingDocument.swift`: PCM is 16 kHz mono in
//! five-minute files, and recognition takes windows of 25–35 s that end at a pause near 30 s.

pub const SAMPLE_RATE: u64 = 16_000;
/// Frames per PCM file (five minutes), so a crash loses at most one open file's tail.
pub const SEGMENT_FRAMES: u64 = SAMPLE_RATE * 300;
pub const MINIMUM_WINDOW: u64 = 25 * SAMPLE_RATE;
pub const MAXIMUM_WINDOW: u64 = 35 * SAMPLE_RATE;
const TARGET_WINDOW: u64 = 30 * SAMPLE_RATE;
/// Free space to require before recording: two hours of 16-bit PCM, the compressed copy and
/// headroom for the journal, with both copies present while encoding.
pub const REQUIRED_FREE_BYTES: u64 = 16_000 * 2 * 7_200 + 4_000 * 7_200 + 64 * 1_024 * 1_024;

/// Frames for the next recognition window, or `None` while too little audio is in and the span is
/// still open. `pause_ends` are VAD speech-end frames relative to the window start; the one nearest
/// 30 s within 25–35 s wins, else the window takes all it may (35 s, or the rest of a closed span).
pub fn window_frames(available: u64, closed: bool, pause_ends: &[u64]) -> Option<u64> {
    if available < MAXIMUM_WINDOW && !closed {
        return None;
    }
    let limit = available.min(MAXIMUM_WINDOW);
    if limit == 0 {
        return None;
    }
    Some(
        pause_ends
            .iter()
            .copied()
            .filter(|&end| (MINIMUM_WINDOW..=limit).contains(&end))
            // The first of equally near pauses, as Swift's `min(by:)` keeps.
            .min_by_key(|&end| end.abs_diff(TARGET_WINDOW))
            .unwrap_or(limit),
    )
}

/// Frames of a PCM span already covered by transcript segments ending at `last_segment_end` seconds.
pub fn processed_frames(span_start_seconds: f64, span_frames: u64, last_segment_end: Option<f64>) -> u64 {
    let end = last_segment_end.unwrap_or(0.0);
    let covered = ((end - span_start_seconds) * SAMPLE_RATE as f64).round().max(0.0) as u64;
    covered.min(span_frames)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_wait_for_audio_and_prefer_a_pause_near_thirty_seconds() {
        let s = SAMPLE_RATE;
        assert_eq!(window_frames(20 * s, false, &[]), None);
        assert_eq!(window_frames(0, true, &[]), None);
        assert_eq!(window_frames(10 * s, true, &[]), Some(10 * s));
        assert_eq!(window_frames(40 * s, false, &[]), Some(35 * s));
        assert_eq!(window_frames(40 * s, false, &[26 * s, 31 * s, 34 * s]), Some(31 * s));
        // Pauses outside 25 s .. the limit are ignored.
        assert_eq!(window_frames(40 * s, false, &[10 * s, 36 * s]), Some(35 * s));
        assert_eq!(window_frames(28 * s, true, &[27 * s, 29 * s]), Some(27 * s));
        // Ties keep the earlier pause.
        assert_eq!(window_frames(40 * s, false, &[29 * s, 31 * s]), Some(29 * s));
    }

    #[test]
    fn processed_frames_clamp_to_the_span() {
        assert_eq!(processed_frames(300.0, 4_800_000, None), 0);
        assert_eq!(processed_frames(300.0, 4_800_000, Some(301.5)), 24_000);
        assert_eq!(processed_frames(300.0, 16_000, Some(400.0)), 16_000);
        assert_eq!(processed_frames(300.0, 16_000, Some(200.0)), 0);
    }

    #[test]
    fn free_space_matches_ios() {
        assert_eq!(REQUIRED_FREE_BYTES, 326_308_864);
    }
}
