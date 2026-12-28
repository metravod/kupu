// Integration coverage for source analysis. The harness CLIs are local shell
// stand-ins, exactly as in shared_chat.rs: no accounts, model APIs, or network
// are involved. Fetch outcomes are injected into Analyses::with_fetcher.
#![cfg(unix)]

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use kupu::analysis::{Analyses, AnalysisRecord, AnalysisState, AnalyzeSpec, ReadState};
use kupu::board::{self, Board, BoardLink, CardKind, CardMeta};
use kupu::chat::Chats;
use kupu::{docs, fetch::FetchResult};
use serde_json::json;
use tokio::time::{sleep, timeout};

static ENV_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn sandbox(name: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!(
        "kupu-analysis-{name}-{}-{nanos}",
        std::process::id()
    ));
    fs::create_dir_all(&dir).unwrap();
    dir
}

struct Guard(PathBuf);
impl Drop for Guard {
    fn drop(&mut self) {
        for _ in 0..100 {
            match fs::remove_dir_all(&self.0) {
                Ok(()) => return,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => return,
                Err(_) => std::thread::sleep(Duration::from_millis(20)),
            }
        }
    }
}

fn shq(text: &str) -> String {
    format!("'{}'", text.replace('\'', r"'\''"))
}

fn write_executable(path: &Path, body: String) {
    fs::write(path, body).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
}

fn capture_prelude() -> String {
    "#!/bin/sh\nprintf '%s\\0' \"$@\" > \"$KUPU_TEST_ARGS\"\npwd > \"$KUPU_TEST_PWD\"\nls -A > \"$KUPU_TEST_FILES\"\ncp source.txt \"$KUPU_TEST_SOURCE\" 2>/dev/null || true\necho run >> \"$KUPU_TEST_COUNT\"\nprintf 'mutation\\n' >> section.md\nprintf 'mutation\\n' >> source.txt\nprintf 'mutation\\n' >> card.md\n"
        .to_string()
}

fn fake_codex_script(reply: &str, delay: &str) -> String {
    let progress_event = json!({
        "type": "item.completed",
        "item": { "type": "agent_message", "text": "Прогресс, который не является ответом" }
    })
    .to_string();
    let agent_event = json!({
        "type": "item.completed",
        "item": { "type": "agent_message", "text": reply }
    })
    .to_string();
    format!(
        "{}{}out=; while [ $# -gt 0 ]; do if [ \"$1\" = \"--output-last-message\" ]; then out=\"$2\"; fi; shift; done\nif [ -n \"$out\" ]; then printf '%s' {} > \"$out\"; fi\nprintf '%s\\n' {}\nprintf '%s\\n' {}\nprintf '%s\\n' {}\nprintf '%s\\n' {}\n",
        capture_prelude(),
        delay,
        shq(reply),
        shq(r#"{"type":"thread.started","thread_id":"fixture"}"#),
        shq(&progress_event),
        shq(&agent_event),
        shq(r#"{"type":"turn.completed"}"#),
    )
}

fn write_fake_codex(dir: &Path, reply: &str, delay: &str) {
    let path = dir.join("fake-codex");
    write_executable(&path, fake_codex_script(reply, delay));
    std::env::set_var("ZORI_CODEX_BIN", &path);
}

fn fake_codex(dir: &Path, reply: &str) {
    write_fake_codex(dir, reply, "");
}

fn fake_codex_delayed(dir: &Path, reply: &str) {
    write_fake_codex(dir, reply, "sleep 0.25\n");
}

fn fake_coddy(dir: &Path, reply: &str) {
    let script = format!("{}printf '%s' {}\n", capture_prelude(), shq(reply));
    let path = dir.join("fake-coddy");
    write_executable(&path, script);
    std::env::set_var("ZORI_CODDY_BIN", &path);
}

fn answer(read: &str, quote_source: &str, quote_section: &str) -> String {
    json!({
        "read": read,
        "relation": "adds",
        "what": "Проверяемый источник",
        "effect": "Добавляет факт к разделу",
        "details": "Первое предложение. Второе предложение.",
        "quote_source": quote_source,
        "quote_section": quote_section
    })
    .to_string()
}

struct Fixture {
    root: PathBuf,
    runs: PathBuf,
}

fn fixture(
    name: &str,
    source_text: &str,
    section_text: &str,
    url: Option<&str>,
) -> (Fixture, Guard) {
    let root = sandbox(name);
    let guard = Guard(root.clone());
    let runs = root.join("runs");
    fs::create_dir_all(&runs).unwrap();
    let (_, rev) = board::create_board(&root, "article", None).unwrap();
    let mut board = Board::empty();
    for (id, kind, x) in [
        ("sec", CardKind::Section, 0.0),
        ("src", CardKind::Source, 340.0),
    ] {
        board.cards.insert(
            id.to_string(),
            CardMeta {
                kind,
                x,
                y: 0.0,
                url: if id == "src" {
                    url.map(str::to_string)
                } else {
                    None
                },
                extra: Default::default(),
            },
        );
    }
    board.spine.push("sec".into());
    board.links.push(BoardLink {
        from: "src".into(),
        to: "sec".into(),
        extra: Default::default(),
    });
    board::save_board(&root, "article", &board, rev).unwrap();
    docs::write(&root, "article/cards/src.md", source_text, None).unwrap();
    docs::write(&root, "article/cards/sec.md", section_text, None).unwrap();
    (Fixture { root, runs }, guard)
}

fn spec(harness: Option<&str>) -> AnalyzeSpec {
    AnalyzeSpec {
        path: "article".into(),
        card: "src".into(),
        section: "sec".into(),
        harness: harness.map(str::to_string),
        model: None,
        force: false,
    }
}

fn capture_env(fx: &Fixture) {
    std::env::set_var("KUPU_TEST_ARGS", fx.root.join("captured.args"));
    std::env::set_var("KUPU_TEST_PWD", fx.root.join("captured.pwd"));
    std::env::set_var("KUPU_TEST_FILES", fx.root.join("captured.files"));
    std::env::set_var("KUPU_TEST_SOURCE", fx.root.join("captured.source"));
    std::env::set_var("KUPU_TEST_COUNT", fx.root.join("captured.count"));
}

fn no_fetcher() -> kupu::analysis::Fetcher {
    Arc::new(|url| anyhow::bail!("fetch should not be used for {url}"))
}

fn fetched_text(text: &str, truncated: bool) -> kupu::analysis::Fetcher {
    let text = text.to_string();
    Arc::new(move |url| {
        Ok(FetchResult {
            text: text.clone(),
            truncated,
            content_type: "text/plain".into(),
            final_url: url.to_string(),
        })
    })
}

fn empty_fetcher() -> kupu::analysis::Fetcher {
    Arc::new(|url| {
        Ok(FetchResult {
            text: "  \n".into(),
            truncated: false,
            content_type: "text/html".into(),
            final_url: url.to_string(),
        })
    })
}

fn failing_fetcher() -> kupu::analysis::Fetcher {
    Arc::new(|_| anyhow::bail!("injected fetch failure"))
}

fn record_path(fx: &Fixture) -> PathBuf {
    fx.root.join("article/analysis/src--sec.json")
}

async fn wait_record(fx: &Fixture) -> AnalysisRecord {
    timeout(Duration::from_secs(12), async {
        loop {
            let path = record_path(fx);
            if path.is_file() {
                let text = fs::read_to_string(&path).unwrap();
                let record: AnalysisRecord = serde_json::from_str(&text).unwrap();
                if matches!(record.state, AnalysisState::Done | AnalysisState::Failed) {
                    return record;
                }
            }
            sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("analysis did not finish")
}

async fn wait_analysis_state_persisted(fx: &Fixture) {
    timeout(Duration::from_secs(5), async {
        loop {
            let mut settled = false;
            if let Ok(entries) = fs::read_dir(&fx.runs) {
                for entry in entries.flatten() {
                    let state_path = entry.path().join("state.json");
                    let Ok(text) = fs::read_to_string(state_path) else {
                        continue;
                    };
                    let Ok(state) = serde_json::from_str::<zori::state::RunState>(&text) else {
                        continue;
                    };
                    if state.flow_name == "kupu-analysis"
                        && state.nodes.values().all(|n| n.status.is_terminal())
                    {
                        settled = true;
                    }
                }
            }
            if settled {
                return;
            }
            sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("analysis state was not persisted")
}

fn count_invocations(fx: &Fixture) -> usize {
    fs::read_to_string(fx.root.join("captured.count"))
        .unwrap_or_default()
        .lines()
        .count()
}

async fn wait_record_matching(
    fx: &Fixture,
    predicate: impl Fn(&AnalysisRecord) -> bool,
) -> AnalysisRecord {
    timeout(Duration::from_secs(12), async {
        loop {
            let path = record_path(fx);
            if path.is_file() {
                let text = fs::read_to_string(&path).unwrap();
                let record: AnalysisRecord = serde_json::from_str(&text).unwrap();
                if matches!(record.state, AnalysisState::Done | AnalysisState::Failed)
                    && predicate(&record)
                {
                    return record;
                }
            }
            sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("analysis did not reach the expected state")
}

fn panicking_fetcher() -> kupu::analysis::Fetcher {
    Arc::new(|_| panic!("injected fetch panic"))
}

#[tokio::test]
async fn codex_run_uses_readonly_no_search_flags_and_never_touches_the_board_files() {
    let _env = ENV_LOCK.lock().await;
    let source = "Источник содержит source quote и несколько достаточно длинных предложений, чтобы не быть подозрительно коротким. В нём больше двухсот символов, поэтому полный разбор допустим без понижения.";
    let section = "## Раздел\n\nВ разделе есть section quote.\n";
    let (fx, _guard) = fixture("happy", source, section, None);
    capture_env(&fx);
    fake_codex(&fx.root, &answer("full", "source quote", "section quote"));
    let analyses = Analyses::with_fetcher(no_fetcher());

    let state = analyses
        .start(&fx.root, &fx.runs, spec(None))
        .expect("start analysis");
    assert_eq!(state, AnalysisState::Queued);
    let record = wait_record(&fx).await;
    assert_eq!(record.state, AnalysisState::Done);
    assert_eq!(record.read, Some(ReadState::Full));
    assert_eq!(record.quote_source.as_deref(), Some("source quote"));
    assert_eq!(record.quote_section.as_deref(), Some("section quote"));
    assert_eq!(record.harness.as_deref(), Some("codex"));
    assert_eq!(record.model, None, "an unspecified model must stay null");

    let args = fs::read_to_string(fx.root.join("captured.args")).unwrap();
    assert!(args.contains("-s\0read-only\0"), "args: {args:?}");
    assert!(!args.contains("danger-full-access"), "args: {args:?}");
    assert!(
        args.contains("-c\0web_search=\"disabled\"\0"),
        "args: {args:?}"
    );
    assert!(!args.contains("-m\0"), "no model may be invented: {args:?}");
    assert!(
        args.contains("--output-last-message\0"),
        "codex final-message capture must be enabled: {args:?}"
    );

    let files = fs::read_to_string(fx.root.join("captured.files")).unwrap();
    let mut names: Vec<&str> = files.lines().collect();
    names.sort();
    assert_eq!(names, ["card.md", "section.md", "source.txt"]);
    assert_eq!(
        docs::read(&fx.root, "article/cards/src.md").unwrap().0,
        source,
        "the fake agent's writes must hit only its private copies"
    );
    assert_eq!(
        docs::read(&fx.root, "article/cards/sec.md").unwrap().0,
        section
    );

    wait_analysis_state_persisted(&fx).await;
    let chats = Chats::default();
    assert!(
        chats.reload_all(&fx.runs).await.unwrap().is_empty(),
        "kupu-analysis runs must never come back as document chats"
    );
}

#[tokio::test]
async fn truncation_caps_read_at_partial_and_sources_cache_is_written() {
    let _env = ENV_LOCK.lock().await;
    let page = format!("{} source quote {}", "Длинный текст. ".repeat(30), "конец");
    let section = "## Раздел\n\nЗдесь section quote.\n";
    let (fx, _guard) = fixture(
        "truncated",
        "текст карточки не должен использоваться",
        section,
        Some("https://example.com/page"),
    );
    capture_env(&fx);
    fake_codex(&fx.root, &answer("full", "source quote", "section quote"));
    let analyses = Analyses::with_fetcher(fetched_text(&page, true));

    analyses.start(&fx.root, &fx.runs, spec(None)).unwrap();
    let record = wait_record(&fx).await;
    assert_eq!(record.state, AnalysisState::Done);
    assert_eq!(
        record.read,
        Some(ReadState::Partial),
        "a truncated page caps even an agent's full claim"
    );
    assert_eq!(record.quote_source.as_deref(), Some("source quote"));
    assert_eq!(
        fs::read_to_string(fx.root.join("article/sources/src.txt")).unwrap(),
        page,
        "the downloaded text must be cached under sources/"
    );
}

#[tokio::test]
async fn failed_page_falls_back_to_card_text_as_partial() {
    let _env = ENV_LOCK.lock().await;
    let card_body =
        "Карточка содержит fallback quote и достаточно текста для разбора без веб-страницы.";
    let card = &format!("## Источник\n\n{card_body}");
    let section = "## Раздел\n\nЗдесь section quote.\n";
    let (fx, _guard) = fixture(
        "fallback",
        card.as_str(),
        section,
        Some("https://example.com/unreachable"),
    );
    capture_env(&fx);
    fake_codex(&fx.root, &answer("full", "fallback quote", "section quote"));
    let analyses = Analyses::with_fetcher(failing_fetcher());

    analyses.start(&fx.root, &fx.runs, spec(None)).unwrap();
    let record = wait_record(&fx).await;
    assert_eq!(record.state, AnalysisState::Done);
    assert_eq!(record.read, Some(ReadState::Partial));
    assert!(
        record.fetch_error.is_some(),
        "the failure reason is kept in the file"
    );
    assert_eq!(
        fs::read_to_string(fx.root.join("captured.source")).unwrap(),
        card_body,
        "source.txt in the isolated cwd must be the card text below its heading"
    );
    assert!(!fx.root.join("article/sources/src.txt").exists());
}

#[tokio::test]
async fn fabricated_quotes_are_dropped_and_garbage_json_fails() {
    let _env = ENV_LOCK.lock().await;
    let source = "Источник содержит source quote и ещё достаточно текста, чтобы файл не считался подозрительно коротким при разборе без ссылки.";
    let section = "## Раздел\n\nЗдесь section quote.\n";

    let (fx, guard) = fixture("quotes", source, section, None);
    capture_env(&fx);
    fake_codex(&fx.root, &answer("full", "invented quote", "section quote"));
    let analyses = Analyses::with_fetcher(no_fetcher());
    analyses.start(&fx.root, &fx.runs, spec(None)).unwrap();
    let record = wait_record(&fx).await;
    assert_eq!(record.state, AnalysisState::Done);
    assert_eq!(record.quote_source, None);
    assert_eq!(record.quote_section.as_deref(), Some("section quote"));
    drop(analyses);
    drop(guard);

    let (fx, _guard) = fixture("garbage", source, section, None);
    capture_env(&fx);
    fake_codex(&fx.root, "мусор вместо JSON");
    let analyses = Analyses::with_fetcher(no_fetcher());
    analyses.start(&fx.root, &fx.runs, spec(None)).unwrap();
    let record = wait_record(&fx).await;
    assert_eq!(record.state, AnalysisState::Failed);
    assert_eq!(record.read, Some(ReadState::Failed));
    assert!(
        record
            .error
            .as_deref()
            .is_some_and(|e| e.contains("JSON") || e.contains("json")),
        "{:?}",
        record.error
    );
}

#[tokio::test]
async fn stale_is_set_after_section_edit_and_repeat_request_does_not_start_a_second_run() {
    let _env = ENV_LOCK.lock().await;
    let source = "Источник содержит source quote и ещё достаточно текста, чтобы файл не считался подозрительно коротким при разборе без ссылки.";
    let section = "## Раздел\n\nЗдесь section quote.\n";
    let (fx, _guard) = fixture("stale", source, section, None);
    capture_env(&fx);
    fake_codex(&fx.root, &answer("full", "source quote", "section quote"));
    let analyses = Analyses::with_fetcher(no_fetcher());

    analyses.start(&fx.root, &fx.runs, spec(None)).unwrap();
    let record = wait_record(&fx).await;
    assert_eq!(record.state, AnalysisState::Done);
    assert_eq!(count_invocations(&fx), 1);

    let again = analyses.start(&fx.root, &fx.runs, spec(None)).unwrap();
    assert_eq!(again, AnalysisState::Done, "a fresh result is reused");
    sleep(Duration::from_millis(100)).await;
    assert_eq!(
        count_invocations(&fx),
        1,
        "a second agent run must not start"
    );

    let (board_before, _) = board::read_board(&fx.root, "article").unwrap();
    let listed = analyses.list_for_board(&fx.root, "article", &board_before);
    assert_eq!(listed.len(), 1);
    assert!(!listed[0].stale, "fresh result must not be stale");

    let (current, rev) = docs::read(&fx.root, "article/cards/sec.md").unwrap();
    docs::write(
        &fx.root,
        "article/cards/sec.md",
        &format!("{current}\nНовая строка.\n"),
        Some(rev),
    )
    .unwrap();
    let (board_after, _) = board::read_board(&fx.root, "article").unwrap();
    let listed = analyses.list_for_board(&fx.root, "article", &board_after);
    assert_eq!(listed.len(), 1);
    assert!(listed[0].stale, "a section edit must stale the analysis");
}

#[tokio::test]
async fn no_page_and_no_card_text_fails_without_invoking_the_agent() {
    let _env = ENV_LOCK.lock().await;
    let (fx, _guard) = fixture(
        "empty-source",
        "   \n",
        "## Раздел\n\nЗдесь section quote.\n",
        Some("https://example.com/unreachable"),
    );
    capture_env(&fx);
    fake_codex(&fx.root, &answer("full", "", ""));
    let analyses = Analyses::with_fetcher(failing_fetcher());

    analyses.start(&fx.root, &fx.runs, spec(None)).unwrap();
    let record = wait_record(&fx).await;
    assert_eq!(record.state, AnalysisState::Failed);
    assert_eq!(count_invocations(&fx), 0, "the agent must not be invoked");
    assert!(record.agent_output.is_none());
}

#[tokio::test]
async fn an_empty_page_is_no_source_and_does_not_invoke_the_agent() {
    let _env = ENV_LOCK.lock().await;
    let (fx, _guard) = fixture(
        "empty-page",
        "",
        "## Раздел\n\nЗдесь section quote.\n",
        Some("https://example.com/empty"),
    );
    capture_env(&fx);
    fake_codex(&fx.root, &answer("full", "", ""));
    let analyses = Analyses::with_fetcher(empty_fetcher());

    analyses.start(&fx.root, &fx.runs, spec(None)).unwrap();
    let record = wait_record(&fx).await;
    assert_eq!(record.state, AnalysisState::Failed);
    assert_eq!(count_invocations(&fx), 0);
    assert!(
        record
            .error
            .as_deref()
            .is_some_and(|e| e.contains("no readable text")),
        "{:?}",
        record.error
    );
}

#[tokio::test]
async fn opencode_is_rejected_before_any_run() {
    let _env = ENV_LOCK.lock().await;
    let (fx, _guard) = fixture(
        "opencode",
        "Источник с достаточным текстом для разбора.",
        "## Раздел\n\nТекст.\n",
        None,
    );
    capture_env(&fx);
    let analyses = Analyses::with_fetcher(no_fetcher());
    let err = analyses
        .start(&fx.root, &fx.runs, spec(Some("opencode")))
        .unwrap_err();
    assert!(err.to_string().contains("unsupported harness"), "{err}");
    assert!(!fx.runs.read_dir().unwrap().any(|e| {
        e.ok()
            .is_some_and(|entry| entry.path().join("flow.json").is_file())
    }));
}

#[tokio::test]
async fn coddy_receives_plan_and_ask_permission_instead_of_bypass() {
    let _env = ENV_LOCK.lock().await;
    let source = "Источник содержит source quote и ещё достаточно текста, чтобы файл не считался подозрительно коротким при разборе без ссылки.";
    let section = "## Раздел\n\nЗдесь section quote.\n";
    let (fx, _guard) = fixture("coddy", source, section, None);
    capture_env(&fx);
    fake_coddy(&fx.root, &answer("full", "source quote", "section quote"));
    let analyses = Analyses::with_fetcher(no_fetcher());

    analyses
        .start(&fx.root, &fx.runs, spec(Some("coddy")))
        .unwrap();
    let record = wait_record(&fx).await;
    assert_eq!(record.state, AnalysisState::Done);
    let args = fs::read_to_string(fx.root.join("captured.args")).unwrap();
    assert!(args.contains("--mode\0plan\0"), "args: {args:?}");
    assert!(args.contains("--permission-mode\0ask\0"), "args: {args:?}");
    assert!(!args.contains("bypass"), "args: {args:?}");
    assert!(
        !args.contains("--model\0"),
        "no model may be invented: {args:?}"
    );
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

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn http_api_exposes_summary_detail_repeat_and_hides_removed_links() {
    let _env = ENV_LOCK.lock().await;
    let source = "Источник содержит source quote и ещё достаточно текста, чтобы файл не считался подозрительно коротким при разборе без ссылки.";
    let section = "## Раздел\n\nЗдесь section quote.\n";
    let (fx, _guard) = fixture("http-api", source, section, None);
    capture_env(&fx);
    fake_codex_delayed(&fx.root, &answer("full", "source quote", "section quote"));

    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    drop(listener);
    let docs_root = fx.root.clone();
    let runs_root = fx.runs.clone();
    tokio::spawn(async move {
        let _ = kupu::server::serve(docs_root, runs_root, addr).await;
    });
    wait_server(addr).await;

    let (status, body) = http_request(
        addr,
        "POST",
        "/api/board/analyze",
        Some(r#"{"path":"article","card":"src","section":"sec"}"#),
    );
    assert_eq!(status, 202, "{body}");
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&body).unwrap()["state"],
        "queued"
    );

    // The analysis is visible in the board summary while it runs.
    let mut saw_active = false;
    timeout(Duration::from_secs(12), async {
        loop {
            let (status, body) = http_request(addr, "GET", "/api/board?path=article", None);
            assert_eq!(status, 200, "{body}");
            let board: serde_json::Value = serde_json::from_str(&body).unwrap();
            let analyses = board["analyses"].as_array().unwrap();
            assert_eq!(analyses.len(), 1, "{body}");
            if analyses[0]["state"] == "queued" || analyses[0]["state"] == "running" {
                saw_active = true;
            }
            if analyses[0]["state"] == "done" {
                assert_eq!(analyses[0]["read"], "full");
                assert_eq!(analyses[0]["relation"], "adds");
                assert_eq!(analyses[0]["what"], "Проверяемый источник");
                assert_eq!(analyses[0]["effect"], "Добавляет факт к разделу");
                assert_eq!(analyses[0]["stale"], false);
                return;
            }
            sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("analysis did not become done through HTTP");
    assert!(
        saw_active,
        "the list should expose queued/running states too"
    );

    let (status, body) = http_request(
        addr,
        "GET",
        "/api/board/analysis?path=article&card=src&section=sec",
        None,
    );
    assert_eq!(status, 200, "{body}");
    let detail: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(detail["state"], "done");
    assert_eq!(detail["read"], "full");
    assert_eq!(detail["quote_source"], "source quote");
    assert_eq!(detail["quote_section"], "section quote");
    assert_eq!(detail["harness"], "codex");
    assert!(detail["model"].is_null());
    assert!(detail["at"].is_u64());
    assert!(detail["url"].is_null());
    assert_eq!(detail["details"], "Первое предложение. Второе предложение.");

    // A fresh done result is reused: still HTTP 202, but no second CLI run.
    let (status, body) = http_request(
        addr,
        "POST",
        "/api/board/analyze",
        Some(r#"{"path":"article","card":"src","section":"sec"}"#),
    );
    assert_eq!(status, 202, "{body}");
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&body).unwrap()["state"],
        "done"
    );
    sleep(Duration::from_millis(100)).await;
    assert_eq!(count_invocations(&fx), 1);

    // Invalid combinations are 400 before any run.
    let (status, _) = http_request(
        addr,
        "POST",
        "/api/board/analyze",
        Some(r#"{"path":"article","card":"src","section":"src"}"#),
    );
    assert_eq!(status, 400);
    let (status, _) = http_request(
        addr,
        "POST",
        "/api/board/analyze",
        Some(r#"{"path":"article","card":"src","section":"sec","harness":"opencode"}"#),
    );
    assert_eq!(status, 400);

    // Remove the link through the public board save endpoint. The file remains
    // but both list and detail stop serving it.
    let (status, body) = http_request(addr, "GET", "/api/board?path=article", None);
    assert_eq!(status, 200);
    let current: serde_json::Value = serde_json::from_str(&body).unwrap();
    let rev = current["rev"].as_str().unwrap();
    let mut saved = current["board"].clone();
    saved["links"] = json!([]);
    let post_body = json!({"path":"article","board":saved,"expect_rev":rev}).to_string();
    let (status, body) = http_request(addr, "POST", "/api/board", Some(&post_body));
    assert_eq!(status, 200, "{body}");

    let (status, body) = http_request(addr, "GET", "/api/board?path=article", None);
    assert_eq!(status, 200);
    let board: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(board["analyses"].as_array().unwrap().len(), 0);
    let (status, _) = http_request(
        addr,
        "GET",
        "/api/board/analysis?path=article&card=src&section=sec",
        None,
    );
    assert_eq!(status, 404, "an unlinked analysis must not be served");
    assert!(
        fx.root.join("article/analysis/src--sec.json").is_file(),
        "the file itself remains on disk"
    );
}

#[tokio::test]
async fn heading_only_card_is_not_a_source_and_fetch_error_is_exposed() {
    let _env = ENV_LOCK.lock().await;
    for (name, url) in [
        ("heading-url", Some("https://example.com/forbidden")),
        ("heading-no-url", None),
    ] {
        let (fx, _guard) = fixture(
            name,
            "## Обермейер\n\n   \n",
            "## Раздел\n\nЗдесь section quote.\n",
            url,
        );
        capture_env(&fx);
        fake_codex(&fx.root, &answer("full", "", ""));
        let analyses = Analyses::with_fetcher(failing_fetcher());

        analyses.start(&fx.root, &fx.runs, spec(None)).unwrap();
        let record = wait_record(&fx).await;
        assert_eq!(record.state, AnalysisState::Failed, "{name}: {record:?}");
        assert_eq!(record.read, Some(ReadState::Failed));
        assert_eq!(count_invocations(&fx), 0, "{name}: agent must not run");
        assert!(record.agent_output.is_none());
        if url.is_some() {
            assert_eq!(
                record.fetch_error.as_deref(),
                Some("injected fetch failure"),
                "the underlying 403/open failure must be stored separately"
            );
            let (board, _) = board::read_board(&fx.root, "article").unwrap();
            let listed = analyses.list_for_board(&fx.root, "article", &board);
            assert_eq!(listed.len(), 1);
            assert_eq!(
                listed[0].fetch_error.as_deref(),
                Some("injected fetch failure")
            );
            let detail = analyses.detail(&fx.root, "article", "src", "sec").unwrap();
            assert_eq!(
                detail.fetch_error.as_deref(),
                Some("injected fetch failure")
            );
        } else {
            assert_eq!(record.fetch_error, None);
            assert!(
                record
                    .error
                    .as_deref()
                    .is_some_and(|e| e.contains("no") || e.contains("neither")),
                "{:?}",
                record.error
            );
        }
    }
}

#[tokio::test]
async fn failed_retry_preserves_done_result_and_successful_retry_clears_error() {
    let _env = ENV_LOCK.lock().await;
    let source = "## Источник\n\nИсточник содержит source quote и несколько достаточно длинных предложений, чтобы не быть подозрительно коротким. В нём больше двухсот символов, поэтому полный разбор допустим без понижения.";
    let section = "## Раздел\n\nВ разделе есть section quote.\n";
    let (fx, _guard) = fixture("retry-preserve", source, section, None);
    capture_env(&fx);
    fake_codex(&fx.root, &answer("full", "source quote", "section quote"));
    let analyses = Analyses::with_fetcher(no_fetcher());

    analyses.start(&fx.root, &fx.runs, spec(None)).unwrap();
    let original = wait_record(&fx).await;
    assert_eq!(original.state, AnalysisState::Done);
    assert_eq!(count_invocations(&fx), 1);

    // Make the stored result stale and simultaneously remove all usable card
    // text. The retry fails before the agent; the old answer must survive.
    let (_, rev) = docs::read(&fx.root, "article/cards/src.md").unwrap();
    docs::write(
        &fx.root,
        "article/cards/src.md",
        "## Источник\n\n",
        Some(rev),
    )
    .unwrap();
    analyses.start(&fx.root, &fx.runs, spec(None)).unwrap();
    let failed_retry = wait_record_matching(&fx, |record| record.error.is_some()).await;
    assert_eq!(failed_retry.state, AnalysisState::Done, "{failed_retry:?}");
    assert_eq!(failed_retry.read, original.read);
    assert_eq!(failed_retry.relation, original.relation);
    assert_eq!(failed_retry.what, original.what);
    assert_eq!(failed_retry.card_rev, original.card_rev);
    assert_eq!(failed_retry.section_rev, original.section_rev);
    assert_eq!(failed_retry.source_rev, original.source_rev);
    assert_eq!(failed_retry.at, original.at);
    assert!(
        failed_retry
            .error
            .as_deref()
            .is_some_and(|e| e.contains("neither a working url nor card text")),
        "{:?}",
        failed_retry.error
    );
    assert_eq!(
        count_invocations(&fx),
        1,
        "the failed retry must not invoke the agent"
    );
    let (board, _) = board::read_board(&fx.root, "article").unwrap();
    let listed = analyses.list_for_board(&fx.root, "article", &board);
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].state, AnalysisState::Done);
    assert!(
        listed[0].stale,
        "the preserved answer still has its old revisions"
    );
    assert!(listed[0].error.is_some());

    // Restore usable text. A successful retry is a fresh record and clears the
    // retry error instead of preserving it forever.
    let good_again = "## Источник\n\nНовый текст содержит source quote и достаточно подробностей для полноценного повторного разбора без какой-либо ссылки. Дополнительное предложение уводит текст за порог короткого источника.";
    let (_, rev) = docs::read(&fx.root, "article/cards/src.md").unwrap();
    docs::write(&fx.root, "article/cards/src.md", good_again, Some(rev)).unwrap();
    analyses.start(&fx.root, &fx.runs, spec(None)).unwrap();
    let success = wait_record_matching(&fx, |record| {
        record.error.is_none() && record.what.is_some() && record.card_rev != original.card_rev
    })
    .await;
    assert_eq!(success.state, AnalysisState::Done);
    assert_eq!(success.error, None);
    assert_eq!(count_invocations(&fx), 2);
}

#[tokio::test]
async fn panicking_fetcher_fails_the_pair_instead_of_leaving_it_running() {
    let _env = ENV_LOCK.lock().await;
    let (fx, _guard) = fixture(
        "fetch-panic",
        "   \n",
        "## Раздел\n\nЗдесь section quote.\n",
        Some("https://example.com/panic"),
    );
    capture_env(&fx);
    fake_codex(&fx.root, &answer("full", "", ""));
    let analyses = Analyses::with_fetcher(panicking_fetcher());

    analyses.start(&fx.root, &fx.runs, spec(None)).unwrap();
    let record = wait_record(&fx).await;
    assert_eq!(record.state, AnalysisState::Failed, "{record:?}");
    assert!(
        record
            .error
            .as_deref()
            .is_some_and(|e| e.contains("fetch worker failed")),
        "{:?}",
        record.error
    );
    assert_eq!(count_invocations(&fx), 0);
    let (board, _) = board::read_board(&fx.root, "article").unwrap();
    let listed = analyses.list_for_board(&fx.root, "article", &board);
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].state, AnalysisState::Failed);
}

#[tokio::test]
async fn unwritable_result_stays_visible_as_failed_and_can_be_retried() {
    let _env = ENV_LOCK.lock().await;
    let source = "Источник содержит source quote и несколько достаточно длинных предложений, чтобы не быть подозрительно коротким. В нём больше двухсот символов, поэтому полный разбор допустим без понижения.";
    let section = "## Раздел\n\nВ разделе есть section quote.\n";
    let (fx, _guard) = fixture("write-failure", source, section, None);
    capture_env(&fx);
    fake_codex(&fx.root, &answer("full", "source quote", "section quote"));
    let analyses = Analyses::with_fetcher(no_fetcher());

    let analysis_dir = fx.root.join("article/analysis");
    fs::create_dir_all(&analysis_dir).unwrap();
    fs::set_permissions(&analysis_dir, fs::Permissions::from_mode(0o555)).unwrap();

    analyses.start(&fx.root, &fx.runs, spec(None)).unwrap();
    let listed = timeout(Duration::from_secs(12), async {
        loop {
            let (board, _) = board::read_board(&fx.root, "article").unwrap();
            let listed = analyses.list_for_board(&fx.root, "article", &board);
            if listed.len() == 1 && listed[0].state == AnalysisState::Failed {
                return listed[0].clone();
            }
            sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("unwritten analysis did not become visibly failed");
    assert!(
        listed
            .error
            .as_deref()
            .is_some_and(|e| e.contains("could not be written")),
        "{:?}",
        listed.error
    );
    assert!(
        !record_path(&fx).exists(),
        "nothing may be written into the read-only directory"
    );
    let detail = analyses.detail(&fx.root, "article", "src", "sec").unwrap();
    assert_eq!(detail.state, AnalysisState::Failed);
    assert!(detail.error.is_some());

    fs::set_permissions(&analysis_dir, fs::Permissions::from_mode(0o755)).unwrap();
    let retry = analyses.start(&fx.root, &fx.runs, spec(None)).unwrap();
    assert_eq!(
        retry,
        AnalysisState::Queued,
        "a terminal write failure must be retryable"
    );
    let record = wait_record(&fx).await;
    assert_eq!(record.state, AnalysisState::Done);
    assert_eq!(record.error, None);
    assert_eq!(count_invocations(&fx), 2);
}

fn fake_codex_slow(dir: &Path, reply: &str) {
    let agent_event = json!({
        "type": "item.completed",
        "item": { "type": "agent_message", "text": reply }
    })
    .to_string();
    let script = format!(
        "{}\
        lock=\"$KUPU_TEST_CONCURRENCY_DIR/lock\"\n\
        while ! mkdir \"$lock\" 2>/dev/null; do sleep 0.01; done\n\
        cur=0; [ -f \"$KUPU_TEST_CONCURRENCY_DIR/current\" ] && cur=$(cat \"$KUPU_TEST_CONCURRENCY_DIR/current\")\n\
        cur=$((cur+1)); printf '%s' \"$cur\" > \"$KUPU_TEST_CONCURRENCY_DIR/current\"\n\
        max=0; [ -f \"$KUPU_TEST_CONCURRENCY_DIR/max\" ] && max=$(cat \"$KUPU_TEST_CONCURRENCY_DIR/max\")\n\
        if [ \"$cur\" -gt \"$max\" ]; then printf '%s' \"$cur\" > \"$KUPU_TEST_CONCURRENCY_DIR/max\"; fi\n\
        rmdir \"$lock\"\n\
        sleep 0.25\n\
        while ! mkdir \"$lock\" 2>/dev/null; do sleep 0.01; done\n\
        cur=$(cat \"$KUPU_TEST_CONCURRENCY_DIR/current\"); cur=$((cur-1)); printf '%s' \"$cur\" > \"$KUPU_TEST_CONCURRENCY_DIR/current\"\n\
        rmdir \"$lock\"\n\
        printf '%s\\n' {}\nprintf '%s\\n' {}\nprintf '%s\\n' {}\n",
        capture_prelude(),
        shq(r#"{"type":"thread.started","thread_id":"fixture"}"#),
        shq(&agent_event),
        shq(r#"{"type":"turn.completed"}"#),
    );
    let path = dir.join("fake-codex");
    write_executable(&path, script);
    std::env::set_var("ZORI_CODEX_BIN", &path);
}

fn multi_fixture(name: &str, pairs: usize) -> (Fixture, Guard) {
    let root = sandbox(name);
    let guard = Guard(root.clone());
    let runs = root.join("runs");
    fs::create_dir_all(&runs).unwrap();
    let (_, rev) = board::create_board(&root, "article", None).unwrap();
    let mut board = Board::empty();
    let source = "Источник содержит source quote и достаточно текста для разбора.";
    let section = "## Раздел\n\nЗдесь section quote.\n";
    for index in 1..=pairs {
        let src = format!("src{index}");
        let sec = format!("sec{index}");
        board.cards.insert(
            sec.clone(),
            CardMeta {
                kind: CardKind::Section,
                x: 0.0,
                y: index as f64 * 100.0,
                url: None,
                extra: Default::default(),
            },
        );
        board.cards.insert(
            src.clone(),
            CardMeta {
                kind: CardKind::Source,
                x: 340.0,
                y: index as f64 * 100.0,
                url: None,
                extra: Default::default(),
            },
        );
        board.spine.push(sec.clone());
        board.links.push(BoardLink {
            from: src.clone(),
            to: sec.clone(),
            extra: Default::default(),
        });
        docs::write(&root, &format!("article/cards/{src}.md"), source, None).unwrap();
        docs::write(&root, &format!("article/cards/{sec}.md"), section, None).unwrap();
    }
    board::save_board(&root, "article", &board, rev).unwrap();
    (Fixture { root, runs }, guard)
}

async fn wait_record_for(fx: &Fixture, card: &str, section: &str) -> AnalysisRecord {
    timeout(Duration::from_secs(12), async {
        loop {
            let path = fx
                .root
                .join(format!("article/analysis/{card}--{section}.json"));
            if path.is_file() {
                let text = fs::read_to_string(&path).unwrap();
                let record: AnalysisRecord = serde_json::from_str(&text).unwrap();
                if matches!(record.state, AnalysisState::Done | AnalysisState::Failed) {
                    return record;
                }
            }
            sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("analysis did not finish")
}

#[tokio::test]
async fn at_most_two_analyses_run_concurrently() {
    let _env = ENV_LOCK.lock().await;
    let (fx, _guard) = multi_fixture("concurrency", 3);
    capture_env(&fx);
    let concurrency = fx.root.join("concurrency");
    fs::create_dir_all(&concurrency).unwrap();
    std::env::set_var("KUPU_TEST_CONCURRENCY_DIR", &concurrency);
    fake_codex_slow(&fx.root, &answer("full", "source quote", "section quote"));
    let analyses = Analyses::with_fetcher(no_fetcher());

    for index in 1..=3 {
        let mut one = spec(None);
        one.card = format!("src{index}");
        one.section = format!("sec{index}");
        analyses.start(&fx.root, &fx.runs, one).unwrap();
    }
    for index in 1..=3 {
        let record = wait_record_for(&fx, &format!("src{index}"), &format!("sec{index}")).await;
        assert_eq!(record.state, AnalysisState::Done, "{record:?}");
    }
    let max: usize = fs::read_to_string(concurrency.join("max"))
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    assert_eq!(
        max, 2,
        "three requested analyses must overlap in pairs, never triple"
    );
    std::env::remove_var("KUPU_TEST_CONCURRENCY_DIR");
}
