//! Board workspaces: many small markdown cards on one canvas, plus the code
//! that turns the ordered section cards back into one document.
//!
//! The filesystem rules deliberately stay in [`crate::docs`]: every browser or
//! CLI path is confined there, every content write uses its atomic `write`, and
//! every revision is its content-hash token. The board format adds no second
//! revision mechanism — `board.json` and `build.json` are just documents as far
//! as writing is concerned.

use std::collections::{BTreeMap, HashSet};
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::docs;

pub const BOARD_FILE: &str = "board.json";
pub const BUILD_FILE: &str = "build.json";
pub const CARDS_DIR: &str = "cards";
pub const TRASH_DIR: &str = ".trash";

/// The card types the stage-one canvas understands. `cut` is text the author
/// removed from a section but did not want to lose; it has no build semantics.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CardKind {
    Section,
    Note,
    Source,
    Cut,
}

impl CardKind {
    fn as_str(self) -> &'static str {
        match self {
            CardKind::Section => "section",
            CardKind::Note => "note",
            CardKind::Source => "source",
            CardKind::Cut => "cut",
        }
    }
}

/// One card's placement and type. Unknown keys are preserved on a round-trip:
/// the format is young, and losing a future field on every drag would make
/// forward-compatible UI work impossible.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CardMeta {
    pub kind: CardKind,
    pub x: f64,
    pub y: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// A weak "relates to" connection. Links deliberately have no effect on the
/// document order; that order is `spine` and nothing else (D12).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BoardLink {
    pub from: String,
    pub to: String,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// The board file. `spine` is the explicit ordered chain of section cards.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Board {
    pub version: u32,
    #[serde(default)]
    pub spine: Vec<String>,
    #[serde(default)]
    pub cards: BTreeMap<String, CardMeta>,
    #[serde(default)]
    pub links: Vec<BoardLink>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl Board {
    pub fn empty() -> Self {
        Board {
            version: 1,
            spine: Vec::new(),
            cards: BTreeMap::new(),
            links: Vec::new(),
            extra: Map::new(),
        }
    }

    /// Validate the invariants the rest of the code relies on. This is run on
    /// every read *and* before every write: a hand-edited `board.json` should
    /// produce a clear error, not a half-applied build.
    pub fn validate(&self) -> Result<()> {
        if self.version != 1 {
            bail!("unsupported board version {} (expected 1)", self.version);
        }
        for id in self.cards.keys() {
            validate_card_id(id)?;
        }
        for (id, card) in &self.cards {
            if !card.x.is_finite() || !card.y.is_finite() {
                bail!("card {id} has a non-finite position");
            }
            if let Some(url) = &card.url {
                validate_card_url(url).with_context(|| format!("card {id} has an invalid url"))?;
            }
        }
        let mut seen = HashSet::new();
        for id in &self.spine {
            validate_card_id(id)?;
            if !seen.insert(id) {
                bail!("duplicate section id in spine: {id}");
            }
            let Some(card) = self.cards.get(id) else {
                bail!("spine refers to unknown card id: {id}");
            };
            if card.kind != CardKind::Section {
                bail!("spine card {id} is not a section");
            }
        }
        for link in &self.links {
            for id in [&link.from, &link.to] {
                validate_card_id(id)?;
                if !self.cards.contains_key(id) {
                    bail!("link refers to unknown card id: {id}");
                }
            }
        }
        Ok(())
    }
}

/// Card text information returned by `GET /api/board`.
#[derive(Debug, Clone, Serialize)]
pub struct CardSummary {
    pub title: String,
    pub preview: String,
    pub missing: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// A markdown file in `cards/` that the board file does not know about.
#[derive(Debug, Clone, Serialize)]
pub struct UnplacedCard {
    pub id: String,
    pub title: String,
    pub preview: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// The complete board snapshot consumed by the canvas.
#[derive(Debug, Clone, Serialize)]
pub struct BoardSnapshot {
    pub board: Board,
    pub rev: String,
    pub cards: BTreeMap<String, CardSummary>,
    pub unplaced: Vec<UnplacedCard>,
}

/// A board directory found under the documents root.
#[derive(Debug, Clone, Serialize)]
pub struct BoardInfo {
    pub path: String,
    pub rev: String,
}

/// A UTF-16 range of one section in the assembled text. UTF-16 is the unit
/// the browser selection APIs already use, so converting here keeps every
/// client from reimplementing the same offset arithmetic.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct TextRange {
    pub id: String,
    pub start: usize,
    pub end: usize,
}

/// The result of a successful build.
#[derive(Debug, Clone, Serialize)]
pub struct BuildResult {
    pub out: String,
    pub rev: String,
}

#[derive(Debug, Serialize, Deserialize)]
struct BuildRecord {
    version: u32,
    out: String,
    rev: u64,
    board_rev: u64,
}

fn validate_card_id(id: &str) -> Result<()> {
    if id.is_empty() || id.chars().count() > 80 {
        bail!("invalid card id length: {id:?}");
    }
    if !id
        .chars()
        .all(|c| c.is_alphanumeric() || c == '-' || c == '_')
    {
        bail!("invalid card id {id:?}: use letters, digits, '-' and '_'");
    }
    Ok(())
}

/// A card URL becomes an href in the browser, so the scheme check is a
/// security boundary, not just input tidiness. We deliberately accept only
/// absolute http(s) URLs; `javascript:`, `data:`, relative paths and protocol
/// relative URLs never reach the canvas.
fn validate_card_url(url: &str) -> Result<()> {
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

/// Join a file inside the board directory without normalising away hostile
/// components. The result is always passed through `docs::confine`; keeping
/// `..` and leading slashes visible here is what lets that check reject them.
pub(crate) fn rel_in_board(board_rel: &str, file: &str) -> String {
    if board_rel.is_empty() || board_rel == "." {
        file.to_string()
    } else {
        format!("{}/{}", board_rel.trim_end_matches('/'), file)
    }
}

fn board_file_rel(board_rel: &str) -> String {
    rel_in_board(board_rel, BOARD_FILE)
}

fn build_file_rel(board_rel: &str) -> String {
    rel_in_board(board_rel, BUILD_FILE)
}

pub(crate) fn card_file_rel(board_rel: &str, id: &str) -> String {
    rel_in_board(board_rel, &format!("{CARDS_DIR}/{id}.md"))
}

fn confined_in_board(root: &Path, board_rel: &str, file: &str) -> Result<PathBuf> {
    docs::confine(root, &rel_in_board(board_rel, file))
}

fn deserialize_board(text: &str) -> Result<Board> {
    let board: Board = serde_json::from_str(text).context("invalid board.json")?;
    board.validate()?;
    Ok(board)
}

/// Read and validate `board.json`, returning the content-hash revision the
/// client must replay as `expect_rev` on the next mutation.
pub fn read_board(root: &Path, board_rel: &str) -> Result<(Board, u64)> {
    let rel = board_file_rel(board_rel);
    let (text, rev) = docs::read(root, &rel)?;
    Ok((deserialize_board(&text)?, rev))
}

fn write_board(root: &Path, board_rel: &str, board: &Board, expect: Option<u64>) -> Result<u64> {
    board.validate()?;
    let mut text = serde_json::to_string_pretty(board).context("serializing board")?;
    text.push('\n');
    docs::write(root, &board_file_rel(board_rel), &text, expect)
}

/// Save a complete board with optimistic concurrency. A stale `expect` is a
/// conflict surfaced by `docs::write` as HTTP 409 in the server layer.
pub fn save_board(root: &Path, board_rel: &str, board: &Board, expect: u64) -> Result<u64> {
    write_board(root, board_rel, board, Some(expect))
}

/// Create a board directory. With `from`, split that markdown document at H2
/// headings outside fenced code blocks into section cards; the source document
/// itself is never modified.
pub fn create_board(root: &Path, board_rel: &str, from: Option<&str>) -> Result<(Board, u64)> {
    let board_path = confined_in_board(root, board_rel, BOARD_FILE)?;
    if board_path.exists() {
        bail!("board already exists: {board_rel}");
    }

    let mut board = Board::empty();
    if let Some(source_rel) = from {
        let (source, _) = docs::read(root, source_rel)?;
        let sections = split_h2(&source)?;
        let mut used = HashSet::new();
        for (index, section) in sections.iter().enumerate() {
            let title = card_title(section);
            let id = allocate_card_id(root, board_rel, CardKind::Section, &title, &used)?;
            docs::write(root, &card_file_rel(board_rel, &id), section, None)?;
            used.insert(id.clone());
            board.spine.push(id.clone());
            board.cards.insert(
                id,
                CardMeta {
                    kind: CardKind::Section,
                    x: index as f64 * 340.0,
                    y: 0.0,
                    url: None,
                    extra: Map::new(),
                },
            );
        }
    }
    let rev = write_board(root, board_rel, &board, None)?;
    Ok((board, rev))
}

/// Add one card file and reference it from the board, returning its immutable
/// id. The expected revision is checked before the card file is written so a
/// stale client cannot leave an orphan behind.
pub fn create_card(
    root: &Path,
    board_rel: &str,
    text: &str,
    meta: CardMeta,
    expect: u64,
) -> Result<(String, u64)> {
    if !meta.x.is_finite() || !meta.y.is_finite() {
        bail!("card position must be finite");
    }
    if let Some(url) = &meta.url {
        validate_card_url(url)?;
    }
    let (mut board, rev) = read_board(root, board_rel)?;
    if rev != expect {
        bail!("conflict: board.json changed on disk (was {expect}, now {rev})");
    }
    let title = card_title(text);
    let kind = meta.kind;
    let used: HashSet<String> = board.cards.keys().cloned().collect();
    let id = allocate_card_id(root, board_rel, kind, &title, &used)?;
    let card_rel = card_file_rel(board_rel, &id);
    docs::write(root, &card_rel, text, None)?;
    board.cards.insert(id.clone(), meta);
    match write_board(root, board_rel, &board, Some(rev)) {
        Ok(new_rev) => Ok((id, new_rev)),
        Err(e) => {
            // The file did not exist before this call; removing it is cleanup
            // of this failed operation, not deletion of user content.
            if let Ok(path) = docs::confine(root, &card_rel) {
                let _ = std::fs::remove_file(path);
            }
            Err(e)
        }
    }
}

/// Remove a card from the board and move its file into `<board>/.trash/`. The
/// trash copy keeps the card id in its name; a numeric suffix avoids clobbering
/// an earlier deletion of a card with the same id.
pub fn delete_card(root: &Path, board_rel: &str, id: &str, expect: u64) -> Result<u64> {
    validate_card_id(id)?;
    let (mut board, rev) = read_board(root, board_rel)?;
    if rev != expect {
        bail!("conflict: board.json changed on disk (was {expect}, now {rev})");
    }
    if !board.cards.contains_key(id) {
        bail!("no such card: {id}");
    }
    board.cards.remove(id);
    board.spine.retain(|sid| sid != id);
    board.links.retain(|link| link.from != id && link.to != id);
    let new_rev = write_board(root, board_rel, &board, Some(rev))?;

    let source = docs::confine(root, &card_file_rel(board_rel, id))?;
    if source.is_file() {
        let trash_dir = confined_in_board(root, board_rel, TRASH_DIR)?;
        std::fs::create_dir_all(&trash_dir)
            .with_context(|| format!("creating {}", trash_dir.display()))?;
        let mut target = None;
        for attempt in 0..1000 {
            let name = if attempt == 0 {
                format!("{id}.md")
            } else {
                format!("{id}-{attempt}.md")
            };
            let candidate = confined_in_board(root, board_rel, &format!("{TRASH_DIR}/{name}"))?;
            if !candidate.exists() {
                target = Some(candidate);
                break;
            }
        }
        let target = target.context("no free name in .trash")?;
        std::fs::rename(&source, &target).with_context(|| {
            format!(
                "moving deleted card {} to {}",
                source.display(),
                target.display()
            )
        })?;
    }
    Ok(new_rev)
}

/// Read the board and the small amount of card text the canvas needs for
/// titles and previews. Missing or unreadable files are represented on their
/// cards rather than hiding the whole board; builds remain strict and stop on
/// them.
pub fn snapshot(root: &Path, board_rel: &str) -> Result<BoardSnapshot> {
    let (board, rev) = read_board(root, board_rel)?;
    let mut cards = BTreeMap::new();
    for id in board.cards.keys() {
        let rel = card_file_rel(board_rel, id);
        let path = docs::confine(root, &rel)?;
        let summary = if path.is_file() {
            match docs::read(root, &rel) {
                Ok((text, _)) => CardSummary {
                    title: card_title(&text),
                    preview: card_preview(&text),
                    missing: false,
                    error: None,
                },
                Err(err) => CardSummary {
                    title: id.clone(),
                    preview: String::new(),
                    missing: false,
                    error: Some(format!("{err:#}")),
                },
            }
        } else {
            CardSummary {
                title: id.clone(),
                preview: String::new(),
                missing: true,
                error: None,
            }
        };
        cards.insert(id.clone(), summary);
    }
    let unplaced = unplaced_cards(root, board_rel, &board)?;
    Ok(BoardSnapshot {
        board,
        rev: rev.to_string(),
        cards,
        unplaced,
    })
}

fn unplaced_cards(root: &Path, board_rel: &str, board: &Board) -> Result<Vec<UnplacedCard>> {
    let dir = confined_in_board(root, board_rel, CARDS_DIR)?;
    if !dir.is_dir() {
        return Ok(Vec::new());
    }
    let mut out = Vec::new();
    for entry in std::fs::read_dir(&dir).with_context(|| format!("reading {}", dir.display()))? {
        let entry = entry?;
        if !entry.file_type().is_ok_and(|t| t.is_file()) {
            continue;
        }
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("md") {
            continue;
        }
        let Some(id) = path.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        if validate_card_id(id).is_err() || board.cards.contains_key(id) {
            continue;
        }
        let rel = card_file_rel(board_rel, id);
        let card = match docs::read(root, &rel) {
            Ok((text, _)) => UnplacedCard {
                id: id.to_string(),
                title: card_title(&text),
                preview: card_preview(&text),
                error: None,
            },
            Err(err) => UnplacedCard {
                id: id.to_string(),
                title: id.to_string(),
                preview: String::new(),
                error: Some(format!("{err:#}")),
            },
        };
        out.push(card);
    }
    out.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(out)
}

/// Find board directories below the documents root. Hidden directories and the
/// usual large tool directories are not descended into. A board's own `cards/`
/// store is skipped too, but an ordinary folder named `cards` can still
/// contain a nested board.
pub fn list_boards(root: &Path) -> Result<Vec<BoardInfo>> {
    fn walk(root: &Path, dir: &Path, rel: &str, out: &mut Vec<BoardInfo>) -> Result<()> {
        if dir.join(BOARD_FILE).is_file() {
            let board_rel = if rel.is_empty() { "." } else { rel };
            // Listing is deliberately syntax-blind: a hand-broken board must
            // still be visible so its error can be opened and repaired.
            if let Ok((_, rev)) = docs::read(root, &board_file_rel(board_rel)) {
                out.push(BoardInfo {
                    path: board_rel.to_string(),
                    rev: rev.to_string(),
                });
            }
        }
        let entries = match std::fs::read_dir(dir) {
            Ok(entries) => entries,
            Err(_) => return Ok(()),
        };
        for entry in entries.flatten() {
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            if !file_type.is_dir() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().to_string();
            let board_cards = name == CARDS_DIR && dir.join(BOARD_FILE).is_file();
            if name.starts_with('.') || board_cards || name == "node_modules" || name == "target" {
                continue;
            }
            let child_rel = if rel.is_empty() {
                name.clone()
            } else {
                format!("{rel}/{name}")
            };
            walk(root, &entry.path(), &child_rel, out)?;
        }
        Ok(())
    }

    let mut out = Vec::new();
    walk(root, root, "", &mut out)?;
    out.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(out)
}

/// Split a markdown document at H2 headings (`##`) outside fenced code blocks.
///
/// Text before the first H2 is its own section, so an introduction is never
/// glued to the first authored heading. Without any H2 the whole non-empty
/// document is one section; an empty document yields no sections. Blank lines
/// at section edges are normalised; rebuilding is specified to match the
/// source up to those blank lines.
pub fn split_h2(text: &str) -> Result<Vec<String>> {
    let mut headings = Vec::new();
    let mut fence: Option<(char, usize)> = None;
    let mut offset = 0usize;
    for line in text.split_inclusive('\n') {
        let bare = line.strip_suffix('\n').unwrap_or(line);
        let bare = bare.strip_suffix('\r').unwrap_or(bare);
        if let Some((fence_char, fence_len)) = fence {
            if closes_fence(bare, fence_char, fence_len) {
                fence = None;
            }
        } else if let Some(open) = fence_marker(bare) {
            fence = Some(open);
        } else if is_h2(bare) {
            headings.push(offset);
        }
        offset += line.len();
    }

    if headings.is_empty() {
        return Ok(if text.trim().is_empty() {
            Vec::new()
        } else {
            vec![trim_blank_edges(text).to_string()]
        });
    }

    let mut sections = Vec::new();
    let preamble = trim_blank_edges(&text[..headings[0]]);
    if !preamble.trim().is_empty() {
        sections.push(preamble.to_string());
    }
    for (index, start) in headings.iter().enumerate() {
        let end = headings.get(index + 1).copied().unwrap_or(text.len());
        sections.push(trim_blank_edges(&text[*start..end]).to_string());
    }
    Ok(sections)
}

/// Assemble the spine in memory and calculate UTF-16 ranges. Missing section
/// files are fatal here even though `snapshot` reports them visually.
pub fn assembled_text(root: &Path, board_rel: &str) -> Result<(String, Vec<TextRange>)> {
    let (board, _) = read_board(root, board_rel)?;
    assemble(root, board_rel, &board)
}

fn assemble(root: &Path, board_rel: &str, board: &Board) -> Result<(String, Vec<TextRange>)> {
    let mut parts = Vec::new();
    for id in &board.spine {
        let rel = card_file_rel(board_rel, id);
        let path = docs::confine(root, &rel)?;
        if !path.is_file() {
            bail!("card file is missing: {CARDS_DIR}/{id}.md");
        }
        let (text, _) = docs::read(root, &rel)?;
        parts.push((id.clone(), trim_blank_edges(&text).to_string()));
    }

    let mut text = String::new();
    let mut ranges = Vec::new();
    let mut utf16_pos = 0usize;
    for (index, (id, part)) in parts.iter().enumerate() {
        let start = utf16_pos;
        text.push_str(part);
        utf16_pos += part.encode_utf16().count();
        ranges.push(TextRange {
            id: id.clone(),
            start,
            end: utf16_pos,
        });
        if index + 1 < parts.len() {
            text.push_str("\n\n");
            utf16_pos += 2;
        }
    }
    if !text.is_empty() {
        text.push('\n');
    }
    Ok((text, ranges))
}

fn default_output_rel(board_rel: &str) -> String {
    let base = board_rel.trim_end_matches('/');
    let name = if base.is_empty() || base == "." {
        "board"
    } else {
        base.rsplit('/').next().unwrap_or("board")
    };
    // This is a directory name, not a file name: do not strip a final
    // dotted suffix as if it were an extension (`поттер 2.0` must build
    // `поттер 2.0.md`, not `поттер 2.md`).
    let stem = if name.is_empty() { "board" } else { name };
    rel_in_board(board_rel, &format!("{stem}.md"))
}

fn validate_output_location(board_rel: &str, out_rel: &str) -> Result<()> {
    if out_rel == board_file_rel(board_rel) || out_rel == build_file_rel(board_rel) {
        bail!("build output cannot replace board metadata: {out_rel}");
    }
    let cards_prefix = rel_in_board(board_rel, &format!("{CARDS_DIR}/"));
    if out_rel.starts_with(&cards_prefix) {
        bail!("build output cannot live inside {CARDS_DIR}/: {out_rel}");
    }
    Ok(())
}

fn revision_if_exists(root: &Path, rel: &str) -> Result<Option<u64>> {
    let path = docs::confine(root, rel)?;
    if path.is_file() {
        Ok(Some(docs::revision(root, rel)?))
    } else {
        Ok(None)
    }
}

fn read_build_record(root: &Path, board_rel: &str) -> Option<BuildRecord> {
    let rel = build_file_rel(board_rel);
    let path = docs::confine(root, &rel).ok()?;
    if !path.is_file() {
        return None;
    }
    let (text, _) = docs::read(root, &rel).ok()?;
    serde_json::from_str(&text).ok()
}

/// Build the document and write it atomically. Without `force`, an existing
/// output must be exactly the output of the previous build recorded in
/// `build.json`; otherwise the write would destroy either manual edits or a
/// file Kupu never owned.
pub fn build(
    root: &Path,
    board_rel: &str,
    out_rel: Option<&str>,
    force: bool,
) -> Result<BuildResult> {
    let (board, board_rev) = read_board(root, board_rel)?;
    let (text, _) = assemble(root, board_rel, &board)?;
    let out = out_rel
        .map(str::to_string)
        .unwrap_or_else(|| default_output_rel(board_rel));
    validate_output_location(board_rel, &out)?;
    let out_path = docs::confine(root, &out)?;
    let current = revision_if_exists(root, &out)?;

    if !force && out_path.exists() {
        let trusted = read_build_record(root, board_rel).is_some_and(|record| {
            record.version == 1 && record.out == out && Some(record.rev) == current
        });
        if !trusted {
            bail!(
                "conflict: {out} was edited manually or was not produced by the last build; use --force to overwrite"
            );
        }
    }

    let rev = docs::write(root, &out, &text, current)?;
    let record = BuildRecord {
        version: 1,
        out,
        rev,
        board_rev,
    };
    let mut record_text =
        serde_json::to_string_pretty(&record).context("serializing build record")?;
    record_text.push('\n');
    let build_rel = build_file_rel(board_rel);
    let build_current = revision_if_exists(root, &build_rel)?;
    docs::write(root, &build_rel, &record_text, build_current)?;
    Ok(BuildResult {
        out: record.out,
        rev: rev.to_string(),
    })
}

fn trim_blank_edges(text: &str) -> &str {
    text.trim_matches(|c| c == '\n' || c == '\r')
}

fn indented(line: &str) -> &str {
    let spaces = line.bytes().take_while(|b| *b == b' ').count();
    if spaces <= 3 {
        &line[spaces..]
    } else {
        line
    }
}

fn fence_marker(line: &str) -> Option<(char, usize)> {
    let s = indented(line);
    let first = s.chars().next()?;
    if first != '`' && first != '~' {
        return None;
    }
    let len = s.chars().take_while(|c| *c == first).count();
    (len >= 3).then_some((first, len))
}

fn closes_fence(line: &str, fence_char: char, fence_len: usize) -> bool {
    let s = indented(line);
    let mut chars = s.chars();
    if chars.next() != Some(fence_char) {
        return false;
    }
    let len = s.chars().take_while(|c| *c == fence_char).count();
    len >= fence_len && s.chars().skip(len).all(|c| c.is_whitespace())
}

fn is_h2(line: &str) -> bool {
    let s = indented(line);
    if !s.starts_with("##") || s.starts_with("###") {
        return false;
    }
    matches!(s.as_bytes().get(2), None | Some(b' ') | Some(b'\t'))
}

fn heading_text(line: &str) -> Option<String> {
    let s = indented(line);
    let hashes = s.chars().take_while(|c| *c == '#').count();
    if !(1..=6).contains(&hashes) {
        return None;
    }
    let rest = &s[hashes..];
    if !rest.is_empty() && !rest.starts_with(char::is_whitespace) {
        return None;
    }
    let mut title = rest.trim().to_string();
    let trailing_hashes = title.chars().rev().take_while(|c| *c == '#').count();
    if trailing_hashes > 0 {
        let cut = title.len() - trailing_hashes;
        if title[..cut].ends_with(char::is_whitespace) {
            title.truncate(cut);
            title = title.trim_end().to_string();
        }
    }
    (!title.is_empty()).then_some(title)
}

/// The display title: first markdown heading outside a fenced block, or the
/// first non-empty line when the card has no heading.
fn card_title(text: &str) -> String {
    let mut fence: Option<(char, usize)> = None;
    let mut first_line = None;
    for line in text.lines() {
        if first_line.is_none() && !line.trim().is_empty() {
            first_line = Some(line.trim());
        }
        if let Some((fence_char, fence_len)) = fence {
            if closes_fence(line, fence_char, fence_len) {
                fence = None;
            }
            continue;
        }
        if let Some(open) = fence_marker(line) {
            fence = Some(open);
            continue;
        }
        if let Some(title) = heading_text(line) {
            return title;
        }
    }
    first_line
        .unwrap_or("без названия")
        .chars()
        .take(120)
        .collect()
}

fn card_preview(text: &str) -> String {
    let mut out = String::new();
    let mut fence: Option<(char, usize)> = None;
    for line in text.lines() {
        if let Some((fence_char, fence_len)) = fence {
            if closes_fence(line, fence_char, fence_len) {
                fence = None;
            }
            continue;
        }
        if let Some(open) = fence_marker(line) {
            fence = Some(open);
            continue;
        }
        let plain = line.trim();
        if plain.is_empty() || heading_text(line).is_some() {
            continue;
        }
        if !out.is_empty() {
            out.push(' ');
        }
        out.push_str(plain);
        if out.chars().count() >= 240 {
            break;
        }
    }
    out.chars().take(240).collect()
}

fn slug_base(kind: CardKind, title: &str) -> String {
    let mut slug = String::new();
    let mut dash = false;
    for c in title.chars().flat_map(char::to_lowercase) {
        if c.is_alphanumeric() {
            slug.push(c);
            dash = false;
        } else if !dash && !slug.is_empty() {
            slug.push('-');
            dash = true;
        }
        if slug.chars().count() >= 24 {
            break;
        }
    }
    let slug = slug.trim_end_matches('-');
    if slug.is_empty() {
        kind.as_str().to_string()
    } else {
        slug.to_string()
    }
}

pub(crate) fn allocate_card_id(
    root: &Path,
    board_rel: &str,
    kind: CardKind,
    title: &str,
    used: &HashSet<String>,
) -> Result<String> {
    let base = slug_base(kind, title);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    for attempt in 0..1000u32 {
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        (kind.as_str(), title, nanos, std::process::id(), attempt).hash(&mut hasher);
        let id = format!("{base}-{:08x}", hasher.finish() as u32);
        if used.contains(&id) {
            continue;
        }
        let path = docs::confine(root, &card_file_rel(board_rel, &id))?;
        if !path.exists() {
            return Ok(id);
        }
    }
    bail!("could not allocate a unique card id")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn sandbox() -> PathBuf {
        static N: AtomicUsize = AtomicUsize::new(0);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "kupu-board-{}-{nanos}-{}",
            std::process::id(),
            N.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    struct Guard(PathBuf);
    impl Drop for Guard {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn board_with_section(id: &str) -> Board {
        let mut board = Board::empty();
        board.spine.push(id.to_string());
        board.cards.insert(
            id.to_string(),
            CardMeta {
                kind: CardKind::Section,
                x: 0.0,
                y: 0.0,
                url: None,
                extra: Map::new(),
            },
        );
        board
    }

    #[test]
    fn split_and_build_round_trip_h2_document() {
        let dir = sandbox();
        let _g = Guard(dir.clone());
        let source = "# Заглавие\n\nВводная.\n\n## Первый\nтекст\n\n```\n## не раздел\n```\n\n## Второй\nвторой текст\n";
        std::fs::write(dir.join("source.md"), source).unwrap();

        let (board, _) = create_board(&dir, "article", Some("source.md")).unwrap();
        assert_eq!(board.spine.len(), 3);
        let pieces = split_h2(source).unwrap();
        assert_eq!(pieces.len(), 3);
        assert!(!pieces[0].contains("## Первый"));
        assert!(pieces[1].starts_with("## Первый"));
        let (text, ranges) = assembled_text(&dir, "article").unwrap();
        assert_eq!(text, source);
        assert_eq!(ranges.len(), 3);
        assert_eq!(ranges[0].start, 0);
        let snap = snapshot(&dir, "article").unwrap();
        let first_h2 = &snap.cards[&board.spine[1]];
        assert!(
            !first_h2.preview.contains("## не раздел"),
            "{}",
            first_h2.preview
        );
        assert!(!first_h2.preview.contains("```"), "{}", first_h2.preview);
        assert_eq!(
            std::fs::read_to_string(dir.join("source.md")).unwrap(),
            source,
            "the source document must remain untouched"
        );
    }

    #[test]
    fn h2_inside_fenced_code_does_not_split() {
        let sections = split_h2("## один\n\n```md\n## не раздел\n```\n\nещё текст\n").unwrap();
        assert_eq!(sections.len(), 1);
        assert!(sections[0].contains("## не раздел"));
        let only_fence = split_h2("~~~\n## нет\n~~~\n").unwrap();
        assert_eq!(only_fence.len(), 1);
        assert!(only_fence[0].contains("## нет"));
    }

    #[test]
    fn validation_rejects_duplicate_and_unknown_spine_ids() {
        let mut board = board_with_section("one");
        board.spine.push("one".into());
        let err = board.validate().unwrap_err().to_string();
        assert!(err.contains("duplicate"), "{err}");

        let mut board = board_with_section("one");
        board.spine.push("missing".into());
        let err = board.validate().unwrap_err().to_string();
        assert!(err.contains("unknown card id"), "{err}");

        let mut board = board_with_section("one");
        board.cards.get_mut("one").unwrap().kind = CardKind::Note;
        let err = board.validate().unwrap_err().to_string();
        assert!(err.contains("not a section"), "{err}");
    }

    #[test]
    fn missing_card_file_stops_build() {
        let dir = sandbox();
        let _g = Guard(dir.clone());
        let board = board_with_section("gone");
        write_board(&dir, "article", &board, None).unwrap();
        let err = assembled_text(&dir, "article").unwrap_err().to_string();
        assert!(err.contains("card file is missing"), "{err}");
    }

    #[test]
    fn paths_cannot_escape_the_documents_root() {
        let dir = sandbox();
        let _g = Guard(dir.clone());
        assert!(read_board(&dir, "../outside").is_err());
        assert!(create_board(&dir, "../outside", None).is_err());
        assert!(snapshot(&dir, "/tmp").is_err());
    }

    #[test]
    fn stale_board_revision_is_a_conflict_and_maps_to_409() {
        let dir = sandbox();
        let _g = Guard(dir.clone());
        let (mut board, rev) = create_board(&dir, "article", None).unwrap();
        board.links.push(BoardLink {
            from: "one".into(),
            to: "one".into(),
            extra: Map::new(),
        });
        board.cards.insert(
            "one".into(),
            CardMeta {
                kind: CardKind::Note,
                x: 0.0,
                y: 0.0,
                url: None,
                extra: Map::new(),
            },
        );
        let next = save_board(&dir, "article", &board, rev).unwrap();
        assert_ne!(next, 0);
        let err = save_board(&dir, "article", &board, rev).unwrap_err();
        assert!(err.to_string().contains("conflict"), "{err}");
        let api = crate::server::ApiError::from(err);
        assert_eq!(api.0, axum::http::StatusCode::CONFLICT);
    }

    #[test]
    fn manually_edited_build_requires_force() {
        let dir = sandbox();
        let _g = Guard(dir.clone());
        std::fs::write(dir.join("source.md"), "## Один\nраз\n\n## Два\nдва\n").unwrap();
        create_board(&dir, "article", Some("source.md")).unwrap();
        let first = build(&dir, "article", None, false).unwrap();
        assert_eq!(first.out, "article/article.md");

        std::fs::write(dir.join("article/article.md"), "ручная правка\n").unwrap();
        let err = build(&dir, "article", None, false).unwrap_err();
        assert!(err.to_string().contains("conflict"), "{err}");
        assert_eq!(
            std::fs::read_to_string(dir.join("article/article.md")).unwrap(),
            "ручная правка\n",
            "a refused build must not overwrite manual edits"
        );
        assert!(build(&dir, "article", None, true).is_ok());
    }

    #[test]
    fn foreign_existing_output_is_not_clobbered() {
        let dir = sandbox();
        let _g = Guard(dir.clone());
        std::fs::write(dir.join("source.md"), "## Один\nраз\n").unwrap();
        create_board(&dir, "article", Some("source.md")).unwrap();
        std::fs::create_dir_all(dir.join("article")).unwrap();
        std::fs::write(dir.join("article/article.md"), "чужой файл\n").unwrap();
        let err = build(&dir, "article", None, false).unwrap_err();
        assert!(err.to_string().contains("conflict"), "{err}");
    }

    #[test]
    fn deleting_a_card_moves_its_file_to_trash() {
        let dir = sandbox();
        let _g = Guard(dir.clone());
        let (_, rev) = create_board(&dir, "article", None).unwrap();
        let (id, rev) = create_card(
            &dir,
            "article",
            "# Заметка\n\nтекст\n",
            CardMeta {
                kind: CardKind::Note,
                x: 20.0,
                y: 30.0,
                url: None,
                extra: Map::new(),
            },
            rev,
        )
        .unwrap();
        let rev = delete_card(&dir, "article", &id, rev).unwrap();
        assert_ne!(rev, 0);
        assert!(!dir.join(format!("article/cards/{id}.md")).exists());
        assert_eq!(
            std::fs::read_to_string(dir.join(format!("article/.trash/{id}.md"))).unwrap(),
            "# Заметка\n\nтекст\n"
        );
        let snap = snapshot(&dir, "article").unwrap();
        assert!(!snap.board.cards.contains_key(&id));
    }

    #[test]
    fn unplaced_card_files_are_reported() {
        let dir = sandbox();
        let _g = Guard(dir.clone());
        create_board(&dir, "article", None).unwrap();
        std::fs::create_dir_all(dir.join("article/cards")).unwrap();
        std::fs::write(dir.join("article/cards/orphan.md"), "# Сирота\n\nтекст\n").unwrap();
        let snap = snapshot(&dir, "article").unwrap();
        assert_eq!(snap.unplaced.len(), 1);
        assert_eq!(snap.unplaced[0].id, "orphan");
        assert_eq!(snap.unplaced[0].title, "Сирота");
    }

    #[test]
    fn assembled_ranges_are_utf16_offsets() {
        let dir = sandbox();
        let _g = Guard(dir.clone());
        let mut board = Board::empty();
        for (id, x) in [("one", 0.0), ("two", 340.0)] {
            board.spine.push(id.into());
            board.cards.insert(
                id.into(),
                CardMeta {
                    kind: CardKind::Section,
                    x,
                    y: 0.0,
                    url: None,
                    extra: Map::new(),
                },
            );
        }
        write_board(&dir, "article", &board, None).unwrap();
        docs::write(&dir, "article/cards/one.md", "## A\n🙂", None).unwrap();
        docs::write(&dir, "article/cards/two.md", "## B", None).unwrap();
        let (text, ranges) = assembled_text(&dir, "article").unwrap();
        assert_eq!(text, "## A\n🙂\n\n## B\n");
        assert_eq!((ranges[0].start, ranges[0].end), (0, 7));
        assert_eq!((ranges[1].start, ranges[1].end), (9, 13));
    }

    #[test]
    fn document_without_h2_is_one_section_and_empty_is_empty() {
        let sections = split_h2("просто текст\n\nс продолжением\n").unwrap();
        assert_eq!(sections, vec!["просто текст\n\nс продолжением"]);
        assert!(split_h2("\n \t\n").unwrap().is_empty());

        let dir = sandbox();
        let _g = Guard(dir.clone());
        std::fs::write(dir.join("plain.md"), "просто текст\n").unwrap();
        let (board, _) = create_board(&dir, "plain", Some("plain.md")).unwrap();
        assert_eq!(board.spine.len(), 1);
        let (text, ranges) = assembled_text(&dir, "plain").unwrap();
        assert_eq!(text, "просто текст\n");
        assert_eq!(ranges.len(), 1);

        std::fs::write(dir.join("empty.md"), "").unwrap();
        let (board, _) = create_board(&dir, "empty", Some("empty.md")).unwrap();
        assert!(board.spine.is_empty());
        let (text, ranges) = assembled_text(&dir, "empty").unwrap();
        assert_eq!(text, "");
        assert!(ranges.is_empty());
    }

    #[test]
    fn unreadable_cards_are_reported_but_do_not_hide_the_board() {
        let dir = sandbox();
        let _g = Guard(dir.clone());
        let board = board_with_section("bad");
        write_board(&dir, "article", &board, None).unwrap();
        std::fs::create_dir_all(dir.join("article/cards")).unwrap();
        std::fs::write(dir.join("article/cards/bad.md"), [0xff_u8, 0xfe, 0x00]).unwrap();
        std::fs::write(dir.join("article/cards/orphan.md"), [0xff_u8, 0x00]).unwrap();

        let snap = snapshot(&dir, "article").unwrap();
        let bad = &snap.cards["bad"];
        assert!(!bad.missing);
        let err = bad.error.as_deref().unwrap_or("");
        assert!(err.contains("UTF-8"), "{err}");
        assert_eq!(snap.unplaced.len(), 1);
        let err = snap.unplaced[0].error.as_deref().unwrap_or("");
        assert!(err.contains("UTF-8"), "{err}");
        assert_eq!(snap.unplaced[0].title, "orphan");

        let err = assembled_text(&dir, "article").unwrap_err().to_string();
        assert!(err.contains("UTF-8"), "{err}");
    }

    #[test]
    fn ordinary_cards_directory_can_contain_a_nested_board() {
        let dir = sandbox();
        let _g = Guard(dir.clone());
        std::fs::create_dir_all(dir.join("article/cards/nested")).unwrap();
        std::fs::write(dir.join("article/board.json"), "{}").unwrap();
        std::fs::write(dir.join("article/cards/nested/board.json"), "{}").unwrap();
        std::fs::create_dir_all(dir.join("ordinary/cards/nested")).unwrap();
        std::fs::write(dir.join("ordinary/cards/nested/board.json"), "{}").unwrap();

        let paths: Vec<String> = list_boards(&dir)
            .unwrap()
            .into_iter()
            .map(|b| b.path)
            .collect();
        assert!(paths.contains(&"article".to_string()), "{paths:?}");
        assert!(
            paths.contains(&"ordinary/cards/nested".to_string()),
            "{paths:?}"
        );
        assert!(
            !paths.contains(&"article/cards/nested".to_string()),
            "{paths:?}"
        );
    }

    #[test]
    fn default_output_keeps_dotted_board_folder_name() {
        let dir = sandbox();
        let _g = Guard(dir.clone());
        std::fs::write(dir.join("source.md"), "текст\n").unwrap();
        create_board(&dir, "поттер 2.0", Some("source.md")).unwrap();
        let result = build(&dir, "поттер 2.0", None, false).unwrap();
        assert_eq!(result.out, "поттер 2.0/поттер 2.0.md");
        assert!(dir.join("поттер 2.0/поттер 2.0.md").is_file());
    }

    #[test]
    fn card_urls_accept_only_http_and_https() {
        let dir = sandbox();
        let _g = Guard(dir.clone());
        let (_, rev) = create_board(&dir, "article", None).unwrap();
        let (id, _) = create_card(
            &dir,
            "article",
            "# Источник\n",
            CardMeta {
                kind: CardKind::Source,
                x: 0.0,
                y: 0.0,
                url: Some("https://example.com/источник?q=1".into()),
                extra: Map::new(),
            },
            rev,
        )
        .unwrap();
        let (board, rev) = read_board(&dir, "article").unwrap();
        assert_eq!(
            board.cards[&id].url.as_deref(),
            Some("https://example.com/источник?q=1")
        );
        assert!(validate_card_url("http://example.com/plain").is_ok());

        for bad in [
            "javascript:alert(1)",
            "data:text/html,hi",
            "file:///etc/passwd",
            "//example.com/protocol-relative",
            "https://",
            "https:///missing-host",
            "https://example.com/with space",
        ] {
            let err = create_card(
                &dir,
                "article",
                "bad",
                CardMeta {
                    kind: CardKind::Source,
                    x: 0.0,
                    y: 0.0,
                    url: Some(bad.into()),
                    extra: Map::new(),
                },
                rev,
            )
            .unwrap_err();
            assert!(err.to_string().contains("url"), "{bad}: {err}");
        }

        let mut board = board_with_section("one");
        board.cards.get_mut("one").unwrap().url = Some("javascript:alert(1)".into());
        let err = save_board(&dir, "article", &board, rev).unwrap_err();
        assert!(err.to_string().contains("invalid url"), "{err}");
    }
}
