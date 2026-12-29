// Board-chat integration with local stand-in CLIs. No network or real models.
#![cfg(unix)]

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use kupu::board;
use kupu::board_chat::{BoardChatSendSpec, BoardChats, BoardRef};
use kupu::chat::{ChatSpec, Chats};
use kupu::proposals::ProposalState;
use tokio::time::{sleep, timeout};

static SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn sandbox(name: &str) -> PathBuf {
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!(
        "kupu-board-chat-{name}-{}-{nonce}",
        std::process::id()
    ));
    fs::create_dir(&dir).unwrap();
    dir
}

fn fake_codex(dir: &Path) {
    let path = dir.join("fake-codex.py");
    fs::write(
        &path,
        r#"#!/usr/bin/env python3
import json, os, re, sys, time
args = sys.argv[1:]
stdin = sys.stdin.read()
prompt = stdin
if not prompt:
    for arg in reversed(args):
        if arg.startswith('Доска:') or arg.startswith('История') or arg.startswith('Файл:'):
            prompt = arg
            break
capture = os.environ.get('KUPU_TEST_ARGS')
if capture:
    with open(capture, 'a', encoding='utf-8') as f:
        f.write(json.dumps({'cwd': os.getcwd(), 'args': args, 'stdin': stdin, 'prompt': prompt}, ensure_ascii=False) + '\n')
if 'Медленно' in prompt:
    time.sleep(1.0)
text = 'Обычный ответ'
if 'Разложи' in prompt:
    ids = re.findall(r'"id"\s*:\s*"([^"\\]+)"', prompt)
    card = ids[0] if ids else 'missing'
    block = {
        'title': 'Разложить карточку',
        'actions': [{
            'op': 'split', 'card': card,
            'sections': [
                {'ref': 's1', 'line': 1, 'starts': 'one', 'title': 'One'},
                {'ref': 's2', 'line': 2, 'starts': 'two', 'title': 'Two'},
                {'ref': 's3', 'line': 3, 'starts': 'three', 'title': 'Three'},
            ]
        }]
    }
    text = 'Готово\n```kupu-board\n' + json.dumps(block, ensure_ascii=False) + '\n```'
try:
    mode = open(os.path.join(os.path.dirname(__file__), 'reply-mode'), encoding='utf-8').read().strip()
except OSError:
    mode = ''
if mode == 'bad-json':
    text = 'Готово\n```kupu-board\nне json\n```'
elif mode == 'two-blocks':
    text = 'Готово\n```kupu-board\n{}\n```\n```kupu-board\n{}\n```'
for obj in [
    {'type': 'thread.started', 'thread_id': 'fixture'},
    {'type': 'item.completed', 'item': {'type': 'agent_message', 'text': text}},
    {'type': 'turn.completed'},
]:
    print(json.dumps(obj, ensure_ascii=False), flush=True)
"#,
    )
    .unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();
    std::env::set_var("ZORI_CODEX_BIN", &path);
}

fn prepare_board(root: &Path) -> (String, String) {
    let (_, rev) = board::create_board(root, "article", None).unwrap();
    let meta = |x| board::CardMeta {
        kind: board::CardKind::Section,
        x,
        y: 0.0,
        url: None,
        extra: Default::default(),
    };
    let (first, rev) = board::create_card(root, "article", "one\ntwo\nthree\n", meta(0.0), rev).unwrap();
    let (second, _second_rev) = board::create_card(root, "article", "other\n", meta(400.0), rev).unwrap();
    let (mut b, rev) = board::read_board(root, "article").unwrap();
    b.spine = vec![first.clone(), second.clone()];
    board::save_board(root, "article", &b, rev).unwrap();
    fs::create_dir_all(root.join("article/analysis")).unwrap();
    fs::write(
        root.join("article/analysis/source-card--section-one.json"),
        r#"{"state":"done","relation":"supports"}"#,
    )
    .unwrap();
    (first, second)
}

async fn settled(boards: &BoardChats, root: &Path, runs: &Path, chats: &Chats, id: &str, turns: usize) -> kupu::board_chat::BoardChatView {
    timeout(Duration::from_secs(8), async {
        loop {
            let view = boards.view_by_id(root, runs, chats, id).unwrap();
            assert!(view.error.is_none(), "{:?}", view.error);
            if view.can_send && view.turns.len() == turns {
                return view;
            }
            sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .expect("board chat turn did not complete")
}

fn captured(path: &Path) -> Vec<serde_json::Value> {
    fs::read_to_string(path)
        .unwrap_or_default()
        .lines()
        .filter_map(|line| serde_json::from_str(line).ok())
        .collect()
}

async fn cleanup(dir: &Path) {
    for _ in 0..100 {
        match fs::remove_dir_all(dir) {
            Ok(()) => return,
            Err(_) if !dir.exists() => return,
            Err(_) => sleep(Duration::from_millis(20)).await,
        }
    }
}

fn http_request(
    addr: std::net::SocketAddr,
    method: &str,
    path: &str,
    body: Option<&str>,
) -> (u16, String) {
    let config = ureq::Agent::config_builder()
        .http_status_as_error(false)
        .timeout_global(Some(Duration::from_secs(5)))
        .build();
    let agent = ureq::Agent::new_with_config(config);
    let url = format!("http://{addr}{path}");
    let response = match method {
        "GET" => agent.get(&url).call().unwrap(),
        "POST" => agent
            .post(&url)
            .header("content-type", "application/json")
            .send(body.unwrap_or(""))
            .unwrap(),
        "DELETE" => agent.delete(&url).call().unwrap(),
        other => panic!("unsupported test method {other}"),
    };
    let status = response.status().as_u16();
    let text = response.into_body().read_to_string().unwrap();
    (status, text)
}

async fn wait_server(addr: std::net::SocketAddr) {
    timeout(Duration::from_secs(5), async {
        loop {
            if std::net::TcpStream::connect(addr).is_ok() {
                return;
            }
            sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("test server did not start");
}

#[tokio::test]
async fn board_dialog_refs_queue_model_change_proposals_and_document_chats() {
    let _serial = SERIAL.lock().await;
    let root = sandbox("main");
    fake_codex(&root);
    let docs = root.join("docs");
    fs::create_dir(&docs).unwrap();
    let runs = root.join("runs");
    let captured_path = root.join("captured.jsonl");
    std::env::set_var("KUPU_TEST_ARGS", &captured_path);
    let (first_card, _second_card) = prepare_board(&docs);

    let chats = Chats::default();
    let boards = BoardChats::default();
    let refs = vec![
        BoardRef::Card {
            id: first_card.clone(),
        },
        BoardRef::Excerpt {
            id: first_card.clone(),
            text: "two".into(),
            start: 4,
            end: 7,
        },
        BoardRef::Analysis {
            card: "source-card".into(),
            section: "section-one".into(),
        },
        BoardRef::Document,
    ];
    let outcome = boards
        .send(
            &docs,
            &runs,
            &chats,
            BoardChatSendSpec {
                path: "article".into(),
                question: "Разложи на разделы и вытащи источники".into(),
                refs: refs.clone(),
                harness: Some("codex".into()),
                model: Some("test-model".into()),
            },
        )
        .await
        .unwrap();
    assert!(!outcome.queued);
    let id = outcome.id.clone();
    let view = settled(&boards, &docs, &runs, &chats, &id, 2).await;
    assert_eq!(view.turns[0].question.as_deref(), Some("Разложи на разделы и вытащи источники"));
    assert_eq!(view.turns[0].refs, refs);
    assert_eq!(view.turns[1].question, None);
    assert!(view.turns[1].refs.is_empty());
    assert_eq!(view.proposals.len(), 1);
    assert_eq!(view.proposals[0].state, ProposalState::Proposed);
    assert_eq!(view.proposals[0].items.len(), 1);

    let calls = captured(&captured_path);
    assert_eq!(calls.len(), 1);
    let args: Vec<&str> = calls[0]["args"].as_array().unwrap().iter().filter_map(|v| v.as_str()).collect();
    assert_eq!(calls[0]["cwd"].as_str().unwrap(), docs.join("article").canonicalize().unwrap().to_string_lossy());
    for expected in [
        "-s",
        "workspace-write",
        "-c",
        "web_search=\"live\"",
        "sandbox_workspace_write.network_access=false",
        "-m",
        "test-model",
        "-C",
    ] {
        assert!(args.contains(&expected), "missing {expected}: {args:?}");
    }
    assert!(!args.contains(&"danger-full-access"));
    let prompt = calls[0]["prompt"].as_str().unwrap();
    assert!(prompt.contains("excerpt card id="));
    assert!(prompt.contains("дословная цитата:\ntwo"));
    assert!(prompt.contains("analysis card=source-card"));
    assert!(prompt.contains("document: собранный логический документ"));
    assert!(prompt.contains("cards/"));
    assert!(prompt.contains("Ты — агент доски Kupu"));

    // Apply the extracted proposal through the dialogue registry. Repeating it
    // is refused before any duplicate card can be created.
    let rev = board::snapshot(&docs, "article").unwrap().rev;
    let applied = boards
        .apply(&docs, &runs, "article", "p1", &[], &rev)
        .unwrap();
    assert_eq!(applied.created.len(), 3);
    assert!(boards
        .apply(&docs, &runs, "article", "p1", &[], &applied.rev)
        .is_err());

    // A slow turn makes the next question FIFO-queued; deleting the queue entry
    // prevents it from ever becoming a turn.
    let slow = boards
        .send(&docs, &runs, &chats, BoardChatSendSpec { path: "article".into(), question: "Медленно первый".into(), refs: vec![], harness: None, model: None })
        .await
        .unwrap();
    assert_eq!(slow.id, id, "the second window uses the same one dialogue");
    timeout(Duration::from_secs(2), async {
        loop {
            if !boards.view_by_id(&docs, &runs, &chats, &id).unwrap().can_send {
                break;
            }
            sleep(Duration::from_millis(10)).await;
        }
    }).await.unwrap();
    let queued = boards
        .send(&docs, &runs, &chats, BoardChatSendSpec { path: "article".into(), question: "Не отправлять".into(), refs: vec![], harness: None, model: None })
        .await
        .unwrap();
    assert!(queued.queued);
    let qid = queued.queued_id.clone().unwrap();
    assert!(boards.remove_queued(&runs, "article", &qid).unwrap());
    let view = settled(&boards, &docs, &runs, &chats, &id, 4).await;
    assert!(view.queued.is_empty());
    assert!(view.turns.iter().all(|turn| turn.question.as_deref() != Some("Не отправлять")));

    // Without cancellation the pump drains the FIFO after the first agent turn.
    boards
        .send(&docs, &runs, &chats, BoardChatSendSpec { path: "article".into(), question: "Медленно второй".into(), refs: vec![], harness: None, model: None })
        .await
        .unwrap();
    timeout(Duration::from_secs(2), async {
        loop {
            if !boards.view_by_id(&docs, &runs, &chats, &id).unwrap().can_send {
                break;
            }
            sleep(Duration::from_millis(10)).await;
        }
    }).await.unwrap();
    let queued = boards
        .send(&docs, &runs, &chats, BoardChatSendSpec { path: "article".into(), question: "После очереди".into(), refs: vec![], harness: None, model: None })
        .await
        .unwrap();
    assert!(queued.queued);
    let view = settled(&boards, &docs, &runs, &chats, &id, 8).await;
    assert!(view.queued.is_empty());
    assert!(view.turns.iter().any(|turn| turn.question.as_deref() == Some("После очереди")));

    // Board continuations deliberately start a fresh harness invocation with
    // the transcript: `codex exec resume` cannot carry -s/-c again, and a live
    // probe showed network access otherwise reverting to enabled. A model
    // switch takes the same fresh path.
    boards
        .send(&docs, &runs, &chats, BoardChatSendSpec { path: "article".into(), question: "Продолжение".into(), refs: vec![], harness: None, model: None })
        .await
        .unwrap();
    settled(&boards, &docs, &runs, &chats, &id, 10).await;
    boards
        .send(
            &docs,
            &runs,
            &chats,
            BoardChatSendSpec {
                path: "article".into(),
                question: "Смена модели".into(),
                refs: vec![],
                harness: Some("codex".into()),
                model: Some("other-model".into()),
            },
        )
        .await
        .unwrap();
    settled(&boards, &docs, &runs, &chats, &id, 12).await;
    let calls = captured(&captured_path);
    for call in &calls {
        let args: Vec<&str> = call["args"].as_array().unwrap().iter().filter_map(|v| v.as_str()).collect();
        assert!(!args.contains(&"resume"), "board continuation must not use unconfined resume: {args:?}");
        assert!(args.contains(&"workspace-write"), "{args:?}");
        assert!(args.contains(&"web_search=\"live\""), "{args:?}");
        assert!(args.contains(&"sandbox_workspace_write.network_access=false"), "{args:?}");
    }
    let continuation_call = calls.iter().rev().nth(1).unwrap();
    let continuation_prompt = continuation_call["prompt"].as_str().unwrap();
    assert!(continuation_prompt.contains("История этого диалога"));
    assert_eq!(continuation_prompt.matches("Карта доски").count(), 1, "stale board maps must not accumulate in fresh continuations");
    assert!(continuation_prompt.contains("Разложи на разделы и вытащи источники"));
    let model_call = calls.last().unwrap();
    let model_args: Vec<&str> = model_call["args"].as_array().unwrap().iter().filter_map(|v| v.as_str()).collect();
    assert!(model_args.contains(&"workspace-write"));
    assert!(model_args.contains(&"web_search=\"live\""));
    assert!(model_args.contains(&"sandbox_workspace_write.network_access=false"));
    assert!(model_args.contains(&"other-model"));

    // POST /new is lazy: it detaches the current run, which stays on disk, and
    // the next question creates a distinct dialogue.
    boards.new_dialogue(&runs, "article").unwrap();
    let new_outcome = boards
        .send(&docs, &runs, &chats, BoardChatSendSpec { path: "article".into(), question: "Новый диалог".into(), refs: vec![], harness: Some("codex".into()), model: Some("test-model".into()) })
        .await
        .unwrap();
    assert_ne!(new_outcome.id, id);
    settled(&boards, &docs, &runs, &chats, &new_outcome.id, 2).await;
    assert!(runs.join(&id).is_dir(), "the old dialogue remains on disk");

    // Ordinary document chats keep their original prompt shape and no board
    // sandbox flags are injected into them.
    let doc_id = chats
        .start(
            &docs,
            &runs,
            ChatSpec {
                doc: "plain.md".into(),
                harness: "codex".into(),
                model: "test-model".into(),
                question: "Обычный вопрос".into(),
                excerpt: None,
            },
        )
        .await
        .unwrap();
    timeout(Duration::from_secs(5), async {
        loop {
            if chats.view(&doc_id).unwrap().can_send && chats.view(&doc_id).unwrap().turns.len() == 2 {
                break;
            }
            sleep(Duration::from_millis(10)).await;
        }
    }).await.unwrap();
    let doc_call = captured(&captured_path).last().unwrap().clone();
    let doc_args: Vec<&str> = doc_call["args"].as_array().unwrap().iter().filter_map(|v| v.as_str()).collect();
    assert!(doc_args.contains(&"danger-full-access"));
    assert!(!doc_args.contains(&"workspace-write"));
    assert!(doc_call["prompt"].as_str().unwrap().starts_with("Файл: plain.md"));

    cleanup(&root).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn http_board_chat_endpoints_have_the_contract_shape() {
    let _serial = SERIAL.lock().await;
    let root = sandbox("http");
    fake_codex(&root);
    let docs = root.join("docs");
    fs::create_dir(&docs).unwrap();
    let runs = root.join("runs");
    let captured_path = root.join("captured.jsonl");
    std::env::set_var("KUPU_TEST_ARGS", &captured_path);
    prepare_board(&docs);

    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    drop(listener);
    let server_docs = docs.clone();
    let server_runs = runs.clone();
    tokio::spawn(async move {
        let _ = kupu::server::serve(server_docs, server_runs, addr).await;
    });
    wait_server(addr).await;

    let (status, body) = http_request(addr, "GET", "/api/board/chat?path=article", None);
    assert_eq!(status, 200, "{body}");
    assert_eq!(serde_json::from_str::<serde_json::Value>(&body).unwrap(), serde_json::json!({"chat": null}));

    let send = serde_json::json!({
        "path": "article",
        "question": "Разложи на разделы и вытащи источники",
        "refs": [],
        "harness": "codex",
        "model": "test-model"
    });
    let (status, body) = http_request(addr, "POST", "/api/board/chat/send", Some(&send.to_string()));
    assert_eq!(status, 200, "{body}");
    let sent: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(sent["queued"], false);
    assert!(!sent["id"].as_str().unwrap().is_empty());
    assert!(sent.get("queued_id").is_none());
    let id = sent["id"].as_str().unwrap().to_string();

    let mut chat = serde_json::Value::Null;
    timeout(Duration::from_secs(6), async {
        loop {
            let (status, body) = http_request(addr, "GET", "/api/board/chat?path=article", None);
            assert_eq!(status, 200, "{body}");
            let value: serde_json::Value = serde_json::from_str(&body).unwrap();
            let candidate = value["chat"].clone();
            if candidate["can_send"] == true && candidate["turns"].as_array().unwrap().len() == 2 {
                chat = candidate;
                break;
            }
            sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(chat["id"], id);
    assert_eq!(chat["path"], "article");
    assert_eq!(chat["turns"][0]["question"], "Разложи на разделы и вытащи источники");
    assert_eq!(chat["turns"][0]["refs"], serde_json::json!([]));
    assert!(chat["turns"][1]["question"].is_null());
    assert_eq!(chat["queued"], serde_json::json!([]));
    assert_eq!(chat["proposals"][0]["id"], "p1");
    assert_eq!(chat["proposals"][0]["state"], "proposed");
    assert_eq!(chat["proposals"][0]["items"][0]["op"], "split");
    assert!(chat["proposals"][0]["items"][0].get("card").is_some());

    let (_, board_body) = http_request(addr, "GET", "/api/board?path=article", None);
    let board_json: serde_json::Value = serde_json::from_str(&board_body).unwrap();
    let apply = serde_json::json!({
        "path": "article",
        "proposal": "p1",
        "skip": [],
        "expect_rev": board_json["rev"],
    });
    let (status, body) = http_request(addr, "POST", "/api/board/chat/apply", Some(&apply.to_string()));
    assert_eq!(status, 200, "{body}");
    let applied: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert!(applied["rev"].as_str().unwrap().parse::<u64>().is_ok());
    assert_eq!(applied["created"].as_object().unwrap().len(), 3);
    assert!(applied["undo"].is_object());

    let undo_req = serde_json::json!({
        "path": "article",
        "undo": applied["undo"],
        "expect_rev": applied["rev"],
    });
    let (status, body) = http_request(addr, "POST", "/api/board/undo", Some(&undo_req.to_string()));
    assert_eq!(status, 200, "{body}");
    let undone: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert!(undone["rev"].as_str().unwrap().parse::<u64>().is_ok());

    // Queue deletion through the same HTTP surface: the slow first turn is
    // running, the second is q1, and after DELETE it never enters the transcript.
    let slow = serde_json::json!({"path":"article","question":"Медленно HTTP","refs":[]});
    let (status, body) = http_request(addr, "POST", "/api/board/chat/send", Some(&slow.to_string()));
    assert_eq!(status, 200, "{body}");
    let queued_req = serde_json::json!({"path":"article","question":"Убрать HTTP","refs":[]});
    let (status, body) = http_request(addr, "POST", "/api/board/chat/send", Some(&queued_req.to_string()));
    assert_eq!(status, 200, "{body}");
    let queued: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(queued["queued"], true);
    let qid = queued["queued_id"].as_str().unwrap();
    let path = format!("/api/board/chat/queued?path=article&id={qid}");
    let (status, body) = http_request(addr, "DELETE", &path, None);
    assert_eq!(status, 200, "{body}");
    assert_eq!(serde_json::from_str::<serde_json::Value>(&body).unwrap(), serde_json::json!({"ok":true,"removed":true}));

    let (status, body) = http_request(addr, "POST", "/api/board/chat/new", Some(&serde_json::json!({"path":"article"}).to_string()));
    assert_eq!(status, 200, "{body}");
    assert_eq!(serde_json::from_str::<serde_json::Value>(&body).unwrap(), serde_json::json!({"ok":true}));
    let (status, body) = http_request(addr, "GET", "/api/board/chat?path=article", None);
    assert_eq!(status, 200, "{body}");
    assert_eq!(serde_json::from_str::<serde_json::Value>(&body).unwrap(), serde_json::json!({"chat": null}));
    assert!(runs.join(&id).is_dir(), "the old dialogue stays on disk after /new");

    cleanup(&root).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn malformed_and_multiple_proposal_blocks_are_visible_as_invalid() {
    let _serial = SERIAL.lock().await;
    let root = sandbox("invalid-proposals");
    fake_codex(&root);
    let docs = root.join("docs");
    fs::create_dir(&docs).unwrap();
    let runs = root.join("runs");
    let captured_path = root.join("captured.jsonl");
    std::env::set_var("KUPU_TEST_ARGS", &captured_path);
    prepare_board(&docs);
    let chats = Chats::default();
    let boards = BoardChats::default();

    fs::write(root.join("reply-mode"), "bad-json").unwrap();
    let first = boards
        .send(&docs, &runs, &chats, BoardChatSendSpec { path: "article".into(), question: "Разложи".into(), refs: vec![], harness: Some("codex".into()), model: Some("test-model".into()) })
        .await
        .unwrap();
    let view = settled(&boards, &docs, &runs, &chats, &first.id, 2).await;
    assert_eq!(view.proposals.len(), 1);
    assert_eq!(view.proposals[0].state, ProposalState::Invalid);
    assert!(view.proposals[0].error.as_deref().unwrap_or("").contains("JSON"));

    boards.new_dialogue(&runs, "article").unwrap();
    fs::write(root.join("reply-mode"), "two-blocks").unwrap();
    let second = boards
        .send(&docs, &runs, &chats, BoardChatSendSpec { path: "article".into(), question: "Разложи".into(), refs: vec![], harness: Some("codex".into()), model: Some("test-model".into()) })
        .await
        .unwrap();
    assert_ne!(first.id, second.id);
    let view = settled(&boards, &docs, &runs, &chats, &second.id, 2).await;
    assert_eq!(view.proposals.len(), 1);
    assert_eq!(view.proposals[0].state, ProposalState::Invalid);
    assert!(view.proposals[0].error.as_deref().unwrap_or("").contains("ровно один"));
    cleanup(&root).await;
}

#[test]
fn restart_mid_answer_recovers_as_stale_and_accepts_a_new_turn() {
    let _serial = SERIAL.blocking_lock();
    let root = sandbox("restart");
    fake_codex(&root);
    let docs = root.join("docs");
    fs::create_dir(&docs).unwrap();
    let runs = root.join("runs");
    let captured_path = root.join("captured.jsonl");
    std::env::set_var("KUPU_TEST_ARGS", &captured_path);
    prepare_board(&docs);

    let docs2 = docs.clone();
    let runs2 = runs.clone();
    std::thread::spawn(move || {
        let rt = tokio::runtime::Runtime::new().unwrap();
        rt.block_on(async move {
            let chats = Chats::default();
            let boards = BoardChats::default();
            let outcome = boards
                .send(
                    &docs2,
                    &runs2,
                    &chats,
                    BoardChatSendSpec {
                        path: "article".into(),
                        question: "Медленно до перезапуска".into(),
                        refs: vec![],
                        harness: Some("codex".into()),
                        model: Some("test-model".into()),
                    },
                )
                .await
                .unwrap();
            timeout(Duration::from_secs(3), async {
                loop {
                    if runs2.join(&outcome.id).join("state.json").is_file() {
                        let text = fs::read_to_string(runs2.join(&outcome.id).join("state.json")).unwrap();
                        if text.contains("running") || text.contains("Running") {
                            break;
                        }
                    }
                    sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .unwrap();
            // Runtime drop aborts the driver here, simulating a server restart
            // while the agent was still answering.
        });
    })
    .join()
    .unwrap();

    std::thread::spawn(move || {
        let rt = tokio::runtime::Runtime::new().unwrap();
        rt.block_on(async move {
            let chats = Chats::default();
            let loaded = chats.reload_all(&runs).await.unwrap();
            assert_eq!(loaded.len(), 1);
            let boards = BoardChats::default();
            assert_eq!(boards.reload_all(&docs, &runs, &chats).len(), 1);
            let id = loaded[0].clone();
            let view = boards.view_by_id(&docs, &runs, &chats, &id).unwrap();
            assert_eq!(view.status, "stale");
            assert!(view.can_send, "a restart-interrupted dialogue must accept input");
            boards
                .send(&docs, &runs, &chats, BoardChatSendSpec { path: "article".into(), question: "После перезапуска".into(), refs: vec![], harness: None, model: None })
                .await
                .unwrap();
            timeout(Duration::from_secs(6), async {
                loop {
                    let view = boards.view_by_id(&docs, &runs, &chats, &id).unwrap();
                    if view.can_send && view.turns.len() == 3 {
                        break;
                    }
                    sleep(Duration::from_millis(15)).await;
                }
            })
            .await
            .unwrap();
        });
    })
    .join()
    .unwrap();
    fs::remove_dir_all(&root).ok();
}
