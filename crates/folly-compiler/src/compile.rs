//! Compiles one Markdown chapter into a validated [`Chapter`].
//!
//! Accepted: level 2 headings ending in `{#id}`, paragraphs, soft breaks, plain text
//! and unnested effect markers. Everything else is rejected with its line.

use folly_core::{Chapter, Material, Passage, Run, VERSION};
use pulldown_cmark::{Event, HeadingLevel, Parser, Tag, TagEnd};

const EFFECTS: [(&str, Material); 5] = [
    ("{{fx:whisper}}", Material::Whisper),
    ("{{fx:rift}}", Material::Rift),
    ("{{fx:drown}}", Material::Drown),
    ("{{fx:drown:baked}}", Material::DrownBaked),
    ("{{fx:drown:reactive}}", Material::DrownReactive),
];
const CLOSE: &str = "{{/fx}}";

#[derive(Debug)]
pub struct Error {
    /// 1-based line in the source.
    pub line: usize,
    pub message: String,
}

pub fn compile(source: &str) -> Result<Chapter, Error> {
    let source = source.strip_prefix('\u{feff}').unwrap_or(source);
    let fail = |offset: usize, message: String| Error {
        line: line_at(source, offset),
        message,
    };

    let mut chapter = Chapter {
        version: VERSION,
        passages: Vec::new(),
    };
    let mut headings = Vec::new(); // source offset of each passage heading
    let mut text = String::new(); // decoded text of the open heading or paragraph
    let mut start = 0; // source offset of that heading or paragraph

    for (event, range) in Parser::new(source).into_offset_iter() {
        match event {
            Event::Start(
                Tag::Heading {
                    level: HeadingLevel::H2,
                    ..
                }
                | Tag::Paragraph,
            ) => {
                text.clear();
                start = range.start;
            }
            Event::Text(part) => text.push_str(&part),
            Event::SoftBreak => text.push('\n'),
            Event::End(TagEnd::Heading(_)) => {
                let (title, id) = text
                    .strip_suffix('}')
                    .and_then(|rest| rest.rsplit_once("{#"))
                    .ok_or_else(|| fail(start, "heading must end with an explicit {#id}".into()))?;

                if title.contains("{{") || title.contains("}}") {
                    return Err(fail(
                        start,
                        "effect markers are not supported in headings".into(),
                    ));
                }

                chapter.passages.push(Passage {
                    id: id.to_owned(),
                    title: title.trim_end().to_owned(),
                    paragraphs: Vec::new(),
                });
                headings.push(start);
            }
            Event::End(TagEnd::Paragraph) => {
                let passage = chapter.passages.last_mut().ok_or_else(|| {
                    fail(
                        start,
                        "text before the first `## Title {#id}` heading".into(),
                    )
                })?;
                let runs = split_runs(&text).map_err(|(at, message)| Error {
                    line: line_at(source, start) + text[..at].matches('\n').count(),
                    message,
                })?;

                passage.paragraphs.push(runs);
            }
            other => {
                return Err(fail(
                    range.start,
                    format!("unsupported Markdown: {other:?}"),
                ));
            }
        }
    }

    chapter.validate().map_err(|error| {
        let offset = error.passage.map_or(0, |index| headings[index]);

        fail(offset, error.message)
    })?;

    Ok(chapter)
}

fn line_at(source: &str, offset: usize) -> usize {
    1 + source[..offset].matches('\n').count()
}

/// Splits paragraph text into runs. An error carries the byte offset of its cause in `text`.
fn split_runs(text: &str) -> Result<Vec<Run>, (usize, String)> {
    let mut runs = Vec::new();
    let mut open: Option<(usize, &str, Material)> = None;
    let mut pos = 0;

    loop {
        let marker = text[pos..].find("{{").map(|found| pos + found);
        let end = marker.unwrap_or(text.len());

        if let Some(stray) = text[pos..end].find("}}") {
            return Err((pos + stray, "stray `}}` outside a marker".into()));
        }

        if end > pos {
            runs.push(Run {
                text: text[pos..end].to_owned(),
                material: open
                    .as_ref()
                    .map_or(Material::Plain, |(_, _, fx)| fx.clone()),
            });
        }

        let Some(at) = marker else { break };
        let rest = &text[at..];

        if open.is_some() && rest.starts_with(CLOSE) {
            if at == pos {
                return Err((at, "empty effect marker".into()));
            }

            open = None;
            pos = at + CLOSE.len();
            continue;
        }

        if open.is_none()
            && let Some((marker, material)) =
                EFFECTS.into_iter().find(|(name, _)| rest.starts_with(name))
        {
            open = Some((at, marker, material));
            pos = at + marker.len();
            continue;
        }

        let marker = rest.find("}}").map_or(rest, |end| &rest[..end + 2]);

        return Err((at, format!("unsupported marker `{marker}`")));
    }

    match open {
        Some((at, marker, _)) => Err((at, format!("unclosed {marker}"))),
        None => Ok(runs),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use folly_core::Material::{Plain, Whisper};

    fn run(text: &str, material: Material) -> Run {
        Run {
            text: text.into(),
            material,
        }
    }

    #[test]
    fn compiles_passages_paragraphs_and_whisper_runs() {
        let source = "## Shore {#shore}\n\nShe said {{fx:whisper}}stay.{{/fx}}\n\n## Home {#home}\n\nAt last.\n";
        let expected = Chapter {
            version: VERSION,
            passages: vec![
                Passage {
                    id: "shore".into(),
                    title: "Shore".into(),
                    paragraphs: vec![vec![run("She said ", Plain), run("stay.", Whisper)]],
                },
                Passage {
                    id: "home".into(),
                    title: "Home".into(),
                    paragraphs: vec![vec![run("At last.", Plain)]],
                },
            ],
        };

        assert_eq!(compile(source).unwrap(), expected);
    }

    #[test]
    fn adjacent_effects_keep_their_own_material() {
        let runs = split_runs("{{fx:rift}}open{{/fx}}{{fx:drown}}sink{{/fx}} out").unwrap();
        assert_eq!(
            runs,
            vec![
                run("open", Material::Rift),
                run("sink", Material::Drown),
                run(" out", Plain)
            ]
        );
    }

    #[test]
    fn a_reactive_word_does_not_make_its_neighbour_interactive() {
        let runs =
            split_runs("{{fx:drown:reactive}}tap{{/fx}}{{fx:drown:baked}}sea{{/fx}}").unwrap();
        assert_eq!(
            runs,
            vec![
                run("tap", Material::DrownReactive),
                run("sea", Material::DrownBaked)
            ]
        );
    }

    #[test]
    fn preserves_unicode_spacing_and_soft_breaks() {
        // Byte order mark, CRLF, spaces inside and around the marker, a soft break.
        let source = "\u{feff}## Élan — 夜 {#night}\r\n\r\nElle dit : {{fx:whisper}} reste… {{/fx}} puis\r\n夜が来た。\r\n\r\nSecond.\r\n";
        let chapter = compile(source).unwrap();

        assert_eq!(chapter.passages[0].title, "Élan — 夜");
        assert_eq!(
            chapter.passages[0].paragraphs,
            vec![
                vec![
                    run("Elle dit : ", Plain),
                    run(" reste… ", Whisper),
                    run(" puis\n夜が来た。", Plain),
                ],
                vec![run("Second.", Plain)],
            ]
        );
    }

    #[test]
    fn keeps_escaped_markup_as_plain_text() {
        let chapter = compile("## A {#a}\n\n2 \\* 3 &amp; 4 \\*\n").unwrap();

        assert_eq!(
            chapter.passages[0].paragraphs,
            vec![vec![run("2 * 3 & 4 *", Plain)]]
        );
    }

    #[test]
    fn rejects_unsupported_input_at_its_line() {
        for (source, line, needle) in [
            ("## A {#a}\n\none\ntwo *loud*\n", 4, "Emphasis"),
            ("## A {#a}\n\none  \ntwo\n", 3, "HardBreak"),
            ("# Title\n\n## A {#a}\n\nx\n", 1, "Heading"),
            (
                "## A {#a}\n\none\ntwo {{fx:shake}}x{{/fx}}\n",
                4,
                "`{{fx:shake}}`",
            ),
            (
                "## A {#a}\n\n{{fx:whisper}}a {{fx:whisper}}b{{/fx}}{{/fx}}\n",
                3,
                "unsupported marker",
            ),
            ("## A {#a}\n\nstay.{{/fx}}\n", 3, "`{{/fx}}`"),
            (
                "## A {#a}\n\nok\n\none\n{{fx:whisper}}stay.\n\n{{/fx}}\n",
                6,
                "unclosed",
            ),
            ("## A {#a}\n\nfx:whisper}}stay.\n", 3, "stray"),
            ("## A {{fx:whisper}}B{{/fx}} {#a}\n\nx\n", 1, "headings"),
            ("intro\n\n## A {#a}\n\nx\n", 1, "before the first"),
            ("## A {#a}\n\nx\n\n## Shore\n\ny\n", 5, "{#id}"),
            (
                "## A {#a}\n\nstay {{fx:whisper}}{{/fx}} here\n",
                3,
                "empty effect marker",
            ),
            ("", 1, "no passages"),
        ] {
            let error = compile(source).unwrap_err();

            assert_eq!(error.line, line, "{source:?}: {}", error.message);
            assert!(
                error.message.contains(needle),
                "{source:?}: {}",
                error.message
            );
        }
    }

    #[test]
    fn blames_the_passage_that_fails_validation() {
        for (source, line) in [
            // Duplicate ID.
            ("## A {#a}\n\nx\n\n## B {#a}\n\ny\n", 5),
            // Invalid ID followed by a valid passage.
            ("## A {#a}\n\nx\n\n## B {#Bad}\n\ny\n\n## C {#c}\n\nz\n", 5),
            // Passage without paragraphs.
            ("## A {#a}\n\n## B {#b}\n\ny\n", 1),
            // Empty title.
            ("## A {#a}\n\nx\n\n## {#b}\n\ny\n", 5),
        ] {
            let error = compile(source).unwrap_err();

            assert_eq!(error.line, line, "{source:?}: {}", error.message);
        }
    }
}
