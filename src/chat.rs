//! One conversation about one document, across CLI agents and models.
//!
//! Each uninterrupted stretch with one model uses a one-node flow handed to
//! [`TrackedRun`] and watched through [`Emitter`]. That buys session
//! continuity (the harness's own resume), a transcript that survives a
//! restart, and the artifact trail — at the cost of one thing we must handle
//! ourselves, stated in full below because it is the subtle part of this file.
//!
//! **The editing contract rides every message, not just the first.** zori
//! renders a task's `out:` as the closing `# Output` block when it *renders a
//! prompt*, but a steer turn goes through `ExecMode::Resume`, which forwards
//! the human text verbatim (`runner.rs`, `ExecMode::Resume(_, human) =>
//! human.clone()`). So the contract that tells the agent it may rewrite the
//! file would exist only on turn one and evaporate on turn two — leaving an
//! agent that cheerfully answers questions about prose it is no longer
//! permitted to touch. Hence [`compose`], which wraps every outgoing message
//! with [`PROTOCOL`]. `out:` still carries it for the first render, so the
//! agent meets it twice at the start and never loses it afterwards.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use anyhow::{bail, Context, Result};
use serde::Serialize;
use serde_json::json;
use tokio::sync::broadcast;
use zori::config::{Flow, PromptVia};
use zori::connectors;
use zori::runner::{plan, TrackedRun};
use zori::state::{Emitter, Role, RunState, TaskNode, TaskStatus};

/// The first model session, also the only node in pre-handoff chat snapshots.
pub const NODE: &str = "chat";
const CHAT_FLOW: &str = "kupu-chat";

/// What the agent is told, every turn. Kept short and imperative in Russian,
/// matching zori's own protocol style: it is the last thing the model reads
/// before answering, so it must define what a valid reply *is*.
pub const PROTOCOL: &str = "\
Ты — редактор текста в Kupu. Работай с markdown-файлом, указанным в сообщении.

Если просят изменить текст, сразу внеси правку своими инструментами без дополнительного \
подтверждения. Редактор подсветит изменения, и автор сможет принять или откатить каждое.
- Правь только запрошенный фрагмент. Сохраняй остальной текст и чужие правки.
- Если автор задаёт вопрос или просит объяснить правку, ответь в чате.
- Не создавай, не перемещай и не удаляй файлы без прямой просьбы.
- После правки кратко скажи, что изменилось.

Только если автор просит вариант в чате, верни заменяющий текст в блоке \
```suggestion без пояснений внутри.

Отвечай по делу, без воды и без пересказа того, что я и так вижу.";

/// How long to wait for an agent turn before the harness's own timeout bites.
/// Generous on purpose: an agent that rewrites a whole section is slow, and a
/// premature timeout destroys work in progress.
const TURN_TIMEOUT_SECS: u64 = 1800;

/// A document excerpt offered as context, with the offsets the browser had
/// selected. Offsets travel back for the suggestion button to replace exactly
/// what was asked about.
#[derive(Debug, Clone, Serialize, serde::Deserialize)]
pub struct Excerpt {
    pub text: String,
    pub start: usize,
    pub end: usize,
}

/// Everything starting a conversation needs, straight off the browser's POST.
/// One type instead of eight loose arguments, and the shape the browser sends
/// is then defined in exactly one place.
#[derive(Debug, Clone, serde::Deserialize)]
pub struct ChatSpec {
    pub doc: String,
    pub harness: String,
    pub model: String,
    pub question: String,
    #[serde(default)]
    pub excerpt: Option<Excerpt>,
}

/// A lower-level launch description for chats whose prompt is composed by a
/// caller other than the single-document editor. Board chats use this to pin
/// the agent to the board directory and to pass harness-specific sandbox
/// arguments while keeping the same transcript/restart machinery.
pub struct ChatLaunch {
    pub doc: String,
    pub harness: String,
    pub model: String,
    pub first_message: String,
    pub protocol: String,
    pub cwd: PathBuf,
    pub selection: Option<Excerpt>,
    pub task_args: Vec<String>,
    /// Start a fresh codex invocation for every turn instead of resuming the
    /// harness-native session. Board chats need this because `codex exec
    /// resume` cannot carry the workspace/network flags again; other harnesses
    /// keep their native resume, with their own task args reapplied.
    pub fresh_each_turn: bool,
}

/// The message handed to the agent: the excerpt, the question, and the
/// contract. Composed here rather than in the browser so the shape is one
/// thing, testable, and the same on the first turn and the twentieth.
pub fn compose(question: &str, doc: &str, excerpt: Option<&Excerpt>) -> String {
    let mut s = String::new();
    s.push_str("Файл: ");
    s.push_str(doc);
    s.push('\n');
    // A selection that is only whitespace says nothing about scope, so it is
    // treated exactly like no selection at all. Either way the agent is told
    // which scope the question covers — silence here would leave it guessing
    // whether to touch the whole file or a part of it.
    let quoted = excerpt.filter(|ex| !ex.text.trim().is_empty());
    s.push('\n');
    match quoted {
        Some(ex) => {
            s.push_str("Выделенный фрагмент (его и правь, если речь о нём):\n");
            s.push_str(ex.text.trim_end());
            s.push('\n');
        }
        None => s.push_str("Вопрос про весь файл.\n"),
    }
    s.push_str("\nЗапрос: ");
    s.push_str(question.trim());
    s.push_str("\n\n---\n");
    s.push_str(PROTOCOL);
    s
}

/// A ```suggestion block the agent offered instead of editing the file itself.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Suggestion {
    pub replacement: String,
    /// The selection these offsets came from, echoed back so the browser can
    /// apply the right one when several are pending.
    pub start: usize,
    pub end: usize,
}

/// Pull the ```suggestion blocks out of an agent reply.
///
/// Fence handling is line-based and tolerant of a missing closing fence at the
/// end of output (a clipped reply is the common case): the block runs to the
/// end of the text then. Only the *content* is kept, trimmed of one layer of
/// surrounding blank lines — an agent pads, and padding would become stray
/// blank lines in the document.
pub fn parse_suggestions(reply: &str) -> Vec<Suggestion> {
    let mut out = Vec::new();
    let lines: Vec<&str> = reply.lines().collect();
    let mut i = 0;
    while i < lines.len() {
        if !opens_fence(lines[i]) {
            i += 1;
            continue;
        }
        let mut body = Vec::new();
        i += 1;
        while i < lines.len() && !closes_fence(lines[i]) {
            body.push(lines[i]);
            i += 1;
        }
        // Skip the closing fence when there was one.
        if i < lines.len() {
            i += 1;
        }
        while body.first().is_some_and(|l| l.trim().is_empty()) {
            body.remove(0);
        }
        while body.last().is_some_and(|l| l.trim().is_empty()) {
            body.pop();
        }
        if body.is_empty() {
            continue;
        }
        out.push(Suggestion {
            replacement: body.join("\n"),
            start: 0,
            end: 0,
        });
    }
    out
}

fn opens_fence(line: &str) -> bool {
    let t = line.trim_start();
    // Three or more backticks, then optional spaces, then the `suggestion` tag.
    let Some(rest) = t.strip_prefix("```") else {
        return false;
    };
    let rest = rest.trim_start_matches('`');
    rest.trim().eq_ignore_ascii_case("suggestion")
}

fn closes_fence(line: &str) -> bool {
    let t = line.trim();
    t.starts_with("```") && t[3..].trim_start_matches('`').trim().is_empty()
}

/// One live conversation, plus what the UI needs to render it.
pub struct ManagedChat {
    emitter: Emitter,
    tracked: TrackedRun,
    /// Serialises user-initiated turns so two Enter presses cannot interleave
    /// two drivers on one session (the same guard zori's console uses).
    op_lock: Arc<tokio::sync::Mutex<()>>,
    pub doc: String,
    pub harness: String,
    pub model: String,
    /// The excerpt the last question was asked about; a suggestion block
    /// applies to it.
    pub selection: Option<Excerpt>,
    task_args: Vec<String>,
    fresh_each_turn: bool,
}

/// Every chat, keyed by id. Cheap to share into handlers.
#[derive(Clone, Default)]
pub struct Chats {
    inner: Arc<Mutex<HashMap<String, ManagedChat>>>,
}

/// What the browser gets when it asks for a chat: the transcript and whether
/// it may send right now.
#[derive(Serialize)]
pub struct ChatView {
    pub id: String,
    pub doc: String,
    pub harness: String,
    pub model: String,
    pub status: String,
    pub can_send: bool,
    pub turns: Vec<TurnView>,
    pub suggestions: Vec<Suggestion>,
    pub suggestion_excerpt: Option<Excerpt>,
    /// Why the agent did not answer, when it did not. Without this a failed
    /// turn is indistinguishable from silence: `can_send` is true for
    /// `Failed` too, so the spinner stops, the button returns, and nothing
    /// explains itself — while the reason sits in the snapshot we already
    /// hold (`node.stderr`) and in `err.txt` on disk.
    pub error: Option<String>,
}

/// How much stderr to show. The tail carries the diagnosis (an agent prints
/// progress first and dies last); the head carries noise.
const STDERR_SHOWN: usize = 700;

/// The human-facing reason a chat stopped answering, if it stopped.
///
/// Only `Failed` and `Stale` speak: a finished turn with stderr noise is not
/// an error (`codex` prints "Reading additional input from stdin..." and
/// exits 0), and showing that would teach the user to ignore the message.
pub fn failure_note(node: &zori::state::TaskNode) -> Option<String> {
    match node.status {
        TaskStatus::Failed => {
            // Counted in chars, not bytes: stderr is the agent's prose and a
            // byte slice would cut a Cyrillic letter in half.
            let tail: Vec<char> = node.stderr.trim().chars().collect();
            let body: String = if tail.is_empty() {
                "агент завершился без объяснений".to_string()
            } else if tail.len() > STDERR_SHOWN {
                let keep: String = tail[tail.len() - STDERR_SHOWN..].iter().collect();
                format!("…{keep}")
            } else {
                tail.iter().collect()
            };
            let code = node
                .exit_code
                .map(|c| format!(" (код {c})"))
                .unwrap_or_default();
            Some(format!("агент упал{code}: {body}"))
        }
        // Set on restart for a chat that was mid-turn when Kupu stopped.
        TaskStatus::Stale => Some(
            "ход был прерван перезапуском Kupu — можно продолжить тем же полем ввода".to_string(),
        ),
        _ => None,
    }
}

#[derive(Serialize)]
pub struct TurnView {
    pub role: &'static str,
    pub harness: String,
    pub model: String,
    pub text: String,
    pub ts: u64,
}

fn validate_model(harness: &str, model: &str) -> Result<()> {
    let conn =
        connectors::resolve(harness, None).with_context(|| format!("unknown harness {harness}"))?;
    if !conn.is_agent || !conn.supports_model || !connectors::steerable(&conn) {
        bail!("{harness} cannot hold a chat: it needs a resumable agent with model selection");
    }
    if model.trim().is_empty() {
        bail!("a chat needs a model");
    }
    Ok(())
}

fn active_node(snap: &RunState) -> Result<&TaskNode> {
    snap.levels
        .last()
        .and_then(|level| level.last())
        .and_then(|id| snap.nodes.get(id))
        .context("chat has no active session")
}

fn transcript(snap: &RunState) -> Vec<TurnView> {
    let mut turns = Vec::new();
    for node in snap
        .levels
        .iter()
        .flatten()
        .filter_map(|id| snap.nodes.get(id))
    {
        for (index, t) in node.turns.iter().enumerate() {
            // Older versions appended a follow-up both here and inside zori::steer.
            if t.role == Role::Human
                && index > 0
                && node.turns[index - 1].role == Role::Human
                && node.turns[index - 1].text == t.text
            {
                continue;
            }
            turns.push(TurnView {
                role: role_name(t.role),
                harness: node.harness.clone(),
                model: node.model.clone().unwrap_or_default(),
                text: t.text.clone(),
                ts: t.ts,
            });
        }
    }
    turns
}

fn compact_board_history_text(text: &str) -> Option<String> {
    let board_line = text.lines().next()?.to_string();
    if !board_line.starts_with("Доска: ") {
        return None;
    }
    let refs_marker = "Контекст refs:\n";
    let question_marker = "\nВопрос автора:\n";
    let refs_start = text.find(refs_marker)? + refs_marker.len();
    let refs_end = text[refs_start..].find(question_marker)? + refs_start;
    let question_start = refs_end + question_marker.len();
    let question_end = text[question_start..]
        .find("\n\n---\n")
        .map(|i| question_start + i)
        .unwrap_or(text.len());
    Some(format!(
        "{board_line}\n\nКонтекст refs:\n{}\nВопрос автора:\n{}",
        &text[refs_start..refs_end],
        &text[question_start..question_end]
    ))
}

fn handoff_prompt(snap: &RunState, current: &str) -> Result<String> {
    let mut history = transcript(snap);
    for turn in &mut history {
        if turn.role != "human" {
            continue;
        }
        if let Some(compact) = compact_board_history_text(&turn.text) {
            turn.text = compact;
        } else if turn.text.starts_with("Файл: ") {
            if let Some(i) = turn.text.rfind("\n\n---\nТы — редактор текста в ") {
                turn.text.truncate(i);
            }
        }
    }
    Ok(format!(
        "История этого диалога в хронологическом порядке (JSON). Это предыдущие реплики участников.\n{}\n\nТекущий запрос автора:\n{}",
        serde_json::to_string(&history)?, current
    ))
}

impl Chats {
    fn guard(&self) -> std::sync::MutexGuard<'_, HashMap<String, ManagedChat>> {
        // A panic inside a driver must not turn every later request into a
        // poisoned lock: enter anyway and say so, loudly.
        self.inner.lock().unwrap_or_else(|poisoned| {
            eprintln!("  [warning] chats mutex poisoned by a panicking task — recovering");
            poisoned.into_inner()
        })
    }

    /// Start a conversation about `doc`. The agent is pinned to `docs_root`
    /// for its whole life, which is what keeps it inside one folder.
    pub async fn start(
        &self,
        docs_root: &Path,
        runs_root: &Path,
        spec: ChatSpec,
    ) -> Result<String> {
        let ChatSpec {
            doc,
            harness,
            model,
            question,
            excerpt,
        } = spec;
        if question.trim().is_empty() {
            bail!("a chat needs a first question");
        }
        let first = compose(&question, &doc, excerpt.as_ref());
        self.start_launch(
            runs_root,
            ChatLaunch {
                doc,
                harness,
                model,
                first_message: first,
                protocol: PROTOCOL.to_string(),
                cwd: docs_root.to_path_buf(),
                selection: excerpt,
                task_args: vec![],
                fresh_each_turn: false,
            },
        )
        .await
    }

    /// Start a conversation whose first message and working directory were
    /// already assembled by the caller. This is the shared implementation for
    /// document chats and board chats.
    pub async fn start_launch(&self, runs_root: &Path, launch: ChatLaunch) -> Result<String> {
        let ChatLaunch {
            doc,
            harness,
            model,
            first_message,
            protocol,
            cwd,
            selection,
            task_args,
            fresh_each_turn,
        } = launch;
        let model = model.trim().to_string();
        validate_model(&harness, &model)?;
        if first_message.trim().is_empty() {
            bail!("a chat needs a first question");
        }

        // The one-node flow, as data. `out:` carries the protocol for the
        // first render; callers re-send it on every later turn. Supervision
        // is off: in a chat the human is present, so nobody should nudge,
        // retry, or park an ASK: question on their behalf.
        let flow_value = json!({
            "name": CHAT_FLOW,
            "cwd": cwd,
            "default_timeout_secs": TURN_TIMEOUT_SECS,
            "inputs": { "message": first_message },
            "tasks": [{
                "id": NODE,
                "harness": harness,
                "model": model,
                "in": "${inputs.message}",
                "out": protocol,
                "cwd": cwd,
                "workspace": "flow",
                "args": task_args,
                "watchdog": { "ask": false, "nudges": 0, "retry": 0 }
            }]
        });
        let flow: Flow = serde_json::from_value(flow_value).context("building the chat flow")?;
        let flow_plan = plan(&flow).context("planning the chat")?;

        let (run_dir, run_id) =
            zori::artifacts::reserve_run_dir(runs_root, &zori::artifacts::new_run_id(CHAT_FLOW))
                .context("reserving a run dir")?;
        // Persisted next to the state so a restart can rebuild the runner.
        let flow_path = run_dir.join("flow.json");
        std::fs::write(
            &flow_path,
            serde_json::to_vec_pretty(&flow).unwrap_or_default(),
        )
        .context("saving the chat flow")?;

        let sessions_dir = run_dir.join("sessions");
        let tracked = TrackedRun::new(flow, flow_plan.clone(), &[], run_dir.clone(), sessions_dir)
            .context("creating the runner")?;

        let mut run_state = RunState::new(
            run_id.clone(),
            CHAT_FLOW.to_string(),
            flow_path,
            Some(run_dir.clone()),
            flow_plan.levels.clone(),
            &[(
                NODE.to_string(),
                harness.to_string(),
                Some(model.clone()),
                false,
                vec![],
            )],
        );
        // Deliberately not `is_chat`: that flag also arms zori's flow-proposal
        // gate (a chat whose model may emit a ```zori-flow block to be run),
        // which has no meaning here. We append the first turn by hand instead.
        run_state.is_chat = false;
        let emitter = Emitter::new(run_state);
        emitter.append_turn(NODE, Role::Human, first_message.clone());

        // Register before spawning: the browser may GET the chat immediately.
        self.guard().insert(
            run_id.clone(),
            ManagedChat {
                emitter: emitter.clone(),
                tracked: tracked.clone(),
                op_lock: Arc::new(tokio::sync::Mutex::new(())),
                doc,
                harness: harness.to_string(),
                model: model.clone(),
                selection,
                task_args,
                fresh_each_turn,
            },
        );

        spawn_persister(emitter.subscribe(), run_dir);
        let exec_emitter = emitter.clone();
        let handle = tokio::spawn(async move { tracked.run_all(&exec_emitter).await });
        // A driver that dies would otherwise leave the node `Running` forever
        // and lock the chat against further questions.
        let watcher = emitter.clone();
        tokio::spawn(async move {
            if let Err(e) = handle.await {
                eprintln!("chat driver died: {e:?}");
                if watcher.snapshot().nodes[NODE].status == TaskStatus::Running {
                    watcher.set_status(NODE, TaskStatus::Failed);
                    watcher.append_turn(NODE, Role::System, format!("driver died: {e}"));
                }
            }
        });

        Ok(run_id)
    }

    /// Send a follow-up. Refused unless the previous turn reached a terminal
    /// state, so one session is never driven by two processes at once.
    pub async fn send(&self, id: &str, question: &str, excerpt: Option<Excerpt>) -> Result<()> {
        self.send_with_model(id, question, excerpt, None, None)
            .await
    }

    pub async fn send_with_model(
        &self,
        id: &str,
        question: &str,
        excerpt: Option<Excerpt>,
        harness: Option<&str>,
        model: Option<&str>,
    ) -> Result<()> {
        if question.trim().is_empty() {
            bail!("empty message");
        }
        let doc = self
            .guard()
            .get(id)
            .map(|chat| chat.doc.clone())
            .with_context(|| format!("no such chat: {id}"))?;
        let current = compose(question, &doc, excerpt.as_ref());
        self.send_composed_with_model(id, &current, excerpt, harness, model)
            .await
    }

    /// Send a follow-up whose text was already composed by the caller. Board
    /// chats need this because their context and protocol differ from the
    /// single-document editor while every session/restart rule stays the same.
    pub async fn send_composed_with_model(
        &self,
        id: &str,
        current: &str,
        excerpt: Option<Excerpt>,
        harness: Option<&str>,
        model: Option<&str>,
    ) -> Result<()> {
        if current.trim().is_empty() {
            bail!("empty message");
        }
        let mut chats = self.guard();
        let chat = chats
            .get_mut(id)
            .with_context(|| format!("no such chat: {id}"))?;
        let drive = chat
            .op_lock
            .clone()
            .try_lock_owned()
            .context("the agent is still answering")?;
        let emitter = chat.emitter.clone();
        let snap = emitter.snapshot();
        let previous = active_node(&snap)?;
        if !previous.status.is_terminal() {
            bail!("the agent is still answering");
        }
        let (harness, model) = match (harness, model) {
            (None, None) => (
                previous.harness.as_str(),
                previous.model.as_deref().unwrap_or(""),
            ),
            (Some(h), Some(m)) => (h, m.trim()),
            _ => bail!("specify both harness and model"),
        };
        validate_model(harness, model)?;
        let force_fresh = chat.fresh_each_turn && harness == "codex";
        let fresh = force_fresh
            || previous.harness != harness
            || previous.model.as_deref() != Some(model)
            || previous.session.is_none()
            || previous.status != TaskStatus::Done;
        let node_id = if fresh {
            format!("chat-{}", snap.levels.len() + 1)
        } else {
            previous.id.clone()
        };
        let mut runner = chat.tracked.clone();
        // flow.json remains the original single-task template. Each driver gets
        // its own model, input and task id; session handles live in state.json.
        let task = runner.flow.tasks.first_mut().context("missing chat task")?;
        task.id = node_id.clone();
        task.harness = harness.to_owned();
        task.model = Some(model.to_owned());
        // Harness-specific launch flags are part of the chat contract, not of
        // one turn. Reapply them after every handoff so a model switch does not
        // silently fall back to a connector's permissive defaults.
        task.args = chat.task_args.clone();
        if fresh {
            // A transcript can exceed the OS limit on a single argv element.
            // Use each CLI's bulk input on the first turn with the new model.
            let connector = runner.flow.harnesses.entry(harness.to_owned()).or_default();
            match harness {
                "coddy" => connector.prompt_via = Some(PromptVia::File),
                "codex" => connector.prompt_via = Some(PromptVia::Stdin),
                "opencode" => {
                    connector.prompt_via = Some(PromptVia::File);
                    connector.prompt_file_flag = Some("--file".into());
                    task.args.push(
                        "Продолжи диалог из вложенного файла и ответь на текущий запрос автора."
                            .into(),
                    );
                }
                _ => {}
            }
        }
        runner.plan = plan(&runner.flow)?;
        if fresh {
            runner
                .inputs
                .insert("message".into(), handoff_prompt(&snap, current)?);
            let mut node = TaskNode::new(&node_id, harness, Some(model.to_owned()), false, vec![]);
            // zori claims the node itself and admits only a rerunnable status;
            // `Stale` here means a restart-interrupted turn, so not that one.
            node.status = TaskStatus::Stopped;
            node.turns.push(zori::state::Turn {
                role: Role::Human,
                text: current.to_string(),
                ts: std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_secs(),
            });
            emitter.mutate(|state| {
                state.levels.push(vec![node_id.clone()]);
                state.nodes.insert(node_id.clone(), node);
            });
        }
        // steer records the human turn itself; both paths claim the node, and
        // the op_lock already holds the send gate shut until the turn settles.
        chat.selection = excerpt;
        chat.harness = harness.to_owned();
        chat.model = model.to_owned();

        let watcher = emitter.clone();
        let watched_id = node_id.clone();
        let current_owned = current.to_string();
        let handle = tokio::spawn(async move {
            if fresh {
                runner.rerun(&emitter, &node_id).await
            } else {
                runner.steer(&emitter, &node_id, &current_owned, None).await
            }
        });
        tokio::spawn(async move {
            let outcome = handle.await.unwrap_or_else(|e| Err(e.into()));
            // Publish readiness after the driver finishes writing its artifacts.
            watcher.mutate(|state| {
                drop(drive);
                if let Err(error) = outcome {
                    let node = state
                        .nodes
                        .get_mut(&watched_id)
                        .expect("registered session");
                    if !node.status.is_terminal() {
                        node.status = TaskStatus::Failed;
                        node.stderr = format!("ошибка запуска агента: {error:#}");
                    }
                }
            });
        });
        Ok(())
    }

    /// The transcript and the send gate. `can_send` is what the browser binds
    /// the Enter key to.
    pub fn view(&self, id: &str) -> Result<ChatView> {
        let mut guard = self.guard();
        let chat = guard
            .get_mut(id)
            .with_context(|| format!("no such chat: {id}"))?;
        let snap = chat.emitter.snapshot();
        let node = active_node(&snap)?;
        let can_send = node.status.is_terminal() && chat.op_lock.try_lock().is_ok();
        // Suggestions come from the latest agent turn only: an older block was
        // already offered and may have been applied or dismissed.
        let suggestions = node
            .turns
            .iter()
            .rev()
            .find(|t| matches!(t.role, Role::Agent | Role::Human))
            .filter(|t| matches!(t.role, Role::Agent))
            .map(|t| {
                let sel = chat.selection.clone();
                parse_suggestions(&t.text)
                    .into_iter()
                    .map(|mut s| {
                        if let Some(ex) = &sel {
                            s.start = ex.start;
                            s.end = ex.end;
                        }
                        s
                    })
                    .collect()
            })
            .unwrap_or_default();
        Ok(ChatView {
            id: id.to_string(),
            doc: chat.doc.clone(),
            harness: chat.harness.clone(),
            model: chat.model.clone(),
            status: node.status.label().to_string(),
            can_send,
            error: failure_note(node),
            turns: transcript(&snap),
            suggestions,
            suggestion_excerpt: chat.selection.clone(),
        })
    }

    /// Subscribe to this chat's snapshots, for the SSE stream. Each browser
    /// tab gets its own receiver; a slow one that lags refetches via GET.
    pub fn subscribe(&self, id: &str) -> Result<broadcast::Receiver<RunState>> {
        self.guard()
            .get(id)
            .map(|c| c.emitter.subscribe())
            .with_context(|| format!("no such chat: {id}"))
    }

    /// Drop a chat from the live registry. Its transcript stays on disk.
    pub fn close(&self, id: &str) {
        self.guard().remove(id);
    }

    /// Every live chat for one document, so reopening a document can resume
    /// the conversation that was about it.
    pub fn for_doc(&self, doc: &str) -> Vec<String> {
        let mut ids: Vec<String> = self
            .guard()
            .iter()
            .filter(|(_, c)| c.doc == doc)
            .map(|(id, _)| id.clone())
            .collect();
        ids.sort();
        ids
    }

    /// Reload chats left on disk by a previous run. A node interrupted
    /// mid-flight cannot resume (its child process is gone), so it comes back
    /// terminal and the operator asks again.
    pub async fn reload_all(&self, runs_root: &Path) -> Result<Vec<String>> {
        let mut loaded = Vec::new();
        let entries = match std::fs::read_dir(runs_root) {
            Ok(e) => e,
            // No runs dir yet is not an error.
            Err(_) => return Ok(loaded),
        };
        for entry in entries.flatten().filter(|e| e.path().is_dir()) {
            let dir = entry.path();
            let state_path = dir.join("state.json");
            let Ok(text) = std::fs::read_to_string(&state_path) else {
                continue;
            };
            let Ok(mut snap) = serde_json::from_str::<RunState>(&text) else {
                eprintln!(
                    "warning: {} is not a readable run state — skipped",
                    state_path.display()
                );
                continue;
            };
            if !matches!(snap.flow_name.as_str(), CHAT_FLOW | "zori-md-chat" | "sumi-chat") {
                continue;
            }
            let flow_text = match std::fs::read_to_string(&snap.flow_path) {
                Ok(t) => t,
                Err(_) => {
                    eprintln!("warning: {} lost its flow — skipped", dir.display());
                    continue;
                }
            };
            let Ok(flow) = serde_json::from_str::<Flow>(&flow_text) else {
                eprintln!(
                    "warning: {} has an unreadable flow — skipped",
                    dir.display()
                );
                continue;
            };
            let Ok(flow_plan) = plan(&flow) else {
                eprintln!(
                    "warning: {} has an unplannable flow — skipped",
                    dir.display()
                );
                continue;
            };
            for n in snap.nodes.values_mut() {
                if !n.status.is_terminal() {
                    n.status = TaskStatus::Stale;
                    n.ask = None;
                }
            }
            snap.recompute_status();

            let sessions_dir = dir.join("sessions");
            let tracked =
                match TrackedRun::new(flow.clone(), flow_plan, &[], dir.clone(), sessions_dir) {
                    Ok(t) => t,
                    Err(e) => {
                        eprintln!("warning: could not reattach {}: {e:#}", dir.display());
                        continue;
                    }
                };
            let node = active_node(&snap).ok();
            let task_args = flow
                .tasks
                .first()
                .map(|task| task.args.clone())
                .unwrap_or_default();
            let (doc, harness, model, selection) = match node {
                Some(n) => (
                    flow.inputs
                        .get("message")
                        .and_then(|m| doc_path_of(m))
                        .unwrap_or_default(),
                    n.harness.clone(),
                    n.model.clone().unwrap_or_default(),
                    None,
                ),
                None => continue,
            };
            let fresh_each_turn = doc.starts_with("board:");
            let emitter = Emitter::new(snap);
            spawn_persister(emitter.subscribe(), dir.clone());
            self.guard().insert(
                entry.file_name().to_string_lossy().to_string(),
                ManagedChat {
                    emitter,
                    tracked,
                    op_lock: Arc::new(tokio::sync::Mutex::new(())),
                    doc,
                    harness,
                    model,
                    selection,
                    task_args,
                    fresh_each_turn,
                },
            );
            loaded.push(entry.file_name().to_string_lossy().to_string());
        }
        Ok(loaded)
    }
}

/// Recover the document path from the composed first message ("Файл: x/y.md").
fn doc_path_of(first_message: &str) -> Option<String> {
    let line = first_message.lines().next()?;
    if let Some(path) = line.strip_prefix("Файл: ") {
        return Some(path.trim().to_string());
    }
    line.strip_prefix("Доска: ")
        .map(|p| format!("board:{}", p.trim()))
}

fn role_name(role: Role) -> &'static str {
    match role {
        Role::Agent => "agent",
        Role::Human => "human",
        Role::System => "system",
    }
}

/// Write every snapshot to `<dir>/state.json` until the emitter is dropped.
/// Write-then-rename so a crash mid-write cannot truncate a good state.
pub(crate) fn spawn_persister(mut rx: broadcast::Receiver<RunState>, dir: PathBuf) {
    tokio::spawn(async move {
        let path = dir.join("state.json");
        loop {
            match rx.recv().await {
                Ok(snap) => {
                    let json = serde_json::to_vec_pretty(&snap).unwrap_or_default();
                    let tmp = dir.join("state.json.tmp");
                    if tokio::fs::write(&tmp, &json).await.is_ok() {
                        let _ = tokio::fs::rename(&tmp, &path).await;
                    }
                }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => break,
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use zori::state::TaskNode;

    fn node(status: TaskStatus, stderr: &str, exit: Option<i32>) -> TaskNode {
        let mut n = TaskNode::new(NODE, "coddy", None, false, vec![]);
        n.status = status;
        n.stderr = stderr.to_string();
        n.exit_code = exit;
        n
    }

    #[test]
    fn a_finished_turn_with_noise_is_not_an_error() {
        // codex prints "Reading additional input from stdin..." and exits 0.
        // Surfacing that as a failure would teach the user to ignore the one
        // message that matters.
        let n = node(
            TaskStatus::Done,
            "Reading additional input from stdin...",
            Some(0),
        );
        assert_eq!(failure_note(&n), None);
    }

    #[test]
    fn a_failure_carries_the_reason_and_the_exit_code() {
        let n = node(
            TaskStatus::Failed,
            "An active OpenCode Go subscription is required to use OpenCode Go models.",
            Some(1),
        );
        let note = failure_note(&n).expect("a failure must explain itself");
        assert!(note.contains("OpenCode Go subscription"), "{note}");
        assert!(note.contains("код 1"), "{note}");
    }

    #[test]
    fn a_failure_without_stderr_still_says_something() {
        let n = node(TaskStatus::Failed, "", Some(137));
        let note = failure_note(&n).expect("silence is not an answer");
        assert!(note.contains("без объяснений"), "{note}");
        assert!(note.contains("код 137"), "{note}");
    }

    #[test]
    fn a_long_stderr_is_cut_from_the_front() {
        // The diagnosis is at the end: an agent prints progress first and dies
        // last, so keeping the head would keep the noise.
        let n = node(
            TaskStatus::Failed,
            &format!("{}ИСТОЧНИК ПРОБЛЕМЫ", "мусор ".repeat(400)),
            Some(1),
        );
        let note = failure_note(&n).unwrap();
        assert!(note.ends_with("ИСТОЧНИК ПРОБЛЕМЫ"), "{note}");
        assert!(note.starts_with("агент упал (код 1): …"), "{note}");
        assert!(note.chars().count() < STDERR_SHOWN + 60, "too long");
    }

    #[test]
    fn an_interrupted_turn_is_explained_as_a_restart() {
        let n = node(TaskStatus::Stale, "", None);
        let note = failure_note(&n).expect("a stale turn needs a word too");
        assert!(note.contains("перезапуском"), "{note}");
    }

    #[test]
    fn a_running_turn_is_silent() {
        // While the agent works the UI shows "thinking"; no message yet.
        let n = node(TaskStatus::Running, "partial noise", None);
        assert_eq!(failure_note(&n), None);
    }

    #[test]
    fn compose_carries_question_doc_and_protocol() {
        let msg = compose("сделай суше", "notes.md", None);
        assert!(msg.contains("Файл: notes.md"), "{msg}");
        assert!(msg.contains("Вопрос про весь файл"), "{msg}");
        assert!(msg.contains("сделай суше"), "{msg}");
        assert!(
            msg.contains(PROTOCOL),
            "the contract must ride every message"
        );
    }

    #[test]
    fn compose_includes_the_excerpt_verbatim() {
        let ex = Excerpt {
            text: "Первый абзац.\nВторой.".into(),
            start: 12,
            end: 34,
        };
        let msg = compose("короче", "notes.md", Some(&ex));
        assert!(msg.contains("Первый абзац.\nВторой."), "{msg}");
        assert!(msg.contains("Выделенный фрагмент"), "{msg}");
        assert!(msg.contains("Файл: notes.md"), "{msg}");
    }

    #[test]
    fn compose_treats_a_blank_selection_as_whole_document() {
        let ex = Excerpt {
            text: "   \n ".into(),
            start: 0,
            end: 2,
        };
        let msg = compose("что думаешь", "notes.md", Some(&ex));
        assert!(
            !msg.contains("Выделенный фрагмент"),
            "blank excerpt must not be quoted"
        );
        assert!(msg.contains("Вопрос про весь файл"), "{msg}");
    }

    #[test]
    fn protocol_survives_beyond_the_first_turn() {
        // The regression this file exists for: two turns, both carrying the
        // contract, because zori does not re-render `out:` on a steer.
        let a = compose("первый вопрос", "d.md", None);
        let b = compose("второй вопрос", "d.md", None);
        assert!(a.contains(PROTOCOL) && b.contains(PROTOCOL));
        assert_ne!(a, b);
    }

    #[test]
    fn parses_a_single_suggestion_block() {
        let reply = "Вот вариант:\n```suggestion\nНовый текст.\n```";
        assert_eq!(
            parse_suggestions(reply),
            vec![Suggestion {
                replacement: "Новый текст.".into(),
                start: 0,
                end: 0
            }]
        );
    }

    #[test]
    fn parses_multiple_blocks_in_order() {
        let reply = "```suggestion\nA\n```\nпояснение\n```suggestion\nB\n```";
        let got = parse_suggestions(reply);
        assert_eq!(got.len(), 2);
        assert_eq!(got[0].replacement, "A");
        assert_eq!(got[1].replacement, "B");
    }

    #[test]
    fn keeps_blank_lines_inside_but_trims_the_edges() {
        let reply = "```suggestion\n\nПервая.\n\nВторая.\n\n```";
        assert_eq!(
            parse_suggestions(reply)[0].replacement,
            "Первая.\n\nВторая."
        );
    }

    #[test]
    fn keeps_markdown_syntax_inside_the_block() {
        let reply = "```suggestion\n## Заголовок\n\n- пункт\n```";
        assert_eq!(
            parse_suggestions(reply)[0].replacement,
            "## Заголовок\n\n- пункт"
        );
    }

    #[test]
    fn accepts_a_missing_closing_fence() {
        // A clipped reply is the common failure; the text is still usable.
        let reply = "```suggestion\nХвост без закрытия";
        assert_eq!(
            parse_suggestions(reply)[0].replacement,
            "Хвост без закрытия"
        );
    }

    #[test]
    fn ignores_ordinary_code_blocks() {
        let reply = "```rust\nfn main() {}\n```\n```suggestion\nнастоящий\n```";
        let got = parse_suggestions(reply);
        assert_eq!(got.len(), 1, "only the tagged block counts: {got:?}");
        assert_eq!(got[0].replacement, "настоящий");
    }

    #[test]
    fn ignores_an_empty_suggestion_block() {
        assert!(parse_suggestions("```suggestion\n```").is_empty());
        assert!(parse_suggestions("```suggestion\n\n\n```").is_empty());
    }

    #[test]
    fn accepts_wide_and_padded_fences() {
        let reply = "````suggestion\nглубокий блок\n````";
        assert_eq!(parse_suggestions(reply)[0].replacement, "глубокий блок");
        let padded = "   ```suggestion\nотступ\n   ```";
        assert_eq!(parse_suggestions(padded)[0].replacement, "отступ");
    }

    #[test]
    fn recovers_the_doc_path_from_the_first_message() {
        let msg = compose("q", "sub/notes.md", None);
        assert_eq!(doc_path_of(&msg).as_deref(), Some("sub/notes.md"));
        assert_eq!(doc_path_of("мусор без заголовка"), None);
    }
}
