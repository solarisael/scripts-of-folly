use serde::{Deserialize, Serialize};
use std::collections::HashSet;

pub const VERSION: u32 = 1;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Chapter {
    pub version: u32,
    pub passages: Vec<Passage>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Passage {
    pub id: String,
    pub title: String,
    pub paragraphs: Vec<Vec<Run>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Run {
    pub text: String,
    pub material: Material,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Material {
    Plain,
    Whisper,
    Rift,
    Drown,
    #[serde(rename = "drown:baked")]
    DrownBaked,
    #[serde(rename = "drown:reactive")]
    DrownReactive,
}

#[derive(Debug)]
pub struct InvalidChapter {
    pub passage: Option<usize>,
    pub message: String,
}

impl Chapter {
    pub fn validate(&self) -> Result<(), InvalidChapter> {
        if self.version != VERSION {
            return Err(InvalidChapter {
                passage: None,
                message: format!("unsupported chapter version {}", self.version),
            });
        }
        if self.passages.is_empty() {
            return Err(InvalidChapter {
                passage: None,
                message: "no passages in chapter".into(),
            });
        }

        let mut ids = HashSet::with_capacity(self.passages.len());
        for (index, passage) in self.passages.iter().enumerate() {
            let invalid = |message| InvalidChapter {
                passage: Some(index),
                message,
            };
            let id = &passage.id;

            if !valid_id(id) {
                return Err(invalid(format!("invalid passage ID: {id:?}")));
            }
            if !ids.insert(id) {
                return Err(invalid(format!("duplicate passage ID: {id}")));
            }
            if passage.title.trim().is_empty() || passage.paragraphs.is_empty() {
                return Err(invalid(format!("passage {id} needs a title and text")));
            }

            for paragraph in &passage.paragraphs {
                if paragraph.iter().all(|run| run.text.trim().is_empty()) {
                    return Err(invalid(format!("empty paragraph in passage {id}")));
                }
                if paragraph.iter().any(|run| run.text.is_empty()) {
                    return Err(invalid(format!("empty text run in passage {id}")));
                }
            }
        }

        Ok(())
    }
}

fn valid_id(id: &str) -> bool {
    let mut bytes = id.bytes();

    bytes.next().is_some_and(|byte| byte.is_ascii_lowercase())
        && bytes.all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
}
