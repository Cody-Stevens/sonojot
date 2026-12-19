use super::{argmax, frontend, Loader, Result};
use ort::{
    session::{Session, SessionInputValue},
    value::{DynValue, Tensor},
};
use serde::Deserialize;
use std::collections::HashMap;

#[derive(Deserialize)]
struct Adapter {
    base_model_sha256: String,
    lang: String,
    mode: String,
    q4_group_size: usize,
    lora_index: Vec<(String, usize, usize, usize)>,
}

// The catalog verifies the exact safetensors pack before this conversion.
// The encoder and decoder reference slices of the same little-endian file.
fn expand(bytes: &[u8]) -> Result<Vec<u8>> {
    let start = 8 + u64::from_le_bytes(bytes[..8].try_into()?) as usize;
    let header: serde_json::Value = serde_json::from_slice(&bytes[8..start])?;
    let meta: Adapter = serde_json::from_str(
        header["__metadata__"]["sjlora_meta_json"]
            .as_str()
            .ok_or("missing metadata")?,
    )?;
    if meta.lang != "ar"
        || meta.mode != "native_lora"
        || meta.q4_group_size != 128
        || meta.lora_index.len() != 333
        || meta.base_model_sha256 != "dac2405c2ad9e40fbad3de71387f5d9f3381e14bbbfe8368b545cc5c658f0573"
    {
        return Err("incompatible Arabic adapter".into());
    }
    let mut data = Vec::new();
    for (i, (_, inputs, outputs, rank)) in meta.lora_index.into_iter().enumerate() {
        for (matrix, width) in [("a", inputs), ("b", outputs)] {
            let offset = |suffix: &str| -> Result<usize> {
                Ok(start
                    + header[format!("{matrix}{i}{suffix}")]["data_offsets"][0]
                        .as_u64()
                        .ok_or("missing matrix")? as usize)
            };
            let q = offset("q")?;
            let s = offset("s")?;
            let base = data.len();
            data.resize(base + 4 * rank * width, 0);
            for at in (0..rank * width).step_by(128) {
                let index = s + at / 128 * 2;
                let bits = u16::from_le_bytes([bytes[index], bytes[index + 1]]);
                let exponent = (bits >> 10) as i32;
                let mantissa = (bits & 1023) as f32;
                let scale = if exponent == 0 {
                    mantissa * 2f32.powi(-24)
                } else {
                    (1024.0 + mantissa) * 2f32.powi(exponent - 25)
                };
                for j in at..at + 128 {
                    let pair = bytes[q + j / 2];
                    let nibble = if j % 2 == 0 { pair & 15 } else { pair >> 4 };
                    let dest = if matrix == "a" {
                        (j % width) * rank + j / width
                    } else {
                        j
                    };
                    let pos = base + 4 * dest;
                    data[pos..pos + 4].copy_from_slice(&((nibble as f32 - 8.0) * scale).to_le_bytes());
                }
            }
        }
    }
    Ok(data)
}

fn trim_loop(ids: &mut Vec<usize>) -> bool {
    for size in 1..=8 {
        let repeats = match size {
            1 => 6,
            2 | 3 => 4,
            _ => 3,
        };
        let Some(start) = ids.len().checked_sub(size * repeats) else {
            continue;
        };
        if ids[start + size..] == ids[start..ids.len() - size] {
            ids.truncate(start + size);
            return true;
        }
    }
    false
}

pub(crate) struct Global {
    encoder: Session,
    decoder: Session,
    lang: i64,
    arabic: bool,
    pieces: HashMap<usize, Vec<u8>>,
}

impl Global {
    pub(super) fn load(loader: &Loader<'_>, language: &str) -> Result<Self> {
        let tokenizer: serde_json::Value = serde_json::from_slice(&loader.read("tokens")?)?;
        let vocab = &tokenizer["model"]["vocab"];
        let lang = vocab[format!("<|{language}|>")]
            .as_i64()
            .ok_or("missing language prompt")?;
        // Sequence decoder: replace sentencepiece spaces, recover byte fallback
        // pieces before UTF-8 conversion, and omit special tokens.
        let mut pieces = HashMap::new();
        for (piece, id) in vocab.as_object().ok_or("missing vocabulary")? {
            let byte = piece
                .strip_prefix("<0x")
                .and_then(|s| s.strip_suffix('>'))
                .and_then(|s| u8::from_str_radix(s, 16).ok());
            let decoded = byte
                .map(|b| vec![b])
                .unwrap_or_else(|| piece.replace('▁', " ").into_bytes());
            pieces.insert(id.as_u64().ok_or("invalid vocabulary id")? as usize, decoded);
        }
        for token in tokenizer["added_tokens"].as_array().ok_or("missing special tokens")? {
            if token["special"] == true {
                pieces.remove(&(token["id"].as_u64().ok_or("missing special id")? as usize));
            }
        }
        let adapter = expand(&loader.read("adapter")?)?;
        let encoder = loader.session("encoder", Some(adapter.clone()))?;
        let decoder = loader.session("decoder", Some(adapter))?;
        Ok(Self {
            encoder,
            decoder,
            lang,
            arabic: language == "ar",
            pieces,
        })
    }

    pub(super) fn decode(&mut self, audio: &[f32]) -> Result<String> {
        let mel = frontend::features(audio);
        let enabled = Tensor::from_array(([] as [usize; 0], vec![self.arabic]))?;
        let encoded = self.encoder.run(ort::inputs![
            "input_features" => Tensor::from_array(([1,mel.len()/128,128],mel))?,
            "lora_enabled" => &enabled
        ])?;
        let names: Vec<_> = self
            .decoder
            .inputs()
            .iter()
            .map(|input| input.name().to_owned())
            .collect();
        let empty = Tensor::from_array(([1, 4, 0, 128], Vec::<f32>::new()))?;
        let mut cache = HashMap::<String, DynValue>::new();
        let mut ids = Vec::new();
        let mut prompt = vec![13764, 7, 4, 5, 221, self.lang];
        let limit = (audio.len().div_ceil(2000) + 24).min(512 - prompt.len());
        for _ in 0..limit {
            let input = Tensor::from_array(([1, prompt.len()], std::mem::take(&mut prompt)))?;
            let mut feeds: Vec<(&str, SessionInputValue)> =
                vec![("input_ids", input.into()), ("lora_enabled", (&enabled).into())];
            for name in &names {
                if name.starts_with("cross_") {
                    feeds.push((name, (&encoded[name.as_str()]).into()));
                } else if name.starts_with("past_") {
                    let past = match cache.get(name) {
                        Some(value) => value.into(),
                        None => (&empty).into(),
                    };
                    feeds.push((name, past));
                }
            }
            let output = self.decoder.run(feeds)?;
            let (dims, logits) = output["logits"].try_extract_tensor::<f32>()?;
            let vocab = *dims.last().ok_or("missing logits dimension")? as usize;
            let next = argmax(&logits[logits.len() - vocab..]);
            if next == 3 {
                break;
            }
            ids.push(next);
            if trim_loop(&mut ids) {
                break;
            }
            prompt.push(next as i64);
            cache = output
                .into_iter()
                .filter_map(|(name, value)| {
                    name.strip_prefix("present_")
                        .map(|suffix| (format!("past_{suffix}"), value))
                })
                .collect();
        }
        let text = ids
            .iter()
            .filter_map(|id| self.pieces.get(id))
            .flatten()
            .copied()
            .collect::<Vec<_>>();
        Ok(String::from_utf8_lossy(&text).trim().to_owned())
    }
}
