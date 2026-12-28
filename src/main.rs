//! Kupu — a markdown editor with a chat sidecar.
//!
//! One folder of markdown files on the left, one conversation with a CLI agent
//! on the right. Highlight a passage and it becomes context for the next
//! question; the agent works in the same folder and may edit the file itself.
//!
//! The agent engine is zori's: a conversation is a one-node flow driven by
//! `zori::runner::TrackedRun`, observable through `zori::state::Emitter`. What
//! lives here is the document side (listing, saving, conflict detection), the
//! editing contract handed to the agent, and the UI.

use std::path::PathBuf;

use anyhow::Context;
use clap::{Args as ClapArgs, Parser, Subcommand};

#[derive(Parser)]
#[command(
    name = "kupu",
    version,
    about = "Markdown editor with a chat sidecar backed by a local CLI agent (via zori)."
)]
struct Args {
    #[command(subcommand)]
    command: Option<Command>,
    /// Folder holding the markdown documents. The agent is pinned here, so it
    /// can only read and rewrite files inside it.
    #[arg(long, default_value = ".")]
    dir: PathBuf,
    /// Where per-conversation state (transcripts, session handles, artifacts)
    /// is written. Defaults to `<dir>/.kupu/runs` for new document folders.
    #[arg(long)]
    runs: Option<PathBuf>,
    /// Address to bind. Loopback only unless you know what you are doing: the
    /// server has no auth, it only checks Host/Origin (see `kupu::server`).
    #[arg(long, default_value = "127.0.0.1")]
    host: String,
    #[arg(long, default_value_t = 8791)]
    port: u16,
}

#[derive(Subcommand)]
enum Command {
    /// Assemble the section cards of a board into one markdown document.
    Build(BuildArgs),
}

#[derive(ClapArgs)]
struct BuildArgs {
    /// Folder containing board.json.
    folder: PathBuf,
    /// Output file. Relative paths are resolved from the current directory and
    /// must stay inside the board folder's parent.
    #[arg(long)]
    out: Option<PathBuf>,
    /// Overwrite even when the output was edited manually or is not Kupu's.
    #[arg(long)]
    force: bool,
}

fn normalize_absolute(path: &PathBuf) -> anyhow::Result<PathBuf> {
    let input = if path.is_absolute() {
        path.clone()
    } else {
        std::env::current_dir()?.join(path)
    };
    let mut out = PathBuf::new();
    for component in input.components() {
        match component {
            std::path::Component::Prefix(prefix) => out.push(prefix.as_os_str()),
            std::path::Component::RootDir => out.push(component.as_os_str()),
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                if !out.pop() {
                    anyhow::bail!("path escapes its root: {}", path.display());
                }
            }
            std::path::Component::Normal(part) => out.push(part),
        }
    }
    Ok(out)
}

fn relative_output(root: &PathBuf, out: &PathBuf) -> anyhow::Result<String> {
    let absolute = normalize_absolute(out)?;
    let relative = absolute.strip_prefix(root).with_context(|| {
        format!(
            "output {} must stay inside the board parent {}",
            absolute.display(),
            root.display()
        )
    })?;
    let mut parts = Vec::new();
    for component in relative.components() {
        match component {
            std::path::Component::Normal(part) => parts.push(
                part.to_str()
                    .with_context(|| format!("non-UTF-8 output path {}", absolute.display()))?,
            ),
            _ => anyhow::bail!("output path must name a file: {}", absolute.display()),
        }
    }
    if parts.is_empty() {
        anyhow::bail!("output path must name a file: {}", absolute.display());
    }
    Ok(parts.join("/"))
}

fn run_build(args: BuildArgs) -> anyhow::Result<()> {
    let folder = args
        .folder
        .canonicalize()
        .with_context(|| format!("board folder {}", args.folder.display()))?;
    if !folder.is_dir() {
        anyhow::bail!("{} is not a directory", folder.display());
    }
    let root = folder
        .parent()
        .with_context(|| format!("board folder has no parent: {}", folder.display()))?
        .to_path_buf();
    let board_rel = folder
        .file_name()
        .and_then(|name| name.to_str())
        .with_context(|| format!("board folder name is not UTF-8: {}", folder.display()))?;
    let out = args
        .out
        .as_ref()
        .map(|path| relative_output(&root, path))
        .transpose()?;
    let built = kupu::board::build(&root, board_rel, out.as_deref(), args.force)?;
    println!(
        "built {}  rev {}",
        root.join(&built.out).display(),
        built.rev
    );
    Ok(())
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let args = Args::parse();
    if let Some(Command::Build(build)) = args.command {
        return run_build(build);
    }

    // A missing folder is the normal first run (`--dir ~/notes` before notes
    // exist), not an error: create it and say so. The honest "does not exist"
    // would only ever be hit by a typo, and creating a folder for a typo is
    // cheaper than making everyone mkdir first.
    if !args.dir.exists() {
        std::fs::create_dir_all(&args.dir)
            .with_context(|| format!("creating documents folder {}", args.dir.display()))?;
        println!("created documents folder {}", args.dir.display());
    }
    let docs_root = args
        .dir
        .canonicalize()
        .with_context(|| format!("documents folder {}", args.dir.display()))?;
    if !docs_root.is_dir() {
        anyhow::bail!("{} is not a directory", docs_root.display());
    }
    let runs_root = args.runs.unwrap_or_else(|| {
        let current = docs_root.join(".kupu/runs");
        let legacy = [".zori-md/runs", ".sumi/runs"]
            .map(|p| docs_root.join(p))
            .into_iter()
            .find(|p| p.is_dir());
        match legacy {
            Some(legacy) if !current.exists() => legacy,
            _ => current,
        }
    });
    std::fs::create_dir_all(&runs_root)
        .with_context(|| format!("creating runs root {}", runs_root.display()))?;

    let bind: std::net::SocketAddr = format!("{}:{}", args.host, args.port)
        .parse()
        .with_context(|| format!("bad bind address {}:{}", args.host, args.port))?;

    kupu::server::serve(docs_root, runs_root, bind).await
}
