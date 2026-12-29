use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use kupu::board;
use kupu::docs;
use kupu::proposals::{self, Proposal, ProposalState};
use serde_json::json;

fn sandbox(name: &str) -> PathBuf {
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!(
        "kupu-proposals-{name}-{}-{nonce}",
        std::process::id()
    ));
    fs::create_dir(&dir).unwrap();
    dir
}

fn board_with_card(root: &Path, text: &str) -> (String, String) {
    let (_, rev) = board::create_board(root, "article", None).unwrap();
    let meta = board::CardMeta {
        kind: board::CardKind::Section,
        x: 0.0,
        y: 0.0,
        url: None,
        extra: Default::default(),
    };
    let (id, _created_rev) = board::create_card(root, "article", text, meta, rev).unwrap();
    let (mut b, rev) = board::read_board(root, "article").unwrap();
    b.spine = vec![id.clone()];
    let rev = board::save_board(root, "article", &b, rev).unwrap();
    assert!(rev > 0);
    (id, board::snapshot(root, "article").unwrap().rev)
}

fn proposal(root: &Path, body: serde_json::Value) -> Proposal {
    let (title, items) = proposals::validate_block(root, "article", &body.to_string()).unwrap();
    Proposal {
        id: "p1".into(),
        title,
        state: ProposalState::Proposed,
        items,
        error: None,
    }
}

fn split_body(card: &str, sections: serde_json::Value) -> serde_json::Value {
    json!({
        "title": "Разложить",
        "actions": [{
            "op": "split",
            "card": card,
            "sections": sections,
        }]
    })
}

fn strip_added_heading<'a>(text: &'a str, title: &str) -> &'a str {
    text.strip_prefix(&format!("## {title}\n\n")).unwrap_or(text)
}

fn card_files(root: &Path) -> Vec<String> {
    let mut out: Vec<String> = fs::read_dir(root.join("article/cards"))
        .unwrap()
        .flatten()
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .collect();
    out.sort();
    out
}

#[test]
fn split_roundtrip_crlf_positions_and_original_are_preserved() {
    let root = sandbox("split");
    let original = "intro line\r\n\r\n## Second\r\nbody\r\nafter\r\n";
    let (card, rev) = board_with_card(&root, original);
    let p = proposal(
        &root,
        split_body(
            &card,
            json!([
                {"ref":"s1","line":1,"starts":"intro line","title":"Intro"},
                {"ref":"s2","line":3,"starts":"## Second","title":"Second"},
                {"ref":"s3","line":5,"starts":"after","title":"After"},
            ]),
        ),
    );
    let result = proposals::apply(&root, "article", &p, &[], &rev).unwrap();
    assert_eq!(result.created.len(), 3);
    let (board_after, _) = board::read_board(&root, "article").unwrap();
    assert_eq!(board_after.cards[&card].kind, board::CardKind::Cut);
    assert_eq!(board_after.spine.len(), 3);
    let original_text = docs::read(&root, &format!("article/cards/{card}.md")).unwrap().0;
    assert_eq!(original_text, original);

    let mut roundtrip = String::new();
    for (reference, title) in [("s1", "Intro"), ("s2", "Second"), ("s3", "After")] {
        let id = &result.created[reference];
        let text = docs::read(&root, &format!("article/cards/{id}.md")).unwrap().0;
        roundtrip.push_str(strip_added_heading(&text, title));
    }
    assert_eq!(roundtrip, original, "section bodies reconstruct the source bytes");

    let rects: Vec<_> = board_after
        .cards
        .values()
        .map(|card| {
            let (w, h) = if card.kind == board::CardKind::Section {
                (310.0, 186.0)
            } else {
                (268.0, 132.0)
            };
            (card.x, card.y, w, h)
        })
        .collect();
    for (i, a) in rects.iter().enumerate() {
        for b in &rects[i + 1..] {
            assert!(
                a.0 >= b.0 + b.2 || b.0 >= a.0 + a.2 || a.1 >= b.1 + b.3 || b.1 >= a.1 + a.3,
                "cards overlap: {a:?} {b:?}"
            );
        }
    }
    fs::remove_dir_all(&root).ok();
}

#[test]
fn split_validation_rejects_disordered_lines_changed_text_and_code_boundaries() {
    let root = sandbox("invalid-split");
    let original = "a\n```\ncode\n```\nb\nc\n";
    let (card, rev) = board_with_card(&root, original);
    let disordered = split_body(
        &card,
        json!([
            {"ref":"s1","line":1,"starts":"a","title":"A"},
            {"ref":"s2","line":6,"starts":"c","title":"C"},
            {"ref":"s3","line":5,"starts":"b","title":"B"},
        ]),
    );
    assert!(proposals::validate_block(&root, "article", &disordered.to_string()).is_err());

    let inside_code = split_body(
        &card,
        json!([
            {"ref":"s1","line":1,"starts":"a","title":"A"},
            {"ref":"s2","line":3,"starts":"code","title":"Code"},
        ]),
    );
    let error = proposals::validate_block(&root, "article", &inside_code.to_string())
        .unwrap_err()
        .to_string();
    assert!(error.contains("блока кода"), "{error}");

    let valid = proposal(
        &root,
        split_body(
            &card,
            json!([
                {"ref":"s1","line":1,"starts":"a","title":"A"},
                {"ref":"s2","line":5,"starts":"b","title":"B"},
            ]),
        ),
    );
    docs::write(&root, &format!("article/cards/{card}.md"), "a\n```\ncode\n```\nCHANGED\nc\n", None).unwrap();
    let before_files = card_files(&root);
    let before_rev = board::snapshot(&root, "article").unwrap().rev;
    assert!(proposals::apply(&root, "article", &valid, &[], &rev).is_err());
    assert_eq!(card_files(&root), before_files);
    assert_eq!(board::snapshot(&root, "article").unwrap().rev, before_rev);
    fs::remove_dir_all(&root).ok();
}

#[test]
fn skipped_item_removes_its_links_and_unknown_refs_or_bad_urls_are_invalid() {
    let root = sandbox("skip-links");
    let (section, rev) = board_with_card(&root, "Text mentions https://example.com/source\n");
    let body = json!({
        "title":"Материалы",
        "actions":[
            {"op":"add","ref":"n1","kind":"note","title":"Note","text":"## Note\n"},
            {"op":"add","ref":"src","kind":"source","title":"Source","url":"https://example.com/source","in_text":true},
            {"op":"link","from":"n1","to":"src"},
            {"op":"link","from":section,"to":"n1"}
        ]
    });
    let p = proposal(&root, body);
    let result = proposals::apply(&root, "article", &p, &["i2".into()], &rev).unwrap();
    assert!(!result.created.contains_key("src"));
    let (after, _) = board::read_board(&root, "article").unwrap();
    let note = &result.created["n1"];
    assert!(after.cards.contains_key(note));
    assert!(after.links.iter().all(|link| link.from != *note && link.to != *note || link.from == section));
    assert_eq!(after.links.len(), 1, "only the link unrelated to the skipped source remains");
    assert!(after.links.iter().any(|link| link.from == section && link.to == *note));

    let unknown = json!({"actions":[{"op":"link","from":"missing","to":section}]});
    assert!(proposals::validate_block(&root, "article", &unknown.to_string()).is_err());
    let bad_url = json!({"actions":[{"op":"add","ref":"x","kind":"source","title":"X","url":"javascript:alert(1)"}]});
    assert!(proposals::validate_block(&root, "article", &bad_url.to_string()).is_err());
    let invented = json!({"actions":[{"op":"add","ref":"x","kind":"source","title":"X","url":"https://invented.example/x","in_text":true}]});
    assert!(proposals::validate_block(&root, "article", &invented.to_string()).is_err());
    fs::remove_dir_all(&root).ok();
}

#[test]
fn skipped_split_keeps_the_original_card_in_an_order_action() {
    let root = sandbox("skip-split-order");
    let (card, rev) = board_with_card(&root, "one\ntwo\n");
    let body = json!({
        "title":"Разложить и упорядочить",
        "actions":[
            {"op":"split","card":card,"sections":[
                {"ref":"s1","line":1,"starts":"one","title":"One"},
                {"ref":"s2","line":2,"starts":"two","title":"Two"}
            ]},
            {"op":"order","spine":["s1","s2"]}
        ]
    });
    let p = proposal(&root, body);
    let result = proposals::apply(&root, "article", &p, &["i1".into()], &rev).unwrap();
    assert!(result.created.is_empty());
    let (after, _) = board::read_board(&root, "article").unwrap();
    assert_eq!(after.spine, vec![card.clone()]);
    assert_eq!(after.cards[&card].kind, board::CardKind::Section);
    assert_eq!(card_files(&root).len(), 1, "no replacement files were created");
    fs::remove_dir_all(&root).ok();
}

#[test]
fn add_materializes_the_title_as_a_heading_unless_text_already_has_one() {
    let root = sandbox("add-title");
    let (_section, rev) = board_with_card(&root, "section\n");
    let body = json!({
        "title":"Добавить материалы",
        "actions":[
            {"op":"add","ref":"a1","kind":"note","title":"Заметка","text":"Тело заметки\n"},
            {"op":"add","ref":"a2","kind":"note","title":"Внешний заголовок","text":"## Уже есть\nТело\n"}
        ]
    });
    let p = proposal(&root, body);
    let result = proposals::apply(&root, "article", &p, &[], &rev).unwrap();
    let first = docs::read(&root, &format!("article/cards/{}.md", result.created["a1"])).unwrap().0;
    let second = docs::read(&root, &format!("article/cards/{}.md", result.created["a2"])).unwrap().0;
    assert_eq!(first, "## Заметка\n\nТело заметки\n");
    assert_eq!(second, "## Уже есть\nТело\n");
    fs::remove_dir_all(&root).ok();
}

#[test]
fn conflict_repeat_apply_and_paths_outside_the_board_are_safe() {
    let root = sandbox("atomic");
    let (card, rev) = board_with_card(&root, "one\ntwo\n");
    let p = proposal(
        &root,
        split_body(
            &card,
            json!([
                {"ref":"s1","line":1,"starts":"one","title":"One"},
                {"ref":"s2","line":2,"starts":"two","title":"Two"},
            ]),
        ),
    );
    let before_files = card_files(&root);
    assert!(proposals::apply(&root, "article", &p, &[], "1").is_err());
    assert_eq!(card_files(&root), before_files, "a conflict must not leave orphan files");
    assert!(proposals::apply(&root, "../article", &p, &[], &rev).is_err());

    let first = proposals::apply(&root, "article", &p, &[], &rev).unwrap();
    let mut applied = p.clone();
    applied.state = ProposalState::Applied;
    assert!(proposals::apply(&root, "article", &applied, &[], &first.rev).is_err());
    assert!(proposals::apply(&root, "article", &p, &["missing".into()], &first.rev).is_err());
    fs::remove_dir_all(&root).ok();
}

#[test]
fn undo_restores_board_moves_files_to_trash_and_refuses_after_edits() {
    let root = sandbox("undo");
    let (card, rev) = board_with_card(&root, "one\ntwo\n");
    let p = proposal(
        &root,
        split_body(
            &card,
            json!([
                {"ref":"s1","line":1,"starts":"one","title":"One"},
                {"ref":"s2","line":2,"starts":"two","title":"Two"},
            ]),
        ),
    );
    let before = board::read_board(&root, "article").unwrap().0;
    let applied = proposals::apply(&root, "article", &p, &[], &rev).unwrap();
    let new_id = applied.created["s1"].clone();
    let new_rel = format!("article/cards/{new_id}.md");
    assert!(root.join(&new_rel).is_file());

    let undone_rev = proposals::undo(&root, "article", &applied.undo, &applied.rev).unwrap();
    let (restored, _) = board::read_board(&root, "article").unwrap();
    assert_eq!(restored, before);
    assert!(!root.join(&new_rel).exists());
    assert!(root.join("article/.trash").read_dir().unwrap().count() >= 1);
    assert_ne!(undone_rev, applied.rev);

    // A fresh application followed by an edit to a created file must not be
    // undoable: undo would silently discard that edit.
    let p2 = proposal(
        &root,
        split_body(
            &card,
            json!([
                {"ref":"s1","line":1,"starts":"one","title":"One"},
                {"ref":"s2","line":2,"starts":"two","title":"Two"},
            ]),
        ),
    );
    let rev2 = board::snapshot(&root, "article").unwrap().rev;
    let applied2 = proposals::apply(&root, "article", &p2, &[], &rev2).unwrap();
    let edit_rel = format!("article/cards/{}.md", applied2.created["s1"]);
    docs::write(&root, &edit_rel, "edited\n", None).unwrap();
    assert!(proposals::undo(&root, "article", &applied2.undo, &applied2.rev).is_err());
    assert!(root.join(&edit_rel).is_file());
    fs::remove_dir_all(&root).ok();
}
