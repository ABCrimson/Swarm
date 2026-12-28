//! Trust-tier mapping, the child's environment (its private `CODEX_HOME`,
//! current-directory exe lookup off), requested-model filtering, the checks of
//! what the server applied and capabilities.

use std::collections::HashMap;
use std::path::Path;

use anyhow::Context as _;
use serde_json::Value;

use super::CLAUDE_MODEL_ALIASES;
use super::home::CODEX_HOME_ENV;
use super::protocol::{AskForApproval, SandboxMode, ThreadOpened};

use crate::agent::WorkFolder;
use crate::agent::adapter::{CancelGranularity, Capabilities, TrustTier};
use crate::error::AppError;

/// On Windows an npm install starts Codex through `codex.cmd`. `cmd.exe` looks
/// up the shim's bare `node` in the worker's cwd before `PATH`, so a repo
/// `node.cmd` would run unsandboxed. This variable turns that lookup off.
/// Other platforms ignore it.
pub(super) const NO_CWD_EXE_LOOKUP_ENV: &str = "NoDefaultCurrentDirectoryInExePath";

/// Environment additions for every Codex child: `CODEX_HOME` at the
/// worker's private `home` (see `super::home`) and the current-directory
/// exe lookup off.
///
/// # Errors
///
/// `home` is not valid UTF-8, so it cannot be passed as a variable.
pub(super) fn child_env(home: &Path) -> anyhow::Result<HashMap<String, String>> {
    let home = home.to_str().with_context(|| {
        format!(
            "the private CODEX_HOME {} is not valid UTF-8",
            home.display()
        )
    })?;
    Ok(HashMap::from([
        (CODEX_HOME_ENV.to_owned(), home.to_owned()),
        (NO_CWD_EXE_LOOKUP_ENV.to_owned(), "1".to_owned()),
    ]))
}

/// Codex's `approvalPolicy` and `sandbox` for a tier:
///
/// - Restricted: every command and every patch is asked about and the sandbox is
///   read-only, `untrusted` and `read-only`;
/// - Standard: the same questions and a writable folder, `untrusted` and
///   `workspace-write`;
/// - WriteEnabled: a writable folder and the questions of
///   [`AskForApproval::OnRequest`], `on-request` and `workspace-write`.
///
/// Where `folder` is the home folder or contains it, nothing may be written
/// without a question ([`WorkFolder`]). WriteEnabled never gets here for such a
/// folder, and Standard runs there under Restricted's policy.
///
/// What Codex does with these values is not in the schema, which only names them.
/// It was read in the sources of 0.180.0 and 0.181.0-alpha.18 (`codex-rs` at
/// <https://github.com/openai/codex/tree/rust-v0.181.0-alpha.18>, 2026-12-27), and
/// the paths below are from there.
///
/// # What `untrusted` asks about
///
/// A command is asked about unless an exec-policy rule allows it
/// (`core/src/exec_policy.rs`), and a patch always, whatever the sandbox
/// (`assess_patch_safety` in `core/src/safety.rs`), also one that comes as a shell
/// command (`intercept_apply_patch` in
/// `core/src/tools/handlers/unified_exec/exec_command.rs`). A command that the
/// sandbox stopped is asked about again before it runs outside it
/// (`core/src/tools/orchestrator.rs`). An answer holds for one command: Codex keeps
/// only an `acceptForSession` (`core/src/tools/sandboxing.rs`) and writes a rule
/// only for an amendment, and `super::reader` sends neither. A sub-agent has its
/// parent's policy (`core/src/agent/child_config.rs`).
///
/// Three things would get past that question, and are closed:
///
/// - **What is typed into a command that runs.** One Allow for a program that reads
///   its input (a shell, `python`) covers everything the model types into it later;
///   only one that was started with other permissions than the session's is asked
///   about again (`core/src/unified_exec/stdin_approval.rs`). So no command has a
///   terminal under `untrusted`, on any platform: the private configuration turns
///   `unified_exec_tty` off (`super::home`, [`AskForApproval::gives_terminals`]). The
///   input of a command without a terminal is closed
///   (`core/src/unified_exec/process_manager.rs`).
/// - **The rules, hooks, MCP servers and settings of the repository.** A
///   `thread/start` that names a `cwd` its sandbox can write to makes Codex trust
///   that project and write so into its configuration
///   (`app-server/src/request_processors/thread_processor.rs`). A trusted project's
///   `.codex/` is loaded: a command that its `rules/` allow runs unasked and outside
///   the sandbox, its MCP servers are started, and its `config.toml` outranks the
///   private one, `unified_exec_tty` included. So the request names no folder for any
///   tier; the child runs in it, and [`verify_folder`] checks where the thread works.
///   The project stays undecided: its `.codex/` is off, and its AGENTS.md is read.
///   A `thread/resume` trusts nothing and names the folder.
/// - **The operator's own rules**, which the private `CODEX_HOME` keeps out
///   (`super::home`).
///
/// # What no terminal costs
///
/// A program that needs a terminal (an editor, a pager, a prompt, `sudo`) cannot be
/// used. The `tty` parameter is not in the tool the model is given
/// (`core/src/tools/handlers/unified_exec/exec_command.rs`); a call that asks for one
/// all the same does not run and is told "TTY execution is disabled by config; omit
/// `tty` or set it to false." (`preparation.rs` beside it), and text for a command
/// that runs comes back as "stdin is closed for this session". So the model can do
/// without. A server, a watcher or a long build goes on as before, and the model
/// reads what it prints with an empty `write_stdin`.
///
/// # What stays
///
/// - Ctrl-C: the model can interrupt a command that runs, unasked
///   (`core/src/unified_exec/process_manager.rs`).
/// - An allowed command that takes its orders from a file, a socket or the network.
///   Under `untrusted` each command or patch by which the model gives it one is asked
///   about, but as what it is, not as an order to the other.
/// - What the machine's administrator set: the system configuration with its
///   `rules/` (`/etc/codex`, `%ProgramData%\OpenAI\Codex`) and managed settings
///   (`config/src/loader/mod.rs`). They hold for every Codex there, and a managed
///   setting outranks the private configuration.
/// - What the organisation of the signed-in account set, which Codex fetches with the
///   copied login (the `cloud-config` crate, in 0.154.0 as in 0.181.0-alpha.32). Its
///   configuration ranks below the private one and can add to it, an MCP server for
///   example; its requirements are managed settings
///   (`config/src/cloud_config_bundle.rs`).
/// - On Windows an allowed command can write anywhere, whatever the tier. Codex runs
///   a command in a sandbox there only if its configuration names one
///   (`core/src/config/windows_sandbox_config.rs`), and the private one names none.
/// - Under `on-request` commands keep their terminals, and what is typed into one is
///   not asked about. On Linux and macOS it happens in the sandbox, unless the command
///   was allowed to leave it, and then the text is asked about too: the private
///   configuration turns `write_stdin_approval` on, which Codex does by itself only
///   from 0.158.0 (`super::home`). On Windows there is none, so there Codex asks about
///   each command that no rule allows and about each patch
///   (`render_decision_for_unmatched_command_for_platform` in
///   `core/src/exec_policy.rs`), and not about what is typed later.
///
/// `[windows] sandbox = "unelevated"` is a sandbox that needs no administrator
/// (`windows-sandbox-rs`): a restricted token, for which Codex changes the access
/// lists of the folders a command may write to. It is not turned on. Reads stay
/// open everywhere, and with a sandbox there `on-request` stops asking about each
/// command. To rely on it these have to be shown on real Windows machines: that a
/// write outside the folder and the network are refused, that git in a worktree,
/// Node and the package managers work in it, that the changed access lists are
/// undone, and that Codex runs nothing where the sandbox cannot be set up.
///
/// A resume opens the thread with the policy of its folder too, and
/// [`verify_effective_policy`] refuses a server that applies a wider one.
pub(super) fn policy(tier: TrustTier, folder: &WorkFolder) -> (AskForApproval, SandboxMode) {
    if folder.asks_first() {
        return (AskForApproval::Untrusted, SandboxMode::ReadOnly);
    }
    match tier {
        TrustTier::Restricted => (AskForApproval::Untrusted, SandboxMode::ReadOnly),
        TrustTier::Standard => (AskForApproval::Untrusted, SandboxMode::WorkspaceWrite),
        TrustTier::WriteEnabled => (AskForApproval::OnRequest, SandboxMode::WorkspaceWrite),
    }
}

/// Parses [`crate::agent::adapter::AgentSpawnSpec::permission_mode`]: `None` is
/// [`TrustTier::Standard`]; anything outside the three tokens —
/// including Codex's own `"never"` — is refused rather than guessed at.
pub(super) fn parse_trust_tier(raw: Option<&str>) -> Result<TrustTier, AppError> {
    TrustTier::from_token(raw).ok_or_else(|| {
        AppError::PermissionDenied(format!(
            "unrecognized codex trust tier {:?} — refusing to spawn rather than guess an \
             approval policy",
            raw.unwrap_or_default()
        ))
    })
}

/// The model to request. `None`, a blank string and a Claude model name
/// (a provider-agnostic spawn form may carry one over) all omit `model`,
/// so Codex uses its configured default; `agent_session_started` then
/// reports the model the thread actually runs.
pub(super) fn requested_model(model: Option<&str>) -> Option<&str> {
    let model = model.map(str::trim).filter(|m| !m.is_empty())?;
    let lower = model.to_ascii_lowercase();
    if CLAUDE_MODEL_ALIASES.contains(&lower.as_str()) || lower.starts_with("claude") {
        tracing::warn!(
            model,
            "codex adapter: ignoring a Claude model name, using Codex's default model"
        );
        return None;
    }
    Some(model)
}

/// Refuses a thread whose applied policy is more permissive than the one
/// requested. The server reports what it actually applied; a stricter
/// result (for example a managed configuration forcing `readOnly`) is
/// fine, a looser one — `dangerFullAccess`, `externalSandbox`, `never`,
/// a granular policy, a sandbox with `networkAccess` or writable roots
/// beyond the working directory (user config can add both), or an
/// `approvalsReviewer` other than `user` (Codex's own reviewer would
/// approve escapes without SWARM) — is not. This is what catches a request
/// field the server silently ignored.
pub(super) fn verify_effective_policy(
    opened: &ThreadOpened,
    approval: AskForApproval,
    sandbox: SandboxMode,
) -> Result<(), AppError> {
    let effective_sandbox = opened.sandbox.kind.as_str();
    let sandbox_ok = match sandbox {
        SandboxMode::ReadOnly => effective_sandbox == "readOnly",
        SandboxMode::WorkspaceWrite => matches!(effective_sandbox, "readOnly" | "workspaceWrite"),
    };
    let confined = matches!(
        opened.sandbox.network_access,
        Value::Null | Value::Bool(false)
    ) && opened.sandbox.writable_roots.is_empty();
    let effective_approval = opened.approval_policy.as_str();
    let approval_ok = match approval {
        AskForApproval::Untrusted => effective_approval == Some("untrusted"),
        AskForApproval::OnRequest => matches!(effective_approval, Some("untrusted" | "on-request")),
    };
    let reviewer = opened.approvals_reviewer.as_deref();
    let reviewer_ok = reviewer == Some("user");
    if sandbox_ok && confined && approval_ok && reviewer_ok {
        return Ok(());
    }
    Err(AppError::PermissionDenied(format!(
        "codex opened the thread with sandbox {effective_sandbox:?} (network {:?}, writable \
         roots {:?}), approval policy {} and approvals reviewer {reviewer:?} instead of the \
         requested {:?} / {:?} / \"user\" with no network and no extra writable roots — \
         refusing to run it",
        opened.sandbox.network_access,
        opened.sandbox.writable_roots,
        opened.approval_policy,
        sandbox.effective_type(),
        approval.as_str(),
    )))
}

/// Refuses a thread that works in another folder than the session's. The child is
/// started there and `thread/start` names no folder, so the two differ only where
/// something between them moved: on Windows `cmd.exe`, which runs npm's `codex.cmd`,
/// cannot stand in a network folder and goes to the Windows folder instead.
pub(super) async fn verify_folder(
    opened: &ThreadOpened,
    folder: &WorkFolder,
) -> Result<(), AppError> {
    let (wanted, found) = (folder.path(), &opened.cwd);
    let why = match folder.is_at(found.clone()).await {
        Ok(true) => return Ok(()),
        Ok(false) => String::new(),
        Err(error) => format!(" (They Could Not Be Compared: {error})"),
    };
    let hint = if cfg!(windows) && wanted.starts_with(r"\\") {
        " A Codex That npm Installed Cannot Start In A Network Folder: Give The Folder A Drive \
         Letter, And Choose It By That."
    } else {
        ""
    };
    Err(AppError::PermissionDenied(format!(
        "Codex Works In {found} And Not In {wanted}, The Folder Of This Session, So It Is \
         Refused{why}.{hint}"
    )))
}

/// What this adapter can honestly promise.
pub(super) fn codex_capabilities() -> Capabilities {
    Capabilities {
        // item/agentMessage/delta and the reasoning deltas.
        partial_deltas: true,
        // thread/resume.
        resume: true,
        // Token usage arrives as thread/tokenUsage/updated and rides the turn's
        // settlement; Codex never reports a dollar figure.
        native_cost: false,
        permission_modes: vec![
            "restricted".to_string(),
            "standard".to_string(),
            "write_enabled".to_string(),
        ],
        // turn/interrupt stops the turn and keeps the thread.
        cancel_granularity: CancelGranularity::Graceful,
        // A message sent while a turn runs is queued by the scheduler for
        // the next turn; nothing is injected into the running one.
        interrupt_midturn: false,
        // The child, and with it the thread, runs in the worktree.
        worktree_aware: true,
        // Approvals are server requests answered on the wire.
        interactive_permissions: true,
    }
}
