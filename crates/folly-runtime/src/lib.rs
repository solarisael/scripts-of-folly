use folly_core::{Chapter, Passage};
use serde::Serialize;
use wasm_bindgen::prelude::wasm_bindgen;

#[wasm_bindgen]
pub struct Reader {
    chapter: Chapter,
    index: usize,
}

#[derive(Serialize)]
struct View<'a> {
    index: usize,
    passage: &'a Passage,
    has_previous: bool,
    has_next: bool,
}

#[wasm_bindgen]
impl Reader {
    #[wasm_bindgen(constructor)]
    pub fn new(chapter_json: &str) -> Result<Reader, String> {
        let chapter: Chapter = serde_json::from_str(chapter_json)
            .map_err(|error| format!("invalid chapter JSON: {error}"))?;
        chapter.validate().map_err(|error| error.message)?;
        Ok(Reader { chapter, index: 0 })
    }

    pub fn current(&self) -> String {
        let view = View {
            index: self.index,
            passage: &self.chapter.passages[self.index],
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
        self.index = self
            .chapter
            .passages
            .iter()
            .position(|passage| passage.id == id)
            .ok_or_else(|| format!("unknown passage ID: {id:?}"))?;
        Ok(self.current())
    }
}

impl Reader {
    fn has_next(&self) -> bool {
        self.index + 1 < self.chapter.passages.len()
    }
}

#[cfg(test)]
mod tests;
