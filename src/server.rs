//! The loopback HTTP layer: JSON in, JSON out, one SSE stream per chat.
//!
//! Deliberately small. The browser is a pure function of two things — the
//! document text it holds and the snapshots it receives — so there is no
//! session, no cookie, and no server-side view state beyond the live chats.
//!
//! Endpoints (JSON unless noted):
//!   GET  /                       the SPA (embedded)
//!   GET  /md.js                  the markdown renderer (embedded)
//!   GET  /api/docs               list documents in the folder
//!   GET  /api/doc?path=          one document: { content, mtime }
//!   GET  /api/doc/rev?path=      just its revision, for the "did the agent
//!                                change it?" poll
//!   POST /api/doc {path,content,expect?}   save; 409 if the disk moved past `expect`
//!   POST /api/doc/create {path}  create an empty document
//!   GET  /api/boards             board workspaces in the folder
//!   POST /api/board/create {path,from?}   create one, optionally split from a document
//!   GET  /api/board?path=        board, card previews, missing files, unplaced cards
//!   POST /api/board {path,board,expect_rev}   save board.json; 409 when stale
//!   POST /api/board/card {path,kind,text,x,y,url?,expect_rev}   create a card
//!   DELETE /api/board/card?path=&id=&expect_rev=   remove it to .trash/
//!   GET  /api/board/text?path=   assembled spine with UTF-16 section ranges
//!   POST /api/board/build {path,force}   write the assembled document
//!   GET  /api/board/analysis?path=&card=&section=   one source analysis
//!   POST /api/board/analyze {path,card,section,harness?,model?,force?}   queue it
//!   POST /api/chats {doc,harness,model,question,excerpt?}   start a chat
//!   GET  /api/chats?doc=         ids of the live chats about a document
//!   GET  /api/chats/:id          transcript + can_send
//!   GET  /api/chats/:id/events   SSE stream of RunState snapshots
//!   POST /api/chats/:id/send {question,excerpt?,harness?,model?}  next turn
//!   DELETE /api/chats/:id        forget a chat (transcript stays on disk)
//!   GET  /api/harnesses          which CLI agents can hold a chat
//!   GET  /api/harnesses/:id/models   selectable models (?refresh=1)
//!
//! ## Why the boundary guard is here and not optional
//!
//! The server has no auth and binds loopback, and its POST endpoints let an
//! agent rewrite files inside the documents folder. A malicious page in the
//! operator's own browser can reach 127.0.0.1 freely — DNS rebinding makes
//! `attacker.com` resolve to it — so "it only listens locally" is not a
//! defence. `Host` and `Origin` are sent faithfully by browsers and cannot be
//! forged from a page, so checking both closes that hole without imposing
//! CORS on normal use: curl and same-origin navigation (no `Origin` on GET)
//! keep working; only clearly foreign origins on state-changing requests are
//! refused. Ported from zori's console for that reason.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::Context;
use axum::extract::{Path as AxPath, Query, State};
use axum::http::header::{HOST, ORIGIN};
use axum::http::{Method, StatusCode};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use futures_util::Stream;
use serde::Deserialize;
use serde_json::json;

use crate::analysis::{Analyses, AnalyzeSpec};
use crate::board;
use crate::board_chat::{BoardChatSendSpec, BoardChats};
use crate::chat::{ChatSpec, Chats, Excerpt};
use crate::docs;

const INDEX_HTML: &str = include_str!("../web/index.html");

/// Model lists are cached: listing codex/opencode models spawns a CLI, which
/// must not happen on every keystroke of a dropdown opening. Same 60 s window
/// zori's console uses.
const MODELS_TTL_SECS: u64 = 60;

pub struct AppState {
    docs_root: PathBuf,
    runs_root: PathBuf,
    chats: Chats,
    board_chats: BoardChats,
    analysis: Analyses,
    allowed_hosts: AllowedHosts,
    models_cache: Mutex<HashMap<String, (u64, zori::models::ModelList)>>,
}

impl AppState {
    fn now_secs() -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0)
    }
}

/// An API failure: a status code and a *reason the operator can act on*. A
/// bare 400 with no body turns a misconfiguration into a mystery.
pub struct ApiError(pub StatusCode, pub String);

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let body = json!({ "error": self.1 });
        (
            self.0,
            [(axum::http::header::CONTENT_TYPE, "application/json")],
            body.to_string(),
        )
            .into_response()
    }
}

/// An `anyhow` error from the document or chat layer is the caller's fault
/// almost always — a bad path, a stale save, a chat that is still answering.
/// The status is read off the message rather than threaded through the domain
/// types, which keeps `docs`/`chat` free of HTTP vocabulary; the phrases are
/// theirs and are asserted in tests there.
impl From<anyhow::Error> for ApiError {
    fn from(e: anyhow::Error) -> Self {
        let msg = format!("{e:#}");
        let status = if msg.contains("conflict:") || msg.contains("revision mismatch") {
            StatusCode::CONFLICT
        } else if msg.contains("no such") || msg.contains("already exists") {
            StatusCode::NOT_FOUND
        } else if msg.contains("not allowed")
            || msg.contains("not a markdown")
            || msg.contains("cannot hold a chat")
        {
            StatusCode::FORBIDDEN
        } else {
            StatusCode::BAD_REQUEST
        };
        ApiError(status, msg)
    }
}

// ---------------------------------------------------------------------------
// Boundary guard
// ---------------------------------------------------------------------------

const LOOPBACK_NAMES: [&str; 3] = ["127.0.0.1", "localhost", "::1"];

/// The `Host`/`Origin` values this server accepts, derived from what it
/// actually bound. Loopback names are always in the set (a LAN bind should
/// still answer to `localhost` on the same box); an explicit bind *adds*
/// exactly its own address. A wildcard bind never becomes a wildcard Host.
#[derive(Clone, Debug)]
struct AllowedHosts {
    names: Vec<String>,
}

impl AllowedHosts {
    fn for_bind(bind: SocketAddr) -> Self {
        let mut names: Vec<String> = LOOPBACK_NAMES.iter().map(|s| s.to_string()).collect();
        names.push(bind.ip().to_string());
        names.sort();
        names.dedup();
        AllowedHosts { names }
    }

    fn allows_host(&self, host: &str) -> bool {
        self.names.contains(&normalize_host(host))
    }

    /// Only ever consulted on a state-changing request. A `null` origin
    /// (sandboxed or file:// contexts) is foreign and fails.
    fn allows_origin(&self, origin: &str) -> bool {
        let Some(rest) = origin.split_once("://").map(|(_, r)| r) else {
            return false;
        };
        let authority = rest.split('/').next().unwrap_or("");
        self.names.contains(&normalize_host(authority))
    }
}

/// Lowercase a host token and strip its port, including the bracketed IPv6
/// forms browsers actually send (`[::1]:8791`). An unbracketed value with more
/// than one colon is a bare IPv6 literal and has no port to strip.
fn normalize_host(value: &str) -> String {
    let v = value.trim();
    let (name, maybe_port) = match v.rsplit_once(':') {
        Some((n, p)) => (n, Some(p)),
        None => (v, None),
    };
    let bracketed = v.starts_with('[');
    let strip = match maybe_port {
        Some(p) => {
            (bracketed && name.ends_with(']') || !bracketed && !name.contains(':'))
                && p.parse::<u16>().is_ok()
        }
        None => false,
    };
    let name = if strip { name } else { v };
    name.trim_start_matches('[')
        .trim_end_matches(']')
        .to_ascii_lowercase()
}

async fn boundary_guard(
    State(state): State<Arc<AppState>>,
    req: axum::extract::Request,
    next: axum::middleware::Next,
) -> Response {
    let host = req
        .headers()
        .get(HOST)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    match host {
        Some(h) if state.allowed_hosts.allows_host(&h) => {}
        Some(_) => return deny(StatusCode::BAD_REQUEST, "Host not allowed"),
        None => return deny(StatusCode::BAD_REQUEST, "missing Host header"),
    }
    if matches!(req.method(), &Method::POST | &Method::DELETE | &Method::PUT) {
        if let Some(origin) = req.headers().get(ORIGIN).and_then(|v| v.to_str().ok()) {
            if !state.allowed_hosts.allows_origin(origin) {
                return deny(StatusCode::FORBIDDEN, "Origin not allowed");
            }
        }
    }
    next.run(req).await
}

fn deny(status: StatusCode, reason: &'static str) -> Response {
    (
        status,
        [(
            axum::http::header::CONTENT_TYPE,
            "text/plain; charset=utf-8",
        )],
        reason,
    )
        .into_response()
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

pub async fn serve(docs_root: PathBuf, runs_root: PathBuf, bind: SocketAddr) -> anyhow::Result<()> {
    let chats = Chats::default();
    match chats.reload_all(&runs_root).await {
        Ok(ids) if !ids.is_empty() => println!("reloaded {} prior chat(s)", ids.len()),
        Ok(_) => {}
        Err(e) => eprintln!("warning: could not scan for prior chats: {e:#}"),
    }

    let board_chats = BoardChats::default();
    let board_chat_ids = board_chats.reload_all(&docs_root, &runs_root, &chats);
    if !board_chat_ids.is_empty() {
        println!("reloaded {} prior board chat(s)", board_chat_ids.len());
    }

    let state = Arc::new(AppState {
        docs_root: docs_root.clone(),
        runs_root,
        chats,
        board_chats,
        analysis: Analyses::default(),
        allowed_hosts: AllowedHosts::for_bind(bind),
        models_cache: Mutex::new(HashMap::new()),
    });

    let app = Router::new()
        .route("/", get(index))
        .route(
            "/md.js",
            get(|| async { script(include_str!("../web/md.js")) }),
        )
        .route(
            "/review.mjs",
            get(|| async { script(include_str!("../web/review.mjs")) }),
        )
        .route(
            "/diff.js",
            get(|| async { script(include_str!("../web/vendor/diff-8.0.4.min.js")) }),
        )
        .route(
            "/codemirror.js",
            get(|| async {
                script(include_str!(
                    "../web/vendor/codemirror-5.65.20/codemirror.js"
                ))
            }),
        )
        .route(
            "/codemirror.css",
            get(|| async {
                (
                    [(axum::http::header::CONTENT_TYPE, "text/css; charset=utf-8")],
                    include_str!("../web/vendor/codemirror-5.65.20/codemirror.css"),
                )
            }),
        )
        .route(
            "/live-markdown.mjs",
            get(|| async { script(include_str!("../web/live-markdown.mjs")) }),
        )
        .route(
            "/vendor/lezer-markdown-1.8.1.mjs",
            get(|| async { script(include_str!("../web/vendor/lezer-markdown-1.8.1.mjs")) }),
        )
        .route(
            "/manuscript.mjs",
            get(|| async { script(include_str!("../web/manuscript.mjs")) }),
        )
        .route(
            "/board.mjs",
            get(|| async { script(include_str!("../web/board.mjs")) }),
        )
        .route(
            "/board-chat.mjs",
            get(|| async { script(include_str!("../web/board-chat.mjs")) }),
        )
        .route(
            "/board-chat.js",
            get(|| async { script(include_str!("../web/board-chat.js")) }),
        )
        .route(
            "/canvas.js",
            get(|| async { script(include_str!("../web/canvas.js")) }),
        )
        .route(
            "/editor.js",
            get(|| async { script(include_str!("../web/editor.js")) }),
        )
        .route(
            "/editor.css",
            get(|| async {
                (
                    [(axum::http::header::CONTENT_TYPE, "text/css; charset=utf-8")],
                    include_str!("../web/editor.css"),
                )
            }),
        )
        .route("/api/docs", get(list_docs))
        .route("/api/doc", get(read_doc).post(save_doc))
        .route("/api/doc/rev", get(doc_rev))
        .route("/api/doc/create", post(create_doc))
        .route("/api/boards", get(list_boards))
        .route("/api/board/create", post(create_board))
        .route("/api/board", get(get_board).post(save_board))
        .route(
            "/api/board/card",
            post(create_board_card).delete(delete_board_card),
        )
        .route("/api/board/text", get(board_text))
        .route("/api/board/build", post(build_board))
        .route("/api/board/analysis", get(board_analysis))
        .route("/api/board/analyze", post(analyze_board))
        .route("/api/board/chat", get(get_board_chat))
        .route("/api/board/chat/send", post(send_board_chat))
        .route("/api/board/chat/queued", axum::routing::delete(remove_board_chat_queued))
        .route("/api/board/chat/new", post(new_board_chat))
        .route("/api/board/chat/apply", post(apply_board_chat_proposal))
        .route("/api/board/undo", post(undo_board))
        .route("/api/chats", post(start_chat).get(list_chats))
        .route("/api/chats/:id", get(get_chat).delete(close_chat))
        .route("/api/chats/:id/events", get(chat_events))
        .route("/api/chats/:id/send", post(send_to_chat))
        .route("/api/harnesses", get(harnesses))
        .route("/api/harnesses/:id/models", get(harness_models))
        .with_state(state.clone())
        .layer(axum::middleware::from_fn_with_state(state, boundary_guard));

    let listener = tokio::net::TcpListener::bind(bind)
        .await
        .with_context(|| format!("binding {bind} — is another Kupu already running there?"))?;
    println!(
        "Kupu on http://{bind}  (documents: {})",
        docs_root.display()
    );
    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await?;
    Ok(())
}

async fn shutdown_signal() {
    let _ = tokio::signal::ctrl_c().await;
    println!("\nshutting down");
}

async fn index() -> impl IntoResponse {
    (
        [(axum::http::header::CONTENT_TYPE, "text/html; charset=utf-8")],
        INDEX_HTML,
    )
}

fn script(body: &'static str) -> impl IntoResponse {
    (
        [
            (
                axum::http::header::CONTENT_TYPE,
                "text/javascript; charset=utf-8",
            ),
            (axum::http::header::CACHE_CONTROL, "no-store"),
        ],
        body,
    )
}

async fn list_docs(
    State(state): State<Arc<AppState>>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let docs = docs::list(&state.docs_root)?;
    Ok(Json(json!({ "docs": docs })))
}

#[derive(Deserialize)]
struct PathQuery {
    path: String,
}

async fn read_doc(
    State(state): State<Arc<AppState>>,
    Query(q): Query<PathQuery>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let (content, mtime) = docs::read(&state.docs_root, &q.path)?;
    Ok(Json(
        json!({ "path": q.path, "content": content, "mtime": mtime, "rev": mtime.to_string() }),
    ))
}

async fn doc_rev(
    State(state): State<Arc<AppState>>,
    Query(q): Query<PathQuery>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let mtime = docs::revision(&state.docs_root, &q.path)?;
    Ok(Json(
        json!({ "path": q.path, "mtime": mtime, "rev": mtime.to_string() }),
    ))
}

#[derive(Deserialize)]
struct SaveReq {
    path: String,
    content: String,
    /// The revision the browser last saw. When given and stale, the save is
    /// refused (409) instead of silently discarding the agent's edit.
    #[serde(default)]
    expect: Option<u64>,
    /// Lossless browser revision. Nanoseconds exceed JavaScript integer precision.
    expect_rev: Option<String>,
}

async fn save_doc(
    State(state): State<Arc<AppState>>,
    Json(req): Json<SaveReq>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let expect = req
        .expect_rev
        .as_deref()
        .map(str::parse::<u64>)
        .transpose()
        .map_err(|_| ApiError(StatusCode::BAD_REQUEST, "invalid revision".into()))?
        .or(req.expect);
    let mtime = docs::write(&state.docs_root, &req.path, &req.content, expect)?;
    Ok(Json(
        json!({ "path": req.path, "mtime": mtime, "rev": mtime.to_string() }),
    ))
}

#[derive(Deserialize)]
struct CreateReq {
    path: String,
}

async fn create_doc(
    State(state): State<Arc<AppState>>,
    Json(req): Json<CreateReq>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let mtime = docs::create(&state.docs_root, &req.path)?;
    Ok(Json(
        json!({ "path": req.path, "mtime": mtime, "rev": mtime.to_string() }),
    ))
}

// ---------------------------------------------------------------------------
// Board workspaces
// ---------------------------------------------------------------------------

fn revision_field(value: &serde_json::Value) -> Result<u64, ApiError> {
    let invalid = || ApiError(StatusCode::BAD_REQUEST, "invalid revision".into());
    match value {
        serde_json::Value::String(s) => s.parse::<u64>().map_err(|_| invalid()),
        serde_json::Value::Number(n) => n.as_u64().ok_or_else(invalid),
        _ => Err(invalid()),
    }
}

async fn list_boards(
    State(state): State<Arc<AppState>>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let boards = board::list_boards(&state.docs_root)?;
    Ok(Json(json!({ "boards": boards })))
}

#[derive(Deserialize)]
struct CreateBoardReq {
    path: String,
    #[serde(default)]
    from: Option<String>,
}

async fn create_board(
    State(state): State<Arc<AppState>>,
    Json(req): Json<CreateBoardReq>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let (_, rev) = board::create_board(&state.docs_root, &req.path, req.from.as_deref())?;
    Ok(Json(json!({ "path": req.path, "rev": rev.to_string() })))
}

async fn get_board(
    State(state): State<Arc<AppState>>,
    Query(q): Query<PathQuery>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let snap = board::snapshot(&state.docs_root, &q.path)?;
    let analyses = state
        .analysis
        .list_for_board(&state.docs_root, &q.path, &snap.board);
    Ok(Json(json!({
        "path": q.path,
        "board": snap.board,
        "rev": snap.rev,
        "cards": snap.cards,
        "unplaced": snap.unplaced,
        "analyses": analyses,
    })))
}

#[derive(Deserialize)]
struct SaveBoardReq {
    path: String,
    board: board::Board,
    expect_rev: serde_json::Value,
}

async fn save_board(
    State(state): State<Arc<AppState>>,
    Json(req): Json<SaveBoardReq>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let expect = revision_field(&req.expect_rev)?;
    let rev = board::save_board(&state.docs_root, &req.path, &req.board, expect)?;
    Ok(Json(json!({ "rev": rev.to_string() })))
}

#[derive(Deserialize)]
struct CreateCardReq {
    path: String,
    kind: board::CardKind,
    text: String,
    x: f64,
    y: f64,
    #[serde(default)]
    url: Option<String>,
    expect_rev: serde_json::Value,
}

async fn create_board_card(
    State(state): State<Arc<AppState>>,
    Json(req): Json<CreateCardReq>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let expect = revision_field(&req.expect_rev)?;
    let meta = board::CardMeta {
        kind: req.kind,
        x: req.x,
        y: req.y,
        url: req.url,
        extra: Default::default(),
    };
    let (id, rev) = board::create_card(&state.docs_root, &req.path, &req.text, meta, expect)?;
    Ok(Json(json!({ "id": id, "rev": rev.to_string() })))
}

#[derive(Deserialize)]
struct DeleteCardQuery {
    path: String,
    id: String,
    expect_rev: String,
}

async fn delete_board_card(
    State(state): State<Arc<AppState>>,
    Query(q): Query<DeleteCardQuery>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let expect = q
        .expect_rev
        .parse::<u64>()
        .map_err(|_| ApiError(StatusCode::BAD_REQUEST, "invalid revision".into()))?;
    let rev = board::delete_card(&state.docs_root, &q.path, &q.id, expect)?;
    Ok(Json(json!({ "rev": rev.to_string() })))
}

async fn board_text(
    State(state): State<Arc<AppState>>,
    Query(q): Query<PathQuery>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let (text, ranges) = board::assembled_text(&state.docs_root, &q.path)?;
    Ok(Json(json!({ "text": text, "ranges": ranges })))
}

#[derive(Deserialize)]
struct BuildBoardReq {
    path: String,
    #[serde(default)]
    force: bool,
}

async fn build_board(
    State(state): State<Arc<AppState>>,
    Json(req): Json<BuildBoardReq>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let built = board::build(&state.docs_root, &req.path, None, req.force)?;
    Ok(Json(json!({ "out": built.out, "rev": built.rev })))
}

#[derive(Deserialize)]
struct BoardAnalysisQuery {
    path: String,
    card: String,
    section: String,
}

async fn board_analysis(
    State(state): State<Arc<AppState>>,
    Query(q): Query<BoardAnalysisQuery>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let detail = match state
        .analysis
        .detail(&state.docs_root, &q.path, &q.card, &q.section)
    {
        Ok(detail) => detail,
        Err(err) => {
            let message = format!("{err:#}");
            // Once the source↔section link is removed the analysis file stays
            // on disk but is no longer served as part of the board.
            let missing = message.contains("no link between")
                || message.contains("no such analysis")
                || message.contains("no such card");
            return Err(ApiError(
                if missing {
                    StatusCode::NOT_FOUND
                } else {
                    StatusCode::BAD_REQUEST
                },
                message,
            ));
        }
    };
    Ok(Json(serde_json::to_value(detail).map_err(|e| {
        ApiError(StatusCode::INTERNAL_SERVER_ERROR, e.to_string())
    })?))
}

#[derive(Deserialize)]
struct AnalyzeBoardReq {
    path: String,
    card: String,
    section: String,
    #[serde(default)]
    harness: Option<String>,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    force: bool,
}

async fn analyze_board(
    State(state): State<Arc<AppState>>,
    Json(req): Json<AnalyzeBoardReq>,
) -> Result<(StatusCode, Json<serde_json::Value>), ApiError> {
    let spec = AnalyzeSpec {
        path: req.path,
        card: req.card,
        section: req.section,
        harness: req.harness,
        model: req.model,
        force: req.force,
    };
    let analysis_state = state
        .analysis
        .start(&state.docs_root, &state.runs_root, spec)?;
    Ok((
        StatusCode::ACCEPTED,
        Json(json!({ "state": analysis_state })),
    ))
}

async fn get_board_chat(
    State(state): State<Arc<AppState>>,
    Query(q): Query<PathQuery>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let chat = state.board_chats.view_for_path(
        &state.docs_root,
        &state.runs_root,
        &state.chats,
        &q.path,
    )?;
    Ok(Json(json!({ "chat": chat })))
}

async fn send_board_chat(
    State(state): State<Arc<AppState>>,
    Json(req): Json<BoardChatSendSpec>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let outcome = state
        .board_chats
        .send(&state.docs_root, &state.runs_root, &state.chats, req)
        .await?;
    Ok(Json(serde_json::to_value(outcome).map_err(|e| {
        ApiError(StatusCode::INTERNAL_SERVER_ERROR, e.to_string())
    })?))
}

#[derive(Deserialize)]
struct BoardChatQueuedQuery {
    path: String,
    id: String,
}

async fn remove_board_chat_queued(
    State(state): State<Arc<AppState>>,
    Query(q): Query<BoardChatQueuedQuery>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let removed = state
        .board_chats
        .remove_queued(&state.runs_root, &q.path, &q.id)?;
    Ok(Json(json!({ "ok": true, "removed": removed })))
}

async fn new_board_chat(
    State(state): State<Arc<AppState>>,
    Json(req): Json<CreateReq>,
) -> Result<Json<serde_json::Value>, ApiError> {
    board::read_board(&state.docs_root, &req.path)?;
    state.board_chats.new_dialogue(&state.runs_root, &req.path)?;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
struct ApplyBoardProposalReq {
    path: String,
    proposal: String,
    #[serde(default)]
    skip: Vec<String>,
    expect_rev: serde_json::Value,
}

async fn apply_board_chat_proposal(
    State(state): State<Arc<AppState>>,
    Json(req): Json<ApplyBoardProposalReq>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let expect = revision_field(&req.expect_rev)?.to_string();
    let result = state.board_chats.apply(
        &state.docs_root,
        &state.runs_root,
        &req.path,
        &req.proposal,
        &req.skip,
        &expect,
    )?;
    Ok(Json(serde_json::to_value(result).map_err(|e| {
        ApiError(StatusCode::INTERNAL_SERVER_ERROR, e.to_string())
    })?))
}

#[derive(Deserialize)]
struct UndoBoardReq {
    path: String,
    undo: serde_json::Value,
    expect_rev: serde_json::Value,
}

async fn undo_board(
    State(state): State<Arc<AppState>>,
    Json(req): Json<UndoBoardReq>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let expect = revision_field(&req.expect_rev)?.to_string();
    let rev = crate::proposals::undo(&state.docs_root, &req.path, &req.undo, &expect)?;
    Ok(Json(json!({ "rev": rev })))
}

async fn start_chat(
    State(state): State<Arc<AppState>>,
    Json(spec): Json<ChatSpec>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let id = state
        .chats
        .start(&state.docs_root, &state.runs_root, spec)
        .await?;
    Ok(Json(json!({ "id": id })))
}

#[derive(Deserialize)]
struct DocQuery {
    doc: String,
}

async fn list_chats(
    State(state): State<Arc<AppState>>,
    Query(q): Query<DocQuery>,
) -> Result<Json<serde_json::Value>, ApiError> {
    Ok(Json(json!({ "ids": state.chats.for_doc(&q.doc) })))
}

async fn get_chat(
    State(state): State<Arc<AppState>>,
    AxPath(id): AxPath<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let view = state.chats.view(&id)?;
    Ok(Json(serde_json::to_value(view).map_err(|e| {
        ApiError(StatusCode::INTERNAL_SERVER_ERROR, e.to_string())
    })?))
}

#[derive(Deserialize)]
struct SendReq {
    question: String,
    harness: Option<String>,
    model: Option<String>,
    #[serde(default)]
    excerpt: Option<Excerpt>,
}

async fn send_to_chat(
    State(state): State<Arc<AppState>>,
    AxPath(id): AxPath<String>,
    Json(req): Json<SendReq>,
) -> Result<Json<serde_json::Value>, ApiError> {
    state
        .chats
        .send_with_model(
            &id,
            &req.question,
            req.excerpt,
            req.harness.as_deref(),
            req.model.as_deref(),
        )
        .await?;
    Ok(Json(json!({ "ok": true })))
}

async fn close_chat(
    State(state): State<Arc<AppState>>,
    AxPath(id): AxPath<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    state.chats.close(&id);
    Ok(Json(json!({ "ok": true })))
}

fn chat_view_json(state: &AppState, id: &str) -> Option<String> {
    if state.board_chats.has_chat(id) {
        return state
            .board_chats
            .view_by_id(&state.docs_root, &state.runs_root, &state.chats, id)
            .ok()
            .and_then(|view| serde_json::to_string(&view).ok());
    }
    state
        .chats
        .view(id)
        .ok()
        .and_then(|view| serde_json::to_string(&view).ok())
}

async fn chat_events(
    State(state): State<Arc<AppState>>,
    AxPath(id): AxPath<String>,
) -> Result<Sse<impl Stream<Item = Result<Event, std::convert::Infallible>>>, ApiError> {
    let mut rx = state.chats.subscribe(&id)?;
    let stream = async_stream::stream! {
        // Send the current snapshot first so a tab opened late (or after a
        // lagged disconnect) is never waiting for a mutation that already
        // happened.
        if let Some(json) = chat_view_json(&state, &id) {
            yield Ok(Event::default().event("chat").data(json));
        }
        loop {
            match rx.recv().await {
                Ok(snap) => {
                    // The browser needs the transcript and the send gate, not
                    // zori's internal node shape; re-derive the view per frame.
                    match chat_view_json(&state, &id) {
                        Some(json) => {
                            yield Ok(Event::default().event("chat").data(json).id(snap.updated_at.to_string()));
                        }
                        None => break,
                    }
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            }
        }
    };
    Ok(Sse::new(stream).keep_alive(KeepAlive::default()))
}

/// Which built-in harnesses can actually hold a conversation: a resumable
/// agent with per-run model selection. `echo`/`prompt` are excluded by the
/// same test the chat start uses, so the dropdown cannot offer a dead option.
async fn harnesses() -> Result<Json<serde_json::Value>, ApiError> {
    let mut out = Vec::new();
    for id in zori::connectors::builtin_ids() {
        let Ok(conn) = zori::connectors::resolve(id, None) else {
            continue;
        };
        let usable = conn.is_agent && conn.supports_model && zori::connectors::steerable(&conn);
        out.push(json!({
            "id": conn.id,
            "usable": usable,
            "command": conn.command.join(" "),
            "models": conn.supports_model,
        }));
    }
    Ok(Json(json!({ "harnesses": out })))
}

#[derive(Deserialize)]
struct RefreshQuery {
    #[serde(default)]
    refresh: Option<String>,
}

async fn harness_models(
    State(state): State<Arc<AppState>>,
    AxPath(id): AxPath<String>,
    Query(q): Query<RefreshQuery>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let conn = zori::connectors::resolve(&id, None)
        .map_err(|e| ApiError(StatusCode::NOT_FOUND, e.to_string()))?;
    let now = AppState::now_secs();
    let force = q.refresh.as_deref() == Some("1");

    if !force {
        if let Some((at, list)) = state.models_cache.lock().unwrap().get(&id) {
            if now.saturating_sub(*at) <= MODELS_TTL_SECS {
                return Ok(Json(serde_json::to_value(list).unwrap_or_default()));
            }
        }
    }
    let list = zori::models::list_models(&conn, None).await.map_err(|e| {
        ApiError(
            StatusCode::BAD_GATEWAY,
            format!("model list for {id}: {e:#}"),
        )
    })?;
    state
        .models_cache
        .lock()
        .unwrap()
        .insert(id.clone(), (now, list.clone()));
    Ok(Json(serde_json::to_value(&list).map_err(|e| {
        ApiError(StatusCode::INTERNAL_SERVER_ERROR, e.to_string())
    })?))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hosts() -> AllowedHosts {
        AllowedHosts::for_bind("127.0.0.1:8791".parse().unwrap())
    }

    #[test]
    fn loopback_hosts_are_accepted_any_port() {
        let a = hosts();
        for h in [
            "127.0.0.1:8791",
            "127.0.0.1",
            "localhost:8791",
            "LOCALHOST",
            "[::1]:8791",
            "::1",
        ] {
            assert!(a.allows_host(h), "must accept {h:?}");
        }
    }

    #[test]
    fn foreign_hosts_are_refused() {
        let a = hosts();
        for h in ["attacker.com:8791", "evil.test", "10.0.0.5:8791", ""] {
            assert!(!a.allows_host(h), "must refuse {h:?}");
        }
    }

    #[test]
    fn a_lan_bind_adds_its_own_address_only() {
        let a = AllowedHosts::for_bind("10.0.0.5:8791".parse().unwrap());
        assert!(a.allows_host("10.0.0.5:8791"));
        assert!(
            a.allows_host("localhost:8791"),
            "loopback still works on the same box"
        );
        assert!(
            !a.allows_host("10.0.0.6:8791"),
            "a neighbour is not invited"
        );
        // A wildcard bind must not become a wildcard Host.
        let w = AllowedHosts::for_bind("0.0.0.0:8791".parse().unwrap());
        assert!(!w.allows_host("anything.example:8791"));
    }

    #[test]
    fn origins_are_matched_on_authority() {
        let a = hosts();
        assert!(a.allows_origin("http://127.0.0.1:8791"));
        assert!(a.allows_origin("http://localhost:8791/some/path"));
        assert!(a.allows_origin("http://[::1]:8791"));
        assert!(!a.allows_origin("https://attacker.com"));
        assert!(
            !a.allows_origin("null"),
            "sandboxed/file contexts are foreign"
        );
        assert!(!a.allows_origin("not-a-url"));
    }

    #[test]
    fn host_normalization_strips_only_a_real_port() {
        assert_eq!(normalize_host("Localhost:8791"), "localhost");
        assert_eq!(normalize_host("[::1]:8791"), "::1");
        assert_eq!(
            normalize_host("::1"),
            "::1",
            "bare IPv6 has no port to strip"
        );
        assert_eq!(normalize_host("host:notaport"), "host:notaport");
        assert_eq!(normalize_host("  spaced.test  "), "spaced.test");
    }

    #[test]
    fn board_card_request_url_is_optional() {
        let base = json!({
            "path": "article",
            "kind": "source",
            "text": "# Источник",
            "x": 0.0,
            "y": 0.0,
            "expect_rev": "1"
        });
        let without: CreateCardReq = serde_json::from_value(base.clone()).unwrap();
        assert!(without.url.is_none());

        let mut with_url = base;
        with_url["url"] = json!("https://example.com/source");
        let with: CreateCardReq = serde_json::from_value(with_url).unwrap();
        assert_eq!(with.url.as_deref(), Some("https://example.com/source"));
    }
}
