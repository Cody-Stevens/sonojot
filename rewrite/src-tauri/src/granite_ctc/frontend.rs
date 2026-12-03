//! Granite audio frontend: the soft-knee "speech sweetener" DSP, then a
//! 512-point log-mel filterbank with deltas and two-frame stacking.
//!
//! Mirrors `dsp_speech_sweetener` (sprint11_exp11d_mel_sweetener.py) and
//! `GraniteNumpyFrontend.extract_features` (granite_frontend.py) for one mono
//! 16 kHz clip. Features match the NumPy reference to better than 1e-4.

use super::Error;

pub(crate) const SAMPLE_RATE: usize = 16_000;

/// 80 Hz second-order Butterworth high-pass at 16 kHz, as SciPy writes it:
/// `signal.butter(2, 80 / 8000, btype="highpass", output="sos")`.
const HIGHPASS: [f64; 6] = [
    0.978_030_479_206_559_9,
    -1.956_060_958_413_119_9,
    0.978_030_479_206_559_9,
    1.0,
    -1.955_578_240_315_035_2,
    0.956_543_676_511_203_1,
];

/// `soft_knee_speech_sweetener_v1` stage parameters (inference_recipe.json).
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Sweetener {
    pub target_dbfs: f64,
    pub max_gain_db: f64,
    pub threshold_dbfs: f32,
    pub ratio: f32,
    pub knee_db: f32,
    pub limiter_knee: f32,
    pub limiter_ceiling: f32,
}

impl Default for Sweetener {
    fn default() -> Self {
        Self {
            target_dbfs: -23.0,
            max_gain_db: 24.0,
            threshold_dbfs: -18.0,
            ratio: 2.5,
            knee_db: 6.0,
            limiter_knee: 0.72,
            limiter_ceiling: 0.98,
        }
    }
}

impl Sweetener {
    pub(crate) fn apply(&self, input: &[f32]) -> Vec<f32> {
        let n = input.len();
        if n < 32 {
            return input.to_vec();
        }
        // 1. High-pass, transposed direct form II in f64 like scipy.signal.sosfilt.
        let [b0, b1, b2, _, a1, a2] = HIGHPASS;
        let (mut z0, mut z1) = (0.0f64, 0.0f64);
        let mut y: Vec<f32> = input
            .iter()
            .map(|&x| {
                let x = f64::from(x);
                let out = b0 * x + z0;
                z0 = b1 * x - a1 * out + z1;
                z1 = b2 * x - a2 * out;
                out as f32
            })
            .collect();

        // 2. Speech-gated RMS over the loudest 60% of 20 ms frames.
        let frame = (0.020 * SAMPLE_RATE as f64).round() as usize;
        let frames = n / frame;
        let active_rms = if frames >= 2 {
            let mut power: Vec<f32> = y[..frames * frame]
                .chunks_exact(frame)
                .map(|chunk| mean_f32(chunk.iter().map(|v| v * v)))
                .collect();
            let top = ((0.60 * frames as f64).ceil() as usize).max(1);
            power.sort_by(|a, b| b.total_cmp(a));
            (mean_f32(power[..top].iter().copied()) + 1e-12).sqrt()
        } else {
            (mean_f32(y.iter().map(|v| v * v)) + 1e-12).sqrt()
        };
        if f64::from(active_rms) < 1e-6 {
            return y;
        }

        // 3. AGC towards -23 dBFS, at most +24 dB.
        let target = 10f64.powf(self.target_dbfs / 20.0);
        let ceiling = 10f64.powf(self.max_gain_db / 20.0);
        let gain = (target / f64::from(active_rms)).min(ceiling) as f32;
        for value in &mut y {
            *value *= gain;
        }

        // 4. Soft-knee compressor on a smoothed 10 ms RMS envelope.
        let hop = (0.010 * SAMPLE_RATE as f64).round() as usize;
        let blocks = n.div_ceil(hop).max(1);
        let block_rms: Vec<f32> = (0..blocks)
            .map(|block| {
                let start = block * hop;
                let end = (start + hop).min(n);
                // Zero padding past the end counts towards the mean.
                let sum: f32 = sum_f32(y[start..end].iter().map(|v| v * v));
                (sum / hop as f32 + 1e-12).sqrt()
            })
            .collect();
        let envelope: Vec<f32> = if blocks >= 3 {
            (0..blocks)
                .map(|k| {
                    let before = block_rms[k.saturating_sub(1)];
                    let after = block_rms[(k + 1).min(blocks - 1)];
                    // np.convolve flips the kernel; it is symmetric.
                    before * 0.25 + block_rms[k] * 0.5 + after * 0.25
                })
                .collect()
        } else {
            block_rms
        };
        let half = 0.5 * self.knee_db;
        let slope = 1.0 / self.ratio - 1.0;
        let gains: Vec<f32> = envelope
            .iter()
            .map(|&level| {
                let db = 20.0 * level.max(1e-8).log10();
                let reduction = if db >= self.threshold_dbfs + half {
                    slope * (db - self.threshold_dbfs)
                } else if db > self.threshold_dbfs - half {
                    let into = db - self.threshold_dbfs + half;
                    slope * (into * into) / (2.0 * self.knee_db)
                } else {
                    0.0
                };
                10f32.powf(reduction / 20.0)
            })
            .collect();
        if blocks > 1 {
            // np.interp over block centres, flat beyond the first and last.
            let centre = |k: usize| (k as f64 + 0.5) * hop as f64;
            let mut block = 0usize;
            for (index, value) in y.iter_mut().enumerate() {
                let x = index as f32 as f64;
                let g = if x <= centre(0) {
                    f64::from(gains[0])
                } else if x >= centre(blocks - 1) {
                    f64::from(gains[blocks - 1])
                } else {
                    while centre(block + 1) < x {
                        block += 1;
                    }
                    let (x0, x1) = (centre(block), centre(block + 1));
                    let (g0, g1) = (f64::from(gains[block]), f64::from(gains[block + 1]));
                    g0 + (x - x0) * (g1 - g0) / (x1 - x0)
                };
                *value *= g as f32;
            }
        } else {
            for value in &mut y {
                *value *= gains[0];
            }
        }

        // 5. C1 tanh soft limiter: identity below the knee, asymptotic to the ceiling.
        let headroom = self.limiter_ceiling - self.limiter_knee;
        for value in &mut y {
            let magnitude = value.abs();
            if magnitude > self.limiter_knee {
                let limited = self.limiter_knee + headroom * ((magnitude - self.limiter_knee) / headroom).tanh();
                *value = limited.copysign(*value);
            }
        }
        y
    }
}

fn sum_f32(values: impl Iterator<Item = f32>) -> f32 {
    // Accumulate in f64: NumPy's pairwise f32 sum is closer to this than a
    // naive f32 running sum.
    values.map(f64::from).sum::<f64>() as f32
}

fn mean_f32(values: impl ExactSizeIterator<Item = f32>) -> f32 {
    let count = values.len().max(1);
    (values.map(f64::from).sum::<f64>() / count as f64) as f32
}

/// The frontend's fixed geometry and assets.
pub(crate) struct Frontend {
    pub n_fft: usize,
    pub hop: usize,
    pub mels: usize,
    pub floor_db: f32,
    pub stacking: usize,
    /// Hann window zero-padded to `n_fft` (window_padded.npy).
    window: Vec<f32>,
    /// `[n_fft / 2 + 1, mels]` row-major (mel_fb.npy).
    filterbank: Vec<f32>,
    fft: Fft,
}

/// Stacked features: `frames` rows of `width` values.
pub(crate) struct Features {
    pub data: Vec<f32>,
    pub frames: usize,
    pub width: usize,
}

impl Frontend {
    pub(crate) fn new(
        n_fft: usize,
        hop: usize,
        mels: usize,
        floor_db: f32,
        stacking: usize,
        window: Vec<f32>,
        filterbank: Vec<f32>,
    ) -> Result<Self, Error> {
        let bins = n_fft / 2 + 1;
        if !n_fft.is_power_of_two()
            || n_fft < 64
            || hop == 0
            || mels == 0
            || stacking == 0
            || window.len() != n_fft
            || filterbank.len() != bins * mels
            || !(0.0..=40.0).contains(&floor_db)
        {
            return Err(Error::Assets("frontend geometry"));
        }
        Ok(Self {
            n_fft,
            hop,
            mels,
            floor_db,
            stacking,
            window,
            filterbank,
            fft: Fft::new(n_fft),
        })
    }

    pub(crate) fn width(&self) -> usize {
        2 * self.mels * self.stacking
    }

    /// Log-mel + delta features, stacked `stacking` frames at a time.
    pub(crate) fn features(&self, audio: &[f32]) -> Features {
        let width = self.width();
        let mel_frames = audio.len() / self.hop;
        let frames = self.stacking * mel_frames.div_ceil(self.stacking);
        if frames == 0 {
            return Features {
                data: Vec::new(),
                frames: 0,
                width,
            };
        }
        let needed = (frames - 1) * self.hop + 1;
        let length = audio.len().max(needed);
        let pad = self.n_fft / 2;
        // Centre padding reflects the (zero-extended) clip, like torch.stft.
        let sample = |index: isize| -> f32 {
            let position = reflect(index - pad as isize, length);
            audio.get(position).copied().unwrap_or(0.0)
        };
        let bins = self.n_fft / 2 + 1;
        let mut logmel = vec![0f32; frames * self.mels];
        let mut real = vec![0f64; self.n_fft];
        let mut imag = vec![0f64; self.n_fft];
        let mut power = vec![0f32; bins];
        for frame in 0..frames {
            let start = (frame * self.hop) as isize;
            for (k, value) in real.iter_mut().enumerate() {
                *value = f64::from(sample(start + k as isize) * self.window[k]);
            }
            imag.fill(0.0);
            self.fft.run(&mut real, &mut imag);
            for (bin, value) in power.iter_mut().enumerate() {
                *value = (real[bin] * real[bin] + imag[bin] * imag[bin]) as f32;
            }
            let row = &mut logmel[frame * self.mels..(frame + 1) * self.mels];
            for (mel, out) in row.iter_mut().enumerate() {
                let mut energy = 0f64;
                for (bin, p) in power.iter().enumerate() {
                    energy += f64::from(*p) * f64::from(self.filterbank[bin * self.mels + mel]);
                }
                *out = (energy as f32).max(1e-10).log10();
            }
        }
        let peak = logmel.iter().copied().fold(f32::NEG_INFINITY, f32::max);
        let floor = peak - self.floor_db;
        for value in &mut logmel {
            *value = value.max(floor) * 0.25 + 1.0;
        }
        // Rows of [log-mel, delta] per frame, `stacking` frames per output row.
        let per_frame = 2 * self.mels;
        let mut data = vec![0f32; frames * per_frame];
        for frame in 0..frames {
            let previous = &logmel[frame.saturating_sub(1) * self.mels..][..self.mels];
            let next = &logmel[(frame + 1).min(frames - 1) * self.mels..][..self.mels];
            let row = &mut data[frame * per_frame..(frame + 1) * per_frame];
            row[..self.mels].copy_from_slice(&logmel[frame * self.mels..(frame + 1) * self.mels]);
            for mel in 0..self.mels {
                row[self.mels + mel] = 0.5 * (next[mel] - previous[mel]);
            }
        }
        Features {
            data,
            frames: frames / self.stacking,
            width,
        }
    }
}

/// numpy `pad(mode="reflect")` index for any offset, including pads longer
/// than the signal (repeated reflection).
fn reflect(index: isize, length: usize) -> usize {
    if length <= 1 {
        return 0;
    }
    let period = 2 * (length as isize - 1);
    let mut position = index.rem_euclid(period);
    if position >= length as isize {
        position = period - position;
    }
    position as usize
}

/// Iterative radix-2 complex FFT (f64).
struct Fft {
    size: usize,
    cos: Vec<f64>,
    sin: Vec<f64>,
    reverse: Vec<usize>,
}

impl Fft {
    fn new(size: usize) -> Self {
        let bits = size.trailing_zeros();
        let reverse = (0..size).map(|i| i.reverse_bits() >> (usize::BITS - bits)).collect();
        let angle = |k: usize| -2.0 * std::f64::consts::PI * k as f64 / size as f64;
        Self {
            size,
            cos: (0..size / 2).map(|k| angle(k).cos()).collect(),
            sin: (0..size / 2).map(|k| angle(k).sin()).collect(),
            reverse,
        }
    }

    fn run(&self, real: &mut [f64], imag: &mut [f64]) {
        let n = self.size;
        for i in 0..n {
            let j = self.reverse[i];
            if i < j {
                real.swap(i, j);
                imag.swap(i, j);
            }
        }
        let mut length = 2;
        while length <= n {
            let step = n / length;
            for start in (0..n).step_by(length) {
                for k in 0..length / 2 {
                    let (wr, wi) = (self.cos[k * step], self.sin[k * step]);
                    let (a, b) = (start + k, start + k + length / 2);
                    let tr = real[b] * wr - imag[b] * wi;
                    let ti = real[b] * wi + imag[b] * wr;
                    real[b] = real[a] - tr;
                    imag[b] = imag[a] - ti;
                    real[a] += tr;
                    imag[a] += ti;
                }
            }
            length *= 2;
        }
    }
}

/// A little-endian float32, C-order `.npy` array.
pub(crate) fn read_npy_f32(bytes: &[u8]) -> Result<(Vec<usize>, Vec<f32>), Error> {
    let bad = || Error::Assets("npy array");
    if bytes.len() < 10 || &bytes[..6] != b"\x93NUMPY" {
        return Err(bad());
    }
    let (header_len, offset) = match bytes[6] {
        1 => (u16::from_le_bytes([bytes[8], bytes[9]]) as usize, 10),
        2 | 3 if bytes.len() >= 12 => (u32::from_le_bytes(bytes[8..12].try_into().unwrap()) as usize, 12),
        _ => return Err(bad()),
    };
    let header = std::str::from_utf8(bytes.get(offset..offset + header_len).ok_or_else(bad)?).map_err(|_| bad())?;
    if !header.contains("'descr': '<f4'") || !header.contains("'fortran_order': False") {
        return Err(bad());
    }
    let shape_text = header
        .split("'shape': (")
        .nth(1)
        .and_then(|rest| rest.split(')').next())
        .ok_or_else(bad)?;
    let shape: Vec<usize> = shape_text
        .split(',')
        .map(str::trim)
        .filter(|part| !part.is_empty())
        .map(|part| part.parse().map_err(|_| bad()))
        .collect::<Result<_, _>>()?;
    let count: usize = shape.iter().product();
    let data = &bytes[offset + header_len..];
    if data.len() != count * 4 {
        return Err(bad());
    }
    let values: Vec<f32> = data
        .chunks_exact(4)
        .map(|b| f32::from_le_bytes(b.try_into().unwrap()))
        .collect();
    if values.iter().any(|v| !v.is_finite()) {
        return Err(bad());
    }
    Ok((shape, values))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fft_matches_a_direct_dft() {
        let n = 64;
        let fft = Fft::new(n);
        let input: Vec<f64> = (0..n).map(|i| ((i * 7 % 13) as f64 - 6.0) * 0.1).collect();
        let (mut re, mut im) = (input.clone(), vec![0.0; n]);
        fft.run(&mut re, &mut im);
        for k in 0..n {
            let (mut sr, mut si) = (0.0, 0.0);
            for (t, x) in input.iter().enumerate() {
                let a = -2.0 * std::f64::consts::PI * (k * t) as f64 / n as f64;
                sr += x * a.cos();
                si += x * a.sin();
            }
            assert!((sr - re[k]).abs() < 1e-9 && (si - im[k]).abs() < 1e-9, "{k}");
        }
    }

    #[test]
    fn reflect_matches_numpy() {
        // np.pad(np.arange(4), 6, mode="reflect")
        let expected = [0, 1, 2, 3, 2, 1, 0, 1, 2, 3, 2, 1, 0, 1, 2, 3];
        let got: Vec<usize> = (-6..10).map(|i| reflect(i, 4)).collect();
        assert_eq!(got, expected);
    }

    #[test]
    fn sweetener_levels_quiet_speech_and_limits_peaks() {
        // -33.5 dBFS lifts to -23 dBFS, below the compressor's knee.
        let tone: Vec<f32> = (0..16_000).map(|i| 0.03 * (i as f32 * 0.07).sin()).collect();
        let out = Sweetener::default().apply(&tone);
        let rms = |x: &[f32]| (x.iter().map(|v| v * v).sum::<f32>() / x.len() as f32).sqrt();
        let level = 20.0 * rms(&out[4000..12000]).log10();
        assert!((-24.5..=-21.5).contains(&level), "{level}");
        let loud: Vec<f32> = (0..16_000).map(|i| 0.99 * (i as f32 * 0.07).sin().signum()).collect();
        assert!(Sweetener::default().apply(&loud).iter().all(|v| v.abs() < 0.98));
        assert_eq!(Sweetener::default().apply(&[0.5; 10]), vec![0.5; 10]);
    }

    #[test]
    fn npy_reader_checks_dtype_and_shape() {
        let mut bytes = b"\x93NUMPY\x01\x00".to_vec();
        let header = "{'descr': '<f4', 'fortran_order': False, 'shape': (2, 3), }";
        let padded = format!("{header:<118}\n");
        bytes.extend((padded.len() as u16).to_le_bytes());
        bytes.extend(padded.as_bytes());
        for v in 0..6 {
            bytes.extend((v as f32).to_le_bytes());
        }
        let (shape, values) = read_npy_f32(&bytes).unwrap();
        assert_eq!(shape, [2, 3]);
        assert_eq!(values[5], 5.0);
        assert!(read_npy_f32(&bytes[..bytes.len() - 4]).is_err());
        assert!(read_npy_f32(&String::from_utf8_lossy(&bytes).replace("<f4", "<f8").into_bytes()).is_err());
    }
}
