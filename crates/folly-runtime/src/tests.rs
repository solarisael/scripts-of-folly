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
