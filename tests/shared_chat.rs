// This integration binary has its own environment. Exercise zori's real CLI
// argument/session paths with local stand-ins; no accounts or network required.
#![cfg(unix)]

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use kupu::chat::{ChatSpec, ChatView, Chats, Excerpt};
use tokio::time::{sleep, timeout};

fn fake_cli(dir: &Path, env_key: &str, reply: &str) {
    let path = dir.join(env_key);
    fs::write(
        &path,
        format!("#!/bin/sh\nprintf '%s\\0' \"$@\" > \"$KUPU_TEST_ARGS\"\n{reply}\n"),
    )
    .unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();
    std::env::set_var(env_key, path);
}

async fn finished(chats: &Chats, id: &str, count: usize) -> ChatView {
    timeout(Duration::from_secs(10), async {
        loop {
            let view = chats.view(id).unwrap();
            assert!(view.error.is_none(), "{:?}", view.error);
            if view.can_send && view.turns.len() == count {
                return view;
            }
            sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("turn did not complete")
}

/// The state persister is deliberately asynchronous so a slow disk cannot
/// block a chat turn. At test teardown that means the last `state.json` write
/// can still be in flight; deleting a directory while a file inside it is
/// being replaced is inherently racy, so retry briefly instead of making the
/// test depend on scheduler timing.
async fn remove_dir_all_retrying(dir: &Path) {
    let mut last_error = None;
    for _ in 0..100 {
        match fs::remove_dir_all(dir) {
            Ok(()) => return,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return,
            Err(e) => {
                last_error = Some(e);
                sleep(Duration::from_millis(20)).await;
            }
        }
    }
    panic!("could not remove {}: {last_error:?}", dir.display());
}

#[tokio::test]
async fn one_chat_carries_history_across_models_harnesses_and_restart() {
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("kupu-handoff-{}-{nonce}", std::process::id()));
    fs::create_dir(&dir).unwrap();
    let runs = dir.join("runs");
    let captured = dir.join("args");
    std::env::set_var("KUPU_TEST_ARGS", &captured);
    fake_cli(
        &dir,
        "ZORI_CODDY_BIN",
        r#"while [ "$#" -ge 2 ]; do
  if [ "$1" = "-prompt-file" ]; then cat "$2" >> "$KUPU_TEST_ARGS"; break; fi
  shift
done
echo 'Первый ответ'"#,
    );
    fake_cli(
        &dir,
        "ZORI_CODEX_BIN",
        r#"cat >> "$KUPU_TEST_ARGS"
echo '{"type":"thread.started","thread_id":"fixture"}'
echo '{"type":"item.completed","item":{"type":"agent_message","text":"Другой ответ"}}'
echo '{"type":"turn.completed"}'"#,
    );
    fake_cli(
        &dir,
        "ZORI_OPENCODE_BIN",
        r#"while [ "$#" -ge 2 ]; do
  if [ "$1" = "--file" ]; then cat "$2" >> "$KUPU_TEST_ARGS"; break; fi
  shift
done
echo '{"type":"text","sessionID":"session-test","part":{"type":"text","text":"Ответ OpenCode"}}'"#,
    );
    let chats = Chats::default();
    let spec = ChatSpec {
        doc: "notes.md".into(),
        harness: "coddy".into(),
        model: "qwen".into(),
        question: "Запомни лаванду".into(),
        excerpt: Some(Excerpt {
            text: "Цитата про сад".into(),
            start: 0,
            end: 14,
        }),
    };
    let id = chats.start(&dir, &runs, spec).await.unwrap();
    finished(&chats, &id, 2).await;
    chats.send(&id, "И сирень", None).await.unwrap();
    finished(&chats, &id, 4).await;

    chats
        .send_with_model(&id, "Какие цветы?", None, Some("coddy"), Some("other"))
        .await
        .unwrap();
    let view = finished(&chats, &id, 6).await;
    assert_eq!(view.turns[1].model, "qwen");
    assert_eq!(view.turns[5].model, "other");
    let args = fs::read_to_string(&captured).unwrap();
    assert!(args.contains("--model\0other\0"));
    for text in [
        "Запомни лаванду",
        "Цитата про сад",
        "И сирень",
        "Какие цветы?",
    ] {
        assert_eq!(args.matches(text).count(), 1, "{text}");
    }
    assert_eq!(args.matches("Первый ответ").count(), 2);

    chats
        .send_with_model(&id, "Передай список", None, Some("codex"), Some("third"))
        .await
        .unwrap();
    let view = finished(&chats, &id, 8).await;
    assert_eq!(
        (view.turns[7].harness.as_str(), view.turns[7].model.as_str()),
        ("codex", "third")
    );
    let args = fs::read_to_string(&captured).unwrap();
    assert!(args.contains("-m\0third\0"));
    assert!(args.contains("Цитата про сад"));
    assert!(args.contains("Какие цветы?"));
    assert!(view
        .turns
        .iter()
        .all(|t| !t.text.contains("хронологическом порядке")));
    // The snapshot persister is asynchronous. Wait for the terminal state
    // before simulating a cold start with an entirely new registry.
    timeout(Duration::from_secs(5), async {
        loop {
            let snapshot =
                fs::read_to_string(runs.join(&id).join("state.json")).unwrap_or_default();
            let settled = serde_json::from_str::<zori::state::RunState>(&snapshot)
                .is_ok_and(|state| state.nodes.values().all(|n| n.status.is_terminal()));
            if settled && snapshot.contains("Другой ответ") {
                break;
            }
            sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    drop(chats);
    let restored = Chats::default();
    assert_eq!(
        restored.reload_all(&runs).await.unwrap(),
        std::slice::from_ref(&id)
    );
    let view = finished(&restored, &id, 8).await;
    assert_eq!(view.model, "third");
    restored.send(&id, "Продолжай", None).await.unwrap();
    finished(&restored, &id, 10).await;
    assert!(fs::read_to_string(&captured).unwrap().contains("resume\0"));

    restored
        .send_with_model(&id, "Теперь обратно", None, Some("coddy"), Some("qwen"))
        .await
        .unwrap();
    finished(&restored, &id, 12).await;
    let args = fs::read_to_string(&captured).unwrap();
    for text in [
        "Какие цветы?",
        "Цитата про сад",
        "Продолжай",
        "Передай список",
        "Теперь обратно",
    ] {
        assert_eq!(args.matches(text).count(), 1, "{text}");
    }
    assert_eq!(args.matches("Другой ответ").count(), 2);
    assert_eq!(args.matches("хронологическом порядке").count(), 1);
    restored
        .send_with_model(
            &id,
            "И ещё раз",
            None,
            Some("opencode"),
            Some("test/fourth"),
        )
        .await
        .unwrap();
    finished(&restored, &id, 14).await;
    let args = fs::read_to_string(captured).unwrap();
    assert!(args.contains("--file\0"));
    assert!(args.contains("Теперь обратно"));
    assert!(args.contains("Цитата про сад"));
    assert_eq!(restored.for_doc("notes.md"), [id]);
    drop(restored);
    remove_dir_all_retrying(&dir).await;
}
