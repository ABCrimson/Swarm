//! `ClaudeCodeAdapter`: the [`AgentAdapter`]/[`AgentSession`] pair that
//! drives the `claude` CLI's `stream-json` protocol over piped stdio
//! ([`crate::worker::proc::spawn_piped`]).
//!
//! Verified against `claude` 2.1.280 and 2.1.281 (live traces) and
//! `@anthropic-ai/claude-agent-sdk` 0.3.280's protocol types; the oldest
//! CLI it drives is `MIN_CLI_VERSION`. The wire types live in `wire`;
//! the trust-tier mapping, argv, child environment and capabilities in `tier`;
//! the child process and handshake in `process`; the repository's
//! `AGENTS.md` and `CLAUDE.md`, appended to the system prompt, in
//! `instructions`; the shared session state in `state`; teardown in
//! `teardown`; and the reader task's frame
//! handlers in `reader`. This file holds the constants, the adapter and
//! the session. The unit tests
//! drive a fake CLI (`tests/fixtures/claude_code/fake_claude_cli.mjs`)
//! that plays one scenario module per test with the real CLI's ordering.
//!
//! ## One process per session
//!
//! A single `claude -p --input-format stream-json` process serves every
//! turn of a session: each user message written to its stdin runs as one
//! turn, with its own `system/init` and exactly one terminal `result`
//! line, while `session_id` and the conversation carry over.
//! [`ClaudeCodeSession::send_turn`] therefore writes to the same stdin
//! every time; `--resume` only rehydrates a session whose process is
//! gone.
//!
//! ## Handshake
//!
//! The CLI writes nothing to stdout until it receives input — not even
//! `system/init`, which it emits per turn, after that turn's user
//! message. [`ClaudeCodeAdapter::spawn`] therefore opens every session
//! with the `initialize` control request and waits (bounded by
//! `HANDSHAKE_TIMEOUT`) for its `control_response`, which costs no API
//! call and reports the resolved models, the account, and the active
//! permission mode. A CLI that fails to start (a `--resume` of an
//! unknown session, an unknown flag) answers with a `result` line or
//! exits instead; both fail the spawn and the child is reaped.
//! [`ClaudeCodeAdapter::probe`] runs the same handshake plus
//! `get_binary_version` in a throwaway process, in a fresh private
//! directory it removes afterwards.
//!
//! ## Turn ownership
//!
//! The CLI can run turns Swarm never asked for: a background task's
//! completion notice, a scheduled wake-up, a resumed session's unfinished
//! work. Their frames must not be pinned on a Swarm turn. Every prompt is
//! therefore written with the Swarm turn id as its `uuid`, which the CLI
//! echoes back (`command_lifecycle.command_uuid`, and `user_message_uuid`
//! on the turn's first stream event, first assistant message and
//! `result`). A turn is *queued* from `send_turn` until the CLI starts
//! it (`command_lifecycle` `started`, or an echoing frame; on a CLI
//! without `msg_lifecycle_v1`, its `system/init`), and only a started
//! turn receives deltas, blocks, tool calls and permission requests. A
//! frame that names another message never belongs to it. A `result` settles the in-flight turn when it echoes that turn's id, or
//! when it echoes nothing while the turn is running (a zeroed crash
//! result); anything else belongs to work Swarm did not start and is
//! dropped. The log says that a turn started (`agent_turn_dispatched`) once
//! the CLI is shown to have its message: the write of the message ended, a
//! frame named it or belongs to the running turn, or teardown finds it
//! written. The write proves only that the pipe took a short message, so for
//! a CLI that hangs the start says "written to the CLI", not "read by it".
//! Every event of the turn carries the seq of the message as its cause. What would start a later turn is switched off for the child:
//! background tasks (`DISABLE_BACKGROUND_TASKS_ENV`) and scheduled
//! prompts (`DISABLE_CRON_ENV`) by environment, `Monitor` and
//! `ScheduleWakeup` by the deny list, and workflows and messages from
//! other sessions by the inline settings. Subagents therefore run inside
//! the turn that launched them; their frames carry a
//! `parent_tool_use_id` and are kept out of the top-level transcript.
//!
//! ## Permissions: trust tier at spawn, human in the loop mid-turn
//!
//! A session loads no settings file (`--setting-sources ""`): its only
//! settings are inline, and a repo's `.claude/settings.json` contributes
//! nothing but its `permissions.deny` strings, appended to the tier's
//! deny list. Standard and WriteEnabled sessions also receive the
//! working directory's `AGENTS.md` and `CLAUDE.md` as the `initialize`
//! request's `appendSystemPrompt` (`instructions`); Restricted sessions
//! and the probe receive neither. A spawn refuses a working directory that is not an
//! absolute, existing directory, and starts the `claude` executable
//! found in an absolute `PATH` entry, cached from the last probe.
//! A [`TrustTier`](crate::agent::adapter::TrustTier) fixes the permission
//! mode, the settings deny list, and (Restricted only) `--restricted` at
//! spawn. Every tier's deny list refuses the CLI's
//! worktree tools (`EnterWorktree`, `ExitWorktree`)
//! and any Agent call that sets `isolation` (`Agent(isolation:*)`), so a
//! worker's only checkout is the worktree Swarm gave it, and the tools
//! that reach other sessions (`SendMessage`, `ListAgents`). Everything the
//! tier neither allows nor denies is asked of the host:
//! `--permission-prompt-tool stdio` makes the CLI send a `can_use_tool`
//! control request and block until it is answered. The session surfaces
//! each one as a pending `agent_permission_request` (no suggested
//! decision) and answers it from [`AgentSession::respond_permission`];
//! an ask nobody answers is denied after `PERMISSION_DECISION_TIMEOUT`.
//! Every ask leaves one `agent_permission_resolved` that names who or what
//! ended it, before its turn settles. An answer counts once it is written,
//! and the reply to whoever gave it says what that row says.
//! An ask flagged `requires_user_interaction` (the tool's approval card
//! is where the user answers, e.g. `AskUserQuestion`) is denied at once
//! and reported as a denial: a one-tap Allow would pass it through
//! unanswered.
//! Denials the CLI decides on its own (the deny list, `dontAsk`, the
//! redirection guard) are reported with `suggested_decision: Deny` from
//! `system/permission_denied`, reconciled against the authoritative
//! `result.permission_denials`. Permission gating never rests on
//! `allowedTools`, which widens what runs unasked rather than narrowing
//! it (Condition C, [`PermissionDecision`]).
//!
//! ## Cancel and teardown
//!
//! [`AgentSession::cancel`] sends the `interrupt` control request; the
//! CLI aborts the turn and writes its `result` (`terminal_reason:
//! "aborted_streaming"`), which settles the turn as "Turn Cancelled",
//! and the session stays usable. Only when the CLI does not accept the
//! interrupt within `INTERRUPT_ACK_TIMEOUT`, or writes no receipt within
//! `INTERRUPT_GRACE` after accepting it, is the process killed. Teardown
//! runs exactly once, in its own task: an idle session closes stdin and
//! lets the CLI exit (it saves the session's totals on the way out), a
//! busy one is killed. The CLI works on until it is dead, so teardown then
//! reads its output to the end: what it still did is in the log, and a
//! `result` it still wrote settles the turn. Only a turn that has none by
//! then gets a synthesized settlement (Condition B,
//! [`AgentSession::shutdown`]). A turn that a person stopped, by cancel or
//! shutdown, settles with `cancelled`; one whose CLI died does not, and
//! neither does one that ended well before the stop took hold.
//! An interrupted CLI writes the text it was in the middle of as an `assistant`
//! message, before its `result`. One that dies, is killed or gives up does not,
//! so the session keeps what the open block streamed, up to a bound, and writes
//! it as a `partial` block before the settle. An app close
//! that cannot wait for the teardown ends what is open itself
//! ([`AgentSession::end_in_log`]).

mod instructions;
mod process;
mod reader;
mod state;
mod teardown;
mod tier;
mod wire;

#[cfg(test)]
mod tests;

use std::collections::HashMap;
use std::collections::hash_map::Entry;
use std::ffi::OsString;
use std::mem::DropGuard;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use tokio::sync::{Notify, oneshot, watch};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use self::process::{HandshakeError, Process, handshake, resolve_program};
use self::reader::{run_reader, watch_framer_errors};
use self::state::{Inner, Shared, Status, Stop, TurnState};
use self::teardown::{end_in_log, teardown};
use self::tier::{
    accepted_permission_modes, build_claude_flags, cap_repo_deny, claude_code_capabilities,
    parse_trust_tier, probe_flags, repo_deny_entries,
};
use self::wire::{ControlResponse, SignIn};
use crate::agent::adapter::{
    AgentAdapter, AgentSession, AgentSessionSnapshot, AgentSpawnSpec, BoxFuture, Capabilities,
    ExitSummary, OpenTurn, PermissionDecision, PermissionId, ProbeReport, ProviderId, SessionKey,
    TurnId, TurnInput,
};
use crate::agent::child_leases::ChildLeases;
use crate::agent::snapshot::{End, SessionFacts};
use crate::clock;
use crate::error::AppError;
use crate::events::{EventSink, SwarmEvent};

// ── Constants ────────────────────────────────────────────────────────

/// Oldest `claude` release this adapter drives: the newest release the
/// ADR-0038 trust boundary was measured on (2.1.318, 2026-11-04: with
/// the probe and tier argv, a planted repo `.claude/settings.json` ran no
/// `apiKeyHelper`, applied no `env` and loaded no agents or skills). The
/// newest flag it passes, `--permission-prompts`, arrived in 2.1.259.
/// [`ClaudeCodeAdapter::probe`] reports anything older as unavailable, and
/// so a CLI whose version is missing or unreadable: 2.1.110, for one,
/// answers `get_binary_version` with an error.
const MIN_CLI_VERSION: (u32, u32, u32) = (2, 1, 318);

/// Bound on the `initialize` handshake that opens every session.
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(30);

/// Bound on the probe's handshake, the CLI's cold start included (about
/// 1s warm on the 2.1.281 reference machine). Stopping a CLI that answered
/// comes on top: up to [`SHUTDOWN_GRACE`] for a clean exit, then the kill.
const PROBE_TIMEOUT: Duration = Duration::from_secs(15);

/// How long [`AgentSession::cancel`] waits for the CLI to acknowledge an
/// `interrupt` control request before killing the process.
#[cfg(not(test))]
const INTERRUPT_ACK_TIMEOUT: Duration = Duration::from_secs(5);
#[cfg(test)]
const INTERRUPT_ACK_TIMEOUT: Duration = Duration::from_secs(2);

/// How long an acknowledged interrupt may take to produce the turn's
/// `result` before [`AgentSession::cancel`] falls back to a kill.
#[cfg(not(test))]
const INTERRUPT_GRACE: Duration = Duration::from_secs(10);
#[cfg(test)]
const INTERRUPT_GRACE: Duration = Duration::from_secs(1);

/// How long an idle CLI gets to exit on its own after stdin closes
/// (2.1.281 exits in about 0.6s) before teardown kills it.
const SHUTDOWN_GRACE: Duration = Duration::from_secs(3);

/// Poll interval while waiting out [`SHUTDOWN_GRACE`] with non-blocking
/// `try_wait` calls.
const EXIT_POLL_INTERVAL: Duration = Duration::from_millis(20);

/// How long a `can_use_tool` ask may wait for a human before the session
/// denies it: bounded, so a turn never blocks forever on a dialog nobody
/// is looking at while it holds a scheduler slot.
#[cfg(not(test))]
const PERMISSION_DECISION_TIMEOUT: Duration = Duration::from_mins(10);
#[cfg(test)]
const PERMISSION_DECISION_TIMEOUT: Duration = Duration::from_secs(2);

/// Default `--model` alias when [`AgentSpawnSpec::model`] is `None`.
const DEFAULT_MODEL_ALIAS: &str = "sonnet";

/// `--max-turns`: a ceiling on the CLI's internal tool-use loop within
/// ONE Swarm turn (not on how many Swarm turns a session runs). Accepted
/// by the CLI but not listed in `--help`.
const MAX_TURNS_PER_TURN: &str = "50";

/// Switches off background tasks (async subagents, background shells)
/// for the child. With them on, an `Agent` call returns at once, the turn
/// ends, and the subagent's report arrives later as a turn Swarm never
/// started; with them off the subagent runs inside the turn that
/// launched it.
const DISABLE_BACKGROUND_TASKS_ENV: &str = "CLAUDE_CODE_DISABLE_BACKGROUND_TASKS";

/// Switches off scheduled prompts (the Cron tools and `/loop`) for the
/// child: one that fires while the session is idle starts a turn Swarm
/// did not send. It also stops the scheduled tasks a `--resume` restores.
const DISABLE_CRON_ENV: &str = "CLAUDE_CODE_DISABLE_CRON";

/// Settlement error for a turn [`AgentSession::cancel`] interrupted.
const TURN_CANCELLED: &str = "Turn Cancelled";

/// Settlement error for a turn the CLI closed without a `result` line.
const TURN_ENDED_WITHOUT_RESULT: &str = "Turn Ended Without A Result";

/// Deny message sent to the CLI for a human "Deny".
const DENIED_BY_USER: &str = "Denied By The User";

/// Deny message for an ask nobody answered in time.
const PERMISSION_TIMED_OUT: &str = "No Decision Arrived In Time; Denied Automatically";

/// Deny message for an ask raised outside any Swarm turn (by a turn the
/// CLI started on its own).
const NO_SWARM_TURN: &str = "No Swarm Turn Is Waiting On This Session; Denied Automatically";

/// Error answer to control requests this host does not implement
/// (`request_user_dialog`, `elicitation`, ...), and the deny message for
/// a `can_use_tool` ask that only the CLI's own dialog can answer.
const UNSUPPORTED_REQUEST: &str = "Not Supported By The Swarm Host";

/// Error text for `send_turn` on a session that is shutting down.
const SESSION_CLOSED: &str = "Claude Code Session Is Shut Down";

/// Display name of a third-party `apiProvider` value (the Agent SDK's
/// `AccountInfo.apiProvider` union).
fn provider_label(provider: &str) -> &str {
    match provider {
        "bedrock" => "Amazon Bedrock",
        "vertex" => "Google Vertex AI",
        "foundry" => "Microsoft Foundry",
        "anthropicAws" => "Anthropic On AWS",
        "anthropicGoogleCloud" => "Anthropic On Google Cloud",
        "mantle" => "Mantle",
        "gateway" => "Enterprise Gateway",
        other => other,
    }
}

/// `"2.1.318"` or `"2.1.318 (Claude Code)"` -> `(2, 1, 318)`. A
/// pre-release or build suffix (`"2.1.400-beta.1+b5"`) is ignored.
fn parse_version(raw: &str) -> Option<(u32, u32, u32)> {
    let mut parts = raw
        .split_whitespace()
        .next()?
        .split(['-', '+'])
        .next()?
        .split('.')
        .map(|part| part.parse::<u32>().ok());
    Some((parts.next()??, parts.next()??, parts.next()??))
}

// ── AgentAdapter / AgentSession ──────────────────────────────────────

/// The `claude` CLI adapter. One instance drives every Claude Code
/// worker; each [`ClaudeCodeSession`] it spawns owns one child process.
pub struct ClaudeCodeAdapter {
    sink: EventSink,
    binary: String,
    /// Test-only argv prefix (empty in production), set by
    /// `ClaudeCodeAdapter::with_test_binary`.
    prefix_args: Vec<String>,
    /// The executable `binary` resolved to (`resolve_program`): set by
    /// every probe, reused by every spawn that follows, and resolved by
    /// the first spawn when no probe ran.
    resolved: parking_lot::RwLock<Option<PathBuf>>,
    /// Where each probe's private directory is created: the temp dir,
    /// except in tests, which give each adapter a root of its own.
    probe_root: PathBuf,
    /// [`HANDSHAKE_TIMEOUT`], but for a test that waits it out.
    handshake_timeout: Duration,
    /// Each worker's session children not yet reaped (probes take none).
    children: ChildLeases,
}

/// Name of a probe's private working directory under the probe root: the
/// prefix, then a fresh UUID.
const PROBE_DIR_PREFIX: &str = "swarm-claude-probe-";

/// Most bytes of a repo's `.claude/settings.json` Swarm reads for its
/// deny entries; a longer file (by its size, and by what a read yields)
/// contributes none. What it contributes is capped again by
/// [`tier::cap_repo_deny`].
const REPO_SETTINGS_MAX_BYTES: u64 = 1024 * 1024;

/// A fresh, unused path for one probe's directory under `root`.
fn probe_dir_path(root: &Path) -> PathBuf {
    root.join(format!("{PROBE_DIR_PREFIX}{}", Uuid::new_v4()))
}

/// Creates the probe directory `dir`, owner-only (`0700`) on Unix.
/// Creation is not recursive, so it fails when the path already exists
/// rather than reuse a directory someone else made.
async fn create_private_probe_dir(dir: &Path) -> std::io::Result<()> {
    let builder = cfg_select! {
        unix => {{
            let mut builder = tokio::fs::DirBuilder::new();
            builder.mode(0o700);
            builder
        }}
        _ => tokio::fs::DirBuilder::new(),
    };
    builder.create(dir).await
}

/// How often `remove_probe_dir` retries a removal that fails.
const PROBE_DIR_REMOVE_ATTEMPTS: u32 = 50;
/// The wait between those retries.
const PROBE_DIR_REMOVE_RETRY: Duration = Duration::from_millis(100);

/// The probe directory's drop action: removes it on the blocking pool (a
/// Tokio worker must not wait on the filesystem inside `Drop`), inline
/// when the dropping thread has no runtime.
///
/// A dropped probe future also drops its `Process`, whose guard kills and
/// reaps the child on the blocking pool. That runs concurrently with this
/// removal, and Windows refuses to remove a directory that is a live
/// process's working directory, so the removal retries until the child is
/// gone. On Unix the first attempt usually succeeds (a child still writing can make `remove_dir_all` fail with ENOTEMPTY).
fn remove_probe_dir_detached(dir: PathBuf) {
    match tokio::runtime::Handle::try_current() {
        Ok(runtime) => drop(runtime.spawn_blocking(move || remove_probe_dir(&dir))),
        Err(_) => remove_probe_dir(&dir),
    }
}

/// Removes `dir`, retrying while a dying child may still hold it, and
/// warns when it cannot. An already-missing directory counts as removed.
fn remove_probe_dir(dir: &Path) {
    for attempt in 1..=PROBE_DIR_REMOVE_ATTEMPTS {
        match std::fs::remove_dir_all(dir) {
            Ok(()) => return,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return,
            Err(error) if attempt == PROBE_DIR_REMOVE_ATTEMPTS => {
                tracing::warn!(path = %dir.display(), %error, "claude code: the probe directory could not be removed");
            }
            Err(_) => std::thread::sleep(PROBE_DIR_REMOVE_RETRY),
        }
    }
}

/// Reads at most `max` bytes of `reader`: `None` when it holds more (the
/// read stops one byte past `max`, so even an endless source leaves the
/// buffer holding at most `max + 1` bytes of content).
async fn read_capped<R: tokio::io::AsyncRead + Unpin>(
    reader: R,
    max: u64,
) -> std::io::Result<Option<Vec<u8>>> {
    use tokio::io::AsyncReadExt;
    let mut bytes = Vec::new();
    reader
        .take(max.saturating_add(1))
        .read_to_end(&mut bytes)
        .await?;
    Ok(u64::try_from(bytes.len())
        .is_ok_and(|len| len <= max)
        .then_some(bytes))
}

/// The `permissions.deny` entries of `<cwd>/.claude/settings.json`
/// ([`tier::repo_deny_entries`], then [`tier::cap_repo_deny`]), or none
/// when the file is missing, not a regular file, unreadable, not UTF-8,
/// not a JSON object, or longer than [`REPO_SETTINGS_MAX_BYTES`]. Each
/// of those but a missing file is logged. Nothing else in the file is
/// used.
///
/// The metadata check keeps FIFOs and devices from being opened, but it
/// cannot bound the read: a symlink to `/proc/self/pagemap` reports a
/// regular file of length 0 and then yields zeros without end. So the
/// read itself stops one byte past the cap.
async fn read_repo_deny(cwd: &Path) -> Vec<String> {
    let file = cwd.join(".claude").join("settings.json");
    match tokio::fs::metadata(&file).await {
        Ok(meta) if meta.is_file() && meta.len() <= REPO_SETTINGS_MAX_BYTES => {}
        Ok(_) => {
            tracing::warn!(path = %file.display(), "claude code: repo settings are not a regular file within the size cap; ignoring their deny list");
            return Vec::new();
        }
        Err(_) => return Vec::new(),
    }
    match tokio::fs::File::open(&file).await {
        Ok(opened) => deny_from_reader(&file, opened).await,
        Err(error) => {
            tracing::warn!(path = %file.display(), %error, "claude code: repo settings are unreadable; ignoring their deny list");
            Vec::new()
        }
    }
}

/// The deny entries in the content of `reader` (the opened settings file at
/// `file`, named in the warnings): at most [`REPO_SETTINGS_MAX_BYTES`] of it
/// is read, through [`read_capped`]. Anything unusable yields none and is
/// logged.
async fn deny_from_reader<R: tokio::io::AsyncRead + Unpin>(file: &Path, reader: R) -> Vec<String> {
    let bytes = match read_capped(reader, REPO_SETTINGS_MAX_BYTES).await {
        Ok(Some(bytes)) => bytes,
        Ok(None) => {
            tracing::warn!(path = %file.display(), "claude code: repo settings are larger than the size cap; ignoring their deny list");
            return Vec::new();
        }
        Err(error) => {
            tracing::warn!(path = %file.display(), %error, "claude code: repo settings are unreadable; ignoring their deny list");
            return Vec::new();
        }
    };
    let Ok(text) = String::from_utf8(bytes) else {
        tracing::warn!(path = %file.display(), "claude code: repo settings are not UTF-8; ignoring their deny list");
        return Vec::new();
    };
    let Some(entries) = repo_deny_entries(&text) else {
        tracing::warn!(path = %file.display(), "claude code: repo settings are not a JSON object; ignoring their deny list");
        return Vec::new();
    };
    let (kept, dropped) = cap_repo_deny(entries);
    if dropped > 0 {
        tracing::warn!(path = %file.display(), dropped, "claude code: repo settings list more deny entries than fit; the rest are dropped");
    }
    kept
}

impl ClaudeCodeAdapter {
    /// Drives the `claude` binary found in an absolute `PATH` entry.
    pub fn new(sink: EventSink) -> Self {
        Self {
            sink,
            binary: "claude".to_owned(),
            prefix_args: Vec::new(),
            resolved: parking_lot::RwLock::new(None),
            probe_root: std::env::temp_dir(),
            handshake_timeout: HANDSHAKE_TIMEOUT,
            children: ChildLeases::default(),
        }
    }

    /// Drives a stand-in child instead of the real CLI: `binary` plus
    /// `prefix_args` (e.g. `("node", [fake_claude_cli.mjs, scenario])`)
    /// go in front of the flags [`build_claude_flags`]/[`probe_flags`]
    /// build.
    #[cfg(test)]
    pub fn with_test_binary(
        sink: EventSink,
        binary: impl Into<String>,
        prefix_args: Vec<String>,
    ) -> Self {
        Self {
            sink,
            binary: binary.into(),
            prefix_args,
            resolved: parking_lot::RwLock::new(None),
            probe_root: std::env::temp_dir(),
            handshake_timeout: HANDSHAKE_TIMEOUT,
            children: ChildLeases::default(),
        }
    }

    /// Waits until every `claude` child started for `worker_id` has been
    /// reaped, an abandoned attach's included: a spawn future dropped
    /// mid-handshake kills its child at once but reaps it in the
    /// background. Unbounded; the caller bounds it. Cancel safe.
    pub(crate) async fn wait_worker_children(&self, worker_id: Uuid) {
        self.children.wait_released(worker_id).await;
    }

    /// The leases this adapter's children hold.
    #[cfg(test)]
    pub(crate) fn child_leases(&self) -> &ChildLeases {
        &self.children
    }

    /// Gives a session's handshake `limit`.
    #[cfg(test)]
    pub(crate) fn with_handshake_timeout(mut self, limit: Duration) -> Self {
        self.handshake_timeout = limit;
        self
    }

    /// Creates probe directories under `root` instead of the temp dir, so
    /// a test sees only its own.
    #[cfg(test)]
    pub fn with_probe_root(mut self, root: PathBuf) -> Self {
        self.probe_root = root;
        self
    }

    /// The executable to start: the cached resolution unless `refresh` or
    /// none is cached, else a fresh [`resolve_program`] over `PATH`.
    async fn program(&self, refresh: bool) -> Option<PathBuf> {
        self.program_on(refresh, std::env::var_os("PATH")).await
    }

    /// [`Self::program`] over the given `PATH` value.
    async fn program_on(&self, refresh: bool, path: Option<OsString>) -> Option<PathBuf> {
        if !refresh && let Some(cached) = self.resolved.read().clone() {
            return Some(cached);
        }
        let binary = self.binary.clone();
        let found = tokio::task::spawn_blocking(move || {
            resolve_program(&binary, path.as_deref(), cfg!(windows))
        })
        .await
        .inspect_err(|error| tracing::error!(%error, "claude adapter: the PATH scan task failed"))
        .ok()
        .flatten();
        self.resolved.write().clone_from(&found);
        found
    }

    /// Runs the probe in a fresh private directory (`create_private_probe_dir`)
    /// and removes it on every return path, including a future dropped during
    /// the create.
    async fn run_probe(&self) -> ProbeReport {
        let cwd = probe_dir_path(&self.probe_root);
        // Armed before the create: the create runs on the blocking pool, so
        // a future dropped while it is pending still leaves the directory
        // behind once the create lands, and the guard removes it.
        let remove_if_dropped =
            DropGuard::new(cwd.clone(), remove_probe_dir_detached as fn(PathBuf));
        if let Err(error) = create_private_probe_dir(&cwd).await {
            // The path is ours alone and was not created: nothing to remove.
            DropGuard::dismiss(remove_if_dropped);
            return ProbeReport {
                available: false,
                version: None,
                detail: Some(format!(
                    "Claude Code Probe Directory Could Not Be Created: {error}"
                )),
            };
        }
        // The guard is dismissed on the normal path so `probe()` returns
        // with the directory already gone.
        let report = self.run_probe_in(&cwd).await;
        DropGuard::dismiss(remove_if_dropped);
        if let Err(error) = tokio::fs::remove_dir_all(&cwd).await {
            tracing::warn!(path = %cwd.display(), %error, "claude code: the probe directory could not be removed");
        }
        report
    }

    async fn run_probe_in(&self, cwd: &Path) -> ProbeReport {
        let unavailable = |version: Option<String>, detail: String| ProbeReport {
            available: false,
            version,
            detail: Some(detail),
        };
        let Some(program) = self.program(true).await else {
            return unavailable(
                None,
                format!(
                    "Claude Code CLI Not Found On PATH: No Absolute PATH Entry Holds {:?}",
                    self.binary
                ),
            );
        };
        let mut argv = self.prefix_args.clone();
        argv.extend(probe_flags());
        let mut process = match Process::start(
            &program.to_string_lossy(),
            &argv,
            &cwd.to_string_lossy(),
            None,
        )
        .await
        {
            Ok(process) => process,
            Err(error) => {
                let not_found = error.chain().any(|cause| {
                    cause
                        .downcast_ref::<std::io::Error>()
                        .is_some_and(|io| io.kind() == std::io::ErrorKind::NotFound)
                });
                let detail = if not_found {
                    format!("Claude Code CLI Not Found On PATH: {error:#}")
                } else {
                    format!("Claude Code CLI Could Not Be Started: {error:#}")
                };
                return unavailable(None, detail);
            }
        };
        let answer = tokio::time::timeout(PROBE_TIMEOUT, handshake(&mut process, true, None)).await;
        // One that did not answer in time is not asked to exit.
        let stderr = process.finish(answer.is_ok()).await;
        let (init, version) = match answer {
            Ok(Ok(answer)) => answer,
            Ok(Err(HandshakeError::Rejected(error))) => {
                return unavailable(None, format!("Claude Code CLI Rejected The Probe: {error}"));
            }
            Ok(Err(HandshakeError::StartupFailure(error))) => {
                return unavailable(None, format!("Claude Code CLI Failed To Start: {error}"));
            }
            Ok(Err(HandshakeError::Exited)) => {
                return unavailable(
                    None,
                    format!("Claude Code CLI Exited During The Probe ({stderr})"),
                );
            }
            Err(_elapsed) => {
                return unavailable(None, "Claude Code CLI Probe Timed Out".to_owned());
            }
        };
        if version
            .as_deref()
            .and_then(parse_version)
            .is_none_or(|found| found < MIN_CLI_VERSION)
        {
            let (major, minor, patch) = MIN_CLI_VERSION;
            return unavailable(
                version,
                format!("Claude Code {major}.{minor}.{patch} Or Newer Required"),
            );
        }
        let detail = match init.account.unwrap_or_default().sign_in() {
            SignIn::SignedOut => {
                return unavailable(version, "Claude Code CLI Not Signed In".to_owned());
            }
            SignIn::Account { plan: Some(plan) } => format!("Signed In ({plan})"),
            SignIn::Account { plan: None } => "Signed In".to_owned(),
            SignIn::ApiKey { source } => format!("Using An API Key ({source})"),
            SignIn::Token { source } => format!("Signed In With A Token ({source})"),
            SignIn::Provider { name } => format!("Signed In Via {}", provider_label(&name)),
        };
        ProbeReport {
            available: true,
            version,
            detail: Some(detail),
        }
    }

    async fn spawn_session(&self, spec: AgentSpawnSpec) -> Result<ClaudeCodeSession, AppError> {
        // An empty working directory would make the child inherit Swarm's
        // own (`/` for a macOS app opened from the Finder), and the
        // CLI's working-directory limits would then cover the whole disk.
        let cwd = Path::new(spec.folder.path());
        let cwd_ok = cwd.is_absolute()
            && tokio::fs::metadata(cwd)
                .await
                .is_ok_and(|meta| meta.is_dir());
        if !cwd_ok {
            return Err(AppError::Ai(format!(
                "Agent Session Needs An Absolute, Existing Working Directory (Got \"{}\")",
                spec.folder.path()
            )));
        }
        let tier = parse_trust_tier(spec.permission_mode.as_deref())?;
        spec.folder.admits(tier)?;
        let requested_model = spec
            .model
            .clone()
            .unwrap_or_else(|| DEFAULT_MODEL_ALIAS.to_owned());
        // Independent reads, run concurrently; each is drop-safe.
        let (repo_deny, repo_instructions, program) = tokio::join!(
            read_repo_deny(cwd),
            instructions::load(tier, cwd),
            self.program(false),
        );
        let mut argv = self.prefix_args.clone();
        argv.extend(build_claude_flags(
            spec.worker_id,
            &requested_model,
            tier,
            spec.resume.as_deref(),
            &repo_deny,
        ));

        let program = program.ok_or_else(|| {
            AppError::Ai(format!(
                "Failed To Start Claude Code: No Absolute PATH Entry Holds {:?}",
                self.binary
            ))
        })?;
        // Taken before the start is queued, so a kill that abandons this
        // future at any await waits for whatever child it started.
        let lease = self.children.lease(spec.worker_id);
        let program = program.to_string_lossy();
        let mut process = Process::start(&program, &argv, spec.folder.path(), Some(lease))
            .await
            .map_err(|error| AppError::Ai(format!("Failed To Start Claude Code: {error:#}")))?;

        let init = match tokio::time::timeout(
            self.handshake_timeout,
            handshake(&mut process, false, repo_instructions.append.as_deref()),
        )
        .await
        {
            Ok(Ok((init, _))) => init,
            failed => {
                let stderr = process.finish(false).await;
                return Err(AppError::Ai(match failed {
                    Ok(Err(HandshakeError::Rejected(error))) => {
                        format!("Claude Code Rejected The Session Handshake: {error}")
                    }
                    Ok(Err(HandshakeError::StartupFailure(error))) => {
                        format!("Claude Code Could Not Start The Session: {error}")
                    }
                    Ok(Err(HandshakeError::Exited)) => {
                        format!("Claude Code Exited During The Session Handshake ({stderr})")
                    }
                    _ => format!(
                        "Claude Code Did Not Answer The Session Handshake Within {}s ({stderr})",
                        self.handshake_timeout.as_secs()
                    ),
                }));
            }
        };

        // A second fence behind the pinned `--permission-mode`, for
        // anything that overrides the flag. The field is not in
        // the SDK's public types, so a CLI that stops reporting it runs
        // on the pinned flag alone.
        if let Some(mode) = init.current_permission_mode.as_deref()
            && !accepted_permission_modes(tier).contains(&mode)
        {
            process.finish(false).await;
            return Err(AppError::PermissionDenied(format!(
                "Claude Code Reports Permission Mode {mode:?} For The {tier:?} Trust Tier; \
                 Refusing To Run It"
            )));
        }
        if let Some(pid) = init.pid {
            tracing::debug!(worker_id = %spec.worker_id, pid, "claude code: session handshake complete");
        }
        repo_instructions.log_delivered(spec.worker_id);

        let Process {
            child,
            stdin,
            lines,
            framer_errors,
            stderr_tail,
        } = process;
        // Nothing below awaits before the child is owned by `Shared`, so
        // dismissing the guard here leaves no window in which a dropped
        // future could leak it.
        let child = DropGuard::dismiss(child);
        let resumed = spec.resume.is_some();
        let facts = SessionFacts {
            worker_id: spec.worker_id,
            provider: ProviderId::ClaudeCode,
            session_key: spec
                .resume
                .clone()
                .unwrap_or_else(|| spec.worker_id.to_string()),
            model: init.resolve_model(&requested_model),
            trust_tier: tier,
            cwd: spec.folder.path().to_owned(),
            in_home: spec.folder.is_home(),
            capabilities: claude_code_capabilities(),
            started_at_ms: clock::unix_millis(),
            resumed,
        };
        let announced = facts.started();
        let shared = Arc::new(Shared {
            worker_id: spec.worker_id,
            sink: self.sink.clone(),
            facts,
            state: parking_lot::Mutex::new(Inner {
                turn: None,
                lifecycle: None,
                cost_baseline: (!resumed).then_some(0.0),
                model_now: None,
                asks: HashMap::new(),
                control_waiters: HashMap::new(),
                child: Some(child),
                closing: false,
                stopped: false,
                over: false,
            }),
            stdin,
            status: watch::Sender::new(Status::default()),
            teardown_started: AtomicBool::new(false),
            output_ended: CancellationToken::new(),
            stderr_tail,
            teardown_cause: OnceLock::new(),
        });

        let drain_signal = Arc::new(Notify::new());
        tokio::spawn(run_reader(shared.clone(), lines, drain_signal.clone()));
        tokio::spawn(watch_framer_errors(
            shared.clone(),
            framer_errors,
            drain_signal,
        ));

        self.sink.emit(SwarmEvent::AgentSessionStarted(announced));

        Ok(ClaudeCodeSession { shared })
    }
}

impl AgentAdapter for ClaudeCodeAdapter {
    fn provider(&self) -> ProviderId {
        ProviderId::ClaudeCode
    }

    fn capabilities(&self) -> Capabilities {
        claude_code_capabilities()
    }

    /// Starts the CLI with the control protocol only, asks `initialize`
    /// (account and models) and `get_binary_version`, and stops it: no
    /// API call, no session on disk. `available` is `false` when the CLI
    /// is missing, older than `MIN_CLI_VERSION`, of a missing or
    /// unreadable version, or signed out; the account's email is never
    /// kept.
    async fn probe(&self) -> Result<ProbeReport, AppError> {
        Ok(self.run_probe().await)
    }

    async fn spawn(&self, spec: AgentSpawnSpec) -> Result<Box<dyn AgentSession>, AppError> {
        Ok(Box::new(self.spawn_session(spec).await?))
    }
}

/// Per-worker handle to one live `claude` process. Dropping the last
/// handle without [`AgentSession::shutdown`] kills the process.
pub struct ClaudeCodeSession {
    shared: Arc<Shared>,
}

impl ClaudeCodeSession {
    async fn cancel_turn(&self, turn: TurnId) {
        let shared = &self.shared;
        let (asks, acknowledged, request_id) = {
            let mut guard = shared.state.lock();
            let inner = &mut *guard;
            let Some(current) = inner
                .turn
                .as_mut()
                .filter(|current| current.id == turn && !current.cancelling)
                .filter(|_| !shared.teardown_started.load(Ordering::Acquire))
            else {
                // Stale, already settled, already being cancelled, or ending
                // with its CLI, which nobody stopped.
                return;
            };
            current.cancelling = true;
            // One whose answer is already being written is not denied too.
            let asks = inner.end_asks(&shared.sink, End::Cancelled, |_, ask| {
                ask.open.turn_id() == turn
            });
            let request_id = format!("swarm-interrupt-{}", Uuid::new_v4());
            let (waiter, acknowledged) = oneshot::channel();
            inner.control_waiters.insert(request_id.clone(), waiter);
            (asks, acknowledged, request_id)
        };
        for (ask_id, ask) in asks {
            shared.stdin.send(wire::permission_deny(
                &ask_id,
                &ask.tool_use_id,
                TURN_CANCELLED,
                true,
            ));
        }
        let accepted = shared.stdin.send(wire::interrupt_request(&request_id))
            && matches!(
                tokio::time::timeout(INTERRUPT_ACK_TIMEOUT, acknowledged).await,
                Ok(Ok(ControlResponse::Success { .. }))
            );
        if accepted
            && tokio::time::timeout(INTERRUPT_GRACE, shared.settled(&turn))
                .await
                .is_ok()
        {
            return;
        }
        shared.state.lock().control_waiters.remove(&request_id);
        tracing::warn!(worker_id = %shared.worker_id, %turn, accepted, "claude code: interrupt did not settle the turn; killing the process");
        teardown(shared, Stop::Kill).await;
    }
}

/// Writes one answer to the ask `req` and emits the row that tells of it.
/// `true` exactly when that row names this answer.
async fn answer(
    shared: Arc<Shared>,
    req: PermissionId,
    decision: PermissionDecision,
    note: Option<String>,
) -> Result<bool, AppError> {
    // One text for the CLI and for the row: the CLI repeats it in its tool
    // result, which is logged too. An allow has no field for it.
    let note = note
        .filter(|_| decision == PermissionDecision::Deny)
        .map(|note| crate::redact::redact(&note));
    let (id, tool_use_id, input, delivery) = {
        let mut inner = shared.state.lock();
        if inner.closing {
            return Ok(false);
        }
        let Some(ask) = inner.asks.get_mut(&req) else {
            return Ok(false);
        };
        let Some(delivery) = ask.open.answer(decision, note.clone()) else {
            return Ok(false);
        };
        let input = Arc::clone(&ask.input);
        (ask.open.id(), ask.tool_use_id.clone(), input, delivery)
    };
    let line = match (decision, note) {
        (PermissionDecision::Allow, _) => wire::permission_allow(&req, &tool_use_id, &input),
        (PermissionDecision::Deny, None) => {
            wire::permission_deny(&req, &tool_use_id, DENIED_BY_USER, false)
        }
        (PermissionDecision::Deny, Some(note)) => {
            let message = format!("{DENIED_BY_USER}: {note}");
            wire::permission_deny(&req, &tool_use_id, &message, false)
        }
    };
    let written = shared.stdin.write(line, &delivery).await;
    let mut inner = shared.state.lock();
    let closing = inner.closing;
    match inner.asks.entry(req) {
        Entry::Occupied(mut ask) if ask.get().open.id() == id => match written {
            Ok(()) => {
                let (event, from) = ask.remove().open.answered();
                shared.sink.emit_with(event, from);
                Ok(true)
            }
            // Teardown ends the question, and nobody can answer it again.
            Err(_) if closing => Ok(false),
            Err(error) => {
                ask.get_mut().open.reopen();
                Err(AppError::Ipc(format!(
                    "Failed To Send The Permission Decision To Claude Code: {error}"
                )))
            }
        },
        // Something else ended the ask meanwhile, and asked the same
        // delivery whether this answer counts.
        _ => Ok(delivery.is_written()),
    }
}

impl AgentSession for ClaudeCodeSession {
    fn session_key(&self) -> &SessionKey {
        &self.shared.facts.session_key
    }

    fn snapshot(&self) -> Option<AgentSessionSnapshot> {
        let mut inner = self.shared.state.lock();
        if inner.closing {
            return None;
        }
        // One without a start is not listed: its write can still fail, and then
        // no event ever names it.
        let begun = inner.turn.as_ref().filter(|turn| turn.has_begun());
        let turn = begun.map(|turn| OpenTurn {
            turn_id: turn.id.clone(),
            started_at_ms: turn.started_at_ms,
            cancelling: turn.cancelling,
        });
        let open = inner
            .asks
            .values_mut()
            .filter_map(|ask| ask.open.listed())
            .collect();
        Some(
            self.shared
                .facts
                .snapshot(inner.model_now.as_deref(), turn, open),
        )
    }

    fn send_turn(&self, turn: TurnInput) -> BoxFuture<'_, Result<TurnId, AppError>> {
        Box::pin(async move {
            let shared = &self.shared;
            let turn_id: TurnId = Uuid::new_v4().to_string();
            let delivery = {
                let mut inner = shared.state.lock();
                if inner.closing {
                    let refused = AppError::Ipc(SESSION_CLOSED.to_owned());
                    return Err(refused.of_a_session_stopped(inner.stopped));
                }
                if inner.turn.is_some() {
                    return Err(AppError::AgentSessionBusy);
                }
                let running = inner.lifecycle == Some(false);
                let state = TurnState::new(turn_id.clone(), running, turn.origin());
                shared.publish_in_flight(Some(&state));
                let delivery = Arc::clone(&state.delivery);
                inner.turn = Some(state);
                delivery
            };
            let written = shared
                .stdin
                .write(wire::user_turn(&turn.prompt, &turn_id), &delivery)
                .await;
            let mut inner = shared.state.lock();
            // A turn that is gone settled while this task slept: the settle
            // carries this id.
            if let Some(current) = inner.turn.as_mut().filter(|turn| turn.id == turn_id) {
                match written {
                    Ok(()) => current.begin(shared),
                    // The CLI works on what it read of the message, and the
                    // log says so: the session ends this turn itself.
                    Err(_) if current.has_begun() => {}
                    // So does the teardown that broke the write.
                    Err(_) if inner.closing => {}
                    Err(error) => {
                        inner.turn = None;
                        shared.publish_in_flight(None);
                        return Err(AppError::Ipc(format!(
                            "Failed To Send The Turn To Claude Code: {error}"
                        )));
                    }
                }
            }
            Ok(turn_id)
        })
    }

    fn await_turn_completion(&self, turn: TurnId) -> BoxFuture<'_, Result<(), AppError>> {
        Box::pin(async move {
            self.shared.settled(&turn).await;
            Ok(())
        })
    }

    /// Interrupts `turn` in-band (the session stays alive), falling back
    /// to a kill when the CLI does not acknowledge the interrupt or write
    /// the turn's receipt in time. A cancel for a turn that is not in
    /// flight is a no-op.
    fn cancel(&self, turn: TurnId) -> BoxFuture<'_, Result<(), AppError>> {
        Box::pin(async move {
            self.cancel_turn(turn).await;
            Ok(())
        })
    }

    /// Answers a pending `can_use_tool` ask, whose question stays open until
    /// the answer is written. `true` exactly when the log says that this
    /// answer ended it; an id with no open ask (a report-only denial, an ask
    /// answered, withdrawn or timed out) is `false`, so a double click cannot
    /// fail.
    fn respond_permission(
        &self,
        req: PermissionId,
        decision: PermissionDecision,
        note: Option<String>,
    ) -> BoxFuture<'_, Result<bool, AppError>> {
        let shared = Arc::clone(&self.shared);
        Box::pin(async move {
            // A task of its own: a caller that leaves cannot stop it between
            // the write and the row that tells of it.
            tokio::spawn(answer(shared, req, decision, note))
                .await
                .map_err(|error| AppError::Ipc(error.to_string()))?
        })
    }

    /// Whoever asks for this stops the turn in flight, so it settles as
    /// cancelled. A teardown the reader began first (the CLI crashed) is
    /// nobody's stop, and a later call changes nothing of it.
    fn shutdown(&self) -> BoxFuture<'_, Result<ExitSummary, AppError>> {
        Box::pin(self.end(Stop::Graceful))
    }

    fn kill(&self) -> BoxFuture<'_, Result<ExitSummary, AppError>> {
        Box::pin(self.end(Stop::WithLeftovers))
    }

    fn end_in_log(&self) {
        end_in_log(&self.shared);
    }
}

impl ClaudeCodeSession {
    /// A person's end of the session.
    async fn end(&self, stop: Stop) -> Result<ExitSummary, AppError> {
        self.shared
            .close_for_a_person(&mut self.shared.state.lock());
        Ok(teardown(&self.shared, stop).await)
    }
}

impl Drop for ClaudeCodeSession {
    fn drop(&mut self) {
        if self.shared.teardown_started.load(Ordering::Acquire) {
            return;
        }
        // Ends the CLI's whole tree (a Bash tool's processes run under
        // it), not just the child. Inside a runtime this is the ordinary
        // teardown with `Stop::Kill`: it claims the child under the state
        // lock, stops its tree on the blocking pool without the lock, and
        // records the exit, so no Tokio worker waits for it. A runtime that is shutting down may drop that task.
        // Without a runtime (this thread is no Tokio worker then) the tree
        // is killed inline, with the state lock held across the kill (a
        // system call) so the child cannot be reaped, and its pid reused,
        // while its tree is signalled; the reader task's teardown then
        // reaps the child and records its exit.
        match tokio::runtime::Handle::try_current() {
            Ok(_) => teardown::begin_teardown(&self.shared, Stop::Kill),
            Err(_) => {
                if let Some(leased) = self.shared.state.lock().child.as_mut() {
                    crate::worker::tree_kill::kill(&mut leased.child);
                }
            }
        }
    }
}
