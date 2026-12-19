use super::{argmax, Loader, Result};
use ort::{
    session::Session,
    value::{DynValue, Tensor},
};

pub(crate) struct Turkish {
    preprocessor: Session,
    encoder: Session,
    decoder: Session,
    joiner: Session,
    tokens: Vec<String>,
    blank: usize,
}

struct Prediction {
    value: DynValue,
    hidden: DynValue,
    cell: DynValue,
}

fn predict(decoder: &mut Session, token: usize, hidden: DynValue, cell: DynValue) -> Result<Prediction> {
    let mut result = decoder.run(ort::inputs![
        "targets" => Tensor::from_array(([1,1], vec![token as i32]))?,
        "target_length" => Tensor::from_array(([1],vec![1i32]))?,
        "states.1" => hidden, "onnx::LSTM_3" => cell
    ])?;
    Ok(Prediction {
        value: result.remove("outputs").ok_or("missing prediction")?,
        hidden: result.remove("states").ok_or("missing hidden state")?,
        cell: result.remove("74").ok_or("missing cell state")?,
    })
}

impl Turkish {
    pub(super) fn load(loader: &Loader<'_>) -> Result<Self> {
        let mut tokens = Vec::new();
        for line in std::str::from_utf8(&loader.read("tr_tokens")?)?.lines() {
            let (piece, id) = line.rsplit_once(' ').ok_or("invalid Turkish token")?;
            if id.parse::<usize>()? != tokens.len() {
                return Err("unexpected Turkish token order".into());
            }
            tokens.push(piece.replace('▁', " "));
        }
        let blank = tokens.iter().position(|s| s == "<blk>").ok_or("missing blank token")?;
        Ok(Self {
            preprocessor: loader.session("preprocessor", None)?,
            encoder: loader.session("tr_encoder", None)?,
            decoder: loader.session("tr_decoder", None)?,
            joiner: loader.session("tr_joiner", None)?,
            tokens,
            blank,
        })
    }

    pub(super) fn decode(&mut self, audio: &[f32]) -> Result<String> {
        let features = self.preprocessor.run(ort::inputs![
            "waveforms" => Tensor::from_array(([1,audio.len()],audio.to_vec()))?,
            "waveforms_lens" => Tensor::from_array(([1],vec![audio.len() as i64]))?
        ])?;
        let encoder = self.encoder.run(ort::inputs![
            "audio_signal" => &features["features"], "length" => &features["features_lens"]
        ])?;
        let (dims, frames) = encoder["outputs"].try_extract_tensor::<f32>()?;
        let dim = dims[1] as usize;
        let stride = dims[2] as usize;
        let count = stride.min(encoder["encoded_lengths"].try_extract_tensor::<i64>()?.1[0] as usize);
        let zero = || Tensor::from_array(([1, 1, 640], vec![0f32; 640])).map(|v| v.into_dyn());
        let mut prediction = predict(&mut self.decoder, self.blank, zero()?, zero()?)?;
        let mut text = String::new();
        let mut t = 0;
        let mut emitted = 0;
        while t < count {
            let frame: Vec<_> = (0..dim).map(|d| frames[d * stride + t]).collect();
            let join = self.joiner.run(ort::inputs![
                "encoder_outputs" => Tensor::from_array(([1,dim,1],frame))?,
                "decoder_outputs" => &prediction.value
            ])?;
            let (_, logits) = join["outputs"].try_extract_tensor::<f32>()?;
            let (token_scores, durations) = logits.split_at(self.tokens.len());
            let token = argmax(token_scores);
            let step = argmax(durations);
            if token != self.blank {
                text.push_str(&self.tokens[token]);
                emitted += 1;
                prediction = predict(&mut self.decoder, token, prediction.hidden, prediction.cell)?;
            }
            if step > 0 || token == self.blank || emitted == 10 {
                t += step.max(1);
                emitted = 0;
            }
        }
        let mut chars = text.trim().chars().peekable();
        let mut result = String::new();
        while let Some(ch) = chars.next() {
            if !ch.is_whitespace() || chars.peek().is_some_and(|c| c.is_alphanumeric() || *c == '_') {
                result.push(ch);
            }
        }
        Ok(result)
    }
}
