//! Time-based assignment and overlap-aware DER. Times are seconds; IDs are local to each input.
use super::Turn;
use std::collections::{BTreeMap, BTreeSet};

fn validate(turns: &[Turn]) -> Result<(), String> {
    if turns
        .iter()
        .any(|t| !t.start.is_finite() || !t.end.is_finite() || t.start < 0.0 || t.end <= t.start)
    {
        return Err(
            "Speaker turns require finite, nonnegative times and positive durations.".into(),
        );
    }
    Ok(())
}

/// Sum each speaker's overlapping time, merging duplicate/overlapping turns first.
/// Ties prefer the speaker first heard, then the lower ID. No overlap uses the
/// nearest turn at most one second away, with the same tie rule.
pub fn assign(segments: &[(f64, f64)], turns: &[Turn]) -> Result<Vec<Option<usize>>, String> {
    validate(turns)?;
    let mut speakers: BTreeMap<usize, Vec<(f64, f64)>> = BTreeMap::new();
    for t in turns {
        speakers
            .entry(t.speaker)
            .or_default()
            .push((t.start, t.end));
    }
    let mut speakers: Vec<_> = speakers.into_iter().collect();
    for (_, spans) in &mut speakers {
        spans.sort_by(|a, b| a.0.total_cmp(&b.0));
        let mut merged: Vec<(f64, f64)> = Vec::new();
        for &(a, b) in spans.iter() {
            if let Some(last) = merged.last_mut().filter(|last| a <= last.1) {
                last.1 = last.1.max(b);
            } else {
                merged.push((a, b));
            }
        }
        *spans = merged;
    }
    speakers.sort_by(|a, b| a.1[0].0.total_cmp(&b.1[0].0).then(a.0.cmp(&b.0)));
    segments
        .iter()
        .map(|&(start, end)| {
            if !start.is_finite() || !end.is_finite() || start < 0.0 || end < start {
                return Err("Invalid transcript time range.".into());
            }
            let mut best = None;
            let mut overlap = 0.0;
            let mut nearest = None;
            let mut distance = f64::INFINITY;
            for (speaker, spans) in &speakers {
                let amount: f64 = spans
                    .iter()
                    .map(|&(a, b)| (end.min(b) - start.max(a)).max(0.0))
                    .sum();
                if amount > overlap {
                    overlap = amount;
                    best = Some(*speaker);
                }
                let gap = spans
                    .iter()
                    .map(|&(a, b)| (a - end).max(start - b).max(0.0))
                    .fold(f64::INFINITY, f64::min);
                if gap < distance {
                    distance = gap;
                    nearest = Some(*speaker);
                }
            }
            Ok(best.or_else(|| if distance <= 1.0 { nearest } else { None }))
        })
        .collect()
}

#[derive(Debug, Default, PartialEq)]
pub struct DerScore {
    pub missed: f64,
    pub false_alarm: f64,
    pub confusion: f64,
    pub reference: f64,
    /// Undefined if the scored region contains no reference speech.
    pub rate: Option<f64>,
}

/// Exact interval integration with overlap included, one-to-one optimal speaker
/// mapping, and a collar radius on both sides of every reference turn boundary.
/// Only [start,end] is scored; use the annotated region for partial references.
pub fn der(
    reference: &[Turn],
    hypothesis: &[Turn],
    collar: f64,
    start: f64,
    end: f64,
) -> Result<DerScore, String> {
    validate(reference)?;
    validate(hypothesis)?;
    if !collar.is_finite()
        || collar < 0.0
        || !start.is_finite()
        || !end.is_finite()
        || start < 0.0
        || end <= start
    {
        return Err("Invalid DER region or collar.".into());
    }
    let ids = |turns: &[Turn]| {
        turns
            .iter()
            .map(|t| t.speaker)
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect::<Vec<_>>()
    };
    let refs = ids(reference);
    let hyps = ids(hypothesis);
    let n = refs.len().max(hyps.len());
    if n > 256 {
        return Err("DER supports at most 256 distinct speakers per input.".into());
    }
    let mut weights = vec![vec![0.0; n]; n];
    // Sweep boundaries once instead of rescanning every turn at every boundary.
    // Counts preserve duplicate turns without counting one speaker twice.
    let mut events: Vec<(f64, u8, usize, i32)> = Vec::new();
    let mut interval = |a: f64, b: f64, kind: u8, speaker: usize| {
        let a = a.clamp(start, end);
        let b = b.clamp(start, end);
        if b > a {
            events.push((a, kind, speaker, 1));
            events.push((b, kind, speaker, -1));
        }
    };
    for t in reference {
        interval(t.start, t.end, 0, refs.binary_search(&t.speaker).unwrap());
    }
    for t in hypothesis {
        interval(t.start, t.end, 1, hyps.binary_search(&t.speaker).unwrap());
    }
    for t in reference {
        for boundary in [t.start, t.end] {
            interval(boundary - collar, boundary + collar, 2, 0);
        }
    }
    events.sort_by(|a, b| a.0.total_cmp(&b.0));
    let mut counts = [BTreeMap::<usize, i32>::new(), BTreeMap::new()];
    let mut excluded = 0;
    let mut result = DerScore::default();
    let mut common = 0.0;
    let mut previous = start;
    for (time, kind, speaker, change) in events {
        let duration = time - previous;
        if excluded == 0 && duration > 0.0 {
            let r = &counts[0];
            let h = &counts[1];
            result.reference += duration * r.len() as f64;
            result.missed += duration * r.len().saturating_sub(h.len()) as f64;
            result.false_alarm += duration * h.len().saturating_sub(r.len()) as f64;
            common += duration * r.len().min(h.len()) as f64;
            for &a in r.keys() {
                for &b in h.keys() {
                    weights[a][b] += duration;
                }
            }
        }
        previous = time;
        if kind == 2 {
            excluded += change;
        } else {
            let active = &mut counts[kind as usize];
            let count = active.entry(speaker).or_default();
            *count += change;
            if *count == 0 {
                active.remove(&speaker);
            }
        }
    }
    result.confusion = (common - maximum_assignment(&weights)).max(0.0);
    if result.reference > 0.0 {
        result.rate =
            Some((result.missed + result.false_alarm + result.confusion) / result.reference);
    }
    Ok(result)
}

// Hungarian assignment, minimizing negated overlap; dummy rows/columns allow
// unequal speaker counts. O(n^3), unlike permutation enumeration.
fn maximum_assignment(weights: &[Vec<f64>]) -> f64 {
    let n = weights.len();
    let mut u = vec![0.0; n + 1];
    let mut v = vec![0.0; n + 1];
    let mut p = vec![0; n + 1];
    let mut way = vec![0; n + 1];
    for i in 1..=n {
        p[0] = i;
        let mut j0 = 0;
        let mut min = vec![f64::INFINITY; n + 1];
        let mut used = vec![false; n + 1];
        loop {
            used[j0] = true;
            let i0 = p[j0];
            let mut delta = f64::INFINITY;
            let mut j1 = 0;
            for j in 1..=n {
                if !used[j] {
                    let cost = -weights[i0 - 1][j - 1] - u[i0] - v[j];
                    if cost < min[j] {
                        min[j] = cost;
                        way[j] = j0;
                    }
                    if min[j] < delta {
                        delta = min[j];
                        j1 = j;
                    }
                }
            }
            for j in 0..=n {
                if used[j] {
                    u[p[j]] += delta;
                    v[j] -= delta;
                } else {
                    min[j] -= delta;
                }
            }
            j0 = j1;
            if p[j0] == 0 {
                break;
            }
        }
        loop {
            let previous = way[j0];
            p[j0] = p[previous];
            j0 = previous;
            if j0 == 0 {
                break;
            }
        }
    }
    (1..=n).map(|j| weights[p[j] - 1][j - 1]).sum()
}

#[cfg(test)]
mod tests {
    use super::*;
    fn t(start: f64, end: f64, speaker: usize) -> Turn {
        Turn {
            start,
            end,
            speaker,
        }
    }
    #[test]
    fn assignment_overlap_ties_nearest_and_unlabelled() {
        let turns = [
            t(3.0, 4.0, 0),
            t(0.0, 1.0, 7),
            t(1.0, 2.0, 7),
            t(0.5, 1.5, 7),
        ];
        assert_eq!(
            assign(
                &[(0.0, 4.0), (2.0, 3.0), (4.9, 5.0), (5.01, 6.0), (2.0, 4.0)],
                &turns
            )
            .unwrap(),
            vec![Some(7), Some(7), Some(0), None, Some(0)]
        );
        assert_eq!(assign(&[(0.0, 1.0)], &[]).unwrap(), vec![None]);
        assert_eq!(
            assign(&[(0.0, 1.0)], &[t(2.0, 3.0, 9)]).unwrap(),
            vec![Some(9)]
        );
    }
    #[test]
    fn der_permutation_and_overlapping_speech_are_exact() {
        let r = [t(0.0, 2.0, 0), t(1.0, 3.0, 1)];
        let h = [t(0.0, 2.0, 5), t(1.0, 3.0, 9)];
        assert_eq!(
            der(&r, &h, 0.0, 0.0, 3.0).unwrap(),
            DerScore {
                reference: 4.0,
                rate: Some(0.0),
                ..Default::default()
            }
        );
    }
    #[test]
    fn der_separates_miss_false_alarm_and_confusion() {
        let r = [t(0.0, 2.0, 0), t(2.0, 4.0, 1)];
        let h = [t(1.0, 3.0, 7), t(3.0, 5.0, 8)];
        assert_eq!(
            der(&r, &h, 0.0, 0.0, 5.0).unwrap(),
            DerScore {
                missed: 1.0,
                false_alarm: 1.0,
                confusion: 1.0,
                reference: 4.0,
                rate: Some(0.75)
            }
        );
    }
    #[test]
    fn der_collar_excludes_reference_edges_and_partial_region() {
        let r = [t(1.0, 3.0, 0)];
        let h = [t(0.8, 3.2, 1), t(5.0, 6.0, 1)];
        let score = der(&r, &h, 0.25, 0.0, 4.0).unwrap();
        assert_eq!(score.reference, 1.5);
        assert_eq!(score.rate, Some(0.0));
    }
    #[test]
    fn der_unequal_counts_duplicates_and_empty_reference() {
        let r = [t(0.0, 2.0, 0), t(0.0, 2.0, 0)];
        let h = [t(0.0, 2.0, 0), t(0.0, 2.0, 1)];
        let score = der(&r, &h, 0.0, 0.0, 2.0).unwrap();
        assert_eq!(score.reference, 2.0);
        assert_eq!(score.false_alarm, 2.0);
        assert_eq!(score.rate, Some(1.0));
        let score = der(&[], &h, 0.0, 0.0, 2.0).unwrap();
        assert_eq!(score.rate, None);
        assert_eq!(score.false_alarm, 4.0);
        assert_eq!(der(&r, &[], 0.0, 0.0, 2.0).unwrap().rate, Some(1.0));
    }
    #[test]
    fn assignment_is_global_not_greedy() {
        assert_eq!(maximum_assignment(&[vec![10.0, 9.0], vec![9.0, 0.0]]), 18.0);
    }
    #[test]
    fn rejects_invalid_times() {
        assert!(assign(&[(0.0, 1.0)], &[t(f64::NAN, 1.0, 0)]).is_err());
        assert!(assign(&[(2.0, 1.0)], &[]).is_err());
        assert!(der(&[], &[], -0.25, 0.0, 1.0).is_err());
    }
}
