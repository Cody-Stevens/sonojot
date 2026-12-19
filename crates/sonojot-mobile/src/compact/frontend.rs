//! 16 kHz log-mel frontend matching web-pipeline/src/asr/global-frontend.ts.
use rustfft::{num_complex::Complex64, FftPlanner};
use std::f64::consts::TAU;

fn mel_hz(mel: f64) -> f64 {
    if mel < 15.0 {
        mel * 1000.0 / 15.0
    } else {
        1000.0 * 6.4_f64.powf((mel - 15.0) / 27.0)
    }
}

fn filters() -> Vec<Vec<(usize, f64)>> {
    let max = 15.0 + 27.0 * 8.0_f64.ln() / 6.4_f64.ln();
    let edge = |i: usize| mel_hz(i as f64 * max / 129.0);
    (0..128)
        .map(|band| {
            let (left, center, right) = (edge(band), edge(band + 1), edge(band + 2));
            (0..257)
                .filter_map(|bin| {
                    let hz = bin as f64 * 16000.0 / 512.0;
                    let height = ((hz - left) / (center - left)).min((right - hz) / (right - center));
                    (height > 0.0).then_some((bin, 2.0 * height / (right - left)))
                })
                .collect()
        })
        .collect()
}

pub(super) fn features(audio: &[f32]) -> Vec<f32> {
    let frames = audio.len() / 160;
    let mut seed = audio.len() as u32;
    let mut uniform = || {
        seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
        (seed as f64 + 1.0) / 4294967296.0
    };
    let mut previous = 0.0;
    let mut padded = vec![0.0f32; audio.len() + 400];
    for (i, &sample) in audio.iter().enumerate() {
        let noise = (-2.0 * uniform().ln()).sqrt() * (TAU * uniform()).cos();
        let current = sample as f64 + 1e-5 * noise;
        padded[200 + i] = (current - 0.97 * previous) as f32;
        previous = current;
    }
    let hann = (0..400)
        .map(|i| (0.5 - 0.5 * (TAU * i as f64 / 399.0).cos()) as f32)
        .collect::<Vec<_>>();
    let fft = FftPlanner::new().plan_fft_forward(512);
    let mut scratch = vec![Complex64::default(); fft.get_inplace_scratch_len()];
    let mut spectrum = [Complex64::default(); 512];
    let mut power = [0f32; 257];
    let filters = filters();
    let mut features = vec![0f32; frames * 128];
    for (frame, row) in features.chunks_exact_mut(128).enumerate() {
        spectrum.fill(Complex64::default());
        for n in 0..400 {
            spectrum[n].re = padded[frame * 160 + n] as f64 * hann[n] as f64;
        }
        fft.process_with_scratch(&mut spectrum, &mut scratch);
        for (bin, x) in power.iter_mut().enumerate() {
            *x = spectrum[bin].norm_sqr() as f32;
        }
        for (band, weights) in filters.iter().enumerate() {
            let energy: f64 = weights.iter().map(|&(bin, w)| w * power[bin] as f64).sum();
            row[band] = (energy + 2.0_f64.powi(-24)).ln() as f32;
        }
    }
    for band in 0..128 {
        let values = features[band..].iter().step_by(128).map(|&x| x as f64);
        let mean = values.clone().sum::<f64>() / frames as f64;
        let variance = values.map(|x| (x - mean).powi(2)).sum::<f64>() / (frames - 1) as f64;
        let scale = variance.sqrt() + 1e-5;
        for x in features[band..].iter_mut().step_by(128) {
            *x = ((*x as f64 - mean) / scale) as f32;
        }
    }
    features
}
