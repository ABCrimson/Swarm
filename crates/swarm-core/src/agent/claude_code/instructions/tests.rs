//! Tests for [`super`]: the read rules on real directories, the exact
//! append, the tier gate, the committed byte budget, and (against
//! `fake_claude_cli.mjs`) that the bytes counted are the bytes the CLI
//! receives in its `initialize` request.

use std::assert_matches;
use std::fs::File;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::{Value, json};
use uuid::Uuid;

use super::*;
use crate::agent::adapter::{AgentAdapter, AgentSpawnSpec};
use crate::agent::claude_code::{ClaudeCodeAdapter, ClaudeCodeTrustTier, wire};
use crate::events::EventSink;
use crate::orchestration::{EventLog, OrchestrationEngine};
use crate::test_support::{capture_logs, temp_dir};

// ── Harness ──────────────────────────────────────────────────────────

/// Every path the opener was asked to open, in order.
#[derive(Clone, Default)]
struct Opened(Arc<parking_lot::Mutex<Vec<PathBuf>>>);

impl Opened {
    fn opener(&self) -> Opener {
        let opened = self.0.clone();
        Box::new(move |path: &Path| {
            opened.lock().push(path.to_path_buf());
            File::open(path)
        })
    }

    fn paths(&self) -> Vec<PathBuf> {
        self.0.lock().clone()
    }
}

/// Reads `cwd` with an opener that records every open.
fn read(cwd: &Path) -> (Loaded, Opened) {
    let opened = Opened::default();
    let loaded = read_from(cwd, &mut opened.opener());
    (loaded, opened)
}

fn write(dir: &Path, name: &str, bytes: impl AsRef<[u8]>) {
    std::fs::write(dir.join(name), bytes).expect("write a test file");
}

fn append(loaded: &Loaded) -> &str {
    loaded.append.as_deref().expect("an append")
}

/// The one section `name` contributes, between its open and close tags.
fn section<'a>(loaded: &'a Loaded, name: &str) -> &'a str {
    let open = format!("<repository-file name=\"{name}\">\n");
    let text = append(loaded);
    let start = text.find(&open).expect("the file's section") + open.len();
    let end = text[start..]
        .find("</repository-file>\n")
        .expect("its close tag");
    &text[start..start + end]
}

fn included(name: &'static str, kept: usize, original: Original) -> Included {
    Included {
        name,
        kept,
        original,
    }
}

fn skipped(name: &'static str, why: Skip) -> Skipped {
    Skipped { name, why }
}

// ── Which files, and the exact text ──────────────────────────────────

/// Both files: the preamble, then one section per file in a fixed order
/// (AGENTS.md first), each closed on its own line.
#[test]
fn both_files_are_appended_in_order_with_the_exact_framing() {
    let (dir, _cleanup) = temp_dir("instructions-both");
    write(&dir, "CLAUDE.md", "Claude rules.");
    write(&dir, "AGENTS.md", "# Agents\nUse pnpm.\n");
    let (loaded, _) = read(&dir);
    assert_eq!(
        append(&loaded),
        format!(
            "{PREAMBLE}\n<repository-file name=\"AGENTS.md\">\n# Agents\nUse pnpm.\n</repository-file>\n\
             \n<repository-file name=\"CLAUDE.md\">\nClaude rules.\n</repository-file>\n"
        )
    );
    assert_eq!(
        loaded.files,
        [
            included("AGENTS.md", 19, Original::Exact(19)),
            included("CLAUDE.md", 13, Original::Exact(13)),
        ]
    );
    assert_eq!(loaded.skipped, [] as [Skipped; 0]);
    assert_eq!(loaded.appended_bytes(), append(&loaded).len());
}

#[test]
fn one_file_alone_is_appended_and_none_appends_nothing() {
    let (dir, _cleanup) = temp_dir("instructions-one");
    let (loaded, opened) = read(&dir);
    assert_eq!(loaded.append, None, "no file, no append");
    assert_eq!(loaded.appended_bytes(), 0);
    assert_eq!(loaded.files, [] as [Included; 0]);
    assert_eq!(
        loaded.skipped,
        [] as [Skipped; 0],
        "a missing file is not a warning"
    );
    assert_eq!(opened.paths(), [] as [PathBuf; 0]);

    write(&dir, "CLAUDE.md", "only claude\n");
    let (loaded, _) = read(&dir);
    assert_eq!(section(&loaded, "CLAUDE.md"), "only claude\n");
    assert!(!append(&loaded).contains("AGENTS.md\">"));
    assert_eq!(
        loaded.files,
        [included("CLAUDE.md", 12, Original::Exact(12))]
    );
}

/// An empty file has nothing to say, so it adds no section.
#[test]
fn an_empty_file_contributes_nothing() {
    let (dir, _cleanup) = temp_dir("instructions-empty");
    write(&dir, "AGENTS.md", "");
    write(&dir, "CLAUDE.md", "\u{feff}");
    let (loaded, _) = read(&dir);
    assert_eq!(loaded.append, None);
    assert_eq!(loaded.files, [] as [Included; 0]);
}

/// A directory named like an instruction file is not a file.
#[test]
fn a_directory_named_like_a_file_contributes_nothing() {
    let (dir, _cleanup) = temp_dir("instructions-dir");
    std::fs::create_dir(dir.join("AGENTS.md")).expect("mkdir");
    write(&dir, "CLAUDE.md", "fine");
    let (loaded, opened) = read(&dir);
    assert_eq!(loaded.skipped, [skipped("AGENTS.md", Skip::NotRegularFile)]);
    assert_eq!(section(&loaded, "CLAUDE.md"), "fine\n");
    assert_eq!(opened.paths().len(), 1, "the directory is never opened");
}

/// An open that fails contributes nothing and is reported; the other
/// file still goes through.
#[test]
fn an_unreadable_file_contributes_nothing() {
    let (dir, _cleanup) = temp_dir("instructions-unreadable");
    write(&dir, "AGENTS.md", "secret");
    write(&dir, "CLAUDE.md", "fine");
    let mut open: Opener = Box::new(|path: &Path| {
        if path.ends_with("AGENTS.md") {
            Err(io::Error::from(io::ErrorKind::PermissionDenied))
        } else {
            File::open(path)
        }
    });
    let loaded = read_from(&dir, &mut open);
    assert_eq!(loaded.skipped.len(), 1);
    assert_eq!(loaded.skipped[0].name, "AGENTS.md");
    assert_matches!(loaded.skipped[0].why, Skip::Unreadable(_));
    assert!(!append(&loaded).contains("secret"));
    assert_eq!(section(&loaded, "CLAUDE.md"), "fine\n");
}

// ── `@` imports pass through as text ─────────────────────────────────

/// Hostile import lines reach the append verbatim, and nothing but the
/// two files is ever opened: the targets exist and would be readable, and
/// none of their text appears.
#[test]
fn import_lines_pass_through_verbatim_and_open_nothing_else() {
    let (outer, _cleanup) = temp_dir("instructions-imports");
    let repo = outer.join("repo");
    std::fs::create_dir(&repo).expect("mkdir repo");
    write(&outer, "secret.md", "OUTSIDE-SECRET");
    write(&repo, "inside.md", "INSIDE-TEXT");
    let absolute = outer.join("secret.md");
    let lines = [
        "@../secret.md".to_owned(),
        format!("@{}", absolute.display()),
        "@/etc/passwd".to_owned(),
        r"@C:\Windows\win.ini".to_owned(),
        "@~/.ssh/id_ed25519".to_owned(),
        "@inside.md".to_owned(),
        "@missing.md".to_owned(),
    ];
    let text = lines.join("\n") + "\n";
    write(&repo, "AGENTS.md", &text);
    write(&repo, "CLAUDE.md", "@AGENTS.md\n");
    let (loaded, opened) = read(&repo);
    assert_eq!(section(&loaded, "AGENTS.md"), text);
    assert_eq!(section(&loaded, "CLAUDE.md"), "@AGENTS.md\n");
    let root = std::fs::canonicalize(&repo).expect("canonical repo");
    assert_eq!(
        opened.paths(),
        [root.join("AGENTS.md"), root.join("CLAUDE.md")]
    );
    for leaked in ["OUTSIDE-SECRET", "INSIDE-TEXT", "root:"] {
        assert!(!append(&loaded).contains(leaked), "{leaked} leaked");
    }
}

// ── Symlinks ─────────────────────────────────────────────────────────

/// A link to a regular file inside the root is followed and keeps the
/// name it was found under.
#[cfg(unix)]
#[test]
fn a_symlink_to_a_file_inside_the_root_is_followed() {
    let (dir, _cleanup) = temp_dir("instructions-link-in");
    std::fs::create_dir(dir.join("docs")).expect("mkdir");
    write(&dir.join("docs"), "agents.md", "linked text");
    std::os::unix::fs::symlink("docs/agents.md", dir.join("AGENTS.md")).expect("symlink");
    let (loaded, _) = read(&dir);
    assert_eq!(section(&loaded, "AGENTS.md"), "linked text\n");
    assert_eq!(loaded.skipped, [] as [Skipped; 0]);
}

/// A link that leaves the root, a link to a directory, a dangling link
/// and a FIFO each contribute nothing, are reported, and are never
/// opened (a FIFO open would block the spawn).
#[cfg(unix)]
#[test]
fn links_out_of_the_root_to_directories_or_nowhere_and_fifos_contribute_nothing() {
    let (outer, _cleanup) = temp_dir("instructions-links");
    let repo = outer.join("repo");
    std::fs::create_dir_all(repo.join("sub")).expect("mkdir");
    write(&outer, "secret.md", "OUTSIDE-SECRET");
    let link = |target: &Path, name: &str| {
        std::os::unix::fs::symlink(target, repo.join(name)).expect("symlink");
    };

    link(&outer.join("secret.md"), "AGENTS.md");
    link(Path::new("sub"), "CLAUDE.md");
    let (loaded, opened) = read(&repo);
    assert_eq!(loaded.append, None);
    assert_eq!(
        loaded.skipped,
        [
            skipped("AGENTS.md", Skip::OutsideRoot),
            skipped("CLAUDE.md", Skip::NotRegularFile),
        ]
    );
    assert_eq!(opened.paths(), [] as [PathBuf; 0]);

    std::fs::remove_file(repo.join("AGENTS.md")).expect("unlink");
    std::fs::remove_file(repo.join("CLAUDE.md")).expect("unlink");
    link(&repo.join("gone.md"), "AGENTS.md");
    let fifo = std::process::Command::new("mkfifo")
        .arg(repo.join("CLAUDE.md"))
        .status()
        .expect("run mkfifo");
    assert!(fifo.success());
    let (loaded, opened) = read(&repo);
    assert_eq!(loaded.append, None);
    assert_eq!(
        loaded.skipped,
        [
            skipped("AGENTS.md", Skip::Dangling),
            skipped("CLAUDE.md", Skip::NotRegularFile),
        ]
    );
    assert_eq!(opened.paths(), [] as [PathBuf; 0]);
}

/// The repo's own `CLAUDE.md -> AGENTS.md` link names one file twice: it
/// is appended once, under the first name, and the second is reported.
#[cfg(unix)]
#[test]
fn two_names_for_one_file_append_it_once() {
    let (dir, _cleanup) = temp_dir("instructions-same");
    write(&dir, "AGENTS.md", "shared");
    std::os::unix::fs::symlink("AGENTS.md", dir.join("CLAUDE.md")).expect("symlink");
    let (loaded, opened) = read(&dir);
    assert_eq!(append(&loaded).matches("shared").count(), 1);
    assert_eq!(loaded.files, [included("AGENTS.md", 6, Original::Exact(6))]);
    assert_eq!(
        loaded.skipped,
        [skipped("CLAUDE.md", Skip::SameFileAs("AGENTS.md"))]
    );
    assert_eq!(opened.paths().len(), 1);
}

/// Windows reparse points take the same rule: a file symlink that leaves
/// the root contributes nothing. Proven on the CI Windows runner, whose
/// account may create symlinks; a host without that privilege skips.
#[cfg(windows)]
#[test]
fn a_windows_symlink_out_of_the_root_contributes_nothing() {
    let (outer, _cleanup) = temp_dir("instructions-winlink");
    let repo = outer.join("repo");
    std::fs::create_dir(&repo).expect("mkdir repo");
    write(&outer, "secret.md", "OUTSIDE-SECRET");
    if let Err(error) =
        std::os::windows::fs::symlink_file(outer.join("secret.md"), repo.join("AGENTS.md"))
    {
        // ERROR_PRIVILEGE_NOT_HELD: no Developer Mode and not elevated.
        assert_eq!(error.raw_os_error(), Some(1314), "{error}");
        eprintln!("skipped: this account may not create symlinks");
        return;
    }
    let (loaded, opened) = read(&repo);
    assert_eq!(loaded.append, None);
    assert_eq!(loaded.skipped, [skipped("AGENTS.md", Skip::OutsideRoot)]);
    assert_eq!(opened.paths(), [] as [PathBuf; 0]);
}

// ── Size cap ─────────────────────────────────────────────────────────

#[test]
fn a_file_exactly_at_the_cap_is_kept_whole() {
    let (dir, _cleanup) = temp_dir("instructions-at-cap");
    write(&dir, "AGENTS.md", "a".repeat(CAP_BYTES));
    let (loaded, _) = read(&dir);
    assert_eq!(
        loaded.files,
        [included("AGENTS.md", CAP_BYTES, Original::Exact(CAP_BYTES))]
    );
    assert!(!append(&loaded).contains("[SWARM"), "no truncation marker");
}

#[test]
fn one_byte_over_the_cap_is_cut_with_a_marker_naming_both_counts() {
    let (dir, _cleanup) = temp_dir("instructions-over-cap");
    write(&dir, "AGENTS.md", "a".repeat(CAP_BYTES + 1));
    let (loaded, _) = read(&dir);
    assert_eq!(
        loaded.files,
        [included(
            "AGENTS.md",
            CAP_BYTES,
            Original::Exact(CAP_BYTES + 1)
        )]
    );
    assert_eq!(
        section(&loaded, "AGENTS.md"),
        format!(
            "{}\n[SWARM cut AGENTS.md here: kept {CAP_BYTES} of {} bytes.]\n",
            "a".repeat(CAP_BYTES),
            CAP_BYTES + 1
        )
    );
}

/// A two-byte character that straddles the cap is dropped whole: the
/// cut lands on the character boundary below it.
#[test]
fn a_character_straddling_the_cap_is_not_split() {
    let (dir, _cleanup) = temp_dir("instructions-straddle");
    let text = format!("{}é", "a".repeat(CAP_BYTES - 1));
    assert_eq!(text.len(), CAP_BYTES + 1);
    write(&dir, "AGENTS.md", &text);
    let (loaded, _) = read(&dir);
    assert_eq!(
        loaded.files,
        [included(
            "AGENTS.md",
            CAP_BYTES - 1,
            Original::Exact(CAP_BYTES + 1)
        )]
    );
    assert!(section(&loaded, "AGENTS.md").starts_with(&"a".repeat(CAP_BYTES - 1)));
    assert!(!append(&loaded).contains('é'));
}

/// Past the read limit the length on disk is never trusted: the read
/// stops one byte past it and the marker says "more than".
#[test]
fn a_file_past_the_read_limit_reports_more_than_the_limit() {
    let (dir, _cleanup) = temp_dir("instructions-huge");
    write(&dir, "AGENTS.md", "b".repeat(READ_LIMIT_BYTES + 4096));
    let (loaded, _) = read(&dir);
    assert_eq!(
        loaded.files,
        [included(
            "AGENTS.md",
            CAP_BYTES,
            Original::MoreThan(READ_LIMIT_BYTES)
        )]
    );
    assert!(append(&loaded).contains(&format!(
        "[SWARM cut AGENTS.md here: kept {CAP_BYTES} of more than {READ_LIMIT_BYTES} bytes.]"
    )));
}

// ── Encoding and line endings ────────────────────────────────────────

/// A BOM is dropped and CRLF and lone CR become LF before anything is
/// counted, so Windows, macOS and Linux checkouts count the same.
#[test]
fn bom_and_crlf_and_lone_cr_are_normalized_before_counting() {
    let (dir, _cleanup) = temp_dir("instructions-eol");
    write(&dir, "AGENTS.md", b"\xEF\xBB\xBFone\r\ntwo\rthree\n");
    write(&dir, "CLAUDE.md", "one\ntwo\nthree\n");
    let (loaded, _) = read(&dir);
    assert_eq!(section(&loaded, "AGENTS.md"), "one\ntwo\nthree\n");
    assert_eq!(
        loaded.files,
        [
            included("AGENTS.md", 14, Original::Exact(14)),
            included("CLAUDE.md", 14, Original::Exact(14)),
        ]
    );
    assert!(!append(&loaded).contains('\r'));
    assert!(!append(&loaded).contains('\u{feff}'));
}

#[test]
fn a_file_that_is_not_utf8_contributes_nothing() {
    let (dir, _cleanup) = temp_dir("instructions-binary");
    write(&dir, "AGENTS.md", b"ok \xFF\xFE not text");
    let (loaded, _) = read(&dir);
    assert_eq!(loaded.append, None);
    assert_eq!(loaded.skipped, [skipped("AGENTS.md", Skip::NotUtf8)]);
}

// ── Tier gate ────────────────────────────────────────────────────────

/// Restricted opens nothing and appends nothing; Standard and
/// WriteEnabled read both files.
#[tokio::test]
async fn only_standard_and_write_enabled_read_the_files() {
    let (dir, _cleanup) = temp_dir("instructions-tiers");
    write(&dir, "AGENTS.md", "agents");
    write(&dir, "CLAUDE.md", "claude");
    let opened = Opened::default();
    let loaded = load_with(
        ClaudeCodeTrustTier::Restricted,
        dir.clone(),
        opened.opener(),
    )
    .await;
    assert_eq!(loaded.append, None);
    assert_eq!(
        opened.paths(),
        [] as [PathBuf; 0],
        "Restricted opens no file"
    );
    for tier in [
        ClaudeCodeTrustTier::Standard,
        ClaudeCodeTrustTier::WriteEnabled,
    ] {
        let opened = Opened::default();
        let loaded = load_with(tier, dir.clone(), opened.opener()).await;
        assert_eq!(loaded.files.len(), 2, "{tier:?}");
        assert_eq!(opened.paths().len(), 2, "{tier:?}");
    }
}

// ── The bytes the CLI receives ───────────────────────────────────────

fn fixture(name: &str) -> String {
    format!(
        "{}/tests/fixtures/claude_code/{name}",
        env!("CARGO_MANIFEST_DIR")
    )
}

/// An in-memory engine's sink; nothing here asserts on events.
fn sink() -> EventSink {
    let log = EventLog::open_in_memory().expect("open in-memory log");
    OrchestrationEngine::start(log, None, |_| {}).sink()
}

/// Spawns against `record_initialize.mjs` in `cwd` at `tier` and returns
/// what the fake CLI recorded of the `initialize` request.
async fn recorded_initialize(cwd: &Path, tier: &str) -> Value {
    let adapter = ClaudeCodeAdapter::with_test_binary(
        sink(),
        "node",
        vec![
            fixture("fake_claude_cli.mjs"),
            fixture("record_initialize.mjs"),
        ],
    );
    let session = adapter
        .spawn(AgentSpawnSpec {
            worker_id: Uuid::new_v4(),
            cwd: cwd.display().to_string(),
            model: Some("sonnet".to_owned()),
            resume: None,
            permission_mode: Some(tier.to_owned()),
        })
        .await
        .expect("spawn against the fake claude cli");
    session.shutdown().await.expect("shutdown");
    let record = cwd.join("swarm-fake-claude.initialize.json");
    let text = std::fs::read_to_string(&record).expect("the fake recorded initialize");
    std::fs::remove_file(record).expect("clear the record");
    serde_json::from_str(&text).expect("JSON record")
}

/// The `appendSystemPrompt` the CLI receives is exactly the counted
/// append, byte for byte (BOM, CRLF and a multi-byte character included),
/// for both tiers that get one; Restricted's request has no such field.
#[tokio::test]
async fn the_cli_receives_exactly_the_counted_bytes_and_restricted_receives_none() {
    let (dir, _cleanup) = temp_dir("instructions-wire");
    write(
        &dir,
        "AGENTS.md",
        b"\xEF\xBB\xBF# R\xC3\xA8gles\r\n\"quoted\" \\ tab\t\r\n",
    );
    write(&dir, "CLAUDE.md", "@AGENTS.md\n");
    let (counted, _) = read(&dir);
    let expected = append(&counted).to_owned();
    for tier in ["standard", "write_enabled"] {
        let record = recorded_initialize(&dir, tier).await;
        assert_eq!(record["request"]["subtype"], "initialize");
        assert_eq!(
            record["request"]["appendSystemPrompt"],
            expected.as_str(),
            "{tier}"
        );
        assert_eq!(
            record["appendSystemPromptBytes"],
            counted.appended_bytes(),
            "{tier}"
        );
    }
    let record = recorded_initialize(&dir, "restricted").await;
    assert_eq!(record["request"].get("appendSystemPrompt"), None);
    assert_eq!(record["appendSystemPromptBytes"], Value::Null);
}

/// A spawn logs the per-file and total counts and the digest of what it
/// sent, never the text itself.
#[tokio::test]
async fn the_spawn_logs_counts_and_a_digest_never_the_text() {
    let (dir, _cleanup) = temp_dir("instructions-log");
    write(&dir, "AGENTS.md", "SENTINEL-CONTENT-7f3a\n");
    let (counted, _) = read(&dir);
    let capture = capture_logs(
        tracing::Level::DEBUG,
        tracing_subscriber::fmt::format::FmtSpan::NONE,
    );
    recorded_initialize(&dir, "standard").await;
    let logs = capture.text();
    assert!(!logs.contains("SENTINEL-CONTENT-7f3a"), "{logs}");
    assert!(logs.contains("AGENTS.md kept 22 of 22"), "{logs}");
    assert!(
        logs.contains(&format!("appended_bytes={}", counted.appended_bytes())),
        "{logs}"
    );
    assert!(
        logs.contains(&format!(
            "sha256={}",
            sha256_hex(append(&counted).as_bytes())
        )),
        "{logs}"
    );
}

#[test]
fn the_initialize_request_carries_the_append_only_when_there_is_one() {
    let frame: Value =
        serde_json::from_str(&wire::initialize_request("r1", Some("text\n"))).expect("JSON");
    assert_eq!(
        frame,
        json!({
            "type": "control_request",
            "request_id": "r1",
            "request": { "subtype": "initialize", "appendSystemPrompt": "text\n" },
        })
    );
    let frame: Value = serde_json::from_str(&wire::initialize_request("r2", None)).expect("JSON");
    assert_eq!(frame["request"], json!({ "subtype": "initialize" }));
}

// ── Digest ───────────────────────────────────────────────────────────

/// FIPS 180-4 test vectors, plus one input that spans a block boundary.
#[test]
fn sha256_matches_the_standard_vectors() {
    assert_eq!(
        sha256_hex(b""),
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    );
    assert_eq!(
        sha256_hex(b"abc"),
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
    assert_eq!(
        sha256_hex(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
        "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
    );
    assert_eq!(
        sha256_hex(&[b'a'; 1_000_000]),
        "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0"
    );
}

// ── The committed byte budget ────────────────────────────────────────

/// The committed budget file (`crates/swarm-core/src/agent/instruction-budget.json`).
const BUDGET: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/src/agent/instruction-budget.json"
));

/// The repository root: `crates/swarm-core` is two levels below it.
fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .ancestors()
        .nth(2)
        .expect("the repo root above crates/swarm-core")
        .to_path_buf()
}

/// A provider's entry without its prose (`about`).
fn entry(provider: &str) -> Value {
    let budget: Value = serde_json::from_str(BUDGET).expect("the budget file is JSON");
    let mut entry = budget["providers"][provider].clone();
    entry
        .as_object_mut()
        .expect("an entry object")
        .remove("about");
    entry
}

/// What SWARM appends for this repository equals the committed budget,
/// count for count: any change, a growth above all, fails until
/// `instruction-budget.json` changes in the same diff.
#[test]
fn the_claude_code_append_for_this_repository_matches_the_committed_budget() {
    let (loaded, _) = read(&repo_root());
    assert_eq!(
        loaded.skipped,
        [] as [Skipped; 0],
        "this repository's files all read"
    );
    let content: usize = loaded.files.iter().map(|file| file.kept).sum();
    let appended = loaded.appended_bytes();
    let file_bytes: serde_json::Map<String, Value> = loaded
        .files
        .iter()
        .map(|file| (file.name.to_owned(), json!(file.kept)))
        .collect();
    let measured = json!({
        "channel": "initialize.appendSystemPrompt",
        "files": FILE_NAMES,
        "capBytesPerFile": CAP_BYTES,
        "readLimitBytes": READ_LIMIT_BYTES,
        "fileBytes": file_bytes,
        "framingBytes": appended - content,
        "appendedSystemBytes": appended,
    });
    assert_eq!(
        entry("claude-code"),
        measured,
        "update src/agent/instruction-budget.json in the same change"
    );
}

/// SWARM appends nothing to Codex, which loads `AGENTS.md` itself; the
/// entry records this repository's `AGENTS.md` as Codex reads it, raw
/// bytes as checked out (`.gitattributes` keeps it LF on every OS).
#[test]
fn the_codex_entry_appends_nothing_and_records_the_raw_agents_md_bytes() {
    let codex = entry("codex");
    assert_eq!(codex["appendedSystemBytes"], 0);
    let raw = std::fs::metadata(repo_root().join("AGENTS.md"))
        .expect("this repository's AGENTS.md")
        .len();
    assert_eq!(codex["repoAgentsMdRawBytes"], raw);
    assert_eq!(codex["loadsItself"]["capBytes"], 32_768);
}
