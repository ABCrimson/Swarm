//! Trust-tier mapping, the child's environment (its private `CODEX_HOME`,
//! current-directory exe lookup off), requested-model filtering,
//! effective-policy verification and capabilities.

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
/// - Restricted: read-only, `untrusted` approvals and the `read-only` sandbox;
/// - Standard: workspace writes, every non-trusted command asked about,
///   `untrusted` approvals and `workspace-write`;
/// - WriteEnabled: workspace writes, the model decides when to ask,
///   `on-request` approvals and `workspace-write`.
///
/// Where `folder` is the home folder or contains it, nothing may be written
/// without a question ([`WorkFolder`]). WriteEnabled never gets here for such a
/// folder, and Standard runs under Restricted's policy, because `untrusted` with
/// `workspace-write` does let a write pass unasked. What Codex does is not in the
/// schema, which only names the values; it was read in the sources of 0.180.0 and
/// 0.181.0-alpha.18 (`codex-rs` at
/// <https://github.com/openai/codex/tree/rust-v0.181.0-alpha.18>, 2026-12-27):
///
/// - A patch is always asked about under `untrusted`, whatever the sandbox
///   (`assess_patch_safety` in `core/src/safety.rs`), and so is a command, unless
///   an exec-policy rule allows it (`core/src/exec_policy.rs`).
/// - Such rules can come from the home folder itself. `thread/start` trusts the
///   project of a `cwd` that its sandbox can write to
///   (`app-server/src/request_processors/thread_processor.rs`), and a trusted
///   project's `.codex/` is loaded. For the home folder that is the operator's own
///   `~/.codex`, which the private `CODEX_HOME` (`super::home`) keeps out: a
///   command that its `rules/` allow runs unasked and outside the sandbox.
/// - One Allow for a command that reads its input (a shell, `python`) covers
///   what the model types into it later, if it was not started outside the sandbox
///   (`core/src/unified_exec/stdin_approval.rs`), so with a writable folder it
///   writes there and nobody is asked.
///
/// Under `read-only` the project is not trusted. On Linux and macOS no command can
/// write in that sandbox; one that has to is asked about again when the sandbox
/// stopped it, and runs outside it after an Allow. On Windows Codex runs a command
/// in a sandbox only if its configuration names one
/// (`core/src/config/windows_sandbox_config.rs`), and the private one names none, so
/// the question before a command is all that stands between it and a write. There
/// what is typed into it later would not be asked about either, `read-only` or not.
/// So no command gets a terminal in such a folder, on any platform: the private
/// configuration turns `unified_exec_tty` off (`super::home`), which refuses a
/// command that wants one (`core/src/tools/handlers/unified_exec/preparation.rs`),
/// and the input of every other is closed
/// (`core/src/unified_exec/process_manager.rs`).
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
        // `cwd` is a thread/start parameter.
        worktree_aware: true,
        // Approvals are server requests answered on the wire.
        interactive_permissions: true,
    }
}
