use super::Reader;
use serde_json::{Value, json};

const CHAPTER: &str = r#"{
  "version": 1,
  "passages": [
    {
      "id": "shore",
      "title": "Shore",
      "paragraphs": [[{"text": "She said ", "material": "plain"}, {"text": "stay.", "material": "whisper"}]]
    },
    {
      "id": "home",
      "title": "Home",
      "paragraphs": [[{"text": "At last.", "material": "plain"}]]
    }
  ]
}"#;

fn parse(json: &str) -> Value {
    serde_json::from_str(json).unwrap()
}

#[test]
fn navigates_with_complete_passages_and_holds_at_boundaries() {
    let chapter = parse(CHAPTER);
    let mut reader = Reader::new(CHAPTER).unwrap();
    let shore = reader.current();
    assert_eq!(
        parse(&shore),
        json!({"index": 0, "passage": chapter["passages"][0], "has_previous": false, "has_next": true})
    );
    assert_eq!(reader.previous(), shore);

    let home = reader.next();
    assert_eq!(
        parse(&home),
        json!({"index": 1, "passage": chapter["passages"][1], "has_previous": true, "has_next": false})
    );
    assert_eq!(reader.next(), home);
    assert_eq!(reader.previous(), shore);
    assert_eq!(reader.go_to("home").unwrap(), home);
    assert!(reader.go_to("missing").is_err());
    assert_eq!(reader.current(), home);
    assert_eq!(reader.go_to("shore").unwrap(), shore);
}

#[test]
fn single_passage_has_no_neighbors() {
    let mut chapter = parse(CHAPTER);
    chapter["passages"].as_array_mut().unwrap().truncate(1);
    let mut reader = Reader::new(&chapter.to_string()).unwrap();
    let shore = reader.current();
    assert_eq!(
        parse(&shore),
        json!({"index": 0, "passage": chapter["passages"][0], "has_previous": false, "has_next": false})
    );
    assert_eq!(reader.previous(), shore);
    assert_eq!(reader.next(), shore);
}

#[test]
fn rejects_malformed_json_and_invalid_chapters() {
    assert!(Reader::new("{").is_err());
    assert!(Reader::new(r#"{"version":1,"passages":[]}"#).is_err());

    let mut chapter = parse(CHAPTER);
    chapter["passages"][1]["id"] = json!("shore");
    assert!(Reader::new(&chapter.to_string()).is_err());
}

fn book() -> Value {
    json!({
        "version": 1, "id": "shell",
        "chapters": [
            {"version": 1, "passages": [{
                "id": "shore", "title": "Shore",
                "paragraphs": [
                    [{"text": "Stay.", "material": "whisper", "when": "letter"}],
                    [
                        {"text": "You", "material": "plain", "when": "letter"},
                        {"text": " ", "material": "plain"},
                        {"text": "knew.", "material": "plain", "when": "letter"}
                    ]
                ]
            }]},
            {"version": 1, "passages": [{
                "id": "home", "title": "Home",
                "paragraphs": [
                    [{"text": "Seal", "material": "rift", "discover": "letter"}],
                    [{"text": "Open", "material": "glow+chroma", "when": "letter"}]
                ]
            }]}
        ]
    })
}

#[test]
fn discovery_survives_a_fresh_reader_and_revised_prose() {
    let mut story = book();
    let mut reader = Reader::from_book(&story.to_string()).unwrap();
    let shore = reader.current();

    assert_eq!(
        parse(&shore)["passage"]["paragraphs"],
        json!([[{"text": "Stay.", "material": "plain"}]])
    );
    assert!(reader.discover("letter").is_err());
    assert_eq!(reader.current(), shore);

    let home = parse(&reader.next());

    assert_eq!(home["index"], 1);
    assert_eq!(home["passage"]["paragraphs"][0][0]["discover"], "letter");
    assert_eq!(home["passage"]["paragraphs"][1][0]["material"], "plain");
    assert!(reader.discover("missing").is_err());

    let opened = reader.discover("letter").unwrap();

    assert_eq!(
        parse(&opened)["passage"]["paragraphs"],
        json!([
            [{"text": "Seal", "material": "plain"}],
            [{"text": "Open", "material": "glow+chroma"}]
        ])
    );
    assert!(reader.discover("letter").is_err());
    assert_eq!(reader.current(), opened);

    let save = reader.save();

    assert_eq!(
        parse(&save),
        json!({"version": 1, "book": "shell", "passage": "home", "facts": ["letter"]})
    );

    story["chapters"][0]["passages"][0]["paragraphs"][0][0]["text"] = json!("Still here.");
    let mut fresh = Reader::from_book(&story.to_string()).unwrap();

    assert_eq!(fresh.restore(&save).unwrap(), opened);
    assert_eq!(
        parse(&fresh.previous())["passage"]["paragraphs"],
        json!([
            [{"text": "Still here.", "material": "whisper"}],
            [
                {"text": "You", "material": "plain"},
                {"text": " ", "material": "plain"},
                {"text": "knew.", "material": "plain"}
            ]
        ])
    );
    assert_eq!(fresh.go_to("home").unwrap(), opened);
}

#[test]
fn moving_a_passage_keeps_only_its_unspent_actions_live() {
    let mut story = book();
    story["chapters"][1]["passages"][0]["paragraphs"][0] = json!([
        {"text": "Seal", "material": "rift", "discover": "letter"},
        {"text": "Key", "material": "plain", "discover": "key"}
    ]);
    let mut reader = Reader::from_book(&story.to_string()).unwrap();
    reader.next();
    reader.discover("key").unwrap();
    let saved = reader.save();

    story["chapters"].as_array_mut().unwrap().reverse();
    let mut fresh = Reader::from_book(&story.to_string()).unwrap();
    let home = parse(&fresh.restore(&saved).unwrap());

    assert_eq!(home["index"], 0);
    assert_eq!(home["passage"]["id"], "home");
    assert_eq!(
        home["passage"]["paragraphs"][0],
        json!([
            {"text": "Seal", "material": "rift", "discover": "letter"},
            {"text": "Key", "material": "plain"}
        ])
    );
    assert!(fresh.discover("key").is_err());

    fresh.discover("letter").unwrap();

    assert_eq!(parse(&fresh.save())["facts"], json!(["key", "letter"]));
    assert_eq!(
        parse(&fresh.next())["passage"]["paragraphs"][0][0]["material"],
        "whisper"
    );
}

#[test]
fn restore_is_atomic_and_replaces_rather_than_merges_progress() {
    let mut reader = Reader::from_book(&book().to_string()).unwrap();
    let start = reader.save();
    let shore = reader.current();
    reader.next();
    let home = reader.discover("letter").unwrap();
    let saved = reader.save();

    assert!(reader.restore("{").is_err());
    for (field, value) in [
        ("book", json!("another")),
        ("version", json!(2)),
        ("passage", json!("missing")),
        ("facts", json!(["letter", "other"])),
        ("facts", json!(["letter", "letter"])),
        ("facts", json!([17])),
        ("facts", json!(null)),
        ("unexpected", json!(true)),
    ] {
        let mut invalid = parse(&start);
        invalid[field] = value;

        assert!(reader.restore(&invalid.to_string()).is_err(), "{invalid}");
        assert_eq!(reader.save(), saved);
        assert_eq!(reader.current(), home);
    }

    assert_eq!(reader.restore(&start).unwrap(), shore);
    assert_eq!(reader.save(), start);
    assert_eq!(
        parse(&reader.next())["passage"]["paragraphs"][0][0]["discover"],
        "letter"
    );
}

#[test]
fn validates_the_whole_book_before_returning_a_reader() {
    let first = &book()["chapters"][0];

    assert!(Reader::new(&first.to_string()).is_err());

    for (pointer, value) in [
        ("/version", json!(2)),
        ("/id", json!("Bad")),
        ("/chapters", json!([])),
        ("/chapters/1/version", json!(2)),
        ("/chapters/1/passages", json!([])),
        ("/chapters/1/passages/0/id", json!("shore")),
        ("/chapters/0/passages/0/paragraphs/0/0/when", json!("typo")),
        ("/chapters/1/passages/0/paragraphs/0/0/discover", json!("!")),
        ("/chapters/1/passages/0/paragraphs/0/0/text", json!(" ")),
        (
            "/chapters/1/passages/0/paragraphs/1/0/material",
            json!("blur+blur"),
        ),
        (
            "/chapters/1/passages/0/paragraphs/1/0/material",
            json!("shake+float"),
        ),
        (
            "/chapters/1/passages/0/paragraphs/1/0/material",
            json!("missing"),
        ),
    ] {
        let mut story = book();
        *story.pointer_mut(pointer).unwrap() = value;

        assert!(Reader::from_book(&story.to_string()).is_err(), "{story}");
    }

    let mut story = book();
    story["chapters"][1]["passages"][0]["paragraphs"][0][0]["when"] = json!("letter");

    assert!(Reader::from_book(&story.to_string()).is_err());
}

#[test]
fn standalone_saves_are_scoped_to_the_starting_passage() {
    let mut standalone = Reader::new(&book()["chapters"][1].to_string()).unwrap();
    let open = standalone.discover("letter").unwrap();
    let saved = standalone.save();
    let mut other = Reader::new(CHAPTER).unwrap();

    assert!(other.restore(&saved).is_err());
    assert_eq!(standalone.restore(&saved).unwrap(), open);
}
