use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use std::collections::HashSet;

pub const VERSION: u32 = 1;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Book {
    pub version: u32,
    pub id: String,
    pub chapters: Vec<Chapter>,
}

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
    #[serde(skip_serializing_if = "Option::is_none")]
    pub when: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub discover: Option<String>,
}

// Keep the authored order. Only the public text effects in src/js/contract.js
// can be stacked; the banked water treatments have their own rendering path.
const TEXT_EFFECTS: [&str; 23] = [
    "glow",
    "neon",
    "shadow",
    "rift",
    "chroma",
    "blur",
    "flicker",
    "rainbow",
    "gradient",
    "aura",
    "etch",
    "whisper",
    "sigil_pulse",
    "veil",
    "cadence",
    "cadence_soft",
    "cadence_oracular",
    "cadence_childlike",
    "wiggle",
    "float",
    "shake",
    "glitch",
    "drown",
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "String")]
pub struct Material(Cow<'static, str>);

impl Material {
    pub const PLAIN: Self = Self(Cow::Borrowed("plain"));

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl TryFrom<String> for Material {
    type Error = String;

    fn try_from(name: String) -> Result<Self, String> {
        match name.as_str() {
            "plain" => return Ok(Self::PLAIN),
            "drown:baked" | "drown:reactive" => return Ok(Self(name.into())),
            _ => {}
        }

        let mut effects = name.split('+');
        while let Some(effect) = effects.next() {
            if !TEXT_EFFECTS.contains(&effect) {
                return Err(format!("unknown text effect: {effect:?}"));
            }

            for other in effects.clone() {
                if other == effect {
                    return Err(format!("duplicate text effect: {effect}"));
                }
                if matches!(
                    (effect, other),
                    ("rainbow", "gradient")
                        | ("gradient", "rainbow")
                        | ("shake", "float")
                        | ("float", "shake")
                ) {
                    return Err(format!("conflicting text effects: {effect} and {other}"));
                }
            }
        }

        Ok(Self(name.into()))
    }
}

#[derive(Debug)]
pub struct InvalidChapter {
    pub passage: Option<usize>,
    pub message: String,
}

impl Book {
    pub fn validate(&self) -> Result<(), String> {
        if self.version != VERSION {
            return Err(format!("unsupported book version {}", self.version));
        }
        if !valid_id(&self.id) {
            return Err(format!("invalid book ID: {:?}", self.id));
        }
        if self.chapters.is_empty() {
            return Err("no chapters in book".into());
        }

        let mut ids = HashSet::new();
        for chapter in &self.chapters {
            chapter
                .validate_with(&mut ids)
                .map_err(|error| error.message)?;
        }

        Ok(())
    }
}

impl Chapter {
    pub fn validate(&self) -> Result<(), InvalidChapter> {
        self.validate_with(&mut HashSet::with_capacity(self.passages.len()))
    }

    fn validate_with<'a>(&'a self, ids: &mut HashSet<&'a str>) -> Result<(), InvalidChapter> {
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

                for run in paragraph {
                    if run.text.is_empty() {
                        return Err(invalid(format!("empty text run in passage {id}")));
                    }
                    if run.when.is_some() && run.discover.is_some() {
                        return Err(invalid(format!("conditional discovery in passage {id}")));
                    }
                    if let Some(fact) = run.when.as_ref().or(run.discover.as_ref())
                        && !valid_id(fact)
                    {
                        return Err(invalid(format!(
                            "invalid fact ID in passage {id}: {fact:?}"
                        )));
                    }
                    if run.discover.is_some() && run.text.trim().is_empty() {
                        return Err(invalid(format!("empty discovery label in passage {id}")));
                    }
                }
            }
        }

        Ok(())
    }
}

pub fn valid_id(id: &str) -> bool {
    let mut bytes = id.bytes();

    bytes.next().is_some_and(|byte| byte.is_ascii_lowercase())
        && bytes.all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
}
