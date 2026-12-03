//! Local speaker turns, transcript assignment and evaluation.
pub mod algorithm;
pub mod scoring;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Turn {
    pub start: f64,
    pub end: f64,
    pub speaker: usize,
}
