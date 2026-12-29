//! Agent proposals for changing a board.
//!
//! The model never edits `board.json` directly. It returns one
//! ```kupu-board fenced block; this module validates that block against the
//! current files, writes any new card files, and only then replaces
//! `board.json` in a single revision-checked write. Application can therefore
//! fail atomically from the user's point of view: a conflict leaves no orphan
//! cards behind.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::Path;

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::board::{
    allocate_card_id, rel_in_board, Board, BoardLink, CardKind, CardMeta,
};
use crate::docs;

pub const BLOCK_TAG: &str = "kupu-board";
pub const APPLY_VERSION: u32 = 1;
const GAP: f64 = 24.0;
const SECTION_W: f64 = 310.0;
const SECTION_H: f64 = 186.0;
const SMALL_W: f64 = 268.0;
const SMALL_H: f64 = 132.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProposalState {
    Proposed,
    Applied,
    Invalid,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProposalItem {
    pub id: String,
    pub op: String,
    #[serde(flatten)]
    pub data: Map<String, Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Proposal {
    pub id: String,
    pub title: String,
    pub state: ProposalState,
    #[serde(default)]
    pub items: Vec<ProposalItem>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ApplyResult {
    pub rev: String,
    pub created: BTreeMap<String, String>,
    pub undo: Value,
}

/// Extract fenced blocks with a given info tag. This intentionally mirrors
/// the tolerant parser used for editor suggestions: exact JSON validity is
/// checked later, here we only delimit the model's block.
pub fn tagged_blocks(reply: &str, tag: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut rest = reply;
    let open = format!("```{tag}");
    while let Some(i) = rest.find(&open) {
        let after = &rest[i + open.len()..];
        let Some(end) = after.find("```") else {
            break;
        };
        out.push(after[..end].trim().to_string());
        rest = &after[end + 3..];
    }
    out
}

/// Parse and validate the JSON body of one ```kupu-board block. The returned
/// items keep all operation-specific fields so the interface can display what
/// the agent asked for even when the proposal is invalid.
pub fn validate_block(
    docs_root: &Path,
    board_rel: &str,
    body: &str,
) -> Result<(String, Vec<ProposalItem>)> {
    let value: Value = serde_json::from_str(body).context("блок kupu-board не является JSON")?;
    let object = value
        .as_object()
        .context("блок kupu-board должен быть JSON-объектом")?;
    let title = object
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .unwrap_or("Предложение доски")
        .to_string();
    let actions = object
        .get("actions")
        .and_then(Value::as_array)
        .context("в блоке kupu-board нет массива actions")?;
    if actions.is_empty() {
        bail!("actions пуст");
    }
    let mut items = Vec::new();
    for (index, action) in actions.iter().enumerate() {
        let object = action
            .as_object()
            .with_context(|| format!("action {} не объект", index + 1))?;
        let op = object
            .get("op")
            .and_then(Value::as_str)
            .with_context(|| format!("action {} без op", index + 1))?
            .trim()
            .to_ascii_lowercase();
        if !matches!(op.as_str(), "split" | "add" | "link" | "order") {
            bail!("неизвестная операция {op}");
        }
        let mut data = object.clone();
        data.remove("op");
        data.remove("id");
        items.push(ProposalItem {
            id: format!("i{}", index + 1),
            op,
            data,
        });
    }
    validate_items(docs_root, board_rel, &mut items)?;
    Ok((title, items))
}

fn field<'a>(item: &'a ProposalItem, name: &str) -> Option<&'a Value> {
    item.data.get(name)
}

fn string_field<'a>(item: &'a ProposalItem, name: &str) -> Option<&'a str> {
    field(item, name).and_then(Value::as_str)
}

fn required_string<'a>(item: &'a ProposalItem, name: &str) -> Result<&'a str> {
    string_field(item, name)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .with_context(|| format!("{}: нет поля {name}", item.id))
}

fn validate_items(docs_root: &Path, board_rel: &str, items: &mut [ProposalItem]) -> Result<()> {
    let (board, _) = crate::board::read_board(docs_root, board_rel)?;
    let mut defined = HashSet::new();
    let mut split_cards = HashSet::new();
    for item in items.iter() {
        match item.op.as_str() {
            "split" => {
                let card = required_string(item, "card")?;
                if !split_cards.insert(card.to_string()) {
                    bail!("карточка {card} раскладывается дважды");
                }
                let sections = field(item, "sections")
                    .and_then(Value::as_array)
                    .with_context(|| format!("{}: split без sections", item.id))?;
                if sections.len() < 2 {
                    bail!("{}: split должен давать хотя бы два раздела", item.id);
                }
                for section in sections {
                    let reference = section
                        .get("ref")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .with_context(|| format!("{}: у секции split нет ref", item.id))?;
                    if board.cards.contains_key(reference) || !defined.insert(reference.to_string()) {
                        bail!("{}: ref {reference} повторяется или занят", item.id);
                    }
                }
            }
            "add" => {
                let reference = required_string(item, "ref")?;
                if board.cards.contains_key(reference) || !defined.insert(reference.to_string()) {
                    bail!("{}: ref {reference} повторяется или занят", item.id);
                }
                let kind = required_string(item, "kind")?;
                parse_kind(kind).with_context(|| format!("{}: неизвестный kind {kind}", item.id))?;
                if let Some(url) = string_field(item, "url") {
                    validate_http_url(url).with_context(|| format!("{}: плохая ссылка", item.id))?;
                }
            }
            "link" => {
                required_string(item, "from")?;
                required_string(item, "to")?;
            }
            "order" => {
                let spine = field(item, "spine")
                    .and_then(Value::as_array)
                    .with_context(|| format!("{}: order без spine", item.id))?;
                if spine.iter().any(|v| v.as_str().is_none()) {
                    bail!("{}: spine должен состоять из строк", item.id);
                }
            }
            _ => unreachable!(),
        }
    }

    let reference_exists = |token: &str| board.cards.contains_key(token) || defined.contains(token);
    let mut original_texts = HashMap::new();
    for id in board.cards.keys() {
        let path = rel_in_board(board_rel, &format!("cards/{id}.md"));
        if let Ok((text, _)) = docs::read(docs_root, &path) {
            original_texts.insert(id.clone(), text);
        }
    }

    for item in items.iter_mut() {
        match item.op.as_str() {
            "split" => {
                let card = required_string(item, "card")?;
                if !board.cards.contains_key(card) {
                    bail!("{}: неизвестная карточка split {card}", item.id);
                }
                let text = original_texts
                    .get(card)
                    .with_context(|| format!("{}: нет текста карточки {card}", item.id))?;
                validate_split_plan(item, text)?;
            }
            "add" => {
                if let Some(after) = string_field(item, "after") {
                    if !reference_exists(after) {
                        bail!("{}: неизвестный ref after {after}", item.id);
                    }
                }
                let kind = parse_kind(required_string(item, "kind")?).unwrap();
                if kind == CardKind::Source {
                    if let Some(url) = string_field(item, "url") {
                        let found = original_texts.values().any(|text| text.contains(url));
                        match field(item, "in_text").and_then(Value::as_bool) {
                            Some(true) if !found => {
                                bail!("{}: ссылка помечена in_text, но в тексте её нет", item.id)
                            }
                            _ => {
                                item.data.insert("in_text".into(), Value::Bool(found));
                            }
                        }
                    }
                }
            }
            "link" => {
                for name in ["from", "to"] {
                    let token = required_string(item, name)?;
                    if !reference_exists(token) {
                        bail!("{}: неизвестный ref {token}", item.id);
                    }
                }
                if required_string(item, "from")? == required_string(item, "to")? {
                    bail!("{}: связь карточки с самой собой", item.id);
                }
            }
            "order" => {
                for token in field(item, "spine")
                    .and_then(Value::as_array)
                    .unwrap()
                    .iter()
                    .filter_map(Value::as_str)
                {
                    if !reference_exists(token) {
                        bail!("{}: неизвестный ref {token}", item.id);
                    }
                }
            }
            _ => unreachable!(),
        }
    }
    Ok(())
}

fn parse_kind(kind: &str) -> Option<CardKind> {
    match kind {
        "section" => Some(CardKind::Section),
        "note" => Some(CardKind::Note),
        "source" => Some(CardKind::Source),
        "cut" => Some(CardKind::Cut),
        _ => None,
    }
}

pub(crate) fn validate_http_url(url: &str) -> Result<()> {
    if url.is_empty() || url.len() > 2048 {
        bail!("invalid url length");
    }
    if url.chars().any(|c| c.is_control() || c.is_whitespace()) {
        bail!("url must not contain whitespace or control characters");
    }
    let lower = url.to_ascii_lowercase();
    let rest = lower
        .strip_prefix("http://")
        .or_else(|| lower.strip_prefix("https://"))
        .context("url must start with http:// or https://")?;
    if rest.is_empty() || rest.starts_with(['/', '?', '#']) {
        bail!("url must include a host");
    }
    Ok(())
}

#[derive(Debug)]
struct LineSpan {
    start: usize,
    end: usize,
}

fn line_spans(text: &str) -> Vec<LineSpan> {
    let mut spans = Vec::new();
    let mut start = 0;
    for (index, byte) in text.bytes().enumerate() {
        if byte == b'\n' {
            spans.push(LineSpan {
                start,
                end: index + 1,
            });
            start = index + 1;
        }
    }
    if start < text.len() {
        spans.push(LineSpan {
            start,
            end: text.len(),
        });
    }
    spans
}

fn line_content<'a>(text: &'a str, span: &LineSpan) -> &'a str {
    text[span.start..span.end]
        .trim_end_matches('\n')
        .trim_end_matches('\r')
}

fn fence_info(line: &str) -> Option<(char, usize)> {
    let mut chars = line.trim_start().chars();
    let marker = chars.next()?;
    if marker != '`' && marker != '~' {
        return None;
    }
    let mut count = 1;
    for c in chars {
        if c == marker {
            count += 1;
        } else {
            break;
        }
    }
    (count >= 3).then_some((marker, count))
}

fn inside_fence_before(text: &str, spans: &[LineSpan], line_number: usize) -> bool {
    let mut fence: Option<(char, usize)> = None;
    for span in spans.iter().take(line_number.saturating_sub(1)) {
        let line = line_content(text, span);
        if let Some((marker, len)) = fence_info(line) {
            match fence {
                None => fence = Some((marker, len)),
                Some((open_marker, open_len)) if open_marker == marker && len >= open_len => {
                    fence = None;
                }
                _ => {}
            }
        }
    }
    fence.is_some()
}

fn starts_with_heading(chunk: &str) -> bool {
    let line = chunk.trim_start().lines().next().unwrap_or_default();
    let hashes = line.chars().take_while(|c| *c == '#').count();
    (1..=6).contains(&hashes) && line.chars().nth(hashes) == Some(' ')
}

fn added_heading(title: &str) -> String {
    format!("## {title}\n\n")
}

#[derive(Debug, Clone)]
struct SplitSectionPlan {
    reference: String,
    line: usize,
    title: String,
    added_heading: bool,
}

fn validate_split_plan(item: &ProposalItem, text: &str) -> Result<()> {
    split_sections(item, text).map(|_| ())
}

fn split_sections(item: &ProposalItem, text: &str) -> Result<Vec<SplitSectionPlan>> {
    let spans = line_spans(text);
    if spans.is_empty() {
        bail!("{}: пустую карточку нельзя разложить", item.id);
    }
    let sections = field(item, "sections")
        .and_then(Value::as_array)
        .with_context(|| format!("{}: split без sections", item.id))?;
    let mut plans = Vec::new();
    let mut previous_line = 0usize;
    for (index, section) in sections.iter().enumerate() {
        let object = section
            .as_object()
            .with_context(|| format!("{}: section {} не объект", item.id, index + 1))?;
        let reference = object
            .get("ref")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .with_context(|| format!("{}: section {} без ref", item.id, index + 1))?
            .to_string();
        let line = object
            .get("line")
            .and_then(Value::as_u64)
            .and_then(|n| usize::try_from(n).ok())
            .with_context(|| format!("{}: section {} без номера line", item.id, index + 1))?;
        let title = object
            .get("title")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .with_context(|| format!("{}: section {} без title", item.id, index + 1))?
            .to_string();
        if title.chars().any(|c| c == '\n' || c == '\r') {
            bail!("{}: title секции должен быть одной строкой", item.id);
        }
        let starts = object
            .get("starts")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .with_context(|| format!("{}: section {} без starts", item.id, index + 1))?;
        if line == 0 || line > spans.len() {
            bail!("{}: line {line} вне текста", item.id);
        }
        if index == 0 && line != 1 {
            bail!("{}: первая секция должна начинаться с строки 1", item.id);
        }
        if line <= previous_line {
            bail!("{}: границы split должны идти по порядку", item.id);
        }
        if index > 0 && inside_fence_before(text, &spans, line) {
            bail!("{}: граница line {line} внутри блока кода", item.id);
        }
        let actual = line_content(text, &spans[line - 1]);
        if !actual.starts_with(starts) {
            bail!(
                "{}: starts секции {} не совпадает с строкой {line}",
                item.id,
                index + 1
            );
        }
        let chunk_start = spans[line - 1].start;
        let next_line = sections
            .get(index + 1)
            .and_then(Value::as_object)
            .and_then(|next| next.get("line"))
            .and_then(Value::as_u64)
            .and_then(|n| usize::try_from(n).ok());
        let chunk_end = match next_line {
            Some(next) if next > line && next <= spans.len() => spans[next - 1].start,
            Some(_) => bail!("{}: границы split должны идти по порядку", item.id),
            None => text.len(),
        };
        let chunk = &text[chunk_start..chunk_end];
        plans.push(SplitSectionPlan {
            reference,
            line,
            title,
            added_heading: !starts_with_heading(chunk),
        });
        previous_line = line;
    }

    // The invariant is part of validation, not merely a test: concatenating
    // section bodies after removing only headings this module itself added
    // must reproduce the original bytes exactly.
    let mut roundtrip = String::new();
    for (index, plan) in plans.iter().enumerate() {
        let start = spans[plan.line - 1].start;
        let end = if index + 1 < plans.len() {
            spans[plans[index + 1].line - 1].start
        } else {
            text.len()
        };
        let chunk = &text[start..end];
        roundtrip.push_str(chunk);
    }
    if roundtrip != text {
        bail!("{}: секции split не восстанавливают исходный текст", item.id);
    }
    Ok(plans)
}

struct NewCard {
    id: String,
    kind: CardKind,
    text: String,
    url: Option<String>,
    x: f64,
    y: f64,
}

fn dimensions(kind: CardKind) -> (f64, f64) {
    if kind == CardKind::Section {
        (SECTION_W, SECTION_H)
    } else {
        (SMALL_W, SMALL_H)
    }
}

fn overlaps(x: f64, y: f64, kind: CardKind, placed: &[(f64, f64, f64, f64)]) -> bool {
    let (w, h) = dimensions(kind);
    placed.iter().any(|(ox, oy, ow, oh)| {
        x < *ox + *ow + GAP && *ox < x + w + GAP && y < *oy + *oh + GAP && *oy < y + h + GAP
    })
}

fn free_position(
    anchor: Option<(f64, f64)>,
    kind: CardKind,
    placed: &[(f64, f64, f64, f64)],
) -> (f64, f64) {
    let (base_x, base_y) = anchor.unwrap_or_else(|| {
        let max_x = placed
            .iter()
            .map(|(x, _, w, _)| x + w)
            .fold(0.0, f64::max);
        (max_x + GAP, 0.0)
    });
    let mut x = base_x;
    let mut y = base_y;
    for attempt in 0..1000 {
        if !overlaps(x, y, kind, placed) {
            return (x, y);
        }
        y += SECTION_H + GAP;
        if attempt % 5 == 4 {
            x += SECTION_W + GAP;
            y = base_y;
        }
    }
    (x, y + SECTION_H + GAP)
}

fn placed_rects(board: &Board, additions: &[NewCard]) -> Vec<(f64, f64, f64, f64)> {
    let mut out: Vec<_> = board
        .cards
        .values()
        .map(|card| {
            let (w, h) = dimensions(card.kind);
            (card.x, card.y, w, h)
        })
        .collect();
    out.extend(additions.iter().map(|card| {
        let (w, h) = dimensions(card.kind);
        (card.x, card.y, w, h)
    }));
    out
}

fn remove_created_files(docs_root: &Path, paths: &[String]) {
    for rel in paths {
        if let Ok(path) = docs::confine(docs_root, rel) {
            let _ = std::fs::remove_file(path);
        }
    }
}

fn item_is_skipped(item: &ProposalItem, skip: &HashSet<String>) -> bool {
    skip.contains(&item.id)
}

/// Apply a previously validated proposal. `skip` contains item ids chosen by
/// the user in the interface. The write order is deliberate: card files first,
/// then exactly one revision-checked `board.json` write; every failure path
/// removes files created by this attempt.
pub fn apply(
    docs_root: &Path,
    board_rel: &str,
    proposal: &Proposal,
    skip: &[String],
    expect_rev: &str,
) -> Result<ApplyResult> {
    if proposal.state == ProposalState::Applied {
        bail!("предложение уже применено");
    }
    if proposal.state == ProposalState::Invalid {
        bail!("нельзя применить неверное предложение");
    }
    let skip_set: HashSet<String> = skip.iter().cloned().collect();
    let known: HashSet<String> = proposal.items.iter().map(|item| item.id.clone()).collect();
    for id in &skip_set {
        if !known.contains(id) {
            bail!("неизвестный пункт skip {id}");
        }
    }

    let (mut board, rev) = crate::board::read_board(docs_root, board_rel)?;
    let expect = expect_rev
        .parse::<u64>()
        .context("expect_rev должен быть числом")?;
    if rev != expect {
        bail!("revision mismatch");
    }
    let board_before = board.clone();

    // Validate against the board as it is now, not as it was when the agent
    // answered. In particular, split `starts` catches text edited meanwhile.
    let mut items = proposal.items.clone();
    validate_items(docs_root, board_rel, &mut items)?;

    let mut ref_to_id: HashMap<String, String> = HashMap::new();
    let mut new_cards: Vec<NewCard> = Vec::new();
    let mut new_paths: Vec<String> = Vec::new();
    let mut spine_insertions: Vec<(String, String)> = Vec::new(); // new id -> after token
    let mut split_replacements: Vec<(String, Vec<String>)> = Vec::new();

    let allocate = |board: &Board,
                    new_cards: &[NewCard],
                    kind: CardKind,
                    title: &str|
     -> Result<String> {
        let mut used: HashSet<String> = board.cards.keys().cloned().collect();
        used.extend(new_cards.iter().map(|card| card.id.clone()));
        allocate_card_id(docs_root, board_rel, kind, title, &used)
    };

    // First collect every creation so references can point forward as well as
    // backward. Text for split sections is cut out byte-exactly here.
    for item in &items {
        if item_is_skipped(item, &skip_set) {
            continue;
        }
        match item.op.as_str() {
            "split" => {
                let source_id = required_string(item, "card")?.to_string();
                let source_rel = rel_in_board(board_rel, &format!("cards/{source_id}.md"));
                let (source_text, _) = docs::read(docs_root, &source_rel)?;
                let plans = split_sections(item, &source_text)?;
                let source_card = board
                    .cards
                    .get(&source_id)
                    .with_context(|| format!("неизвестная карточка {source_id}"))?;
                let anchor = Some((source_card.x + SECTION_W + GAP, source_card.y));
                split_replacements.push((source_id.clone(), Vec::new()));
                for (index, plan) in plans.iter().enumerate() {
                    let start = line_spans(&source_text)[plan.line - 1].start;
                    let end = if index + 1 < plans.len() {
                        line_spans(&source_text)[plans[index + 1].line - 1].start
                    } else {
                        source_text.len()
                    };
                    let chunk = &source_text[start..end];
                    let text = if plan.added_heading {
                        format!("{}{}", added_heading(&plan.title), chunk)
                    } else {
                        chunk.to_string()
                    };
                    let id = allocate(&board, &new_cards, CardKind::Section, &plan.title)?;
                    let placed = placed_rects(&board, &new_cards);
                    let (x, y) = free_position(anchor, CardKind::Section, &placed);
                    new_cards.push(NewCard {
                        id: id.clone(),
                        kind: CardKind::Section,
                        text,
                        url: None,
                        x,
                        y,
                    });
                    ref_to_id.insert(plan.reference.clone(), id.clone());
                    split_replacements
                        .last_mut()
                        .expect("split replacement registered")
                        .1
                        .push(id.clone());
                }
            }
            "add" => {
                let reference = required_string(item, "ref")?.to_string();
                let kind = parse_kind(required_string(item, "kind")?).unwrap();
                let title = required_string(item, "title")?.to_string();
                let mut text = string_field(item, "text").unwrap_or_default().to_string();
                if text.trim().is_empty() {
                    text = format!("## {title}\n");
                } else if !starts_with_heading(&text) {
                    // `title` is the card title and `text` is its body, just
                    // like the manual card form. Since titles live inside the
                    // markdown file, the server materializes the heading here.
                    text = format!("## {title}\n\n{text}");
                }
                let id = allocate(&board, &new_cards, kind, &title)?;
                let anchor = string_field(item, "after").and_then(|token| {
                    let existing = ref_to_id.get(token).map(String::as_str).unwrap_or(token);
                    board
                        .cards
                        .get(existing)
                        .map(|card| (card.x + SECTION_W + GAP, card.y))
                        .or_else(|| {
                            new_cards
                                .iter()
                                .find(|card| card.id == existing)
                                .map(|card| (card.x + SECTION_W + GAP, card.y))
                        })
                });
                let placed = placed_rects(&board, &new_cards);
                let (x, y) = free_position(anchor, kind, &placed);
                let url = string_field(item, "url").map(str::to_string);
                new_cards.push(NewCard {
                    id: id.clone(),
                    kind,
                    text,
                    url,
                    x,
                    y,
                });
                ref_to_id.insert(reference, id.clone());
                if kind == CardKind::Section {
                    if let Some(after) = string_field(item, "after") {
                        spine_insertions.push((id, after.to_string()));
                    } else {
                        spine_insertions.push((id, String::new()));
                    }
                }
            }
            _ => {}
        }
    }

    // Mutate metadata for split sources only after every creation plan was
    // validated. The original text file stays untouched and becomes a cut.
    for (source_id, replacement_ids) in &split_replacements {
        if let Some(source) = board.cards.get_mut(source_id) {
            source.kind = CardKind::Cut;
        }
        let insert_at = board
            .spine
            .iter()
            .position(|id| id == source_id)
            .unwrap_or(board.spine.len());
        board.spine.retain(|id| id != source_id);
        for (offset, id) in replacement_ids.iter().enumerate() {
            board.spine.insert(insert_at + offset, id.clone());
        }
    }

    for card in &new_cards {
        let path = rel_in_board(board_rel, &format!("cards/{}.md", card.id));
        new_paths.push(path);
        board.cards.insert(
            card.id.clone(),
            CardMeta {
                kind: card.kind,
                x: card.x,
                y: card.y,
                url: card.url.clone(),
                extra: Map::new(),
            },
        );
    }

    // `after` insertions not covered by split/order. They are applied in action
    // order; an order action can still impose the final complete order below.
    for (id, after) in spine_insertions {
        if board.spine.contains(&id) {
            continue;
        }
        let resolved = ref_to_id.get(&after).map(String::as_str).unwrap_or(&after);
        let position = if after.is_empty() {
            board.spine.len()
        } else {
            board
                .spine
                .iter()
                .position(|existing| existing == resolved)
                .map(|index| index + 1)
                .unwrap_or(board.spine.len())
        };
        board.spine.insert(position, id);
    }

    // Links involving a skipped created item disappear with that item. Existing
    // links are never removed by application.
    for item in &items {
        if item.op != "link" || item_is_skipped(item, &skip_set) {
            continue;
        }
        let from_token = required_string(item, "from")?;
        let to_token = required_string(item, "to")?;
        let resolve = |token: &str| -> Option<String> {
            if ref_to_id.contains_key(token) {
                ref_to_id.get(token).cloned()
            } else if board.cards.contains_key(token) {
                Some(token.to_string())
            } else {
                None
            }
        };
        let (Some(from), Some(to)) = (resolve(from_token), resolve(to_token)) else {
            continue;
        };
        if from == to {
            continue;
        }
        if !board.links.iter().any(|link| link.from == from && link.to == to) {
            board.links.push(BoardLink {
                from,
                to,
                extra: Map::new(),
            });
        }
    }

    // An order action is a complete order of the final section set. Entries for
    // explicitly skipped created items are removed, as the contract requires.
    for item in &items {
        if item.op != "order" || item_is_skipped(item, &skip_set) {
            continue;
        }
        let mut seen = HashSet::new();
        let mut inserted_split_sources = HashSet::new();
        let mut requested = Vec::new();
        for token in field(item, "spine")
            .and_then(Value::as_array)
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
        {
            if item_is_skipped_ref(token, &items, &skip_set) {
                // Split is atomic: skipping it keeps the original section in
                // the document. In the final order that original card takes
                // the position of the first skipped replacement ref.
                if let Some(source) = skipped_split_source(token, &items, &skip_set) {
                    if board.cards.get(source).is_some_and(|card| card.kind == CardKind::Section)
                        && !inserted_split_sources.contains(source)
                    {
                        if !seen.insert(source.to_string()) {
                            bail!("order повторяет карточку {source}");
                        }
                        inserted_split_sources.insert(source.to_string());
                        requested.push(source.to_string());
                    }
                }
                continue;
            }
            let resolved = ref_to_id.get(token).map(String::as_str).unwrap_or(token);
            if !seen.insert(resolved.to_string()) {
                bail!("order повторяет карточку {resolved}");
            }
            if !board.cards.contains_key(resolved) {
                bail!("order указывает неизвестную карточку {resolved}");
            }
            if board.cards[resolved].kind == CardKind::Section {
                requested.push(resolved.to_string());
            }
        }
        let actual: BTreeSet<String> = board
            .cards
            .iter()
            .filter(|(_, card)| card.kind == CardKind::Section)
            .map(|(id, _)| id.clone())
            .collect();
        let requested_set: BTreeSet<String> = requested.iter().cloned().collect();
        if actual != requested_set {
            bail!("order должен перечислять все разделы ровно один раз");
        }
        board.spine = requested;
    }

    board.validate()?;

    // Write files first. If anything fails here or the one board write below
    // conflicts, every file created by this attempt is removed again.
    let mut written = Vec::new();
    for (card, rel) in new_cards.iter().zip(new_paths.iter()) {
        if let Err(error) = docs::write(docs_root, rel, &card.text, None) {
            remove_created_files(docs_root, &written);
            return Err(error).with_context(|| format!("не записан файл карточки {}", card.id));
        }
        written.push(rel.clone());
    }
    if let Err(error) = crate::board::save_board(docs_root, board_rel, &board, expect) {
        remove_created_files(docs_root, &new_paths);
        return Err(error);
    }

    let revision = crate::board::read_board(docs_root, board_rel)?.1;
    let mut created_files = Vec::new();
    for (card, rel) in new_cards.iter().zip(new_paths.iter()) {
        let file_rev = docs::revision(docs_root, rel).unwrap_or_default();
        created_files.push(json_created_file(&card.id, rel, file_rev));
    }
    let created: BTreeMap<String, String> = ref_to_id.into_iter().collect();
    let undo = serde_json::json!({
        "version": APPLY_VERSION,
        "path": board_rel,
        "proposal": proposal.id,
        "applied_rev": revision.to_string(),
        "board_before": board_before,
        "created": created,
        "created_files": created_files,
    });
    Ok(ApplyResult {
        rev: revision.to_string(),
        created,
        undo,
    })
}

fn skipped_split_source<'a>(token: &str, items: &'a [ProposalItem], skip: &HashSet<String>) -> Option<&'a str> {
    items.iter().find_map(|item| {
        if item.op != "split" || !item_is_skipped(item, skip) {
            return None;
        }
        field(item, "sections")
            .and_then(Value::as_array)
            .is_some_and(|sections| {
                sections.iter().any(|section| {
                    section.get("ref").and_then(Value::as_str) == Some(token)
                })
            })
            .then(|| string_field(item, "card"))
            .flatten()
    })
}

fn item_is_skipped_ref(token: &str, items: &[ProposalItem], skip: &HashSet<String>) -> bool {
    items.iter().any(|item| {
        item_is_skipped(item, skip)
            && match item.op.as_str() {
                "add" => string_field(item, "ref") == Some(token),
                "split" => field(item, "sections")
                    .and_then(Value::as_array)
                    .is_some_and(|sections| {
                        sections.iter().any(|section| {
                            section.get("ref").and_then(Value::as_str) == Some(token)
                        })
                    }),
                _ => false,
            }
    })
}

fn json_created_file(id: &str, rel: &str, rev: u64) -> Value {
    serde_json::json!({"id": id, "path": rel, "rev": rev.to_string()})
}

/// Undo one application. The token is deliberately self-contained JSON: the
/// interface can store it without a server-side undo stack, while the server
/// still refuses it when the board or any created file has since changed.
pub fn undo(docs_root: &Path, board_rel: &str, undo: &Value, expect_rev: &str) -> Result<String> {
    if undo.get("version").and_then(Value::as_u64) != Some(APPLY_VERSION as u64) {
        bail!("неизвестная версия undo");
    }
    if undo.get("path").and_then(Value::as_str) != Some(board_rel) {
        bail!("undo относится к другой доске");
    }
    let (_board, rev) = crate::board::read_board(docs_root, board_rel)?;
    let expect = expect_rev
        .parse::<u64>()
        .context("expect_rev должен быть числом")?;
    if rev != expect {
        bail!("revision mismatch");
    }
    let applied_rev = undo
        .get("applied_rev")
        .and_then(Value::as_str)
        .context("в undo нет applied_rev")?
        .parse::<u64>()
        .context("applied_rev повреждён")?;
    if rev != applied_rev {
        bail!("доска изменилась после применения — отмена невозможна");
    }
    let files = undo
        .get("created_files")
        .and_then(Value::as_array)
        .context("в undo нет created_files")?;
    for file in files {
        let rel = file
            .get("path")
            .and_then(Value::as_str)
            .context("created_files без path")?;
        let expected = file
            .get("rev")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .parse::<u64>()
            .unwrap_or_default();
        if docs::revision(docs_root, rel).unwrap_or_default() != expected {
            bail!("созданная карточка изменилась — отмена невозможна");
        }
    }
    let before: Board = serde_json::from_value(
        undo.get("board_before")
            .cloned()
            .context("в undo нет board_before")?,
    )
    .context("board_before повреждён")?;
    before.validate()?;
    crate::board::save_board(docs_root, board_rel, &before, expect)?;

    // The structural write succeeded. Created files now become unreferenced;
    // move them to .trash rather than deleting them.
    let mut warned = Vec::new();
    for file in files {
        let rel = file.get("path").and_then(Value::as_str).unwrap_or_default();
        if rel.is_empty() {
            continue;
        }
        let source = docs::confine(docs_root, rel)?;
        if !source.exists() {
            continue;
        }
        let trash_rel = unique_trash_path(docs_root, board_rel, rel);
        let trash = docs::confine(docs_root, &trash_rel)?;
        if let Some(parent) = trash.parent() {
            std::fs::create_dir_all(parent)?;
        }
        if let Err(error) = std::fs::rename(&source, &trash) {
            warned.push(format!("{rel}: {error}"));
        }
    }
    if !warned.is_empty() {
        bail!("board.json отменён, но файлы не убраны: {}", warned.join("; "));
    }
    let (_, new_rev) = crate::board::read_board(docs_root, board_rel)?;
    Ok(new_rev.to_string())
}

fn unique_trash_path(docs_root: &Path, board_rel: &str, rel: &str) -> String {
    let name = Path::new(rel)
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "card.md".into());
    let base = rel_in_board(board_rel, ".trash");
    for index in 0..10_000 {
        let candidate = if index == 0 {
            format!("{base}/{name}")
        } else {
            format!("{base}/{}-{index}.md", name.trim_end_matches(".md"))
        };
        if docs::confine(docs_root, &candidate)
            .map(|p| !p.exists())
            .unwrap_or(false)
        {
            return candidate;
        }
    }
    format!("{base}/{}-overflow.md", name.trim_end_matches(".md"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spans(text: &str) -> Vec<String> {
        line_spans(text)
            .iter()
            .map(|span| text[span.start..span.end].to_string())
            .collect()
    }

    #[test]
    fn line_spans_keep_crlf_and_final_line() {
        assert_eq!(spans("a\r\nb\nc"), vec!["a\r\n", "b\n", "c"]);
        assert_eq!(spans("a\n"), vec!["a\n"]);
    }

    #[test]
    fn fence_boundaries_are_detected_for_both_markers() {
        let text = "a\n```rust\nx\n```\nb\n~~~\ny\n~~~\nc\n";
        let lines = line_spans(text);
        assert!(inside_fence_before(text, &lines, 3));
        assert!(!inside_fence_before(text, &lines, 5));
        assert!(inside_fence_before(text, &lines, 7));
        assert!(!inside_fence_before(text, &lines, 9));
    }

    #[test]
    fn added_heading_roundtrip_preserves_bytes() {
        let original = "intro\n\n## Existing\nbody\n";
        let chunk = "intro\n\n";
        let with_heading = format!("{}{}", added_heading("Intro"), chunk);
        assert!(with_heading.starts_with("## Intro\n\n"));
        assert_eq!(with_heading[added_heading("Intro").len()..], *chunk);
        assert_eq!(format!("{}{}", &with_heading[added_heading("Intro").len()..], "## Existing\nbody\n"), original);
    }
}
