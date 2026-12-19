//! Compact Global v1 uses the same compressed files as the browser. Load only the
//! decoder for this locale so Turkish does not allocate the multilingual encoder.
mod frontend;
mod global;
pub(super) mod numbers;
mod turkish;

use crate::{
    catalog::{CatalogFile, CatalogPack},
    EngineError, ModelFamily, Recognizer, SonojotConfig,
};
use flate2::read::GzDecoder;
use ort::session::Session;
use std::{io::Read, path::Path};

const fn file(role: &'static str, path: &'static str, bytes: u64, sha256: &'static str) -> CatalogFile {
    CatalogFile {
        role,
        path,
        remote: path,
        bytes,
        sha256,
    }
}

pub(super) const PACK: CatalogPack = CatalogPack {
    id: "sonojot-global-mobile-v1",
    display_name: "SonoJot Compact Global",
    languages: &[
        "ar", "de", "el", "en", "es", "fr", "it", "ja", "ko", "nl", "pl", "pt", "vi", "zh", "tr",
    ],
    family: ModelFamily::CompactGlobal,
    repo: "SonoJot/sonojot-global-mobile-v1",
    revision: "ab6a38f9dd2cee46fb2990f20fa5ea73f7b5ffdd",
    files: &[
        file(
            "encoder",
            "encoder.onnx.gz",
            134_309_492,
            "a6e74c64c9eb3844bee21aecec477abed312375c4273f94a717148fbc9550f94",
        ),
        file(
            "decoder",
            "decoder.onnx.gz",
            38_379_309,
            "77438ae224e5e6ed3a17b570c20b262ace2fc27ae55f45726f8c5796a64e2a2f",
        ),
        file(
            "tokens",
            "tokenizer.json.gz",
            400_087,
            "c4f2d2fc803399eb8bd05dc2f7c5a46b1b924543e8e10457dc5bbba91f0f59fb",
        ),
        file(
            "adapter",
            "ar.sjlora.gz",
            1_612_308,
            "dfce673d5b3e59d9cb6b3546b12bdc70eaf2b82e871b49fb923130a903f6cf53",
        ),
        file(
            "preprocessor",
            "nemo80.onnx.gz",
            6_303,
            "0fc7405d9ce899aefdac2b556984c49ab8e9f4db0fe937f1910fb912de835915",
        ),
        file(
            "tr_encoder",
            "tr-encoder.int8.onnx.gz",
            18_046_703,
            "c30e9225616dd0d94f9def1d448396993a38c31005005bda53eb1634efea3306",
        ),
        file(
            "tr_decoder",
            "tr-decoder.int8.onnx.gz",
            2_550_815,
            "a68d644209d77787ba0a947b6dcc850e23a3309f59f17077ef7eb9cbb95fb9a4",
        ),
        file(
            "tr_joiner",
            "tr-joiner.int8.onnx.gz",
            746_061,
            "8092259795a94de015ee3772114490406956e6f90a333d977bba550d53aafc04",
        ),
        file(
            "tr_tokens",
            "tr-tokens.txt.gz",
            5_008,
            "149d1599d0d27284fc046958e33d9bf5fbb4204336cf1510d40fc0eb45af0402",
        ),
    ],
    license: "Apache-2.0 (speech), MIT (audio frontend)",
    model_type: None,
};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

struct Loader<'a> {
    dir: &'a Path,
    threads: usize,
}

impl Loader<'_> {
    fn read(&self, role: &str) -> Result<Vec<u8>> {
        let pin = PACK
            .files
            .iter()
            .find(|file| file.role == role)
            .ok_or("missing file role")?;
        let file = std::fs::File::open(self.dir.join(pin.path))?;
        let mut data = Vec::new();
        GzDecoder::new(file).take(256_000_001).read_to_end(&mut data)?;
        if data.len() > 256_000_000 {
            return Err("oversized Compact Global file".into());
        }
        Ok(data)
    }

    fn session(&self, role: &str, adapter: Option<Vec<u8>>) -> Result<Session> {
        let mut builder = Session::builder()?
            .with_intra_threads(self.threads)?
            .with_inter_threads(1)?;
        if let Some(bytes) = adapter {
            builder = builder.with_external_initializer_file_in_memory("adapter.bin", bytes.into())?;
        }
        Ok(builder.commit_from_memory(&self.read(role)?)?)
    }
}

pub(super) enum Engine {
    Global(global::Global),
    Turkish(turkish::Turkish),
}

impl Engine {
    pub(super) fn load(config: &SonojotConfig, language: &str) -> std::result::Result<Self, EngineError> {
        #[cfg(not(target_os = "ios"))]
        {
            #[cfg(target_os = "windows")]
            let library = "onnxruntime.dll";
            #[cfg(target_os = "macos")]
            let library = "libonnxruntime.dylib";
            #[cfg(not(any(target_os = "windows", target_os = "macos")))]
            let library = "libonnxruntime.so";
            // Use the app's library directory, never the downloaded pack.
            let runtime = Path::new(&config.runtime_library);
            let path = if runtime.is_absolute() {
                runtime.with_file_name(library)
            } else {
                library.into()
            };
            ort::init_from(path)
                .map_err(|e| EngineError::RuntimeMissing(e.to_string()))?
                .with_telemetry(false)
                .commit();
        }
        #[cfg(target_os = "ios")]
        ort::init().with_telemetry(false).commit();
        let loader = Loader {
            dir: &config.pack_dir,
            threads: config.num_threads as usize,
        };
        if language == "tr" {
            turkish::Turkish::load(&loader).map(Self::Turkish)
        } else {
            global::Global::load(&loader, language).map(Self::Global)
        }
        .map_err(|e| EngineError::Init(e.to_string()))
    }
}

impl Recognizer for Engine {
    fn model_id(&self) -> &str {
        PACK.id
    }

    fn max_segment_ms(&self) -> Option<u32> {
        Some(35_000)
    }

    fn decode(&mut self, audio: &[f32]) -> std::result::Result<String, EngineError> {
        if audio.len() < 320 || !audio.iter().any(|x| x.abs() > 1e-5) {
            return Ok(String::new());
        }
        match self {
            Self::Global(engine) => engine.decode(audio),
            Self::Turkish(engine) => engine.decode(audio),
        }
        .map_err(|e| EngineError::Decode(e.to_string()))
    }
}

fn argmax(values: &[f32]) -> usize {
    let mut best = 0;
    for i in 1..values.len() {
        if values[i] > values[best] {
            best = i;
        }
    }
    best
}
