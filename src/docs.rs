//! The document side of Kupu: one folder of markdown files, and the rules for
//! touching it.
//!
//! The folder handed to `kupu --dir` is both the library the operator writes
//! in and the working directory the agent is pinned to, so every path coming
//! from the browser is untrusted and must be confined to that folder. The
//! confinement lives here, in one place, rather than in each handler.

use std::path::{Component, Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{bail, Context, Result};

/// Extensions treated as documents. Everything else in the folder stays
/// invisible to the editor — the folder is usually a real project directory,
/// and `.git`, images or build output should not crowd the file list.
const EXTENSIONS: [&str; 4] = ["md", "markdown", "mdown", "mdx"];

/// Hard cap on a single document. Guards both the browser (a 200 MB file would
/// freeze the textarea) and the prompt-builder, which pastes the document into
/// an agent context.
const MAX_DOC_BYTES: u64 = 4 * 1024 * 1024;

/// Hard cap on the file list, so a stray huge tree under the folder cannot
/// make the sidebar unusable.
const MAX_LISTED: usize = 2000;

/// A document as the sidebar shows it. `mtime` orders the sidebar newest-first
/// (nanoseconds since the epoch); it is *not* the conflict token — conflict
/// detection uses a content hash, see `revision_of`.
#[derive(Debug, Clone, serde::Serialize)]
pub struct DocInfo {
    /// Path relative to the documents folder, with `/` separators.
    pub path: String,
    pub mtime: u64,
    pub size: u64,
}

fn is_document(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| EXTENSIONS.contains(&e.to_ascii_lowercase().as_str()))
}

#[cfg(test)]
fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Resolve a browser-supplied relative path inside `root`, refusing anything
/// that would escape it.
///
/// Rejects absolute paths, parent traversal, embedded NULs and any symlink
/// whose target leaves the folder. The check runs on the *canonicalised*
/// parent (the file itself need not exist yet — creating a document goes
/// through here too), so a symlinked subdirectory cannot be used to hop out.
pub fn confine(root: &Path, rel: &str) -> Result<PathBuf> {
    if rel.is_empty() {
        bail!("empty path");
    }
    if rel.len() > 4096 || rel.contains('\0') {
        bail!("path is too long or contains a NUL");
    }
    let candidate = Path::new(rel);
    if candidate.is_absolute() {
        bail!("absolute paths are not allowed: {rel}");
    }
    // Windows-style separators are not path separators here; accept them as
    // the browser's `/` but reject a drive-letter prefix outright (an absolute
    // Windows path would be `C:\...`, which `is_absolute` catches only when
    // running on Windows).
    if rel.as_bytes().get(1) == Some(&b':') {
        bail!("drive-prefixed paths are not allowed: {rel}");
    }

    for part in candidate.components() {
        match part {
            Component::Normal(name) => {
                let name = name.to_string_lossy();
                if name == ".kupu"
                    || name == ".zori-md"
                    || (name.starts_with('.') && name.contains(".sumi"))
                {
                    // Current and legacy names are reserved for saved chats.
                    bail!("reserved directory: {rel}");
                }
            }
            // `.` is harmless but never useful from a browser; reject so the
            // canonical path we compare later has one obvious shape.
            Component::CurDir
            | Component::ParentDir
            | Component::RootDir
            | Component::Prefix(_) => {
                bail!("path traversal is not allowed: {rel}")
            }
        }
    }

    let target = root.join(candidate);
    let real_root = root
        .canonicalize()
        .with_context(|| format!("documents folder {} vanished", root.display()))?;
    // The file need not exist yet — creating a document, possibly in a
    // directory that does not exist either, goes through here. So confine the
    // nearest *existing* ancestor and compare that, rather than requiring the
    // whole chain to be on disk.
    let mut ancestor = target
        .parent()
        .with_context(|| format!("path has no parent: {rel}"))?
        .to_path_buf();
    loop {
        match ancestor.canonicalize() {
            Ok(real) => {
                if !real.starts_with(&real_root) {
                    bail!("path escapes the documents folder: {rel}");
                }
                break;
            }
            Err(_) => match ancestor.parent() {
                Some(p) => ancestor = p.to_path_buf(),
                // Ran off the top without ever existing: nothing to confine.
                None => bail!("no existing directory above {}", ancestor.display()),
            },
        }
    }
    // If the file itself exists, follow its link too: a symlink to /etc/passwd
    // inside the folder would otherwise pass the parent check.
    if let Ok(real_file) = target.canonicalize() {
        if !real_file.starts_with(&real_root) {
            bail!("path escapes the documents folder: {rel}");
        }
    }
    Ok(target)
}

/// Every document under `root`, newest first. Hidden directories and `.git` /
/// `node_modules` / `target` are skipped so a project folder stays navigable.
/// A board's `cards/` store is hidden only when it sits next to `board.json`;
/// an ordinary folder that happens to be named `cards` remains visible.
pub fn list(root: &Path) -> Result<Vec<DocInfo>> {
    let mut out = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let entries = match std::fs::read_dir(&dir) {
            Ok(e) => e,
            // An unreadable subdirectory is not an error for the whole listing.
            Err(_) => continue,
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().to_string();
            let file_type = match entry.file_type() {
                Ok(t) => t,
                Err(_) => continue,
            };
            if file_type.is_dir() {
                let board_cards = name == "cards" && dir.join("board.json").is_file();
                if name.starts_with('.')
                    || board_cards
                    || name == "node_modules"
                    || name == "target"
                {
                    continue;
                }
                stack.push(path);
                continue;
            }
            if !is_document(&path) {
                continue;
            }
            let meta = match entry.metadata() {
                Ok(m) => m,
                Err(_) => continue,
            };
            if !meta.is_file() || meta.len() > MAX_DOC_BYTES {
                continue;
            }
            let rel = match path.strip_prefix(root) {
                Ok(r) => r.to_string_lossy().replace('\\', "/"),
                Err(_) => continue,
            };
            // Just a sort key for the sidebar (newest first); the conflict
            // token is a content hash and does not come from here.
            let mtime = meta.modified().ok().map(nanos_since_epoch).unwrap_or(0);
            out.push(DocInfo {
                path: rel,
                mtime,
                size: meta.len(),
            });
            if out.len() >= MAX_LISTED {
                break;
            }
        }
    }
    out.sort_by(|a, b| b.mtime.cmp(&a.mtime).then_with(|| a.path.cmp(&b.path)));
    Ok(out)
}

/// Read a document. Returns its text and the revision token to remember.
pub fn read(root: &Path, rel: &str) -> Result<(String, u64)> {
    let path = confine(root, rel)?;
    let meta = std::fs::metadata(&path).with_context(|| format!("no such document: {rel}"))?;
    if meta.len() > MAX_DOC_BYTES {
        bail!(
            "document is too large to open ({} bytes): {rel}",
            meta.len()
        );
    }
    let bytes = std::fs::read(&path).with_context(|| format!("reading {rel}"))?;
    // A document is text by definition; invalid UTF-8 is a real error, not
    // something to paper over with lossy conversion (it would corrupt the file
    // on the next save).
    let text = String::from_utf8(bytes)
        .with_context(|| format!("{rel} is not valid UTF-8 — Kupu edits text files only"))?;
    // `text` is the file's bytes verbatim, so its token is the same one
    // `revision` recomputes from the file a moment later.
    let rev = revision_token(text.as_bytes());
    Ok((text, rev))
}

/// Only the revision token of a document, for the browser's cheap "did the
/// agent change it?" poll.
pub fn revision(root: &Path, rel: &str) -> Result<u64> {
    let path = confine(root, rel)?;
    if !path.is_file() {
        bail!("no such document: {rel}");
    }
    revision_of(&path).with_context(|| format!("reading revision of {rel}"))
}

/// Save a document atomically (write tmp, rename) and return the new revision,
/// so the browser can compare it with the one it loaded and tell whether the
/// agent wrote in between.
///
/// `expect` — when given — is the revision the browser last saw. If the file
/// on disk has moved past it, the caller's copy is stale and the write is
/// refused rather than silently destroying whoever else wrote last.
pub fn write(root: &Path, rel: &str, content: &str, expect: Option<u64>) -> Result<u64> {
    let path = confine(root, rel)?;
    if content.len() as u64 > MAX_DOC_BYTES {
        bail!("document is too large to save ({} bytes)", content.len());
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .with_context(|| format!("creating directory {}", parent.display()))?;
    }
    if let (Some(expect), current) = (expect, revision_of(&path)) {
        if current != Some(expect) {
            bail!(
                "conflict: {rel} changed on disk (was {expect}, now {}). Save under a new name or reload.",
                current.unwrap_or(0)
            );
        }
    }
    let tmp = path.with_extension(format!(
        "{}.kupu-tmp",
        path.extension().and_then(|e| e.to_str()).unwrap_or("md")
    ));
    std::fs::write(&tmp, content).with_context(|| format!("writing {}", tmp.display()))?;
    std::fs::rename(&tmp, &path).with_context(|| format!("renaming into {}", path.display()))?;
    // The bytes just written are `content` verbatim, so its token is the same
    // `revision` will recompute from the file — no need to read it back.
    Ok(revision_of_content(content))
}

/// Create a document if it does not exist yet, seeded with a heading derived
/// from its name. Never clobbers — the browser must reload rather than lose
/// whatever is there.
pub fn create(root: &Path, rel: &str) -> Result<u64> {
    let path = confine(root, rel)?;
    if path.exists() {
        bail!("{rel} already exists");
    }
    if !is_document(&path) {
        bail!(
            "a document must be a markdown file ({}): {rel}",
            EXTENSIONS.join(", ")
        );
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .with_context(|| format!("creating directory {}", parent.display()))?;
    }
    let stem = path
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "untitled".to_string());
    let seed = format!("# {stem}\n\n");
    std::fs::write(&path, &seed).with_context(|| format!("creating {rel}"))?;
    Ok(revision_of_content(&seed))
}

/// The one scale a revision is ever expressed in, for the time-based value the
/// sidebar sorts by (`DocInfo::mtime`). Every endpoint that hands out that
/// value must go through it.
fn nanos_since_epoch(when: SystemTime) -> u64 {
    when.duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0)
}

/// FNV-1a, 64-bit. Cheap, dependency-free, and good enough to tell two saved
/// drafts apart — this is a change detector, not a security primitive.
fn fnv1a64(bytes: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in bytes {
        h ^= b as u64;
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    h
}

/// A revision token from bytes: a nonzero integer below 2^53.
///
/// The token crosses JSON through the browser and back (the editor remembers it
/// from a load and replays it as a save's `expect`), so it must be an integer a
/// JS Number represents exactly — that stops at 2^53. A larger token would be
/// rounded on the round-trip and never equal the server's value, turning every
/// autosave into a false conflict. Truncating FNV to its top 53 bits keeps
/// collisions negligible for change detection. 0 is reserved as the "no file"
/// sentinel, so a real token is never 0.
fn revision_token(bytes: &[u8]) -> u64 {
    let t = fnv1a64(bytes) >> 11;
    if t == 0 {
        1
    } else {
        t
    }
}

/// The revision token: a hash of the file's *contents*, not its mtime.
///
/// A revision is how Kupu detects that the agent rewrote the file underneath an
/// unsaved draft. An mtime-based token looks tempting but is not portable: on
/// filesystems with coarse mtime granularity (some Linux mounts report whole
/// seconds), a save and the agent's edit landing back-to-back share one mtime,
/// the token does not move, and the save silently destroys the agent's work —
/// the exact race the token exists to catch. Content does not have that problem:
/// same bytes mean the file is genuinely unchanged (so an autosave is a no-op,
/// never a false conflict), and any edit — however fast, on any filesystem —
/// moves the token. Every endpoint that hands a revision out must go through
/// here so the browser's token round-trips (`GET /api/doc` → save's `expect`).
///
/// `None` when the file is gone or unreadable, so a save that expected a file
/// cannot succeed against a deleted one.
fn revision_of(path: &Path) -> Option<u64> {
    Some(revision_token(&std::fs::read(path).ok()?))
}

/// The token for content that is about to be written, computed from the bytes
/// rather than re-reading the file — used by `write`/`create` right after the
/// rename, where the value is already in hand.
pub(crate) fn content_revision(content: &str) -> u64 {
    revision_token(content.as_bytes())
}

fn revision_of_content(content: &str) -> u64 {
    content_revision(content)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A scratch folder, unique per call, removed at the end of the test.
    fn sandbox() -> PathBuf {
        use std::sync::atomic::{AtomicUsize, Ordering};
        static N: AtomicUsize = AtomicUsize::new(0);
        let dir = std::env::temp_dir().join(format!(
            "kupu-docs-{}-{}-{}",
            std::process::id(),
            now_secs(),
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

    #[test]
    fn confines_relative_paths() {
        let dir = sandbox();
        let _g = Guard(dir.clone());
        std::fs::write(dir.join("a.md"), "hi").unwrap();

        assert_eq!(confine(&dir, "a.md").unwrap(), dir.join("a.md"));
        assert_eq!(confine(&dir, "sub/b.md").unwrap(), dir.join("sub/b.md"));
    }

    #[test]
    fn rejects_traversal_and_absolute() {
        let dir = sandbox();
        let _g = Guard(dir.clone());
        for bad in [
            "../escape.md",
            "a/../../escape.md",
            "/etc/passwd",
            "./a.md",
            "..",
            "",
            "a\0.md",
        ] {
            assert!(confine(&dir, bad).is_err(), "must refuse {bad:?}");
        }
    }

    #[test]
    fn rejects_symlink_escape() {
        let dir = sandbox();
        let _g = Guard(dir.clone());
        let outside = sandbox();
        std::fs::write(outside.join("secret.md"), "secret").unwrap();

        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, dir.join("link")).unwrap();
        #[cfg(windows)]
        std::os::windows::fs::symlink_dir(&outside, dir.join("link")).unwrap();

        // The parent canonicalises outside the root, so this must be refused.
        assert!(
            confine(&dir, "link/secret.md").is_err(),
            "symlink escape must be refused"
        );
    }

    #[test]
    fn refuses_to_write_into_reserved_state() {
        let dir = sandbox();
        let _g = Guard(dir.clone());
        std::fs::create_dir_all(dir.join(".sumi/runs")).unwrap();
        assert!(confine(&dir, ".sumi/runs/x.json").is_err());
        assert!(confine(&dir, ".zori-md/runs/x.json").is_err());
        assert!(confine(&dir, ".kupu/runs/x.json").is_err());
    }

    #[test]
    fn save_is_atomic_and_returns_revision() {
        let dir = sandbox();
        let _g = Guard(dir.clone());
        let rev = write(&dir, "notes.md", "# hi\n", None).unwrap();
        assert!(rev > 0);
        let (text, rev2) = read(&dir, "notes.md").unwrap();
        assert_eq!(text, "# hi\n");
        assert_eq!(rev, rev2);
    }

    #[test]
    fn stale_save_is_refused_not_overwritten() {
        let dir = sandbox();
        let _g = Guard(dir.clone());
        let mine = write(&dir, "notes.md", "mine\n", None).unwrap();

        // The agent writes behind our back.
        std::thread::sleep(std::time::Duration::from_millis(15));
        std::fs::write(dir.join("notes.md"), "theirs\n").unwrap();

        let err = write(&dir, "notes.md", "mine again\n", Some(mine)).unwrap_err();
        assert!(
            err.to_string().contains("conflict"),
            "expected a conflict, got {err}"
        );
        assert_eq!(
            std::fs::read_to_string(dir.join("notes.md")).unwrap(),
            "theirs\n"
        );

        // The browser's way out is a *new* name with no expectation at all,
        // which is exactly what its "save as copy" button sends. A token aimed
        // at a path that does not exist is refused too: the caller's belief
        // does not describe reality there either.
        assert!(write(&dir, "notes-copy.md", "mine again\n", None).is_ok());
        assert!(write(&dir, "notes-copy2.md", "mine again\n", Some(mine)).is_err());
    }

    #[test]
    fn an_agent_edit_in_the_same_second_still_conflicts() {
        // The race this exists for: the agent finishes and the operator hits
        // save moments later. At whole-second mtime resolution the revision
        // does not move and the agent's edit is silently destroyed.
        let dir = sandbox();
        let _g = Guard(dir.clone());
        let mine = write(&dir, "notes.md", "мой черновик\n", None).unwrap();

        // No sleep: back-to-back writes, well inside one second.
        std::fs::write(dir.join("notes.md"), "правка агента\n").unwrap();

        let err = write(&dir, "notes.md", "мой черновик\n", Some(mine)).unwrap_err();
        assert!(
            err.to_string().contains("conflict"),
            "a fast edit must conflict, got {err}"
        );
        assert_eq!(
            std::fs::read_to_string(dir.join("notes.md")).unwrap(),
            "правка агента\n"
        );
    }

    #[test]
    fn an_unchanged_file_can_be_saved_again() {
        // The other half: a plain autosave must not raise a false conflict.
        let dir = sandbox();
        let _g = Guard(dir.clone());
        let rev = write(&dir, "notes.md", "а\n", None).unwrap();
        // The token we just got back describes the file as it stands, so an
        // autosave carrying it is accepted. (Refusal of a *stale* token is
        // covered by the two conflict tests above.)
        assert!(write(&dir, "notes.md", "б\n", Some(rev)).is_ok());
        assert_eq!(
            std::fs::read_to_string(dir.join("notes.md")).unwrap(),
            "б\n"
        );
    }

    #[test]
    fn save_creates_missing_directories() {
        let dir = sandbox();
        let _g = Guard(dir.clone());
        // `deep/er` does not exist when the save is asked for.
        let rev = write(&dir, "deep/er/new.md", "текст\n", None).unwrap();
        assert!(rev > 0);
        assert_eq!(
            std::fs::read_to_string(dir.join("deep/er/new.md")).unwrap(),
            "текст\n"
        );
    }

    #[test]
    fn save_into_a_missing_directory_cannot_escape() {
        let dir = sandbox();
        let _g = Guard(dir.clone());
        // The ancestor does not exist either, so the escape check has to
        // happen before the directory is created, not after.
        assert!(write(&dir, "../out.md", "x", None).is_err());
        assert!(!dir.join("../out.md").exists());
    }

    #[test]
    fn create_never_clobbers_and_requires_markdown() {
        let dir = sandbox();
        let _g = Guard(dir.clone());
        let rev = create(&dir, "sub/new.md").unwrap();
        assert!(rev > 0);
        assert!(std::fs::read_to_string(dir.join("sub/new.md"))
            .unwrap()
            .starts_with("# new"));
        assert!(create(&dir, "sub/new.md").is_err(), "must not clobber");
        assert!(
            create(&dir, "notes.txt").is_err(),
            "must require a markdown extension"
        );
    }

    #[test]
    fn lists_documents_newest_first_skipping_noise() {
        let dir = sandbox();
        let _g = Guard(dir.clone());
        std::fs::write(dir.join("old.md"), "old").unwrap();
        std::fs::create_dir_all(dir.join(".git")).unwrap();
        std::fs::write(dir.join(".git/README.md"), "git noise").unwrap();
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        std::fs::write(dir.join("sub/new.markdown"), "new").unwrap();
        std::fs::write(dir.join("script.rs"), "not a doc").unwrap();
        // Keep the two writes distinguishable at one-second mtime resolution.
        let future = SystemTime::now() + std::time::Duration::from_secs(5);
        let f = std::fs::File::options()
            .append(true)
            .open(dir.join("sub/new.markdown"))
            .unwrap();
        f.set_modified(future).unwrap();

        let got = list(&dir).unwrap();
        let paths: Vec<&str> = got.iter().map(|d| d.path.as_str()).collect();
        assert_eq!(paths, vec!["sub/new.markdown", "old.md"], "got {paths:?}");
    }

    #[test]
    fn only_board_cards_directories_are_not_listed_as_documents() {
        let dir = sandbox();
        let _g = Guard(dir.clone());
        std::fs::create_dir_all(dir.join("article/cards")).unwrap();
        std::fs::write(dir.join("article/board.json"), "{}").unwrap();
        std::fs::write(dir.join("article/cards/section-1.md"), "card").unwrap();
        std::fs::write(dir.join("article/article.md"), "built").unwrap();
        std::fs::create_dir_all(dir.join("ordinary/cards")).unwrap();
        std::fs::write(dir.join("ordinary/cards/visible.md"), "ordinary").unwrap();

        let mut paths: Vec<String> = list(&dir).unwrap().into_iter().map(|d| d.path).collect();
        paths.sort();
        assert_eq!(
            paths,
            vec!["article/article.md", "ordinary/cards/visible.md"],
            "got {paths:?}"
        );
    }

    #[test]
    fn read_and_revision_agree_on_the_token() {
        // The browser loads a document (getting `read`'s token), polls
        // `/api/doc/rev` (getting `revision`'s), and replays the token as a
        // save's `expect`. If those two ever disagreed, the poll would see a
        // phantom change or a plain save would raise a false conflict.
        let dir = sandbox();
        let _g = Guard(dir.clone());
        std::fs::write(dir.join("a.md"), "текст\n").unwrap();

        let (_, from_read) = read(&dir, "a.md").unwrap();
        let from_poll = revision(&dir, "a.md").unwrap();
        assert_eq!(from_read, from_poll, "read and revision must agree on the token");

        // And a save carrying that token must be accepted.
        assert!(write(&dir, "a.md", "текст 2\n", Some(from_read)).is_ok());
    }

    #[test]
    fn rejects_non_utf8_with_a_clear_error() {
        let dir = sandbox();
        let _g = Guard(dir.clone());
        std::fs::write(dir.join("bin.md"), [0xff_u8, 0xfe, 0x00]).unwrap();
        let err = read(&dir, "bin.md").unwrap_err();
        assert!(err.to_string().contains("UTF-8"), "got {err}");
    }
}
