//! The adapter contract: one Rust trait pair every provider CLI
//! implements, so Claude Code, Codex, and any later provider land
//! normalized `agent_*` events on the same ordered spine (see
//! `crate::events::emitter` for the event family and
//! `crate::orchestration` for the spine itself). The webview chat path
//! (`src/lib/anthropic.ts`) lives in TypeScript and does not implement
//! these traits.
//!
//! ## Two traits: launch vs. live conversation
//!
//! [`AgentAdapter`] is the provider-level, stateless launcher — one
//! instance per provider, asked "what can you do" ([`AgentAdapter::capabilities`]),
//! "are you usable right now" ([`AgentAdapter::probe`]), and "start a
//! session" ([`AgentAdapter::spawn`]). [`AgentSession`] is the
//! per-worker, stateful handle to one live conversation — send a turn,
//! cancel it, answer a permission prompt, shut the process down.
//!
//! ## Why [`AgentSession`] boxes its futures and [`AgentAdapter`] does not
//!
//! [`AgentSession`] must stay dyn-compatible: the registry holds every
//! live session as `Arc<dyn AgentSession>`, and an `async fn` or a
//! return-position `impl Future` makes a trait non-dyn-compatible. Its
//! methods therefore return [`BoxFuture`], the same
//! `Pin<Box<dyn Future + Send>>` `#[async_trait]` would generate,
//! written by hand so the crate needs no macro dependency.
//! [`AgentAdapter`] is only ever used through concrete types (the
//! `with_adapter!` macro in `commands::agent` gives each provider its
//! own monomorphic match arm), so [`AgentAdapter::probe`] and
//! [`AgentAdapter::spawn`] return `impl Future + Send` and allocate
//! nothing; implementations write them as `async fn`. The `Send` bound
//! is what lets a command handler that awaits them be stored as the
//! command registry's `Send` boxed future.
//!
//! ## Capabilities honesty doctrine
//!
//! [`Capabilities`] exists so the UI can disable an affordance instead
//! of silently no-op'ing it when a provider structurally cannot do
//! something. Every field an adapter reports must be backed by the
//! provider's verified behavior, not an aspiration: an adapter that
//! cannot honestly claim a capability reports `false` (or the honest
//! variant) rather than letting the affordance degrade silently in the
//! client.
//!
//! ## The three conditions every adapter satisfies
//!
//! Measured against `claude` 2.1.232 when the adapter layer was
//! designed, and binding on every provider since:
//!
//! - **Condition A** (controlled config environment): a worker's
//!   provider CLI never loads the operator's personal settings, plugins,
//!   hooks or MCP servers, nor the repo's project settings (Claude Code:
//!   `--setting-sources ""`, `--strict-mcp-config`, inline `--settings`
//!   with `disableAllHooks`). A repo's `.claude/settings.json` can only
//!   narrow a session: SWARM appends its `permissions.deny` strings to
//!   the inline deny list, and nothing else the repo's `.claude/` holds
//!   loads (`env`, `apiKeyHelper`, hooks, `allow`, `ask`,
//!   `defaultMode`, `.claude/agents`). The repo's `CLAUDE.md`,
//!   `.claude/rules` and `.claude/skills` do not reach Standard or
//!   WriteEnabled workers either: the 2.1.296 CLI gates them on the
//!   `projectSettings` source (verified at runtime on Claude Code 2.1.296,
//!   2026-10-13: they load under `--setting-sources project`, not under
//!   `""`). The `AGENTS.md` walk did not load under either setting, and
//!   its gating remains source-only. SWARM itself reads the working
//!   directory's `AGENTS.md` and `CLAUDE.md` for Standard and
//!   WriteEnabled workers and sends them, size-capped and counted, as the
//!   `initialize` request's `appendSystemPrompt`; `@` imports in them are
//!   not followed, and Restricted workers get neither (`claude_code`'s
//!   `instructions` module, ADR-0038's amendment of 2026-12-01). The
//!   bytes each provider CLI receives this way are committed in
//!   `instruction-budget.json` beside this file, where a test holds them.
//! - **Condition B** (synthesize the terminal receipt on ungraceful
//!   exit): see [`AgentSession::shutdown`]'s doc.
//! - **Condition C** (never gate permissions on `allowedTools`): see
//!   [`PermissionDecision`]'s doc.

use std::pin::Pin;

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::work_folder::WorkFolder;
use crate::error::AppError;
use crate::events::Provenance;

/// A future boxed for storage behind a trait object — the hand-written
/// equivalent of what `#[async_trait]` generates. The crate's one boxed
/// future shape: [`AgentSession`]'s methods and the command registry's
/// handlers return it. See the module doc's "Why [`AgentSession`] boxes
/// its futures" section.
pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Provider-native session identifier — a Claude Code `session_id`
/// (UUID-shaped, but provider-owned, never SWARM-generated), a Codex
/// thread id, or whatever opaque handle the provider's own `--resume`
/// equivalent expects back. Never parsed or validated by SWARM; stored
/// and returned verbatim (see [`AgentSession::session_key`]'s doc): the
/// provider CLI owns the conversation, SWARM stores only this opaque key
/// and the cwd.
pub type SessionKey = String;

/// Correlation id for one turn within a session. Provider-scoped and
/// opaque to SWARM — some providers may hand back their own turn/item
/// id; SWARM does not require it to be a UUID.
pub type TurnId = String;

/// Correlation id for one outstanding permission request within a
/// turn. Opaque, provider- or SWARM-generated depending on the
/// provider's protocol shape.
pub type PermissionId = String;

/// Which provider CLI a worker is driven by.
///
/// A closed, typed enum — not a bare string — following the
/// [`crate::events::InputSource`] precedent for wire enums: an unknown
/// or misspelled provider value fails IPC/event deserialization
/// outright rather than silently coercing into some default. Wire form
/// is `snake_case` (`"claude_code"`, `"webview_anthropic"`, ...),
/// matching every other closed-set enum in this codebase.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProviderId {
    /// `claude` CLI, `stream-json` over piped stdio
    /// (`crate::agent::claude_code`).
    ClaudeCode,
    /// `codex app-server`, JSON-RPC 2.0 over piped stdio
    /// (`crate::agent::codex`).
    Codex,
    /// `opencode serve` over HTTP + SSE. Reserved: no adapter yet.
    OpenCode,
    /// Gemini CLI over ACP. Reserved: no adapter yet.
    Gemini,
    /// The webview-direct `@anthropic-ai/sdk` chat path
    /// (`src/lib/anthropic.ts`). It lives in TypeScript, so it cannot
    /// implement [`AgentSession`]. Reserved for tagging that path.
    WebviewAnthropic,
}

impl ProviderId {
    /// The `snake_case` wire name serde writes for this provider.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ClaudeCode => "claude_code",
            Self::Codex => "codex",
            Self::OpenCode => "open_code",
            Self::Gemini => "gemini",
            Self::WebviewAnthropic => "webview_anthropic",
        }
    }
}

/// How precisely an adapter can target a cancel at one in-flight turn.
///
/// Closing a provider's stdin is not a cancel (the child finishes the
/// turn regardless), and on Windows `kill()` is `TerminateProcess`,
/// with no graceful signal for a piped child. A provider without an
/// in-band cancel message is therefore `KillOnly` (a kill took 43ms on
/// `claude` 2.1.232). Claude Code's `interrupt` control request makes
/// it `Graceful`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CancelGranularity {
    /// The only lever available is killing the whole child process —
    /// coarse, but fast and reliable; the live session is gone after.
    KillOnly,
    /// The provider's own protocol has a real in-band cancel message
    /// (Claude Code's `interrupt` control request, say) that stops the
    /// turn without tearing down the session or the process.
    Graceful,
}

/// SWARM's spawn-time trust dial: a closed vocabulary of three wire tokens,
/// the same for every provider. Deliberately NOT a provider's raw mode
/// strings: each adapter's `parse_trust_tier` accepts only these three from
/// [`AgentSpawnSpec::permission_mode`] and fails closed on anything else, and
/// maps them onto its provider's own settings (`claude_code/tier.rs`,
/// `codex/tier.rs`). No variant maps to a bypass-everything mode.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TrustTier {
    /// Read-only exploration; what is not pre-approved is refused or asked.
    Restricted,
    /// The default: reads run, anything with side effects is asked.
    Standard,
    /// File edits in the working directory run unasked. Refused where that is
    /// the home folder or contains it ([`WorkFolder`]).
    WriteEnabled,
}

impl TrustTier {
    /// The tier that [`AgentSpawnSpec::permission_mode`] names, exactly as it
    /// is spelled on the wire; `None` for any other token. Without a token it is
    /// [`TrustTier::Standard`].
    pub(crate) fn from_token(token: Option<&str>) -> Option<Self> {
        match token {
            None | Some("standard") => Some(Self::Standard),
            Some("restricted") => Some(Self::Restricted),
            Some("write_enabled") => Some(Self::WriteEnabled),
            Some(_) => None,
        }
    }
}

/// What a provider adapter can honestly promise. See the module doc's
/// "Capabilities honesty doctrine".
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Capabilities {
    /// Streams sub-message deltas at all (as opposed to only ever
    /// handing back one whole-message terminal block). Delta size is the
    /// provider's: Claude Code's `--include-partial-messages` streamed
    /// sentence-clause chunks (4-6 per response) on 2.1.232, coarser
    /// than the webview SDK's token-level stream.
    pub partial_deltas: bool,
    /// The provider can resume a prior conversation by session key
    /// ([`AgentSpawnSpec::resume`]; Claude Code's `--resume`), context
    /// and tool results of error-terminated turns included.
    pub resume: bool,
    /// The provider's own terminal receipt carries a real
    /// dollar-denominated cost (Claude Code's `total_cost_usd`), not a
    /// client-side token-count estimate. Killed turns lose cost data (no
    /// receipt on an ungraceful exit) — see [`AgentSession::shutdown`]'s
    /// Condition B doc.
    pub native_cost: bool,
    /// Every value [`AgentSpawnSpec::permission_mode`] accepts for this
    /// provider: SWARM's trust-tier tokens (`"restricted"`,
    /// `"standard"`, `"write_enabled"` for both Claude Code and Codex),
    /// never a provider's raw mode names. Free-form strings rather than
    /// a shared enum, because providers need not offer the same tiers.
    pub permission_modes: Vec<String>,
    /// How precisely this adapter can target a cancel — see
    /// [`CancelGranularity`].
    pub cancel_granularity: CancelGranularity,
    /// Whether a turn can be steered mid-flight (a follow-up message
    /// injected while the provider is still working), as opposed to
    /// only ever being queued for the *next* turn. The chat's busy-state
    /// button follows it: "Interrupt" when `true`, "Queue Next Turn"
    /// when `false`.
    pub interrupt_midturn: bool,
    /// The adapter runs the provider in an arbitrary worktree
    /// ([`AgentSpawnSpec::folder`] becomes the child's working directory)
    /// rather than requiring the CLI's own ambient one.
    pub worktree_aware: bool,
    /// The provider's protocol supports a real `agent_permission_request`
    /// -> [`AgentSession::respond_permission`] round trip: the provider
    /// blocks on a pending question until the session answers it on the
    /// wire (Claude Code's `can_use_tool` control request, Codex's
    /// JSON-RPC approval request). A request whose `suggestedDecision`
    /// is set reports a decision already made and needs no answer. UI
    /// affordances (Allow/Deny buttons instead of a read-only notice)
    /// MUST branch on this flag and on `suggestedDecision`.
    pub interactive_permissions: bool,
}

/// Result of [`AgentAdapter::probe`] — "is this provider usable right
/// now," checked before a spawn is attempted rather than discovered as
/// a spawn failure. Auth is never SWARM's to store: a probe reports what
/// it observed, never a credential.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeReport {
    /// The provider CLI was found, responded, and can authenticate.
    /// `false` covers "not on PATH", "too old" and "not signed in"
    /// alike — [`Self::detail`] carries the distinction for display.
    pub available: bool,
    /// Provider CLI version string, when determinable.
    pub version: Option<String>,
    /// Human-readable, Title Case detail for the worker-state surface
    /// ("Claude Code CLI Not Signed In", "Signed In (Claude Max)") —
    /// never a secret or an account identifier.
    pub detail: Option<String>,
}

/// The turn a session runs now.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenTurn {
    /// The id every event of the turn carries.
    pub turn_id: TurnId,
    /// When the session accepted the turn, Unix ms.
    pub started_at_ms: i64,
    /// [`AgentSession::cancel`] was called for it and it has not settled yet.
    pub cancelling: bool,
}

/// A question the provider is blocked on until
/// [`AgentSession::respond_permission`] answers it.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenPermission {
    /// What `agent_permission_respond` takes back.
    pub request_id: PermissionId,
    /// The seq of its `agent_permission_request` event; `None` until the
    /// writer has acknowledged it, and for good when persisting it failed.
    pub seq: Option<u64>,
    /// The turn that asks. For a Codex sub-agent, the sub-agent's own.
    pub turn_id: TurnId,
    /// The provider's id of the call that it is about, as the event has it;
    /// `None` for Codex, whose `input` names the call as `itemId`.
    pub tool_use_id: Option<String>,
    /// The tool, as the event names it.
    pub tool: String,
    /// The event's input, or a part of it (see `input_truncated`). A long patch
    /// is no part of it: its `changes` are whole or left out.
    pub input: serde_json::Value,
    /// `input` was cut to 64 KiB of JSON, or `message` to 4 KiB. Allow runs
    /// the whole input the session holds, so a client reads the event at `seq`,
    /// which has both whole, before offering it.
    pub input_truncated: bool,
    /// The provider's own words, when it sent any, or the start of them (see
    /// `input_truncated`).
    pub message: Option<String>,
    /// When the provider asked, Unix ms.
    pub asked_at_ms: i64,
    /// When the session denies it unanswered; `None` when it never does.
    pub expires_at_ms: Option<i64>,
}

/// One live session, as [`AgentSession::snapshot`] reports it: what its
/// `agent_session_started` said, and where it stands now.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSessionSnapshot {
    /// The worker the session belongs to.
    pub worker_id: Uuid,
    /// The provider that runs it.
    pub provider: ProviderId,
    /// See [`AgentSession::session_key`].
    pub session_key: SessionKey,
    /// The model that answers now: a session-wide change
    /// (`agent_model_changed`, scope `session`) is in it, a change for one
    /// turn is not.
    pub model: String,
    /// The tier it was spawned with.
    pub trust_tier: TrustTier,
    /// Its working directory.
    pub cwd: String,
    /// `true` when that is the user's home folder, which is no project.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub in_home: Option<bool>,
    /// What its provider can do.
    pub capabilities: Capabilities,
    /// When the session was announced, Unix ms.
    pub started_at_ms: i64,
    /// The running turn; `None` when idle.
    pub turn: Option<OpenTurn>,
    /// Every question open now, oldest first.
    pub open_permissions: Vec<OpenPermission>,
}

/// Everything [`AgentAdapter::spawn`] needs to start one session.
///
/// `resume` is `Some` to rehydrate an existing conversation
/// (`--resume`/equivalent) and `None` to start fresh, in which case the
/// adapter mints its own new [`SessionKey`] (for Claude Code, the
/// worker's UUID itself becomes the `--session-id`).
#[derive(Debug, Clone)]
pub struct AgentSpawnSpec {
    /// UUID of the SWARM worker this session belongs to — the SUBJECT
    /// stamped on every `agent_*` event this session produces.
    pub worker_id: Uuid,
    /// The folder the provider process runs in: the worker's worktree when
    /// isolated, matching [`Capabilities::worktree_aware`], else one that was
    /// compared with the home folder. A resumed session is compared anew.
    pub folder: WorkFolder,
    /// Model alias/id to request, when the provider supports selecting
    /// one. `None` defers to the provider's own default.
    pub model: Option<String>,
    /// Resume an existing session by its provider-native key, instead
    /// of starting a fresh conversation.
    pub resume: Option<SessionKey>,
    /// Trust tier to run under, one of [`Capabilities::permission_modes`].
    /// `None` selects the adapter's default tier; any value outside that
    /// list fails the spawn closed, and so does one that the folder does not
    /// admit ([`WorkFolder`]).
    pub permission_mode: Option<String>,
}

/// One turn's input: the provider-agnostic shape the scheduler and every
/// adapter share. Tool configuration is fixed per session at spawn, not
/// per turn. Its `Debug` leaves the prompt out.
#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnInput {
    /// The user-authored (or tool-injected) prompt text for this turn.
    pub prompt: String,
    /// The recorded request this turn answers.
    #[serde(default)]
    pub request_id: Option<Uuid>,
    /// The seq of its `agent_turn_requested`.
    #[serde(default)]
    pub cause_seq: Option<u64>,
}

impl std::fmt::Debug for TurnInput {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TurnInput")
            .field("request_id", &self.request_id)
            .field("cause_seq", &self.cause_seq)
            .finish_non_exhaustive()
    }
}

impl TurnInput {
    /// Where this turn came from, which outlives the prompt a provider takes.
    pub(crate) fn origin(&self) -> TurnOrigin {
        TurnOrigin {
            request_id: self.request_id,
            cause_seq: self.cause_seq,
        }
    }
}

/// What a turn's events say of where it came from.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct TurnOrigin {
    /// The recorded request the turn answers.
    pub(crate) request_id: Option<Uuid>,
    /// The seq of its `agent_turn_requested`.
    pub(crate) cause_seq: Option<u64>,
}

impl TurnOrigin {
    /// The attribution of an event of this turn: caused by its request, and
    /// by no other worker.
    pub(crate) fn provenance(self) -> Provenance {
        Provenance {
            origin_worker: None,
            cause_seq: self.cause_seq,
        }
    }
}

impl From<&str> for TurnInput {
    /// A prompt that answers no recorded request.
    fn from(prompt: &str) -> Self {
        Self {
            prompt: prompt.to_owned(),
            ..Self::default()
        }
    }
}

/// A human's (or a policy's) answer to one [`crate::events::emitter::AgentPermissionRequestPayload`].
///
/// # Condition C (BINDING): never gate on `allowedTools`
///
/// Measured on `claude` 2.1.232: `--allowedTools Read` did **not**
/// prevent a `Bash` call in `-p` mode. `allowedTools` is an
/// **auto-approve list**, not a restriction — it widens what runs
/// without a prompt, it does not narrow what may run. Any adapter's
/// permission gating MUST rest on the permission mode, a deny list,
/// hooks or the provider's host-answered permission requests, NEVER on
/// an "allowed" list read as a denylist's complement. A
/// `PermissionDecision::Deny` only means something if the adapter's
/// spawn configuration routes the tool through such a gate; this type
/// cannot enforce that on its own.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PermissionDecision {
    /// Allow the requested tool call to proceed.
    Allow,
    /// Deny the requested tool call.
    Deny,
}

/// How a session's underlying process ended, returned by
/// [`AgentSession::shutdown`]. `shutdown` is idempotent, so this same
/// value is what every call after the first one returns too — see its
/// doc.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExitSummary {
    /// Process exit code, when the OS reports one.
    pub exit_code: Option<i32>,
    /// Signal that terminated the process, on Unix: its name for a common
    /// one (`"SIGKILL"`, `"SIGALRM"`, ...), else `"signal <n>"`.
    /// Never populated on Windows, where `TerminateProcess` sets an exit
    /// code instead.
    pub signal: Option<String>,
}

/// Closed, typed terminal status for a settled agent turn. Wire form is
/// `snake_case` (`"ok"`, `"error"`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentTurnStatus {
    /// The turn completed normally.
    Ok,
    /// The turn failed — includes both a provider-reported failure and
    /// a synthesized settlement on ungraceful child exit (Condition B).
    Error,
}

/// Provider-level launcher: what a provider can do, whether it's
/// usable right now, and how to start a new live session. One instance
/// per provider (see [`ProviderId`]), held for the app's lifetime —
/// contrast with [`AgentSession`], one instance per live worker
/// conversation.
///
/// See the module doc for why its async methods return
/// `impl Future + Send` rather than [`BoxFuture`].
pub trait AgentAdapter: Send + Sync {
    /// Which provider this adapter drives.
    fn provider(&self) -> ProviderId;

    /// What this adapter can honestly promise (`partial_deltas`, `resume`,
    /// `native_cost`, `permission_modes`, `cancel_granularity`,
    /// `interrupt_midturn`, `worktree_aware`, `interactive_permissions`) —
    /// see the "Capabilities honesty doctrine" in the module doc.
    /// Synchronous: capability support is a static fact about the
    /// adapter's implementation, not something that requires I/O to learn
    /// (unlike [`Self::probe`], which checks runtime availability).
    fn capabilities(&self) -> Capabilities;

    /// Checks whether the provider CLI is installed, on `PATH`, and
    /// authenticated enough to be worth spawning. Detects and reports;
    /// never stores or returns a credential.
    fn probe(&self) -> impl Future<Output = Result<ProbeReport, AppError>> + Send;

    /// Starts a new live session (or resumes one, per
    /// `spec.resume`) and returns a boxed, type-erased handle to it.
    /// The returned session outlives this call — every subsequent turn
    /// goes through the handle, not back through the adapter.
    fn spawn(
        &self,
        spec: AgentSpawnSpec,
    ) -> impl Future<Output = Result<Box<dyn AgentSession>, AppError>> + Send;
}

/// Per-worker, stateful handle to one live provider conversation.
/// Returned by [`AgentAdapter::spawn`], held by
/// [`crate::agent::registry::AgentSessionRegistry`] for the session's
/// lifetime.
///
/// Session state has three owners and no mirroring: an `AgentSession`
/// impl stores only what it needs to keep the child process and the
/// protocol state alive (stdin writer, pending permissions, current
/// turn) and to answer [`Self::snapshot`] (the facts it announced) — it
/// never mirrors the conversation transcript. The
/// transcript lives in the provider CLI's own memory (recoverable via
/// [`Self::session_key`] + `resume`) and, normalized, in the ordered
/// event log (`agent_block` rows) — never a third copy in this struct.
///
/// # Concurrency contract (BINDING — every implementation must honor this)
///
/// - **One turn in flight at a time; sessions never queue.**
///   [`Self::send_turn`] called while a turn is already in flight on
///   this session MUST return [`AppError::AgentSessionBusy`] rather
///   than block, overwrite, or interleave the new turn with the
///   running one. Turn-level queueing ACROSS turns (deciding which of
///   several pending turns for several sessions gets to run next, and
///   how many run at once) is
///   [`crate::agent::scheduler::AgentScheduler`]'s job — a session that
///   also queued internally would duplicate that logic and let the two
///   layers disagree about ordering. Callers that want a turn queued
///   rather than rejected go through the scheduler.
/// - **[`Self::cancel`] may race [`Self::send_turn`]/[`Self::shutdown`]
///   safely.** A cancel arriving after its turn already settled
///   naturally, or concurrently with a [`Self::shutdown`] tearing the
///   process down, is an ORDINARY outcome an implementation must
///   handle gracefully (e.g. by no-op'ing once there is nothing left
///   to cancel) — never a panic, and never left to corrupt internal
///   state.
/// - **No internal lock may be held across an `.await` point.** Every
///   method here returns a boxed future; if an implementation's state
///   lives behind a `Mutex`/`RwLock`, the guard must be dropped before
///   yielding, not carried across an `.await` — holding one across an
///   await is exactly the shape that would deadlock [`Self::cancel`]
///   racing [`Self::send_turn`] under the rule above.
/// - **Condition B, restated as a hard invariant on this trait:** a
///   turn that is in-flight when [`Self::shutdown`] is called (or the
///   child process dies out from under the session on its own) MUST
///   still produce **exactly one** `agent_turn_settled` for that turn —
///   synthesized by the session itself when the provider never sent
///   its own terminal receipt. Never zero (nothing may wait forever for
///   a receipt that never arrives) and never two (a provider's own
///   late-arriving receipt must not race the synthesized one into a
///   double settlement) — see [`Self::shutdown`]'s doc for the
///   mechanics.
pub trait AgentSession: Send + Sync {
    /// This session's provider-native identifier (see [`SessionKey`]'s
    /// doc). Stable for the session's lifetime.
    fn session_key(&self) -> &SessionKey;

    /// Where the session stands now, for a client that attaches late.
    /// Synchronous: it reads the session's own state under its lock and
    /// never waits for the provider. `None` once the session has begun to
    /// close. A process that ended by itself closes its session when the
    /// adapter sees the end of its stdout, which another process that
    /// inherited stdout can delay: until then the session answers here with
    /// the turn and the questions it had, and no answer reaches the provider.
    /// The registry still holds a closed session, and nothing can be asked of
    /// it.
    fn snapshot(&self) -> Option<AgentSessionSnapshot>;

    /// Sends one turn and returns its [`TurnId`] once the provider has
    /// accepted it (not once it has *completed* — completion is
    /// reported asynchronously via `agent_turn_settled`, see
    /// [`crate::events::emitter::AgentTurnSettledPayload`]).
    ///
    /// Returns [`AppError::AgentSessionBusy`] if a turn is already in
    /// flight on this session — see the trait's concurrency contract
    /// above. Never queues internally.
    ///
    /// **Who ends the request.** `Err` means the session has written no
    /// start (`agent_turn_dispatched`) and no `agent_turn_settled` for the
    /// request, and never will: the caller ends it, as stopped by a person
    /// exactly when it is an [`AppError::AgentSessionStopped`]. `Ok(id)` means
    /// the session has written, or will write, exactly one
    /// `agent_turn_settled` under that id.
    fn send_turn(&self, turn: TurnInput) -> BoxFuture<'_, Result<TurnId, AppError>>;

    /// Resolves once `turn` reaches a terminal settlement — the SAME
    /// settlement `agent_turn_settled` reports, whether the provider
    /// produced it naturally or it was synthesized on ungraceful exit
    /// (Condition B, [`Self::shutdown`]'s doc). A scheduled turn counts
    /// against the concurrency cap until this resolves: `send_turn`
    /// resolving only proves the provider ACCEPTED the turn, not that
    /// executing it is finished.
    ///
    /// **MUST NOT hang past this session's own death.** If the session
    /// is torn down (via [`Self::shutdown`]) before `turn` ever
    /// settles — including a `turn` id that never existed, e.g. a
    /// caller racing a rejected [`Self::send_turn`] — this resolves
    /// `Ok(())` anyway rather than waiting for an event that can no
    /// longer arrive. A caller that wants to distinguish "settled
    /// successfully" from "session died before this turn settled"
    /// reads the persisted `agent_turn_settled`/`agent_session_exited`
    /// rows for the real answer; this method's contract is purely
    /// "stop blocking," not "tell you how it went."
    fn await_turn_completion(&self, turn: TurnId) -> BoxFuture<'_, Result<(), AppError>>;

    /// Cancels an in-flight turn, honoring
    /// [`Capabilities::cancel_granularity`] — `KillOnly` adapters tear
    /// down the whole process (see [`Self::shutdown`]'s Condition B
    /// note on what that means for the terminal receipt); `Graceful`
    /// adapters send the provider's real in-band cancel instead, and may
    /// still fall back to a kill when the provider does not honor it. May
    /// race [`Self::send_turn`]/[`Self::shutdown`] safely — see the
    /// trait's concurrency contract above.
    fn cancel(&self, turn: TurnId) -> BoxFuture<'_, Result<(), AppError>>;

    /// Answers a pending `agent_permission_request` by `req`'s id. See
    /// [`PermissionDecision`]'s Condition C doc — the gate this
    /// resolves must be a real one, not an `allowedTools` list.
    ///
    /// `true` when this call's answer is the one the log records, `false`
    /// when the question is not open: it was answered, withdrawn or never
    /// asked. A `note` reaches the provider only with a denial, and only
    /// where the provider takes one.
    fn respond_permission(
        &self,
        req: PermissionId,
        decision: PermissionDecision,
        note: Option<String>,
    ) -> BoxFuture<'_, Result<bool, AppError>>;

    /// Tears the session down (graceful stop if the provider supports
    /// one, kill otherwise) and returns how the process ended.
    ///
    /// **Idempotent.** A second (or Nth) call MUST NOT re-kill an
    /// already-dead process, error out, or re-emit any event — it
    /// returns the SAME [`ExitSummary`] the first call produced (an
    /// implementation typically caches it behind interior mutability
    /// the first time through). This, together with taking `&self`
    /// rather than `self: Box<Self>`, is what lets a session live
    /// behind `Arc<dyn AgentSession>`: multiple call sites (a cancel
    /// handler, an app-shutdown hook, a health check) can each hold a
    /// reference, and any of them may be the one that actually
    /// triggers teardown, without coordinating who "owns" the one-shot
    /// consumption a `Box<Self>` receiver would have forced.
    ///
    /// # Condition B (BINDING): synthesize the terminal receipt on
    /// ungraceful exit
    ///
    /// Measured on `claude` 2.1.232: exactly one terminal event on every
    /// clean exit, including `max-turns` errors — but **ZERO terminal
    /// events on process kill**. A caller mid-turn when the child is
    /// killed (crash, `kill -9`, an app shutdown racing a live turn)
    /// would otherwise wait forever for an
    /// `agent_turn_settled` that never arrives. Every implementation of
    /// this method MUST itself emit a synthesized `agent_turn_settled`
    /// (`status: `[`AgentTurnStatus::Error`]`) for a turn in flight that
    /// the child has not ended with a receipt of its own by the time it is
    /// dead. **Killed turns lose cost
    /// data** (no `result` line to read `total_cost_usd` from) — the
    /// synthesized settlement's `costUsd`/`usage` are `None`, honestly,
    /// not a fabricated estimate. See the trait's concurrency contract
    /// above for the "never zero, never two" half of this invariant.
    fn shutdown(&self) -> BoxFuture<'_, Result<ExitSummary, AppError>>;

    /// [`Self::shutdown`] for a worker that a person kills: what is left
    /// of the provider's process tree ends with it, also when the provider exits
    /// by itself.
    /// The first call of either tears the session down, and later ones return
    /// its summary.
    ///
    /// The default is right only for a session that has no process.
    fn kill(&self) -> BoxFuture<'_, Result<ExitSummary, AppError>> {
        self.shutdown()
    }

    /// Ends now, in the log, each question and turn that is still open, because
    /// the app closes its log before [`Self::shutdown`] is done or could begin.
    /// The app's close is a person's, so the turns settle as cancelled, unless
    /// the session had failed before. Nothing that the provider still does is
    /// logged after this, and a shutdown under way goes on. Never waits. A
    /// second call, or one after the shutdown, changes nothing.
    ///
    /// The default does nothing, which is right only for a session whose
    /// `shutdown` waits for no process.
    fn end_in_log(&self) {}
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::events::{
        AgentBlockPayload, AgentSessionExitedPayload, AgentSessionStartedPayload, SwarmEvent,
    };
    use crate::orchestration::{EventLog, OrchestrationEngine};

    /// An adapter/session pair proving the trait contract compiles and
    /// that `AgentSession` is object-safe (`spawn` returns a real
    /// `Box<dyn AgentSession>`), and driving a full session lifecycle — spawn → turn → deltas →
    /// settled → shutdown — through a LIVE `OrchestrationEngine` (a real
    /// writer thread and a file-backed log).
    struct MockAdapter {
        sink: crate::events::EventSink,
    }

    impl AgentAdapter for MockAdapter {
        fn provider(&self) -> ProviderId {
            ProviderId::ClaudeCode
        }

        fn capabilities(&self) -> Capabilities {
            Capabilities {
                partial_deltas: true,
                resume: true,
                native_cost: true,
                permission_modes: vec!["default".to_string()],
                cancel_granularity: CancelGranularity::KillOnly,
                interrupt_midturn: false,
                worktree_aware: true,
                interactive_permissions: false,
            }
        }

        async fn probe(&self) -> Result<ProbeReport, AppError> {
            Ok(ProbeReport {
                available: true,
                version: Some("2.1.232".to_string()),
                detail: None,
            })
        }

        async fn spawn(&self, spec: AgentSpawnSpec) -> Result<Box<dyn AgentSession>, AppError> {
            let sink = self.sink.clone();
            let session_key: SessionKey = Uuid::new_v4().to_string();
            sink.emit(SwarmEvent::AgentSessionStarted(
                AgentSessionStartedPayload {
                    worker_id: spec.worker_id,
                    provider: ProviderId::ClaudeCode,
                    session_key: session_key.clone(),
                    model: spec
                        .model
                        .clone()
                        .unwrap_or_else(|| "mock-model".to_string()),
                    cwd: spec.folder.path().to_owned(),
                    in_home: spec.folder.is_home().then_some(true),
                    capabilities: self.capabilities(),
                    trust_tier: None,
                    resumed: None,
                },
            ));
            Ok(Box::new(MockAgentSession::new(
                sink,
                spec.worker_id,
                session_key,
            )))
        }
    }

    /// Mutable state behind [`MockAgentSession`]'s interior mutability —
    /// what makes `send_turn`'s busy-check and `shutdown`'s idempotency
    /// possible with a `&self`-only trait surface.
    #[derive(Default)]
    struct MockSessionState {
        /// `Some` while a turn is in flight; `send_turn` while `Some`
        /// returns [`AppError::AgentSessionBusy`]. This mock settles a
        /// turn inside `send_turn` with no `.await`, so `shutdown` never
        /// sees one in flight; Condition B is proven by the real
        /// adapters' tests (`claude_code/tests.rs`
        /// `shutdown_mid_turn_synthesizes_exactly_one_settlement`,
        /// `codex/tests.rs`
        /// `a_server_death_mid_turn_synthesizes_the_settlement_then_exits`).
        in_flight_turn: Option<TurnId>,
        /// Cached exit summary once `shutdown` has run its teardown
        /// once — every subsequent call returns this without redoing
        /// any work or re-emitting any event.
        shutdown_result: Option<ExitSummary>,
    }

    struct MockAgentSession {
        sink: crate::events::EventSink,
        worker_id: Uuid,
        session_key: SessionKey,
        state: parking_lot::Mutex<MockSessionState>,
    }

    impl MockAgentSession {
        fn new(sink: crate::events::EventSink, worker_id: Uuid, session_key: SessionKey) -> Self {
            Self {
                sink,
                worker_id,
                session_key,
                state: parking_lot::Mutex::new(MockSessionState::default()),
            }
        }
    }

    impl AgentSession for MockAgentSession {
        fn session_key(&self) -> &SessionKey {
            &self.session_key
        }

        fn snapshot(&self) -> Option<AgentSessionSnapshot> {
            None
        }

        fn send_turn(&self, turn: TurnInput) -> BoxFuture<'_, Result<TurnId, AppError>> {
            Box::pin(async move {
                let turn_id: TurnId = Uuid::new_v4().to_string();
                {
                    // Lock scope ends before the emits below.
                    let mut state = self.state.lock();
                    if state.in_flight_turn.is_some() {
                        return Err(AppError::AgentSessionBusy);
                    }
                    state.in_flight_turn = Some(turn_id.clone());
                }

                self.sink.emit(SwarmEvent::AgentTurnDelta(
                    crate::events::AgentTurnDeltaPayload {
                        worker_id: self.worker_id,
                        turn_id: turn_id.clone(),
                        block_index: 0,
                        kind: "text".to_string(),
                        text: turn.prompt.clone(),
                        restart: None,
                    },
                ));
                self.sink.emit(SwarmEvent::AgentBlock(AgentBlockPayload {
                    worker_id: self.worker_id,
                    turn_id: turn_id.clone(),
                    block_index: 0,
                    kind: "text".to_string(),
                    content: serde_json::json!({ "text": turn.prompt }),
                    partial: None,
                }));

                self.state.lock().in_flight_turn = None;
                self.sink.emit(SwarmEvent::AgentTurnSettled(
                    crate::events::AgentTurnSettledPayload {
                        worker_id: self.worker_id,
                        turn_id: turn_id.clone(),
                        status: AgentTurnStatus::Ok,
                        error: None,
                        cost_usd: Some(0.001),
                        usage: None,
                        duration_ms: 12,
                        num_turns: Some(1),
                        cancelled: None,
                        request_id: None,
                    },
                ));

                Ok(turn_id)
            })
        }

        fn await_turn_completion(&self, _turn: TurnId) -> BoxFuture<'_, Result<(), AppError>> {
            // `send_turn` above already runs the turn to full settlement
            // (including its `agent_turn_settled`) before ever returning
            // `Ok(turn_id)` — by construction, any turn id a caller could
            // hold has already completed. Nothing to wait for.
            Box::pin(async { Ok(()) })
        }

        fn cancel(&self, _turn: TurnId) -> BoxFuture<'_, Result<(), AppError>> {
            Box::pin(async { Ok(()) })
        }

        fn respond_permission(
            &self,
            _req: PermissionId,
            _decision: PermissionDecision,
            _note: Option<String>,
        ) -> BoxFuture<'_, Result<bool, AppError>> {
            Box::pin(async { Ok(true) })
        }

        fn shutdown(&self) -> BoxFuture<'_, Result<ExitSummary, AppError>> {
            Box::pin(async move {
                // Idempotency fast path — no lock held across the
                // early return, nothing re-emitted on a second call.
                {
                    let state = self.state.lock();
                    if let Some(existing) = &state.shutdown_result {
                        return Ok(existing.clone());
                    }
                }

                // Awaiting the ack here (rather than a bare `emit`) is
                // the test's ordering guarantee: `std::sync::mpsc` is
                // FIFO single-consumer, so by the time this ack
                // resolves, every earlier `emit` from this session has
                // already been processed and persisted by the single
                // writer thread.
                let ack = self.sink.emit_awaiting_seq(
                    SwarmEvent::AgentSessionExited(AgentSessionExitedPayload {
                        worker_id: self.worker_id,
                        exit_code: Some(0),
                        signal: None,
                    }),
                    crate::events::Provenance::default(),
                );
                let _ = ack.await;

                let summary = ExitSummary {
                    exit_code: Some(0),
                    signal: None,
                };
                {
                    let mut state = self.state.lock();
                    state.shutdown_result.get_or_insert_with(|| summary.clone());
                }
                Ok(summary)
            })
        }
    }

    /// Proves both that the trait contract compiles as a real
    /// `Box<dyn AgentSession>` object (`spawn`'s return type) AND that
    /// a full session lifecycle drives the `agent_*` family through a
    /// live engine with the correct persistence class for each variant
    /// — `agent_turn_delta` absent from the persisted rows,
    /// everything else present, in emission order.
    #[tokio::test]
    async fn test_mock_adapter_session_lifecycle_drives_agent_event_family_through_live_engine() {
        let (db_path, _cleanup) = crate::test_support::temp_db();
        let log = EventLog::open(&db_path).expect("open file-backed log");
        let engine = OrchestrationEngine::start(log, Some(db_path.clone()), |_| {});
        let sink = engine.sink();

        let adapter = MockAdapter { sink: sink.clone() };
        let worker_id = Uuid::new_v4();

        let session = adapter
            .spawn(AgentSpawnSpec {
                worker_id,
                folder: WorkFolder::worktree("/tmp/worktree".to_string()),
                model: Some("mock-model".to_string()),
                resume: None,
                permission_mode: None,
            })
            .await
            .expect("spawn should succeed");

        assert_ne!(session.session_key(), "");

        let turn_id = session
            .send_turn(TurnInput::from("hello"))
            .await
            .expect("send_turn should succeed");
        assert_ne!(turn_id, "");

        let summary = session.shutdown().await.expect("shutdown should succeed");
        assert_eq!(summary.exit_code, Some(0));

        // Reopen the log from disk — everything the writer thread
        // persisted (and only that) must be there.
        let verify_log = EventLog::open(&db_path).expect("reopen log");
        let events = verify_log.events_since(0, 100).expect("read events");
        let types: Vec<&str> = events.iter().map(|e| e.event_type.as_str()).collect();

        assert_eq!(
            types,
            vec![
                "agent_session_started",
                "agent_block",
                "agent_turn_settled",
                "agent_session_exited",
            ],
            "agent_turn_delta must be absent (ephemeral); every other \
             variant persists in emission order, got: {types:?}"
        );
    }

    // ── ProviderId wire values ───────────────────────────────────────

    /// Pins the five `ProviderId` wire values as serde writes them.
    /// `src/lib/agent-events.contract.test.ts` reads this enum's variants
    /// from this file and compares their `snake_case` forms against
    /// `ProviderIdSchema`, so a variant added here fails that test until
    /// `agent-events.ts` follows; this test proves that
    /// `#[serde(rename_all = "snake_case")]` produces those same forms,
    /// and that [`ProviderId::as_str`] names each variant exactly as serde
    /// writes it.
    #[test]
    fn test_provider_id_wire_values_pinned_for_the_typescript_schema() {
        let cases = [
            (ProviderId::ClaudeCode, "claude_code"),
            (ProviderId::Codex, "codex"),
            (ProviderId::OpenCode, "open_code"),
            (ProviderId::Gemini, "gemini"),
            (ProviderId::WebviewAnthropic, "webview_anthropic"),
        ];
        for (variant, wire_name) in cases {
            assert_eq!(
                serde_json::to_value(variant).unwrap(),
                serde_json::Value::from(wire_name),
                "ProviderId::{variant:?} wire value drifted"
            );
            assert_eq!(
                variant.as_str(),
                wire_name,
                "ProviderId::{variant:?}.as_str() differs from its wire value"
            );
        }
    }
}
