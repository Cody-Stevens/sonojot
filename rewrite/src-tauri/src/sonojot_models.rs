//! SonoJot's own speech models and how each one gets punctuation, casing and
//! written forms.
//!
//! The v1 English family is published on Hugging Face under `SonoJot/`:
//! Desktop (Granite TurboCTC 470M + KenLM), Mobile (8-layer Granite CTC +
//! KenLM), Micro (FastConformer TDT 110M) and Ultra (Qwen3-ASR 1.7B, 4-bit).
//! Desktop, Mobile and Micro each ship a tier-matched Phase 10 format head
//! (6.1 to 6.3 MB, Apache-2.0) in their own `format_head/` folder, so choosing
//! one of them never downloads a separate punctuation package. Ultra writes
//! punctuated, cased text by itself.
//!
//! Downloads, pins and verification live in `optional_asr` like every other
//! optional speech model; this module only describes the family. A later
//! generation (English v2, or the `<= 12 MB` ES/DE/FR/IT/PT format packs) is a
//! new `SonoJotModel` row plus its pins, not a structural change: the language
//! and formatting route are data here.

use std::path::{Path, PathBuf};

pub(crate) const DESKTOP_EN_V1: &str = "sonojot-desktop-en-v1";
pub(crate) const MOBILE_EN_V1: &str = "sonojot-mobile-en-v1";
pub(crate) const MICRO_EN_V2: &str = "sonojot-micro-en-v2";
pub(crate) const MICRO_EN_V1: &str = "sonojot-micro-en-v1";
pub(crate) const ULTRA_EN_V1: &str = "sonojot-ultra-en-v1";

/// The catalog family name the library and the Speech page group by.
pub(crate) const FAMILY: &str = "SonoJot";

pub(crate) use crate::punctuation::format_head::HeadTier;

/// How the native runtime runs a model. `Qwen3G2Cuda` is not in this build yet.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Runtime {
    /// sherpa-onnx `nemo_transducer`, the same path SonoJot Parakeet uses.
    SherpaTransducer { encoder: &'static str },
    /// Granite TurboCTC ONNX, soft-knee DSP and log-mel frontend, CTC prefix
    /// beam search with a KenLM ARPA model (`granite_ctc`), inside the
    /// recognition worker with sherpa's voice-activity detector.
    GraniteCtc,
    /// Qwen3-ASR with SonoJot's `g2` packed 4-bit weights on CUDA. Not implemented yet.
    Qwen3G2Cuda,
}

impl Runtime {
    pub(crate) fn in_this_build(self) -> bool {
        match self {
            Self::SherpaTransducer { .. } => true,
            // ONNX Runtime is available to the app on these platforms only.
            Self::GraniteCtc => cfg!(any(
                windows,
                all(target_os = "linux", target_arch = "x86_64"),
                all(target_os = "macos", target_arch = "aarch64")
            )),
            Self::Qwen3G2Cuda => false,
        }
    }
}

/// Where punctuation, casing and written forms come from for a speech model.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Formatting {
    /// The model's own folder carries a Phase 10 format head for its tier.
    BundledHead { tier: HeadTier, file: &'static str },
    /// The model's own folder carries a Rev 2 `FHv2-T` Byte-CNN formatter.
    BundledFhv2 { file: &'static str },
    /// The model writes punctuated, cased text itself.
    Native,
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct SonoJotModel {
    pub id: &'static str,
    pub name: &'static str,
    /// BCP 47 primary language subtag; English for every v1 model. English v2
    /// and the multilingual packs are new rows with new ids.
    pub language: &'static str,
    pub runtime: Runtime,
    pub formatting: Formatting,
}

pub(crate) const MODELS: &[SonoJotModel] = &[
    SonoJotModel {
        id: DESKTOP_EN_V1,
        name: "SonoJot Desktop Live",
        language: "en",
        runtime: Runtime::GraniteCtc,
        formatting: Formatting::BundledHead { tier: HeadTier::Desktop, file: "format_head/format_head_desktop_int8.onnx" },
    },
    SonoJotModel {
        id: MOBILE_EN_V1,
        name: "SonoJot Mobile",
        language: "en",
        runtime: Runtime::GraniteCtc,
        formatting: Formatting::BundledHead { tier: HeadTier::Mobile, file: "format_head/format_head_mobile_int8.onnx" },
    },
    SonoJotModel {
        id: MICRO_EN_V2,
        name: "SonoJot Micro",
        language: "en",
        runtime: Runtime::SherpaTransducer { encoder: "encoder.b128_pe1250.int8.onnx" },
        formatting: Formatting::BundledFhv2 { file: crate::punctuation::format_head::FHV2_GRAPH_FILE },
    },
    SonoJotModel {
        id: MICRO_EN_V1,
        name: "SonoJot Micro (v1)",
        language: "en",
        runtime: Runtime::SherpaTransducer { encoder: "encoder.b128_pe1250.int8.onnx" },
        formatting: Formatting::BundledHead { tier: HeadTier::Micro, file: "format_head/format_head_micro_int8.onnx" },
    },
    // Not in the library yet: no pins in `optional_asr` until its CUDA runtime exists.
    SonoJotModel {
        id: ULTRA_EN_V1,
        name: "SonoJot Ultra",
        language: "en",
        runtime: Runtime::Qwen3G2Cuda,
        formatting: Formatting::Native,
    },
];

pub(crate) fn find(id: &str) -> Option<&'static SonoJotModel> {
    MODELS.iter().find(|model| model.id == id)
}

pub(crate) fn is_sonojot(id: &str) -> bool {
    find(id).is_some()
}

/// The sherpa-onnx transducer encoder file, for SonoJot models that run there.
pub(crate) fn sherpa_encoder(id: &str) -> Option<&'static str> {
    match find(id)?.runtime {
        Runtime::SherpaTransducer { encoder } => Some(encoder),
        _ => None,
    }
}

/// Whether this speech model runs on the Granite CTC runtime.
pub(crate) fn granite_ctc(id: &str) -> bool {
    find(id).is_some_and(|model| model.runtime == Runtime::GraniteCtc)
}

/// Why a downloaded SonoJot model cannot transcribe in this build, if it cannot.
pub(crate) fn runtime_unavailable(id: &str) -> Option<String> {
    let model = find(id)?;
    (!model.runtime.in_this_build()).then(|| format!(
        "{} needs its speech runtime, which is not in this build of SonoJot yet. Choose another speech model for now.",
        model.name,
    ))
}

/// Third-party speech models that can write languages other than English.
/// The English format head is applied to them only in surface-preserving mode
/// and only when the text reads as English (`format_head` language gate).
pub(crate) fn multilingual(id: &str) -> bool {
    // Whisper ids end in ".en" only for the English-only checkpoints; the CUDA
    // and Metal Whisper builds are all multilingual.
    id.starts_with("qwen3-asr") || (id.starts_with("whisper-") && !id.ends_with(".en"))
}

/// The formatting route for a speech model. `Standalone` means the separately
/// downloaded punctuation package (the format head, or an older punctuation
/// package someone already has).
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Route {
    /// This SonoJot model's own Phase 10 format head, in its own folder.
    Bundled { directory: PathBuf, tier: HeadTier },
    /// This SonoJot model's own `FHv2-T` Byte-CNN formatter, in its model folder.
    BundledFhv2 { directory: PathBuf },
    /// The model formats its own text; no punctuation model runs.
    Native,
    /// A third-party model: the standalone package, when installed.
    Standalone { multilingual: bool },
}

pub(crate) fn route(models_root: &Path, speech_model: &str) -> Route {
    match find(speech_model).map(|model| model.formatting) {
        Some(Formatting::BundledHead { tier, file }) => {
            let model_dir = crate::optional_asr::model_dir(models_root, speech_model);
            let directory = Path::new(file)
                .parent()
                .filter(|parent| !parent.as_os_str().is_empty())
                .map_or(model_dir.clone(), |parent| model_dir.join(parent));
            // Allow future remote model updates (models/latest.json) to upgrade
            // a BundledHead model to FHv2-T without requiring an app update.
            for candidate in [&directory, &model_dir] {
                if candidate.join(crate::punctuation::format_head::FHV2_GRAPH_FILE).is_file()
                    && candidate.join(crate::punctuation::format_head::FHV2_RECIPE_FILE).is_file()
                {
                    return Route::BundledFhv2 { directory: candidate.clone() };
                }
            }
            Route::Bundled { directory, tier }
        }
        Some(Formatting::BundledFhv2 { file }) => {
            let model_dir = crate::optional_asr::model_dir(models_root, speech_model);
            let directory = Path::new(file)
                .parent()
                .filter(|parent| !parent.as_os_str().is_empty())
                .map_or(model_dir.clone(), |parent| model_dir.join(parent));
            Route::BundledFhv2 { directory }
        }
        Some(Formatting::Native) => Route::Native,
        None => Route::Standalone { multilingual: multilingual(speech_model) },
    }
}

/// Whether choosing this speech model calls for the standalone punctuation
/// download. SonoJot models never do.
pub(crate) fn needs_standalone_punctuation(speech_model: &str) -> bool {
    !speech_model.is_empty() && !is_sonojot(speech_model) && speech_model != "openrouter"
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn edge_models_bundle_their_own_head_and_ultra_is_native() {
        let root = Path::new("/models");
        for (id, tier) in [(DESKTOP_EN_V1, HeadTier::Desktop), (MOBILE_EN_V1, HeadTier::Mobile), (MICRO_EN_V1, HeadTier::Micro)] {
            let Route::Bundled { directory, tier: found } = route(root, id) else { panic!("{id} should bundle a head") };
            assert_eq!(found, tier);
            assert_eq!(directory, crate::optional_asr::model_dir(root, id).join("format_head"));
            assert!(!needs_standalone_punctuation(id));
        }
        let Route::BundledFhv2 { directory } = route(root, MICRO_EN_V2) else { panic!("{MICRO_EN_V2} should bundle FHv2") };
        assert_eq!(directory, crate::optional_asr::model_dir(root, MICRO_EN_V2));
        assert!(!needs_standalone_punctuation(MICRO_EN_V2));
        assert_eq!(route(root, ULTRA_EN_V1), Route::Native);
        assert!(!needs_standalone_punctuation(ULTRA_EN_V1));
    }

    #[test]
    fn third_party_models_use_the_standalone_package() {
        let root = Path::new("/models");
        assert_eq!(route(root, "parakeet-tdt-0.6b-v2"), Route::Standalone { multilingual: false });
        assert_eq!(route(root, crate::optional_asr::PARAKEET_FT2_ID), Route::Standalone { multilingual: false });
        assert_eq!(route(root, "moonshine-medium"), Route::Standalone { multilingual: false });
        assert_eq!(route(root, "qwen3-asr-1.7b"), Route::Standalone { multilingual: true });
        assert_eq!(route(root, "whisper-small.en"), Route::Standalone { multilingual: false });
        assert_eq!(route(root, "whisper-small-metal"), Route::Standalone { multilingual: true });
        assert!(needs_standalone_punctuation("parakeet-tdt-0.6b-v2"));
        assert!(needs_standalone_punctuation("qwen3-asr-1.7b"));
        assert!(!needs_standalone_punctuation("openrouter"));
        assert!(!needs_standalone_punctuation(""));
    }

    #[test]
    fn desktop_mobile_and_micro_run_in_this_build_and_every_listed_model_has_pins() {
        for id in [MICRO_EN_V2, MICRO_EN_V1] {
            assert_eq!(sherpa_encoder(id), Some("encoder.b128_pe1250.int8.onnx"));
            assert!(runtime_unavailable(id).is_none());
            assert!(!granite_ctc(id));
        }
        for id in [DESKTOP_EN_V1, MOBILE_EN_V1] {
            assert!(granite_ctc(id));
            assert!(sherpa_encoder(id).is_none());
            assert_eq!(runtime_unavailable(id).is_none(), Runtime::GraniteCtc.in_this_build(), "{id}");
        }
        assert!(!granite_ctc(ULTRA_EN_V1) && !granite_ctc("parakeet-tdt-0.6b-v2"));
        assert!(runtime_unavailable(ULTRA_EN_V1).is_some());
        assert!(sherpa_encoder(ULTRA_EN_V1).is_none());
        for model in MODELS {
            assert_eq!(model.language, "en");
            assert!(model.id.ends_with("-en-v1") || model.id.ends_with("-en-v2"));
            assert_eq!(crate::optional_asr::find(model.id).is_some(), model.id != ULTRA_EN_V1, "{}", model.id);
            match (model.formatting, crate::optional_asr::find(model.id)) {
                (Formatting::BundledHead { file, .. }, Some(pins)) => {
                    for needed in [file, "format_head/format_head_vocab.json", "format_head/format_head_inference_profiles.json"] {
                        assert!(pins.files.iter().any(|pin| pin.relative == needed), "{} lacks {needed}", model.id);
                    }
                }
                (Formatting::BundledFhv2 { file }, Some(pins)) => {
                    for needed in [file, crate::punctuation::format_head::FHV2_RECIPE_FILE] {
                        assert!(pins.files.iter().any(|pin| pin.relative == needed), "{} lacks {needed}", model.id);
                    }
                }
                _ => {}
            }
        }
    }
}
