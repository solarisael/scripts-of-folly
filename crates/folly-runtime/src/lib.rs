use folly_core::{Book, Chapter, Material, Passage, Run};
use serde::ser::SerializeSeq;
use serde::{Deserialize, Serialize, Serializer};
use std::collections::BTreeSet;
use wasm_bindgen::prelude::wasm_bindgen;

const SAVE_VERSION: u32 = 1;

#[wasm_bindgen]
pub struct Reader {
    book: String,
    passages: Vec<Passage>,
    index: usize,
    known: BTreeSet<String>,
    facts: BTreeSet<String>,
}

// Borrow the live state when saving. Read a list on restore so duplicates are
// still distinguishable from a well-formed set.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Save<Id = String, Facts = Vec<String>> {
    version: u32,
    book: Id,
    passage: Id,
    facts: Facts,
}

#[derive(Serialize)]
struct View<'a> {
    index: usize,
    passage: PassageView<'a>,
    has_previous: bool,
    has_next: bool,
}

#[derive(Serialize)]
struct PassageView<'a> {
    id: &'a str,
    title: &'a str,
    paragraphs: Paragraphs<'a>,
}

#[derive(Serialize)]
struct RunView<'a> {
    text: &'a str,
    material: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    discover: Option<&'a str>,
}

struct Paragraphs<'a> {
    source: &'a [Vec<Run>],
    facts: &'a BTreeSet<String>,
}

impl Paragraphs<'_> {
    fn resolve<'a>(&self, run: &'a Run) -> Option<RunView<'a>> {
        let locked = run
            .when
            .as_ref()
            .is_some_and(|fact| !self.facts.contains(fact));

        if locked && run.material == Material::PLAIN {
            return None;
        }

        let spent = run
            .discover
            .as_ref()
            .is_some_and(|fact| self.facts.contains(fact));

        Some(RunView {
            text: &run.text,
            material: if locked || spent {
                "plain"
            } else {
                run.material.as_str()
            },
            discover: if spent { None } else { run.discover.as_deref() },
        })
    }
}

impl Serialize for Paragraphs<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut paragraphs = serializer.serialize_seq(None)?;
        let mut visible = Vec::new();

        for paragraph in self.source {
            if paragraph
                .iter()
                .all(|run| run.when.is_none() && run.discover.is_none())
            {
                paragraphs.serialize_element(paragraph)?;
                continue;
            }

            visible.clear();
            visible.extend(paragraph.iter().filter_map(|run| self.resolve(run)));

            if visible.iter().any(|run| !run.text.trim().is_empty()) {
                paragraphs.serialize_element(&visible)?;
            }
        }

        paragraphs.end()
    }
}

#[wasm_bindgen]
impl Reader {
    #[wasm_bindgen(constructor)]
    pub fn new(chapter_json: &str) -> Result<Reader, String> {
        let chapter: Chapter = serde_json::from_str(chapter_json)
            .map_err(|error| format!("invalid chapter JSON: {error}"))?;

        chapter.validate().map_err(|error| error.message)?;

        let book = format!("chapter:{}", chapter.passages[0].id);

        Self::open(book, chapter.passages)
    }

    pub fn from_book(book_json: &str) -> Result<Reader, String> {
        let book: Book = serde_json::from_str(book_json)
            .map_err(|error| format!("invalid book JSON: {error}"))?;

        book.validate()?;

        let passages = book
            .chapters
            .into_iter()
            .flat_map(|chapter| chapter.passages)
            .collect();

        Self::open(book.id, passages)
    }

    pub fn current(&self) -> String {
        let passage = self.passage();
        let view = View {
            index: self.index,
            passage: PassageView {
                id: &passage.id,
                title: &passage.title,
                paragraphs: Paragraphs {
                    source: &passage.paragraphs,
                    facts: &self.facts,
                },
            },
            has_previous: self.index > 0,
            has_next: self.has_next(),
        };

        serde_json::to_string(&view).expect("reader views contain only JSON-compatible values")
    }

    pub fn next(&mut self) -> String {
        if self.has_next() {
            self.index += 1;
        }
        self.current()
    }

    pub fn previous(&mut self) -> String {
        self.index = self.index.saturating_sub(1);
        self.current()
    }

    pub fn go_to(&mut self, id: &str) -> Result<String, String> {
        self.index = self.index_for(id)?;

        Ok(self.current())
    }

    pub fn discover(&mut self, fact: &str) -> Result<String, String> {
        let mut runs = self.passage().paragraphs.iter().flatten();

        if self.facts.contains(fact) || !runs.any(|run| run.discover.as_deref() == Some(fact)) {
            return Err(format!("discovery not available here: {fact:?}"));
        }

        self.facts.insert(fact.to_owned());

        Ok(self.current())
    }

    pub fn save(&self) -> String {
        let save = Save {
            version: SAVE_VERSION,
            book: &self.book,
            passage: &self.passage().id,
            facts: &self.facts,
        };

        serde_json::to_string(&save).expect("reader saves contain only JSON-compatible values")
    }

    pub fn restore(&mut self, json: &str) -> Result<String, String> {
        let save: Save =
            serde_json::from_str(json).map_err(|error| format!("invalid save JSON: {error}"))?;

        if save.version != SAVE_VERSION {
            return Err(format!("unsupported save version {}", save.version));
        }
        if save.book != self.book {
            return Err(format!("save belongs to a different book: {:?}", save.book));
        }

        let index = self.index_for(&save.passage)?;
        let mut facts = BTreeSet::new();

        for fact in save.facts {
            if !self.known.contains(&fact) {
                return Err(format!("unknown fact in save: {fact:?}"));
            }
            if !facts.insert(fact) {
                return Err("duplicate fact in save".into());
            }
        }

        self.index = index;
        self.facts = facts;

        Ok(self.current())
    }
}

impl Reader {
    fn open(book: String, passages: Vec<Passage>) -> Result<Self, String> {
        // A chapter can refer to a discovery in a later file. Resolve these
        // references only once all chapters have been assembled.
        let runs = passages
            .iter()
            .flat_map(|passage| passage.paragraphs.iter().flatten());
        let known: BTreeSet<_> = runs
            .clone()
            .filter_map(|run| run.discover.clone())
            .collect();
        let mut conditions = runs.filter_map(|run| run.when.as_ref());

        if let Some(fact) = conditions.find(|fact| !known.contains(*fact)) {
            return Err(format!("unknown fact in book: {fact:?}"));
        }

        Ok(Self {
            book,
            passages,
            index: 0,
            known,
            facts: BTreeSet::new(),
        })
    }

    fn passage(&self) -> &Passage {
        &self.passages[self.index]
    }

    fn index_for(&self, id: &str) -> Result<usize, String> {
        self.passages
            .iter()
            .position(|passage| passage.id == id)
            .ok_or_else(|| format!("unknown passage ID: {id:?}"))
    }

    fn has_next(&self) -> bool {
        self.index + 1 < self.passages.len()
    }
}

#[cfg(test)]
mod tests;
