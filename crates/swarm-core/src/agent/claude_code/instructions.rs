//! The repository's own instructions for Standard and WriteEnabled
//! workers: `<cwd>/AGENTS.md` and `<cwd>/CLAUDE.md`, read by SWARM and
//! sent to the CLI as the `initialize` request's `appendSystemPrompt`
//! (ADR-0038, amendment of 2026-12-01).
//!
//! Sessions load no settings source (`--setting-sources ""`), so the CLI
//! itself loads neither file (nor `.claude/rules` or `.claude/skills`,
//! which stay unloaded). SWARM reads exactly the two names in the spawn's
//! working directory, the worker's worktree root when it is isolated: no
//! walk up the tree, and `@path` import lines pass through as text, so
//! nothing else is ever opened. Restricted workers and the probe get
//! nothing, and no file is opened for them.
//!
//! Why the `initialize` field and not a flag: both the minimum supported
//! CLI (2.1.318) and 2.1.333 declare `appendSystemPrompt` on the
//! `initialize` request's schema and let it replace the
//! `--append-system-prompt` value (read in both binaries, 2026-12-01). A
//! flag would put up to about 66 KiB on a command line Windows caps at
//! 32,767 characters, beside the inline `--settings`; a
//! `--append-system-prompt-file` would need a private file. On stdin the
//! bytes counted are exactly the bytes sent, and nothing is left on disk
//! when a spawn is dropped. With `--system-prompt-snapshot` on (the
//! CLI's default), a resumed conversation keeps the prompt recorded on
//! its first request until it is compacted, so the text a resume sends
//! does not replace it.
//!
//! The read rules, per file:
//!
//! - A missing file contributes nothing, silently. A symlink (or Windows
//!   reparse point) is followed only when its target is a regular file
//!   inside the canonical working directory; a target outside it, a
//!   directory, FIFO or device, a dangling link, an unreadable file and a
//!   file that is not UTF-8 each contribute nothing and are logged. Two
//!   names for one file append it once.
//! - At most [`READ_LIMIT_BYTES`] are read (the read stops one byte past
//!   it: the length a file reports cannot be trusted), on the blocking
//!   pool, within [`READ_TIMEOUT`].
//! - A leading UTF-8 BOM is dropped and CRLF and lone CR become LF before
//!   anything is counted, so a Windows, macOS and Linux checkout of one
//!   commit count the same bytes.
//! - Past [`CAP_BYTES`] the text is cut at the character boundary at or
//!   below it, and the file's section ends with a marker line naming the
//!   file and the kept and original byte counts (a warning is logged): a
//!   worker is never refused over a docs file, and the cut stays visible.
//!   [`CAP_BYTES`] matches Codex's default `project_doc_max_bytes`.
//!
//! The append's size is committed per provider CLI in
//! `crates/swarm-core/src/agent/instruction-budget.json`; a test measures
//! this repository's own files and fails when a count changes unless that
//! file changes in the same diff. At spawn, a `tracing` info line records
//! per-file byte counts, the total and a SHA-256 of the append
//! ([`sha256_hex`]); the text itself is never logged, and no event
//! carries any of it.

#[cfg(test)]
mod tests;

use std::fs::File;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::time::Duration;

use sha2::{Digest, Sha256};
use uuid::Uuid;

use super::ClaudeCodeTrustTier;

/// The SHA-256 of `bytes` as 64 lowercase hex digits, for the spawn's log
/// line: an operator can match it against a `sha256sum` of the text.
pub(super) fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<Vec<_>>()
        .concat()
}

/// The files read, in the order their sections appear.
pub(super) const FILE_NAMES: [&str; 2] = ["AGENTS.md", "CLAUDE.md"];

/// Most bytes of one file's (normalized) text that are appended: Codex's
/// default `project_doc_max_bytes` (32768, codex-cli 0.174.0-alpha.14).
pub(super) const CAP_BYTES: usize = 32 * 1024;

/// Most bytes of one file that are read. The original size in a cut
/// file's marker is exact up to here and "more than" this past it.
pub(super) const READ_LIMIT_BYTES: usize = 1024 * 1024;

/// Bound on reading both files. A file swapped for a FIFO between the
/// check and the open blocks its blocking-pool thread; the spawn goes on
/// without an append rather than wait with it.
#[cfg(not(test))]
const READ_TIMEOUT: Duration = Duration::from_secs(5);
#[cfg(test)]
const READ_TIMEOUT: Duration = Duration::from_secs(2);

/// The first line of every append.
pub(super) const PREAMBLE: &str = "The sections below hold this repository's own instruction \
files (AGENTS.md, CLAUDE.md), read by SWARM from the session's working directory when the \
session started. Lines that start with @ are shown as written; no import is followed.\n";

/// The size of one file's text before any cut.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Original {
    /// Its normalized text was this many bytes.
    Exact(usize),
    /// It was longer than this many bytes on disk (the read limit).
    MoreThan(usize),
}

/// One file that contributed a section.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Included {
    pub(super) name: &'static str,
    /// Bytes of its text in the append, the cut included.
    pub(super) kept: usize,
    pub(super) original: Original,
}

impl Included {
    fn cut(&self) -> bool {
        self.original != Original::Exact(self.kept)
    }
}

/// Why a file that exists contributed nothing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum Skip {
    /// It resolves outside the working directory.
    OutsideRoot,
    /// It resolves to a directory, FIFO, device or socket.
    NotRegularFile,
    /// It is a link whose target does not exist.
    Dangling,
    /// Resolving, opening or reading it failed (the error text).
    Unreadable(String),
    /// Its bytes are not UTF-8.
    NotUtf8,
    /// It is the same file as this earlier name, appended once.
    SameFileAs(&'static str),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Skipped {
    pub(super) name: &'static str,
    pub(super) why: Skip,
}

/// What one spawn appends, and why any file contributed nothing.
#[derive(Debug, Default)]
pub(super) struct Loaded {
    /// The `appendSystemPrompt` text; `None` when no file contributed.
    pub(super) append: Option<String>,
    pub(super) files: Vec<Included>,
    pub(super) skipped: Vec<Skipped>,
}

impl Loaded {
    /// The UTF-8 bytes of the append: what the CLI receives.
    pub(super) fn appended_bytes(&self) -> usize {
        self.append.as_ref().map_or(0, String::len)
    }

    /// Logs each skipped and cut file as a warning (a second name for one
    /// file at info), naming it by its path under `cwd`.
    fn log_problems(&self, cwd: &Path) {
        for Skipped { name, why } in &self.skipped {
            let path = cwd.join(name);
            match why {
                Skip::SameFileAs(first) => {
                    tracing::info!(path = %path.display(), same_as = first, "claude code: repository instruction file names the same file as another; appended once");
                }
                Skip::Unreadable(error) => {
                    tracing::warn!(path = %path.display(), %error, "claude code: repository instruction file is unreadable; not appended");
                }
                other => {
                    tracing::warn!(path = %path.display(), reason = ?other, "claude code: repository instruction file is not a regular UTF-8 file inside the working directory; not appended");
                }
            }
        }
        for file in self.files.iter().filter(|file| file.cut()) {
            tracing::warn!(path = %cwd.join(file.name).display(), kept = file.kept, original = %original_text(file.original), "claude code: repository instruction file is over the size cap; the append keeps its start");
        }
    }

    /// The spawn's one info line about what it sent: per-file counts,
    /// the total and the append's SHA-256, never its text.
    pub(super) fn log_delivered(&self, worker_id: Uuid) {
        let Some(append) = &self.append else {
            tracing::debug!(%worker_id, "claude code: no repository instructions appended");
            return;
        };
        let files = self
            .files
            .iter()
            .map(|file| {
                format!(
                    "{} kept {} of {}",
                    file.name,
                    file.kept,
                    original_text(file.original)
                )
            })
            .collect::<Vec<_>>()
            .join(", ");
        tracing::info!(
            %worker_id,
            files,
            appended_bytes = self.appended_bytes(),
            sha256 = %sha256_hex(append.as_bytes()),
            "claude code: repository instructions appended to the system prompt"
        );
    }
}

fn original_text(original: Original) -> String {
    match original {
        Original::Exact(bytes) => bytes.to_string(),
        Original::MoreThan(bytes) => format!("more than {bytes}"),
    }
}

/// Opens a resolved file for reading: `File::open`, or a test's
/// recording stand-in.
pub(super) type Opener = Box<dyn FnMut(&Path) -> io::Result<File> + Send>;

/// The append for a session at `tier` in `cwd` (see the module doc).
pub(super) async fn load(tier: ClaudeCodeTrustTier, cwd: &Path) -> Loaded {
    load_with(tier, cwd.to_path_buf(), Box::new(|path| File::open(path))).await
}

/// [`load`] through `open`. Restricted returns at once, before any file
/// system call.
pub(super) async fn load_with(tier: ClaudeCodeTrustTier, cwd: PathBuf, mut open: Opener) -> Loaded {
    if tier == ClaudeCodeTrustTier::Restricted {
        return Loaded::default();
    }
    let root = cwd.clone();
    let read = tokio::task::spawn_blocking(move || read_from(&root, &mut open));
    let loaded = match tokio::time::timeout(READ_TIMEOUT, read).await {
        Ok(Ok(loaded)) => loaded,
        Ok(Err(error)) => {
            tracing::warn!(cwd = %cwd.display(), %error, "claude code: reading the repository instructions failed; none appended");
            return Loaded::default();
        }
        Err(_elapsed) => {
            tracing::warn!(cwd = %cwd.display(), "claude code: reading the repository instructions timed out; none appended");
            return Loaded::default();
        }
    };
    loaded.log_problems(&cwd);
    loaded
}

/// Reads [`FILE_NAMES`] in `cwd` under the module doc's rules and builds
/// the append. Blocking: run it on the blocking pool.
pub(super) fn read_from(cwd: &Path, open: &mut Opener) -> Loaded {
    let mut loaded = Loaded::default();
    let root = match std::fs::canonicalize(cwd) {
        Ok(root) => root,
        Err(error) => {
            loaded.skipped = FILE_NAMES
                .map(|name| Skipped {
                    name,
                    why: Skip::Unreadable(error.to_string()),
                })
                .into();
            return loaded;
        }
    };
    let mut seen: Vec<(PathBuf, &'static str)> = Vec::new();
    let mut sections = String::new();
    for name in FILE_NAMES {
        let read = match read_one(&root, cwd, name, &mut seen, open) {
            Ok(Some(read)) => read,
            Ok(None) => continue,
            Err(why) => {
                loaded.skipped.push(Skipped { name, why });
                continue;
            }
        };
        let Some(mut text) = decode(&read.bytes, read.overflowed) else {
            loaded.skipped.push(Skipped {
                name,
                why: Skip::NotUtf8,
            });
            continue;
        };
        if text.is_empty() {
            continue;
        }
        let original = if read.overflowed {
            Original::MoreThan(READ_LIMIT_BYTES)
        } else {
            Original::Exact(text.len())
        };
        text.truncate(text.floor_char_boundary(CAP_BYTES));
        let file = Included {
            name,
            kept: text.len(),
            original,
        };
        push_section(&mut sections, &file, &text);
        loaded.files.push(file);
    }
    if !sections.is_empty() {
        loaded.append = Some(format!("{PREAMBLE}{sections}"));
    }
    loaded
}

/// The first [`READ_LIMIT_BYTES`] (at most) of one file's raw bytes, and
/// whether the file held more.
struct RawRead {
    bytes: Vec<u8>,
    overflowed: bool,
}

/// Resolves, checks and reads `<cwd>/<name>`: `Ok(None)` when it does
/// not exist, `Err` when it exists but may not be used. `seen` holds the
/// resolved paths already read, so a second name for one file is skipped.
fn read_one(
    root: &Path,
    cwd: &Path,
    name: &'static str,
    seen: &mut Vec<(PathBuf, &'static str)>,
    open: &mut Opener,
) -> Result<Option<RawRead>, Skip> {
    let path = cwd.join(name);
    let unreadable = |error: io::Error| Skip::Unreadable(error.to_string());
    match std::fs::symlink_metadata(&path) {
        Ok(_) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(unreadable(error)),
    }
    let target = match std::fs::canonicalize(&path) {
        Ok(target) => target,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Err(Skip::Dangling),
        Err(error) => return Err(unreadable(error)),
    };
    if !target.starts_with(root) {
        return Err(Skip::OutsideRoot);
    }
    if !std::fs::metadata(&target).map_err(unreadable)?.is_file() {
        return Err(Skip::NotRegularFile);
    }
    if let Some((_, first)) = seen.iter().find(|(read, _)| *read == target) {
        return Err(Skip::SameFileAs(first));
    }
    let file = open(&target).map_err(unreadable)?;
    // The handle is checked again: the path may have been swapped for a
    // device since the check above.
    if !file.metadata().map_err(unreadable)?.is_file() {
        return Err(Skip::NotRegularFile);
    }
    let mut bytes = Vec::new();
    let limit = u64::try_from(READ_LIMIT_BYTES).unwrap_or(u64::MAX);
    file.take(limit.saturating_add(1))
        .read_to_end(&mut bytes)
        .map_err(unreadable)?;
    let overflowed = bytes.len() > READ_LIMIT_BYTES;
    bytes.truncate(READ_LIMIT_BYTES);
    seen.push((target, name));
    Ok(Some(RawRead { bytes, overflowed }))
}

/// The file's text with a leading BOM dropped and every CRLF and lone CR
/// turned into LF, or `None` when it is not UTF-8. A read cut at the
/// limit may end inside a character; that partial character is dropped.
fn decode(bytes: &[u8], overflowed: bool) -> Option<String> {
    let bytes = bytes.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(bytes);
    let text = match std::str::from_utf8(bytes) {
        Ok(text) => text,
        Err(error) if overflowed && error.error_len().is_none() => {
            std::str::from_utf8(&bytes[..error.valid_up_to()]).ok()?
        }
        Err(_) => return None,
    };
    Some(text.replace("\r\n", "\n").replace('\r', "\n"))
}

/// Appends `file`'s section: a blank line, its open tag, its text ending
/// in a newline, the cut marker when it was cut, and its close tag.
fn push_section(sections: &mut String, file: &Included, text: &str) {
    sections.push_str(&format!("\n<repository-file name=\"{}\">\n", file.name));
    sections.push_str(text);
    if !text.ends_with('\n') {
        sections.push('\n');
    }
    if file.cut() {
        sections.push_str(&format!(
            "[SWARM cut {} here: kept {} of {} bytes.]\n",
            file.name,
            file.kept,
            original_text(file.original)
        ));
    }
    sections.push_str("</repository-file>\n");
}
