//! Kupu — a markdown editor with a chat sidecar.
//!
//! The engine is borrowed, not copied: a conversation with a CLI agent is a
//! one-node flow driven by [`zori::runner::TrackedRun`] and observed through
//! [`zori::state::Emitter`]. What this crate owns is the other half — the
//! document, the confinement rules around the folder the agent may touch, the
//! editing contract handed to the agent, and the browser UI.
//!
//! Layout:
//! - [`docs`]: the documents folder — list, read, save, with every path from
//!   the browser confined inside that folder.
//! - [`board`]: card boards — format validation, splitting, assembly, and the
//!   protected build of a single markdown document.
//! - [`analysis`]: background source-card analysis through isolated zori runs.
//! - [`chat`]: one conversation per document chat, wrapping zori's runner, plus
//!   the editing protocol and the fenced-suggestion parsing.
//! - [`fetch`]: SSRF-aware downloading and text conversion of source pages.
//! - [`server`]: the loopback HTTP layer (JSON + SSE) and its Host/Origin gate.

pub mod analysis;
pub mod board;
pub mod board_chat;
pub mod chat;
pub mod docs;
pub mod proposals;
pub mod fetch;
pub mod server;
