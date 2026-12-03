//! Native runtime for SonoJot's Granite CTC speech models (SonoJot Desktop Live
//! EN v1 and SonoJot Mobile EN v1).
//!
//! One clip runs through four stages, each matching the Python reference that
//! produced the release (`granite_frontend.py`, `sprint11_exp11d_mel_sweetener.py`,
//! `sprint7_oracles_beam_lm.py`, Sprint 21A `lm_yield_decoder.py`):
//!
//! 1. the soft-knee speech sweetener DSP and the Granite log-mel frontend
//!    (`frontend_assets/`), giving `[time, 320]` features;
//! 2. the 4-bit GPTQ Granite encoder in ONNX Runtime (CPU `MatMulNBits`);
//! 3. top-12 sparse CTC frames and a beam-16 CTC prefix search scored with the
//!    model's KenLM ARPA file (`inference_recipe.json` sets alpha, beta and the
//!    blank skip);
//! 4. the punctuated, cased text goes back to the app, whose formatting stage
//!    runs the model's bundled format head in surface-preserving Mode B.
//!
//! The shipped ONNX graphs expose only CTC logits (`logits: [batch, time,
//! 10496]`), no encoder hidden states, so the format head runs text-only
//! (`audio_on = 0`), the mode it was trained to accept with audio dropout.
//!
//! ONNX Runtime is only ever initialised inside the recognition worker child.

mod beam;
mod frontend;
mod lm;

use serde::Deserialize;
use std::path::{Path, PathBuf};

pub(crate) use beam::{Options, Sparse, Tokens};
pub(crate) use frontend::{Features, Frontend, Sweetener};
pub(crate) use lm::Lm;

/// One call never decodes more than this; longer input is split evenly.
pub(crate) const MAX_SECTION_SAMPLES: usize = 60 * frontend::SAMPLE_RATE;
const MAX_JSON_BYTES: u64 = 4 * 1024 * 1024;
const MAX_LM_BYTES: u64 = 64 * 1024 * 1024;
const MAX_NPY_BYTES: u64 = 1024 * 1024;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Error {
    Assets(&'static str),
    Io(String),
    Runtime(String),
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Assets(what) => write!(f, "SonoJot speech model files are invalid ({what})."),
            Self::Io(what) => write!(f, "Cannot read SonoJot speech model files: {what}"),
            Self::Runtime(what) => write!(f, "SonoJot speech runtime failed: {what}"),
        }
    }
}

impl From<Error> for String {
    fn from(error: Error) -> Self {
        error.to_string()
    }
}

// --------------------------------------------------------------------------- recipe

#[derive(Deserialize)]
struct ConfigFile {
    onnx_model: String,
    kenlm_model: String,
    vocab_size: usize,
    blank_id: u32,
    frontend_assets_dir: String,
    frontend: ConfigFrontend,
}

#[derive(Deserialize)]
struct ConfigFrontend {
    sample_rate_hz: usize,
    feature_dim: usize,
    soft_knee_dsp: bool,
}

#[derive(Deserialize)]
struct RecipeFile {
    runtime: RecipeRuntime,
    dsp_frontend: RecipeDsp,
    ctc_beam_decoder: RecipeDecoder,
}

#[derive(Deserialize)]
struct RecipeRuntime {
    engine: String,
    ort_session_options: serde_json::Map<String, serde_json::Value>,
}

#[derive(Deserialize)]
struct RecipeDsp {
    enabled: bool,
    spec: RecipeDspSpec,
}

#[derive(Deserialize)]
struct RecipeDspSpec {
    name: String,
    stages: Vec<serde_json::Value>,
}

#[derive(Deserialize)]
struct RecipeDecoder {
    method: String,
    beam_width: usize,
    lm_file: String,
    lm_order: usize,
    alpha: f64,
    beta: f64,
    #[serde(default)]
    blank_prior_beta: f64,
    blank_skip_prob: f64,
    top_k_per_frame: usize,
    #[serde(default)]
    blank_bias: f64,
}

#[derive(Deserialize)]
struct Meta {
    sampling_rate: usize,
    num_mel_bins: usize,
    n_fft: usize,
    win_length: usize,
    hop_length: usize,
    delta_win_length: usize,
    logmel_floor_db: f32,
    frame_stacking: usize,
    blank_id: u32,
    special_ids: Vec<u32>,
    vocab_size: usize,
    id_to_token: Vec<String>,
}

/// Everything needed besides the ONNX session, read from a verified model folder.
pub(crate) struct Model {
    pub onnx: PathBuf,
    pub frontend: Frontend,
    pub sweetener: Option<Sweetener>,
    pub tokens: Tokens,
    pub lm: Lm,
    pub options: Options,
    pub top_k: usize,
    pub threads: usize,
}

fn plain_name(name: &str) -> Result<&str, Error> {
    let path = Path::new(name);
    if name.is_empty() || path.components().count() != 1 || path.file_name().and_then(|n| n.to_str()) != Some(name) {
        return Err(Error::Assets("file name"));
    }
    Ok(name)
}

fn read(path: &Path, limit: u64) -> Result<Vec<u8>, Error> {
    let size = std::fs::metadata(path)
        .map_err(|e| Error::Io(format!("{}: {e}", path.display())))?
        .len();
    if size > limit {
        return Err(Error::Assets("file too large"));
    }
    std::fs::read(path).map_err(|e| Error::Io(format!("{}: {e}", path.display())))
}

fn json<T: serde::de::DeserializeOwned>(path: &Path) -> Result<T, Error> {
    serde_json::from_slice(&read(path, MAX_JSON_BYTES)?).map_err(|_| Error::Assets("JSON"))
}

fn stage<'a>(
    stages: &'a [serde_json::Value],
    op: &str,
) -> Result<&'a serde_json::Map<String, serde_json::Value>, Error> {
    stages
        .iter()
        .filter_map(|stage| stage.as_object())
        .find(|stage| stage.get("op").and_then(|v| v.as_str()) == Some(op))
        .ok_or(Error::Assets("DSP stage"))
}

fn number(map: &serde_json::Map<String, serde_json::Value>, key: &str) -> Result<f64, Error> {
    map.get(key)
        .and_then(|v| v.as_f64())
        .filter(|v| v.is_finite())
        .ok_or(Error::Assets("DSP parameter"))
}

/// The DSP chain is fixed in code; the recipe may only restate it.
fn sweetener(dsp: &RecipeDsp) -> Result<Option<Sweetener>, Error> {
    if !dsp.enabled {
        return Ok(None);
    }
    if dsp.spec.name != "soft_knee_speech_sweetener_v1" || dsp.spec.stages.len() != 5 {
        return Err(Error::Assets("DSP recipe"));
    }
    let s = &dsp.spec.stages;
    let highpass = stage(s, "butterworth_highpass")?;
    let gated = stage(s, "speech_gated_rms")?;
    let agc = stage(s, "agc")?;
    let compressor = stage(s, "soft_knee_compressor")?;
    let limiter = stage(s, "c1_tanh_soft_limiter")?;
    let kernel: Vec<f64> = compressor
        .get("envelope_smooth_kernel")
        .and_then(|v| v.as_array())
        .map(|values| values.iter().filter_map(|v| v.as_f64()).collect())
        .unwrap_or_default();
    let fixed = number(highpass, "order")? == 2.0
        && number(highpass, "cutoff_hz")? == 80.0
        && number(gated, "frame_ms")? == 20.0
        && number(gated, "active_top_fraction")? == 0.6
        && number(compressor, "envelope_hop_ms")? == 10.0
        && kernel == [0.25, 0.5, 0.25];
    if !fixed {
        return Err(Error::Assets("DSP recipe differs from soft_knee_speech_sweetener_v1"));
    }
    let sweetener = Sweetener {
        target_dbfs: number(agc, "target_dbfs")?,
        max_gain_db: number(agc, "max_gain_db")?,
        threshold_dbfs: number(compressor, "threshold_dbfs")? as f32,
        ratio: number(compressor, "ratio")? as f32,
        knee_db: number(compressor, "knee_db")? as f32,
        limiter_knee: number(limiter, "knee")? as f32,
        limiter_ceiling: number(limiter, "ceiling")? as f32,
    };
    let valid = (-60.0..=0.0).contains(&sweetener.target_dbfs)
        && (0.0..=48.0).contains(&sweetener.max_gain_db)
        && sweetener.ratio >= 1.0
        && sweetener.knee_db > 0.0
        && sweetener.limiter_knee > 0.0
        && sweetener.limiter_ceiling > sweetener.limiter_knee
        && sweetener.limiter_ceiling <= 1.0;
    valid.then_some(Some(sweetener)).ok_or(Error::Assets("DSP parameters"))
}

impl Model {
    pub(crate) fn load(directory: &Path) -> Result<Self, Error> {
        let config: ConfigFile = json(&directory.join("config.json"))?;
        let recipe: RecipeFile = json(&directory.join("inference_recipe.json"))?;
        let assets = directory.join(plain_name(&config.frontend_assets_dir)?);
        let meta: Meta = json(&assets.join("frontend_meta.json"))?;
        let decoder = &recipe.ctc_beam_decoder;
        if recipe.runtime.engine != "onnxruntime"
            || decoder.method != "ctc_prefix_beam_search_kenlm"
            || decoder.lm_file != config.kenlm_model
            || decoder.blank_bias != 0.0
            || decoder.blank_prior_beta != 0.0
            || !(1..=64).contains(&decoder.beam_width)
            || !(1..=64).contains(&decoder.top_k_per_frame)
            || !(0.5..1.0).contains(&decoder.blank_skip_prob)
            || !decoder.alpha.is_finite()
            || !decoder.beta.is_finite()
        {
            return Err(Error::Assets("decoder recipe"));
        }
        let stacked = 2 * meta.num_mel_bins * meta.frame_stacking;
        if meta.sampling_rate != frontend::SAMPLE_RATE
            || config.frontend.sample_rate_hz != frontend::SAMPLE_RATE
            || meta.delta_win_length != 3
            || meta.win_length > meta.n_fft
            || config.frontend.feature_dim != stacked
            || config.frontend.soft_knee_dsp != recipe.dsp_frontend.enabled
            || meta.vocab_size != config.vocab_size
            || meta.id_to_token.len() != meta.vocab_size
            || meta.blank_id != config.blank_id
            || meta.blank_id as usize >= meta.vocab_size
        {
            return Err(Error::Assets("frontend metadata"));
        }
        let (window_shape, window) = frontend::read_npy_f32(&read(&assets.join("window_padded.npy"), MAX_NPY_BYTES)?)?;
        let (bank_shape, filterbank) = frontend::read_npy_f32(&read(&assets.join("mel_fb.npy"), MAX_NPY_BYTES)?)?;
        if window_shape != [meta.n_fft] || bank_shape != [meta.n_fft / 2 + 1, meta.num_mel_bins] {
            return Err(Error::Assets("frontend arrays"));
        }
        let frontend = Frontend::new(
            meta.n_fft,
            meta.hop_length,
            meta.num_mel_bins,
            meta.logmel_floor_db,
            meta.frame_stacking,
            window,
            filterbank,
        )?;
        let mut special = vec![false; meta.vocab_size];
        for id in &meta.special_ids {
            *special.get_mut(*id as usize).ok_or(Error::Assets("special token id"))? = true;
        }
        let lm = Lm::from_gzip(&read(&directory.join(plain_name(&decoder.lm_file)?), MAX_LM_BYTES)?)?;
        if lm.order() != decoder.lm_order {
            return Err(Error::Assets("language model order"));
        }
        let options = &recipe.runtime.ort_session_options;
        let threads = ["intra_op_num_threads_default", "intra_op_num_threads_desktop"]
            .iter()
            .find_map(|key| options.get(*key).and_then(|v| v.as_u64()))
            .unwrap_or(4)
            .clamp(1, 8) as usize;
        Ok(Self {
            onnx: directory.join(plain_name(&config.onnx_model)?),
            frontend,
            sweetener: sweetener(&recipe.dsp_frontend)?,
            tokens: Tokens {
                pieces: meta.id_to_token,
                special,
                blank: meta.blank_id,
            },
            lm,
            options: Options {
                beam_width: decoder.beam_width,
                alpha: decoder.alpha,
                beta: decoder.beta,
                blank_skip_prob: decoder.blank_skip_prob,
                // Sprint 21A chose `beta_sym_fix` for Desktop and Mobile:
                // drift <= 0.007 pp on Fast-5/EDACC/AMI, better entity capture.
                symbol_bonus: true,
            },
            top_k: decoder.top_k_per_frame,
            threads,
        })
    }

    /// DSP then features for one mono 16 kHz section.
    pub(crate) fn features(&self, samples: &[f32]) -> Features {
        match &self.sweetener {
            Some(sweetener) => self.frontend.features(&sweetener.apply(samples)),
            None => self.frontend.features(samples),
        }
    }

    /// Encoder output frames for `feature_frames` input rows (two stride-2 stages).
    pub(crate) fn output_frames(feature_frames: usize) -> usize {
        feature_frames / 2 / 2
    }

    /// Beam-search text for `frames` rows of CTC logits.
    pub(crate) fn decode(&self, logits: &[f32], frames: usize) -> String {
        let vocab = self.tokens.pieces.len();
        let sparse = Sparse::from_logits(logits, frames, vocab, self.top_k, self.tokens.blank);
        beam::decode(&sparse, &self.tokens, Some(&self.lm), self.options)
    }
}

/// Split long input into even sections no longer than `MAX_SECTION_SAMPLES`.
pub(crate) fn sections(samples: &[f32]) -> impl Iterator<Item = &[f32]> {
    let count = samples.len().div_ceil(MAX_SECTION_SAMPLES).max(1);
    let size = samples.len().div_ceil(count).max(1);
    samples.chunks(size)
}

// --------------------------------------------------------------------------- ONNX Runtime

#[cfg(any(
    windows,
    all(target_os = "linux", target_arch = "x86_64"),
    all(target_os = "macos", target_arch = "aarch64")
))]
pub(crate) struct Engine {
    pub model: Model,
    session: ort::session::Session,
}

#[cfg(any(
    windows,
    all(target_os = "linux", target_arch = "x86_64"),
    all(target_os = "macos", target_arch = "aarch64")
))]
impl Engine {
    /// Requires ONNX Runtime to be initialised in this (worker) process.
    /// `max_threads` caps the recipe's intra-op thread count.
    pub(crate) fn load(directory: &Path, max_threads: Option<usize>) -> Result<Self, Error> {
        let model = Model::load(directory)?;
        let threads = max_threads.map_or(model.threads, |cap| model.threads.min(cap)).max(1);
        let failed = |e: ort::Error| Error::Runtime(e.to_string());
        let session = ort::session::Session::builder()
            .map_err(failed)?
            .with_logger(std::sync::Arc::new(|_, _, _, _, _| {}))
            .map_err(|e| Error::Runtime(e.to_string()))?
            .with_execution_providers([ort::ep::CPU::default().build().error_on_failure()])
            .map_err(|e| Error::Runtime(e.to_string()))?
            .with_optimization_level(ort::session::builder::GraphOptimizationLevel::Level3)
            .map_err(|e| Error::Runtime(e.to_string()))?
            .with_intra_threads(threads)
            .map_err(|e| Error::Runtime(e.to_string()))?
            .with_inter_threads(1)
            .map_err(|e| Error::Runtime(e.to_string()))?
            .commit_from_file(&model.onnx)
            .map_err(failed)?;
        let names = |values: Vec<&str>| values.into_iter().map(str::to_owned).collect::<Vec<_>>();
        let inputs = names(session.inputs().iter().map(|i| i.name()).collect());
        let outputs = names(session.outputs().iter().map(|o| o.name()).collect());
        if inputs != ["input_features", "attention_mask"] || outputs.first().map(String::as_str) != Some("logits") {
            return Err(Error::Assets("ONNX graph inputs or outputs"));
        }
        Ok(Self { model, session })
    }

    /// CTC logits (`frames` rows of the vocabulary) for one section.
    pub(crate) fn logits(&mut self, samples: &[f32]) -> Result<(Vec<f32>, usize), Error> {
        use ort::value::Tensor;
        let features = self.model.features(samples);
        let expected = Model::output_frames(features.frames);
        if expected == 0 {
            return Ok((Vec::new(), 0));
        }
        let failed = |e: ort::Error| Error::Runtime(e.to_string());
        let input = Tensor::from_array(([1, features.frames, features.width], features.data)).map_err(failed)?;
        let mask = Tensor::from_array(([1, features.frames], vec![1i64; features.frames])).map_err(failed)?;
        let outputs = self
            .session
            .run(ort::inputs!["input_features" => input, "attention_mask" => mask])
            .map_err(failed)?;
        let (shape, data) = outputs["logits"].try_extract_tensor::<f32>().map_err(failed)?;
        let vocab = self.model.tokens.pieces.len();
        if shape.len() != 3 || shape[0] != 1 || shape[2] != vocab as i64 || shape[1] < 0 {
            return Err(Error::Runtime("unexpected logits shape".into()));
        }
        let frames = expected.min(shape[1] as usize);
        let logits = data[..frames * vocab].to_vec();
        if logits.iter().any(|v| !v.is_finite()) {
            return Err(Error::Runtime("non-finite logits".into()));
        }
        Ok((logits, frames))
    }

    pub(crate) fn transcribe(&mut self, samples: &[f32]) -> Result<String, Error> {
        let mut pieces = Vec::new();
        for section in sections(samples) {
            let (logits, frames) = self.logits(section)?;
            let text = self.model.decode(&logits, frames);
            if !text.is_empty() {
                pieces.push(text);
            }
        }
        Ok(pieces.join(" "))
    }

    /// Fast display-only greedy CTC draft (no KenLM beam search).
    pub(crate) fn preview(&mut self, samples: &[f32]) -> Result<String, Error> {
        let (logits, frames) = self.logits(samples)?;
        Ok(self.model.tokens.greedy(&logits, frames))
    }
}

#[cfg(test)]
mod tests;
