//! The `claude` CLI's spawn contract: the argv each trust tier maps to,
//! the probe's argv, the child's environment, and the capabilities the
//! adapter advertises.

use std::collections::HashMap;

use uuid::Uuid;

#[cfg(doc)]
use super::ClaudeCodeAdapter;
#[cfg(doc)]
use crate::agent::{
    WorkFolder,
    adapter::{AgentAdapter, AgentSpawnSpec},
};

use super::{DISABLE_BACKGROUND_TASKS_ENV, DISABLE_CRON_ENV, MAX_TURNS_PER_TURN};
use crate::agent::adapter::{CancelGranularity, Capabilities, TrustTier};
use crate::error::AppError;

// ── Trust tiers ──────────────────────────────────────────────────────

/// Parses [`AgentSpawnSpec::permission_mode`] into a
/// [`TrustTier`]. `None` resolves to
/// [`TrustTier::Standard`]; any string outside the exact
/// three-token vocabulary is rejected rather than guessed at.
pub(super) fn parse_trust_tier(raw: Option<&str>) -> Result<TrustTier, AppError> {
    TrustTier::from_token(raw).ok_or_else(|| {
        AppError::PermissionDenied(format!(
            "Unrecognized Claude Code Trust Tier {:?}; Refusing To Spawn Rather Than \
             Guess A Permission Mode (Never bypassPermissions)",
            raw.unwrap_or_default()
        ))
    })
}

/// The `--permission-mode` value for `tier`. Every tier passes one, the
/// Standard tier included, so the mode never comes from a settings file:
/// sessions load no project settings (`--setting-sources ""`), and the
/// flag also overrides a settings `defaultMode` (measured on 2.1.281
/// with project settings loaded: `"defaultMode": "acceptEdits"` made
/// `initialize` report `acceptEdits`, and `--permission-mode manual`,
/// the name the CLI has accepted for its default mode since 2.1.200,
/// overrode it).
///
/// What each tier means for this provider. No tier maps to
/// `bypassPermissions`, so this adapter cannot construct that flag value
/// (`tests::bypass_permissions_is_unconstructible`):
///
/// - Restricted: read-only exploration. `--restricted` (no command-running
///   tools, no `WebFetch`, file tools confined to the working directory),
///   `--permission-mode dontAsk` (anything not pre-approved is denied
///   without asking), and a deny list for the tools that write (`Write`,
///   `Edit`, `NotebookEdit`, the worktree tools, `DesignSync`) or send data
///   out (`WebSearch`, `PushNotification`, `SendMessage`).
/// - Standard: `--permission-mode manual`, the CLI's default mode, pinned by
///   the flag. Reads run, anything that needs approval (commands with side
///   effects, file edits) is asked of the human, the worktree tools are
///   denied, and the destructive Bash patterns in [`deny_list`] are denied
///   as a convenience fence (other spellings reach the human).
/// - WriteEnabled: `--permission-mode acceptEdits`. File edits and the
///   filesystem commands `mkdir`/`touch`/`rm`/`rmdir`/`cp`/`sed` in the
///   working directory run without asking; other commands are asked of the
///   human, and the same deny list as Standard applies. `mv` is asked from
///   Claude Code 2.1.340 on (its CHANGELOG); an older accepted CLI (2.1.318
///   to 2.1.339) can still run it unasked. This tier never reaches here for
///   the home folder or one that contains it: [`WorkFolder::admits`] refuses
///   it. Standard asks for every write there as it does anywhere.
pub(super) fn permission_mode_flag(tier: TrustTier) -> &'static str {
    match tier {
        TrustTier::Restricted => "dontAsk",
        TrustTier::Standard => "manual",
        TrustTier::WriteEnabled => "acceptEdits",
    }
}

/// The permission modes the `initialize` handshake may report for
/// `tier`. The CLI renamed `default` to "Manual" but still reports
/// `default` for `--permission-mode manual` (2.1.281); both are
/// accepted. Any other answer fails the spawn closed.
pub(super) fn accepted_permission_modes(tier: TrustTier) -> &'static [&'static str] {
    match tier {
        TrustTier::Restricted => &["dontAsk"],
        TrustTier::Standard => &["default", "manual"],
        TrustTier::WriteEnabled => &["acceptEdits"],
    }
}

/// `settings.json` `permissions.deny` entries for `tier`. A bare tool
/// name (`"Bash"`) removes the tool from the model's tool list; the
/// `Tool(pattern)` form denies only matching calls (measured on 2.1.232:
/// `Bash(echo*)` refused `echo hi` while `pwd` ran, and the refusal
/// appeared in `result.permission_denials`).
///
/// Every tier denies `EnterWorktree` and `ExitWorktree`: the CLI allows
/// `EnterWorktree` without a `path` unasked in every mode (`dontAsk`
/// only turns an "ask" into a deny), and it creates a branch plus a
/// checkout under `<cwd>/.claude/worktrees/` and moves the session
/// there (2.1.296). The Agent tool's `isolation: "worktree"` creates a
/// worktree too, so every tier also denies `Agent(isolation:*)`: the
/// `Tool(param:value)` rule form matches any Agent call that sets an
/// `isolation` value (`worktree`, or the cloud-sandbox `remote`) and
/// leaves every other Agent call alone (added in Claude Code 2.1.178, per
/// the 2.1.178 entry of Claude Code's CHANGELOG,
/// <https://raw.githubusercontent.com/anthropics/claude-code/main/CHANGELOG.md>;
/// documented under "Match by input parameter" in the permissions docs;
/// the probe's 2.1.318 floor includes it). No `can_use_tool` ask is
/// involved: the CLI refuses the call itself, so it appears in
/// `result.permission_denials`. The rule's effect on the real CLI is
/// not measured here (it needs a model turn); the fixtures prove the
/// argv and the report path only.
///
/// Every tier also denies `SendMessage` and `ListAgents`: they reach the
/// operator's other Claude Code sessions, and `SendMessage` can resume a
/// finished subagent in the background, a turn SWARM did not start. The
/// cost is that a worker starts a new Agent instead of continuing a
/// finished one. `ScheduleWakeup` and `Monitor` start later turns too:
/// [`DISABLE_CRON_ENV`] leaves `ScheduleWakeup` listed and
/// [`DISABLE_BACKGROUND_TASKS_ENV`] leaves `Monitor` listed (2.1.358).
/// Restricted needs no `Monitor` entry, because `--restricted` and the
/// `Bash` deny remove that tool.
///
/// Restricted adds the tools that write or reach out: under
/// `--restricted` the `Bash` and `PowerShell` entries are redundant (the
/// flag removes both) and stay as a second fence; `Write`, `Edit` and
/// `NotebookEdit` are not removed by the flag; `DesignSync` writes to
/// claude.ai design projects, and `WebSearch` and `PushNotification`
/// send data out.
///
/// For Standard/WriteEnabled these patterns are a convenience fence, not
/// a boundary: shell spellings are unbounded (`rm -r -f`, `rm -fr`, `git
/// push origin +main`) and PowerShell is not covered. The gate is the
/// permission mode plus the human: in `manual` every call the CLI does
/// not auto-approve becomes a `can_use_tool` ask; `acceptEdits`
/// additionally auto-approves file edits and
/// `mkdir`/`touch`/`rm`/`rmdir`/`cp`/`sed` inside the working directories
/// (2.1.296). `mv` is asked from Claude Code 2.1.340 on (its CHANGELOG);
/// an older accepted CLI (2.1.318 to 2.1.339) can still run it unasked.
/// Where the CLI's PowerShell tool is on, `Set-Content`, `Add-Content`,
/// `Clear-Content` and `Remove-Item` on in-scope paths run unasked too
/// (permission-modes docs, read 2026-12-25).
pub(super) fn deny_list(tier: TrustTier) -> &'static [&'static str] {
    match tier {
        TrustTier::Restricted => &[
            "Bash",
            "PowerShell",
            "Write",
            "Edit",
            "NotebookEdit",
            "EnterWorktree",
            "ExitWorktree",
            "Agent(isolation:*)",
            "SendMessage",
            "ListAgents",
            "ScheduleWakeup",
            "DesignSync",
            "WebSearch",
            "PushNotification",
        ],
        TrustTier::Standard | TrustTier::WriteEnabled => &[
            "EnterWorktree",
            "ExitWorktree",
            "Agent(isolation:*)",
            "SendMessage",
            "ListAgents",
            "ScheduleWakeup",
            "Monitor",
            "Bash(rm -rf*)",
            "Bash(git push --force*)",
            "Bash(git push -f*)",
            "Bash(git reset --hard*)",
            "Bash(sudo*)",
        ],
    }
}

/// Condition A, inline: the JSON STRING passed verbatim to `--settings`,
/// the only settings a session loads (`--setting-sources ""`). Never a
/// file: a settings file written into the worker's worktree would be
/// committed by the ship chain, keep the worktree dirty (so `git
/// worktree remove` refuses), and could clobber a human-committed
/// `.claude/settings.json`.
///
/// The deny list is the tier's [`deny_list`] followed by `repo_deny`, the
/// `permissions.deny` strings of the repo's own `.claude/settings.json`
/// ([`repo_deny_entries`]): a repo can only narrow what a session may
/// do. `disableAllHooks` stays as a second fence behind the empty
/// setting sources (measured on 2.1.296: with `--setting-sources
/// project` an untrusted repo's `SessionStart` hook ran during the
/// `initialize` handshake, and with this key it did not).
/// `disableBypassPermissionsMode` and `disableAutoMode` refuse the two
/// modes that skip the human (measured on 2.1.296: with them,
/// `--permission-mode auto` came back as `default`).
///
/// `crossSessionInbound: "refuse"` makes SWARM a worker's only sender:
/// without it another Claude Code session on the machine can start a turn
/// in an idle worker or add text to a running one. `disableWorkflows`
/// removes the `Workflow` tool: a workflow runs in the background and
/// returns its result in a later turn, which SWARM would drop.
/// `enableArtifact: false` keeps publishing to claude.ai off whatever the
/// CLI's default under `-p` is; no other settings source can turn it back
/// on.
pub(super) fn inline_settings_json(tier: TrustTier, repo_deny: &[String]) -> String {
    let deny: Vec<&str> = deny_list(tier)
        .iter()
        .copied()
        .chain(repo_deny.iter().map(String::as_str))
        .collect();
    serde_json::json!({
        "disableAllHooks": true,
        "crossSessionInbound": "refuse",
        "disableWorkflows": true,
        "enableArtifact": false,
        "permissions": {
            "deny": deny,
            "disableBypassPermissionsMode": "disable",
            "disableAutoMode": "disable",
        },
    })
    .to_string()
}

/// The `permissions.deny` string entries of a repo's
/// `.claude/settings.json` text, in order, or `None` when the text is not
/// a JSON object (invalid JSON, a non-object root), so the caller can say
/// so. A leading byte-order mark is dropped, as the CLI itself does
/// (2.1.358). Anything else in the file (`env`, `apiKeyHelper`, hooks,
/// `allow`, `defaultMode`, ...) is never read; non-string entries and
/// empty strings are skipped, and an object without a deny list yields an
/// empty one.
pub(super) fn repo_deny_entries(settings: &str) -> Option<Vec<String>> {
    let settings = settings.strip_prefix('\u{feff}').unwrap_or(settings);
    let Ok(serde_json::Value::Object(root)) = serde_json::from_str(settings) else {
        return None;
    };
    Some(
        root.get("permissions")
            .and_then(|permissions| permissions.get("deny"))
            .and_then(serde_json::Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(serde_json::Value::as_str)
            .filter(|entry| !entry.trim().is_empty())
            .map(str::to_owned)
            .collect(),
    )
}

/// Most bytes of JSON the entries appended to the inline deny list may
/// take together. The settings travel on the command line
/// (`--settings`), and Windows caps the whole command line at 32,767
/// characters, so a repo's own list must not be able to push the spawn
/// over it; 8 KiB still fits (the settings argument reaches about
/// 16.4 KiB in the worst case, an entry made of quotes or backslashes,
/// which Windows argument quoting doubles).
pub(super) const REPO_DENY_MAX_JSON_BYTES: usize = 8 * 1024;

/// The longest prefix of `entries`, in file order, whose JSON array form
/// fits in [`REPO_DENY_MAX_JSON_BYTES`], and how many entries were left
/// out. It stops at the first entry that does not fit rather than skip
/// to a shorter later one, so what is kept is exactly what the file
/// lists first.
pub(super) fn cap_repo_deny(entries: Vec<String>) -> (Vec<String>, usize) {
    // The array's brackets, then each entry quoted and comma-separated.
    let mut used: usize = 2;
    let mut kept = 0;
    for entry in &entries {
        let quoted = serde_json::to_string(entry).map_or(usize::MAX, |json| json.len());
        let comma = usize::from(kept > 0);
        match used
            .checked_add(quoted)
            .and_then(|sum| sum.checked_add(comma))
        {
            Some(next) if next <= REPO_DENY_MAX_JSON_BYTES => {
                used = next;
                kept += 1;
            }
            _ => break,
        }
    }
    let dropped = entries.len() - kept;
    let mut entries = entries;
    entries.truncate(kept);
    (entries, dropped)
}

/// What this adapter can honestly promise — identical for every trust
/// tier: the tier changes what the CLI is ALLOWED to do, never what the
/// protocol can do.
pub(super) fn claude_code_capabilities() -> Capabilities {
    Capabilities {
        partial_deltas: true,
        resume: true,
        native_cost: true,
        // The values `AgentSpawnSpec::permission_mode` accepts
        // (`parse_trust_tier`), not the CLI's own mode names.
        permission_modes: ["restricted", "standard", "write_enabled"]
            .map(String::from)
            .into(),
        // The `interrupt` control request stops the turn and keeps the
        // process and the conversation.
        cancel_granularity: CancelGranularity::Graceful,
        // The CLI can fold a message into a running turn, but a session
        // rejects `send_turn` while busy and the scheduler serializes
        // turns, so SWARM never injects mid-turn.
        interrupt_midturn: false,
        worktree_aware: true,
        // `can_use_tool` over `--permission-prompt-tool stdio` blocks the
        // CLI until `respond_permission` answers it.
        interactive_permissions: true,
    }
}

/// Every argument the CLI gets for a session (the binary itself
/// excluded). `resume` selects `--resume <key>` (rehydration) over
/// `--session-id <worker_id>` (a fresh session keyed by the worker's own
/// UUID). `repo_deny` goes after the tier's deny list in the inline
/// settings ([`inline_settings_json`]).
pub(super) fn build_claude_flags(
    worker_id: Uuid,
    model: &str,
    tier: TrustTier,
    resume: Option<&str>,
    repo_deny: &[String],
) -> Vec<String> {
    let mut argv: Vec<String> = [
        "-p",
        "--output-format",
        "stream-json",
        "--input-format",
        "stream-json",
        "--include-partial-messages",
        "--verbose",
        "--model",
        model,
        "--max-turns",
        MAX_TURNS_PER_TURN,
        // Condition A: no user, local or project settings, no configured
        // MCP servers and no claude.ai connectors. `--strict-mcp-config`
        // still allows the CLI's built-in servers (`claude --help`,
        // 2.1.358); the artifacts one is turned off by `enableArtifact`
        // in the inline settings. A repo's `.claude/settings.json` would
        // otherwise run its `apiKeyHelper` and apply its `env` during the
        // handshake, before any approval (2.1.296), and its
        // `.claude/agents` would load. The inline
        // settings below are the only settings the session has. The same
        // gate also keeps the repo's `CLAUDE.md`, `.claude/rules` and
        // `.claude/skills` out of a worker's context: the 2.1.296 CLI
        // loads them only when the `projectSettings` source is on
        // (verified at runtime on Claude Code 2.1.296, 2026-10-13).
        // `AGENTS.md` did not load under either setting (its gating
        // remains source-only).
        "--setting-sources",
        "",
        "--strict-mcp-config",
        "--permission-prompt-tool",
        "stdio",
        "--permission-prompts",
        "host",
    ]
    .map(String::from)
    .into();
    argv.extend([
        "--settings".to_owned(),
        inline_settings_json(tier, repo_deny),
    ]);
    argv.extend(["--permission-mode", permission_mode_flag(tier)].map(String::from));
    if tier == TrustTier::Restricted {
        argv.push("--restricted".to_owned());
    }
    match resume {
        Some(session_key) => argv.extend(["--resume".to_owned(), session_key.to_owned()]),
        None => argv.extend(["--session-id".to_owned(), worker_id.to_string()]),
    }
    argv
}

/// Arguments for [`ClaudeCodeAdapter::probe`]'s throwaway process: the
/// control protocol and nothing that could spend tokens or touch a
/// session on disk. `--setting-sources ""` loads no settings file at
/// all, so a `.claude/settings.json` planted where the probe runs cannot
/// run its `apiKeyHelper` or apply its `env` (2.1.296); the probe also
/// runs in a fresh private directory of its own.
pub(super) fn probe_flags() -> Vec<String> {
    [
        "-p",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--no-session-persistence",
        "--setting-sources",
        "",
        "--settings",
        r#"{"disableAllHooks":true}"#,
        "--strict-mcp-config",
    ]
    .map(String::from)
    .into()
}

/// Environment additions for every `claude` child this adapter starts.
pub(super) fn child_env() -> HashMap<String, String> {
    [DISABLE_BACKGROUND_TASKS_ENV, DISABLE_CRON_ENV]
        .map(|name| (name.to_owned(), "1".to_owned()))
        .into()
}
