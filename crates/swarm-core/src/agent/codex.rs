//! `CodexAdapter` — drives `codex app-server`, OpenAI Codex's stateful,
//! bidirectional JSON-RPC protocol, over piped stdio
//! ([`crate::worker::proc::spawn_piped`]).
//!
//! Verified against codex-cli 0.181.0-alpha.18
//! (`protocol::VERIFIED_CODEX_VERSION`), checked on 2026-12-25. The
//! wire types in `protocol` are transcribed from the schema 0.156.1
//! generates (`codex app-server generate-json-schema`); every method name
//! they use is present in the schemas of 0.180.0 (npm `latest` on
//! 2026-12-25) and 0.181.0-alpha.18, checked in under
//! `tests/fixtures/codex/schema/` and tested against both. The oldest Codex
//! it drives is `floor::MIN_VERSION`. The
//! handshake, thread-open, resume, interrupt and stdin-EOF behavior below
//! was checked against live 0.180.0 and 0.181.0-alpha.18 servers on
//! 2026-12-25 (no model turns). Turn and item notifications come from the
//! generated schema, and the fields the adapter reads from them are present
//! in 0.181.0-alpha.18's; the fixtures under `tests/fixtures/codex/` follow
//! 0.156.1's frames.
//!
//! The wire types live in `protocol`; the trust-tier mapping and the child's
//! environment in `tier`, the oldest version it drives in `floor`,
//! each worker's private `CODEX_HOME` in `home`,
//! the child process and handshake in `process`, the shared session state
//! in `state`, teardown in `teardown` and the reader task's line handlers
//! in `reader`; this file holds the constants, the adapter and the session.
//!
//! ## A private `CODEX_HOME` per worker
//!
//! Every child runs with `CODEX_HOME` at `<data dir>/codex-home/<worker id>`
//! ([`CodexAdapter::with_data_dir`]), so it reads none of the operator's
//! Codex configuration, `[mcp_servers]` or plugins; only `auth.json` is
//! copied in, and the Swarm-written `config.toml` turns off Codex's
//! built-in apps, remote plugins, computer use, the four browser
//! features and skill MCP-dependency installs, and the terminals of commands
//! where Codex asks about each command (`tier::policy`). That a
//! private home then lists no MCP server was measured without a login
//! (`mcpServerStatus/list` on 0.168.0-alpha.1, 2026-11-04, and again on
//! 0.172.0 and 0.174.0-alpha.15, 2026-12-01, and on 0.180.0 and
//! 0.181.0-alpha.18, 2026-12-25, no `auth.json` in the home);
//! a signed-in run is not recorded. User skills under
//! `~/.agents/skills` are outside `CODEX_HOME` and still load (measured
//! on 0.168.0-alpha.1, 2026-11-04). An adapter built without a data
//! directory refuses to spawn rather than fall back to the operator's
//! home. `kill_worker` deletes a worker's home
//! (`CodexAdapter::remove_worker_home`) once the worker is gone and every
//! child started in that home has been reaped, and the next start of Swarm
//! deletes what is left (`CodexAdapter::sweep_homes`).
//!
//! ## Session lifecycle
//!
//! 1. **Handshake.** `initialize` (client info + capabilities) must be the
//!    connection's first request — the server answers anything else with
//!    `-32600 Not initialized` — followed by the `initialized`
//!    notification. Its answer states the server's version, and one that is
//!    older than `floor` allows, or states none, is refused there. The probe
//!    asks a server of its own the same.
//! 2. **Thread.** `thread/start` (or `thread/resume` for
//!    [`AgentSpawnSpec::resume`]) with the trust tier's
//!    `approvalPolicy`, `approvalsReviewer` (always `user`) and `sandbox`,
//!    and `model` only when one was asked for. Only the resume names the
//!    folder: `thread/start` would trust its `.codex/` for that, and the
//!    child runs in it anyway. The response reports the
//!    policy the server actually applied and the folder it works in; anything
//!    more permissive than requested, or another folder, refuses the session
//!    (see `verify_effective_policy` and `verify_folder`). The thread id is the
//!    [`SessionKey`].
//!    Codex persists a thread only once it ran a turn: resuming a thread
//!    that never did fails with the server's `no rollout found` error.
//! 3. **Turns.** `turn/start {threadId, input}` is acknowledged with the
//!    turn (its id is the [`TurnId`]); items stream as
//!    `item/started` / deltas / `item/completed`; `turn/completed` carries
//!    the terminal `status` (`completed` settles `ok`; `failed` and
//!    `interrupted` settle `error` with the turn's error message).
//!    A turn that is stopped, or whose server dies, leaves the item it was in
//!    without its `item/completed`, the only line that holds the item's text
//!    whole. The session therefore keeps what an open item streamed, up to a
//!    bound, and writes it as a `partial` block before the settle.
//!    `exec_command` leaves a command running in the background, so its
//!    `item/completed` can come after the `turn/completed` of its turn, under
//!    that turn's id (measured on 0.181.0-alpha.18, 2026-12-26). It is logged as
//!    the result of its call; nothing else of a settled turn is.
//!    A message begins, once, with the acknowledgement or with whichever
//!    line about its turn overtakes it, and that writes its
//!    `agent_turn_dispatched`. Three kinds of line that can come while a
//!    message waits are not about its turn: a late one of a turn that has
//!    settled, a sub-agent's (another thread), and one of a turn Codex runs
//!    by itself on this thread, as it does for a thread goal
//!    (`turn/started` names an earlier turn as its `rootTurnId`; measured on
//!    0.181.0-alpha.18, 2026-12-25). On a resumed thread the first turn of a
//!    goal is its own root, as a message's is, so there only the
//!    acknowledgement and the message's echo start the message: `turn/start`
//!    carries the request id as `clientUserMessageId`, and the server gives it
//!    back as the echo's `clientId` (measured, same version and day).
//!    A turn that Codex runs by itself has a start and a settle too, which
//!    name no message, and can be interrupted. A message sent while it runs
//!    is steered into it: the acknowledgement names that turn, a second start
//!    names the message, and the one settle ends both.
//! 4. **Approvals.** The server asks through its own requests
//!    (`item/commandExecution/requestApproval`,
//!    `item/fileChange/requestApproval`,
//!    `item/permissions/requestApproval`), each surfaced as a pending
//!    `agent_permission_request` and answered by
//!    [`CodexSession::respond_permission`]. Every other server request is
//!    answered with JSON-RPC `-32601` — a request is never left unanswered,
//!    because the server blocks the turn until it gets a reply. Every
//!    question leaves one `agent_permission_resolved` that says what ended
//!    it. A turn that completes ends its own unanswered questions, on
//!    whichever thread it ran: a sub-agent's question names the sub-agent's
//!    turn, so it outlives this session's turn and not its own. A question
//!    about a turn of this thread that has ended is refused (`-32602`) without
//!    a row, because nothing would end it. A question about a file change
//!    names only the item, so the changes of the call that runs under it join
//!    the question's `input` as `changes`. A model service can give one id to
//!    two calls: where an answer could reach the wrong one, or the patches that
//!    run under the id differ, Swarm declines by itself and says so.
//! 5. **Cancel** sends `turn/interrupt`; the turn settles `interrupted`
//!    and the thread stays open for the next turn. A refusal
//!    (`no active turn to interrupt`) races a turn finishing on its own,
//!    so the turn still gets time to settle; only a turn that never
//!    settles, or an unanswered interrupt, shuts the session down.
//! 6. **Shutdown** closes stdin, which app-server treats as a request to
//!    exit; the child is killed only if it has not exited within a grace
//!    period. A `spawn` future dropped before it resolved (a kill abandoning
//!    the attach) gets no grace: the child's process tree is killed at
//!    once and reaped, whether the child was still being started or was
//!    mid-handshake, and nothing is emitted.
//!
//! ## Condition B
//!
//! Exactly one `agent_turn_settled` per turn that has a start: from
//! `turn/completed`, or synthesized by `teardown` when the process ends
//! first, also when the acknowledgement never came. A message that began none
//! has no turn to settle — its [`CodexSession::send_turn`] fails instead, and
//! the caller ends the request. Codex works on while it is being stopped, so
//! `teardown` leaves the turn open until the child is reaped and the reader has
//! handled its last lines (at most 0.5 s more): what Codex still did is in the
//! log, and its own `turn/completed` counts. Only then does `teardown` end what
//! is left and emit `agent_session_exited`, and no event of the session follows
//! that. A request that comes meanwhile is dropped without a row, because
//! nobody can answer it. An app close that cannot wait so long ends what is
//! open itself ([`AgentSession::end_in_log`]) and gives a message that began no
//! turn back to its caller at once; then only the exit is still emitted.
//!
//! ## `never` and `danger-full-access` are unconstructible
//!
//! Codex's `approvalPolicy: "never"` (full auto) and
//! `sandbox: "danger-full-access"` are this provider's equivalent of
//! Claude Code's `bypassPermissions`. `protocol::AskForApproval` and
//! `protocol::SandboxMode` have no variants for them, so no code path
//! can put them on the wire, and `parse_trust_tier` fails closed on
//! every token outside Swarm's three tiers.

mod floor;
pub(crate) mod home;
mod process;
mod protocol;
mod reader;
mod state;
mod teardown;
#[cfg(test)]
mod tests;
mod tier;

use std::collections::hash_map::Entry;
use std::mem::DropGuard;
use std::path::Path;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use tokio::sync::{oneshot, watch};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use self::home::PrivateHomes;
use self::process::{
    ProbeFailure, first_line, initialize, open_thread, resolve_program, run_cli, start_child,
    start_stdin_writer,
};
use self::protocol::{
    AskForApproval, TurnInterruptParams, TurnStartParams, TurnStartResponse, UserInput, method,
};
use self::reader::{approval_answer, run_reader};
use self::state::{BlockIndex, Inner, RequestFailure, Settled, Shared, TurnSlot, wait_settled};
use self::teardown::{abandon_on_drop, end_in_log, teardown};
use self::tier::{codex_capabilities, parse_trust_tier, policy, requested_model};

use crate::agent::adapter::{
    AgentAdapter, AgentSession, AgentSessionSnapshot, AgentSpawnSpec, BoxFuture, Capabilities,
    ExitSummary, OpenTurn, PermissionDecision, PermissionId, ProbeReport, ProviderId, SessionKey,
    TurnId, TurnInput,
};
use crate::agent::snapshot::SessionFacts;
use crate::clock;
use crate::error::AppError;
use crate::events::{EventSink, SwarmEvent};
use crate::worker::proc::PipedHandle;

/// `initialize.clientInfo.name` — becomes part of the server's user agent.
const CLIENT_NAME: &str = "swarm";
/// `initialize.clientInfo.title`.
const CLIENT_TITLE: &str = "Swarm Orchestrator";

/// Settlement error for an interrupted turn that carries no message.
const TURN_INTERRUPTED: &str = "Turn Interrupted";
/// Settlement error for a turn of Codex's own that never completed, because
/// Codex began another.
const TURN_REPLACED: &str = "Codex Began Another Turn Before This One Ended";
/// Settlement error for a failed turn that carries no message.
const TURN_FAILED: &str = "Codex Reported A Failed Turn";
/// Why Swarm declined a question by itself: another one waits under its item id,
/// or it could be about either of two patches.
const ONE_ID_FOR_TWO: &str = "Two Calls Share One Id, So An Answer Could Reach The Wrong One";

/// Model names that belong to Claude, not Codex. A Codex thread accepts
/// any model string at `thread/start` and only fails at the first turn,
/// so these are never forwarded (see [`requested_model`]).
const CLAUDE_MODEL_ALIASES: [&str; 5] = ["sonnet", "opus", "haiku", "fable", "mythos"];

/// How long [`CodexAdapter::remove_worker_home`] waits for the worker's
/// Codex children to be reaped. A child still being stopped needs at most
/// [`Timeouts::graceful_exit`] (1 s) plus its process-tree kill.
const HOME_RELEASE_WAIT: Duration = Duration::from_secs(10);

/// The bounds this adapter puts on waiting for the child's handshake,
/// requests, interrupt, exit and probes. A running turn is not bounded: it
/// ends when the server settles it or the session is torn down.
#[derive(Debug, Clone, Copy)]
struct Timeouts {
    /// `initialize` + `thread/start` (or `thread/resume`).
    handshake: Duration,
    /// `turn/start` acknowledgement.
    turn_ack: Duration,
    /// Any other request or answer (`turn/interrupt`, approval answers).
    request: Duration,
    /// How long an accepted `turn/interrupt` may take to settle the turn
    /// before the session is shut down instead.
    interrupt_settle: Duration,
    /// How long the child gets to exit after its stdin closes before it
    /// is killed. An app close gives a session 2.5 s in all, in which a Codex
    /// that hangs is dead, its output read (`OUTPUT_DRAIN_LIMIT` in
    /// `teardown`) and its turn settled, unless the host is so busy that the
    /// kill takes longer: then [`AgentSession::end_in_log`] ends the turn.
    graceful_exit: Duration,
    /// Each CLI call of [`CodexAdapter::probe`].
    probe: Duration,
    /// The probe's wait for its own server to start and to say its version.
    /// Stopping that server comes on top, up to [`Self::graceful_exit`] and the
    /// kill.
    probe_handshake: Duration,
}

impl Timeouts {
    const PRODUCTION: Self = Self {
        handshake: Duration::from_secs(30),
        turn_ack: Duration::from_secs(30),
        request: Duration::from_secs(10),
        interrupt_settle: Duration::from_secs(10),
        // 0.181.0-alpha.18 is gone 0.06 to 0.62 s after its stdin closes
        // (2026-12-25).
        graceful_exit: Duration::from_secs(1),
        probe: Duration::from_secs(5),
        probe_handshake: Duration::from_secs(15),
    };
}

/// The `codex` CLI adapter: one instance drives every Codex worker, each
/// [`CodexSession`] it spawns owns one `codex app-server` child.
#[derive(Clone)]
pub struct CodexAdapter {
    sink: EventSink,
    binary: String,
    /// Arguments before the subcommand — empty in production; tests run a
    /// fake server through `node <script> ...`.
    extra_prefix_args: Vec<String>,
    timeouts: Timeouts,
    /// Each worker's private `CODEX_HOME`; `None` refuses every spawn.
    homes: Option<PrivateHomes>,
}

impl CodexAdapter {
    /// Drives the `codex` binary found in an absolute `PATH` entry (on Windows including the
    /// `codex.cmd` shim an npm install creates). It spawns nothing until
    /// [`Self::with_data_dir`] gives it a place for the workers' homes.
    pub fn new(sink: EventSink) -> Self {
        Self {
            sink,
            binary: "codex".to_string(),
            extra_prefix_args: Vec::new(),
            timeouts: Timeouts::PRODUCTION,
            homes: None,
        }
    }

    /// Runs every worker with a private `CODEX_HOME` at
    /// `data_dir/codex-home/<worker id>`, holding a Swarm-written
    /// `config.toml` and a copy of the operator's `auth.json` (from
    /// `$CODEX_HOME`, else `~/.codex`), so no worker reads the operator's
    /// Codex configuration, `[mcp_servers]` or plugins, and Codex's
    /// built-in apps, remote plugins, computer use, the four browser features and
    /// skill MCP-dependency installs are off.
    /// That such a home lists no MCP server was measured without a login
    /// (0.168.0-alpha.1, 2026-11-04; 0.172.0 and 0.174.0-alpha.15,
    /// 2026-12-01; 0.180.0 and 0.181.0-alpha.18, 2026-12-25). User skills under
    /// `~/.agents/skills` are outside `CODEX_HOME` and still load (measured
    /// on 0.168.0-alpha.1, 2026-11-04). `data_dir` is
    /// [`crate::Paths::data_dir`].
    #[must_use = "the adapter refuses every spawn until it has a data directory"]
    pub fn with_data_dir(self, data_dir: &Path) -> Self {
        self.with_private_homes(PrivateHomes::new(data_dir, PrivateHomes::operator_home()))
    }

    fn with_private_homes(mut self, homes: PrivateHomes) -> Self {
        self.homes = Some(homes);
        self
    }

    /// Waits until every Codex child started for `worker_id` has been
    /// reaped, an abandoned attach's included: a spawn future dropped
    /// mid-handshake stops its child in the background. Unbounded; the
    /// caller bounds it. Cancel safe.
    pub(crate) async fn wait_worker_children(&self, worker_id: Uuid) {
        if let Some(homes) = &self.homes {
            homes.children.wait_released(worker_id).await;
        }
    }

    /// The leases this adapter's children hold, when it has homes.
    #[cfg(test)]
    pub(crate) fn child_leases(&self) -> Option<&crate::agent::child_leases::ChildLeases> {
        self.homes.as_ref().map(|homes| &homes.children)
    }

    /// Deletes `worker_id`'s private `CODEX_HOME`, the copy of the
    /// operator's `auth.json` and the worker's Codex threads included, so a
    /// deleted worker leaves no login behind. Call it once the worker's
    /// session has ended. It first waits, up to [`HOME_RELEASE_WAIT`], until
    /// every Codex child started in the home has been reaped: a spawn a kill
    /// abandoned mid-handshake is stopped in the background. A missing
    /// home, or an adapter without a data directory, has nothing to remove.
    /// The file I/O runs on the blocking pool, and is tried again for `limit`
    /// while something holds the home.
    ///
    /// # Errors
    ///
    /// [`AppError::Ai`] when a child still runs after the wait (the home is
    /// kept), [`AppError::Io`] when the removal fails to the end. Either way
    /// the login in it is deleted (`PrivateHomes::remove_login`), and
    /// [`Self::sweep_homes`] deletes the home at the next start.
    pub(crate) async fn remove_worker_home(
        &self,
        worker_id: Uuid,
        limit: Duration,
    ) -> Result<(), AppError> {
        let Some(homes) = self.homes.clone() else {
            return Ok(());
        };
        if tokio::time::timeout(HOME_RELEASE_WAIT, homes.children.wait_released(worker_id))
            .await
            .is_err()
        {
            let kept = match on_blocking_pool(move || homes.remove_login(worker_id)).await {
                Ok(()) => "without the login".to_owned(),
                Err(error) => format!("and the login may be in it: {error}"),
            };
            return Err(AppError::Ai(format!(
                "a codex child of worker {worker_id} still runs after {HOME_RELEASE_WAIT:?}; \
                 its private CODEX_HOME is kept, {kept}"
            )));
        }
        on_blocking_pool(move || homes.remove_within(worker_id, limit)).await
    }

    /// Deletes the homes of an earlier run: those whose removal failed, and
    /// those of workers that ended with Swarm itself. No worker outlives the
    /// run it belongs to, so before the first one is spawned every home there
    /// is has no owner, and that is when to call this. It lists them at once
    /// and deletes them on a thread of its own, so a home made later is safe
    /// and nobody waits. One that cannot be deleted is logged and left to the
    /// start after.
    pub(crate) fn sweep_homes(&self) {
        let Some(homes) = self.homes.clone() else {
            return;
        };
        let gone = homes.owners();
        if gone.is_empty() {
            return;
        }
        let sweep = move || {
            for worker_id in gone {
                match homes.remove(worker_id) {
                    Ok(()) => {
                        tracing::info!(%worker_id, "deleted the Codex home of a worker that is gone")
                    }
                    Err(error) => {
                        tracing::warn!(%worker_id, %error, "could not delete the Codex home of a worker that is gone; the next start tries again")
                    }
                }
            }
        };
        let thread = std::thread::Builder::new().name("codex-home-sweep".to_owned());
        if let Err(error) = thread.spawn(sweep) {
            tracing::warn!(%error, "could not start the sweep of old Codex homes");
        }
    }

    /// Starts `codex overrides... app-server` for `worker_id` in `cwd` (`None`: in its
    /// private home) and gives it its writer and its reader. Nothing has been said to
    /// it yet.
    ///
    /// The child must never outlive a start that failed, nor a future that was dropped
    /// meanwhile, as a kill that abandons the attach drops it: the guard kills the
    /// child's tree at once. Whoever takes the session over dismisses it. The teardown
    /// is quiet for a session that was never announced.
    async fn connect(
        &self,
        program: String,
        overrides: &[&str],
        worker_id: Uuid,
        cwd: Option<String>,
        approval: AskForApproval,
    ) -> Result<DropGuard<Arc<Shared>, impl FnOnce(Arc<Shared>) + use<>>, AppError> {
        let homes = self.homes.clone().ok_or_else(|| {
            AppError::Ai(
                "failed to spawn codex: No Data Directory For The Worker's Private CODEX_HOME \
                     (Refusing To Run Codex With The Operator's Home)"
                    .to_string(),
            )
        })?;
        let mut argv = self.extra_prefix_args.clone();
        argv.extend(overrides.iter().map(ToString::to_string));
        argv.push("app-server".to_string());
        let started = start_child(homes, worker_id, program, argv, cwd, approval).await?;
        let (
            PipedHandle {
                stdin,
                child,
                lines,
                framer_errors,
                stderr_tail,
            },
            home_lease,
        ) = DropGuard::dismiss(started);

        let shared = Arc::new(Shared {
            worker_id,
            sink: self.sink.clone(),
            timeouts: self.timeouts,
            thread_id: OnceLock::new(),
            facts: OnceLock::new(),
            state: parking_lot::Mutex::new(Inner::new(Some(child), Some(home_lease))),
            settled: watch::Sender::new(Settled::default()),
            exit: tokio::sync::OnceCell::new(),
            stderr_tail,
            teardown_cause: OnceLock::new(),
            output_ended: CancellationToken::new(),
            log_closes: CancellationToken::new(),
        });
        let reap_on_drop = abandon_on_drop(&shared);
        match start_stdin_writer(worker_id, stdin) {
            Ok(writer) => shared.state.lock().writer = Some(writer),
            Err(error) => {
                let shared = DropGuard::dismiss(reap_on_drop);
                // No reader was started, so none will say so.
                shared.output_ended.cancel();
                teardown(&shared).await;
                return Err(AppError::Ai(format!(
                    "failed to start the codex stdin writer: {error}"
                )));
            }
        }
        tokio::spawn(run_reader(shared, lines, framer_errors));
        Ok(reap_on_drop)
    }

    /// The version that a server of `program` states ([`initialize`]). It runs in a
    /// private home of its own, with no login in it and in no project, and with
    /// Codex's plugins off, which would begin to download their catalog. It is stopped
    /// and its home deleted before this returns, and also when nobody waits for the
    /// answer any more.
    async fn server_version(&self, program: String) -> Result<Option<String>, AppError> {
        let mut adapter = self.clone();
        adapter.homes = self.homes.clone().map(PrivateHomes::without_login);
        let asked = tokio::spawn(async move {
            let id = Uuid::new_v4();
            let stated = adapter.ask_version(program, id).await;
            if let Err(error) = adapter.remove_worker_home(id, home::REMOVE_LIMIT).await {
                tracing::warn!(%error, "could not delete the home of a Codex probe; the next start tries again");
            }
            stated
        });
        asked
            .await
            .map_err(|error| AppError::Ai(format!("the codex probe task failed: {error}")))?
    }

    async fn ask_version(&self, program: String, id: Uuid) -> Result<Option<String>, AppError> {
        let overrides = ["-c", "features.plugins=false"];
        let limit = self.timeouts.probe_handshake;
        let reap_on_drop = self
            .connect(program, &overrides, id, None, AskForApproval::Untrusted)
            .await?;
        let stated = tokio::time::timeout(limit, initialize(&reap_on_drop)).await;
        let shared = DropGuard::dismiss(reap_on_drop);
        teardown(&shared).await;
        match stated {
            Ok(stated) => stated,
            Err(_) => Err(too_late(&shared, limit).await),
        }
    }

    /// This adapter's sink, timeouts and private homes, driving
    /// `node prefix_args...` (a fake app-server) instead of `codex`. The
    /// homes copy no `auth.json`, so a test never copies the operator's
    /// login.
    #[cfg(test)]
    pub(crate) fn driving_fake_for_test(&self, prefix_args: Vec<String>) -> Self {
        Self {
            sink: self.sink.clone(),
            binary: "node".to_string(),
            extra_prefix_args: prefix_args,
            timeouts: self.timeouts,
            homes: self.homes.clone().map(PrivateHomes::without_login),
        }
    }

    /// Gives the handshake `limit`.
    #[cfg(test)]
    pub(crate) fn with_handshake_timeout(mut self, limit: Duration) -> Self {
        self.timeouts.handshake = limit;
        self
    }

    /// Gives a message `limit` to be acknowledged.
    #[cfg(test)]
    pub(crate) fn with_turn_ack_for_test(mut self, limit: Duration) -> Self {
        self.timeouts.turn_ack = limit;
        self
    }

    /// Drives `binary prefix_args...` instead of `codex`, with `timeouts`.
    #[cfg(test)]
    fn with_test_binary(
        sink: EventSink,
        binary: impl Into<String>,
        prefix_args: Vec<String>,
        timeouts: Timeouts,
    ) -> Self {
        Self {
            sink,
            binary: binary.into(),
            extra_prefix_args: prefix_args,
            timeouts,
            homes: None,
        }
    }
}

/// The error for a server that did not finish its handshake within `limit`.
async fn too_late(shared: &Shared, limit: Duration) -> AppError {
    AppError::Ai(format!(
        "codex did not finish its startup handshake within {limit:?} ({})",
        shared.close_detail().await
    ))
}

impl AgentAdapter for CodexAdapter {
    fn provider(&self) -> ProviderId {
        ProviderId::Codex
    }

    fn capabilities(&self) -> Capabilities {
        codex_capabilities()
    }

    /// Runs `codex --version`, `codex login status` and a server of its own
    /// (`server_version`) concurrently. Unavailable when `--version` fails or
    /// times out, when the server does not start or states a version that gets no
    /// session (`floor`), or when `login status` exits non-zero; when `login status`
    /// cannot run or times out, the CLI counts as available with a "Sign-In State
    /// Unknown" detail. Otherwise the login line (for example `Logged in using
    /// ChatGPT`) is the detail; no credential is reported.
    ///
    /// The login check is limited to the file store
    /// (`-c cli_auth_credentials_store=file`), which still honours
    /// `CODEX_ACCESS_TOKEN`: a worker gets a copy of `auth.json` only, and
    /// Codex keys its OS-keyring entry by `CODEX_HOME`, so a worker's private
    /// home cannot read the operator's. When that check exits non-zero, a
    /// plain `login status` tells a keyring login from none, for the detail.
    async fn probe(&self) -> Result<ProbeReport, AppError> {
        let binary = &self.binary;
        let prefix = &self.extra_prefix_args;
        let limit = self.timeouts.probe;
        let Some(program) = resolve_program(binary.clone()).await else {
            return Ok(ProbeReport {
                available: false,
                version: None,
                detail: Some(format!(
                    "Codex CLI Not Found On PATH: No Absolute PATH Entry Holds {binary:?}"
                )),
            });
        };
        let (version, login, server) = tokio::join!(
            run_cli(&program, prefix, &["--version"], limit),
            run_cli(
                &program,
                prefix,
                &["login", "status", "-c", "cli_auth_credentials_store=file"],
                limit,
            ),
            self.server_version(program.clone()),
        );
        let version = match version {
            Ok(output) if output.status.success() => first_line(&output),
            Ok(output) => {
                return Ok(ProbeReport {
                    available: false,
                    version: None,
                    detail: Some(format!(
                        "`codex --version` Exited With {}",
                        output
                            .status
                            .code()
                            .map_or_else(|| "A Signal".to_string(), |code| code.to_string())
                    )),
                });
            }
            Err(ProbeFailure::Spawn(error)) => {
                let detail = if error.kind() == std::io::ErrorKind::NotFound {
                    format!("Codex CLI Not Found On PATH: {error}")
                } else {
                    format!("Codex CLI Could Not Be Started: {error}")
                };
                return Ok(ProbeReport {
                    available: false,
                    version: None,
                    detail: Some(detail),
                });
            }
            Err(ProbeFailure::Reader(error)) => {
                return Ok(ProbeReport {
                    available: false,
                    version: None,
                    detail: Some(format!(
                        "Codex CLI Probe Could Not Read Its Output: {error}"
                    )),
                });
            }
            Err(ProbeFailure::TimedOut) => {
                return Ok(ProbeReport {
                    available: false,
                    version: None,
                    detail: Some("Codex CLI Probe Timed Out".to_string()),
                });
            }
        };
        // What the server states counts. What the CLI prints is named only where
        // no server answered.
        let (version, refusal) = match server {
            Ok(Some(stated)) => (
                Some(format!("codex-cli {stated}")),
                floor::refusal(Some(&stated)),
            ),
            Ok(None) => (None, floor::refusal(None)),
            Err(AppError::Ai(why)) => (version, Some(format!("Codex Did Not Start: {why}"))),
            Err(error) => (version, Some(format!("Codex Did Not Start: {error}"))),
        };
        if refusal.is_some() {
            return Ok(ProbeReport {
                available: false,
                version,
                detail: refusal,
            });
        }
        Ok(match login {
            Ok(output) if output.status.success() => ProbeReport {
                available: true,
                version,
                detail: first_line(&output),
            },
            Ok(_) => {
                let any_store = run_cli(&program, prefix, &["login", "status"], limit).await;
                let detail = if any_store.is_ok_and(|output| output.status.success()) {
                    "Signed In Through The OS Keyring, Which Workers Cannot Read — Set \
                     `cli_auth_credentials_store = \"file\"` In Codex's config.toml, Then Run \
                     `codex login`"
                } else {
                    "Not Signed In — Run `codex login` In A Terminal"
                };
                ProbeReport {
                    available: false,
                    version,
                    detail: Some(detail.to_string()),
                }
            }
            Err(ProbeFailure::Spawn(error)) => ProbeReport {
                available: true,
                version,
                detail: Some(format!(
                    "Sign-In State Unknown: `codex login status` Could Not Be Started: {error}"
                )),
            },
            Err(ProbeFailure::Reader(error)) => ProbeReport {
                available: true,
                version,
                detail: Some(format!(
                    "Sign-In State Unknown: `codex login status` Probe Could Not Read Its Output: {error}"
                )),
            },
            Err(ProbeFailure::TimedOut) => ProbeReport {
                available: true,
                version,
                detail: Some(
                    "Sign-In State Unknown: `codex login status` Did Not Answer".to_string(),
                ),
            },
        })
    }

    async fn spawn(&self, spec: AgentSpawnSpec) -> Result<Box<dyn AgentSession>, AppError> {
        let binary = &self.binary;
        // An empty working directory would make the child inherit
        // Swarm's own, and the sandbox's workspace would then be
        // wherever Swarm happens to run.
        let cwd = spec.folder.path();
        let cwd_ok = Path::new(cwd).is_absolute()
            && tokio::fs::metadata(cwd)
                .await
                .is_ok_and(|meta| meta.is_dir());
        if !cwd_ok {
            return Err(AppError::Ai(format!(
                "Agent Session Needs An Absolute, Existing Working Directory (Got \"{cwd}\")",
            )));
        }
        let tier = parse_trust_tier(spec.permission_mode.as_deref())?;
        spec.folder.admits(tier)?;
        let model = requested_model(spec.model.as_deref()).map(str::to_owned);
        let program = resolve_program(binary.clone()).await.ok_or_else(|| {
            AppError::Ai(format!(
                "failed to spawn codex: No Absolute PATH Entry Holds {binary:?}"
            ))
        })?;
        let (approval, sandbox) = policy(tier, &spec.folder);
        let folder = spec.folder.path().to_owned();
        let reap_on_drop = self
            .connect(program, &[], spec.worker_id, Some(folder), approval)
            .await?;
        let shared = Arc::clone(&reap_on_drop);

        let opened = match tokio::time::timeout(
            self.timeouts.handshake,
            open_thread(&shared, &spec, (approval, sandbox), model.as_deref()),
        )
        .await
        {
            Ok(Ok(opened)) => opened,
            Ok(Err(error)) => {
                let shared = DropGuard::dismiss(reap_on_drop);
                teardown(&shared).await;
                return Err(error);
            }
            Err(_) => {
                let shared = DropGuard::dismiss(reap_on_drop);
                teardown(&shared).await;
                return Err(too_late(&shared, self.timeouts.handshake).await);
            }
        };

        // Announce under the state lock: a teardown that already began
        // (the child died) wins, and one that begins later sees
        // `announced` and emits its exit after this start.
        let thread_id = opened.thread.id;
        let announced = {
            let mut inner = shared.state.lock();
            let open = !inner.closing && shared.thread_id.set(thread_id.clone()).is_ok();
            if open {
                inner.announced = true;
                let facts = shared.facts.get_or_init(|| SessionFacts {
                    worker_id: spec.worker_id,
                    provider: ProviderId::Codex,
                    session_key: thread_id.clone(),
                    model: opened.model,
                    trust_tier: tier,
                    cwd: spec.folder.path().to_owned(),
                    in_home: spec.folder.is_home(),
                    capabilities: codex_capabilities(),
                    started_at_ms: clock::unix_millis(),
                    resumed: spec.resume.is_some(),
                });
                shared
                    .sink
                    .emit(SwarmEvent::AgentSessionStarted(facts.started()));
            }
            open
        };
        let shared = DropGuard::dismiss(reap_on_drop);
        if !announced {
            teardown(&shared).await;
            return Err(AppError::Ai(format!(
                "codex exited during startup ({})",
                shared.close_detail().await
            )));
        }
        Ok(Box::new(CodexSession { shared, thread_id }))
    }
}

/// Per-worker handle to one live `codex app-server` child and its thread.
pub struct CodexSession {
    shared: Arc<Shared>,
    thread_id: SessionKey,
}

/// Runs `removal`, blocking file I/O in a private home, off the async threads.
async fn on_blocking_pool(
    removal: impl FnOnce() -> std::io::Result<()> + Send + 'static,
) -> Result<(), AppError> {
    tokio::task::spawn_blocking(removal)
        .await
        .map_err(|e| AppError::Ai(format!("the codex home removal task failed: {e}")))??;
    Ok(())
}

/// Writes one answer to the approval `req` and emits the row that tells of
/// it. `true` exactly when that row names this answer.
async fn answer(
    shared: Arc<Shared>,
    req: PermissionId,
    decision: PermissionDecision,
) -> Result<bool, AppError> {
    let (done, written) = oneshot::channel();
    let (id, delivery) = {
        let mut inner = shared.state.lock();
        if inner.closing {
            return Ok(false);
        }
        let Some(approval) = inner.approvals.get_mut(&req) else {
            return Ok(false);
        };
        let line = approval_answer(approval.id.clone(), &approval.kind, decision)
            .map_err(|e| AppError::Ipc(format!("encoding the approval answer failed: {e}")))?;
        let Some(delivery) = approval.open.answer(decision, None) else {
            return Ok(false);
        };
        let id = approval.open.id();
        if !inner.enqueue_answer(line, done, &delivery) {
            if let Some(approval) = inner.approvals.get_mut(&req) {
                approval.open.reopen();
            }
            return Err(AppError::Ipc("codex stdin is closed".to_string()));
        }
        (id, delivery)
    };
    let written = written.await;
    let mut inner = shared.state.lock();
    let closing = inner.closing;
    match inner.approvals.entry(req) {
        Entry::Occupied(mut approval) if approval.get().open.id() == id => match written {
            Ok(Ok(())) => {
                let (event, from) = approval.remove().open.answered();
                shared.sink.emit_with(event, from);
                Ok(true)
            }
            // Teardown ends the question, and nobody can answer it again.
            Ok(Err(_)) | Err(_) if closing => Ok(false),
            Ok(Err(error)) => {
                approval.get_mut().open.reopen();
                Err(AppError::Ipc(format!(
                    "failed to write the approval answer to codex stdin: {error}"
                )))
            }
            Err(_) => {
                approval.get_mut().open.reopen();
                Err(AppError::Ipc(
                    "codex stdin closed before the approval answer was written".to_string(),
                ))
            }
        },
        // Something else ended the question meanwhile, and asked the same
        // delivery whether this answer counts.
        _ => Ok(delivery.is_written()),
    }
}

impl AgentSession for CodexSession {
    /// The Codex thread id — what `thread/resume` takes back.
    fn session_key(&self) -> &SessionKey {
        &self.thread_id
    }

    fn snapshot(&self) -> Option<AgentSessionSnapshot> {
        let mut inner = self.shared.state.lock();
        if inner.closing {
            return None;
        }
        let turn = match &inner.turn {
            // `Starting` has no id yet, so there is nothing a client could name.
            TurnSlot::Idle | TurnSlot::Starting => inner.unasked.as_ref().map(|own| OpenTurn {
                turn_id: own.id.clone(),
                started_at_ms: own.started_at_ms,
                cancelling: own.cancelling,
            }),
            TurnSlot::Running(id) => Some(OpenTurn {
                turn_id: id.clone(),
                started_at_ms: inner.turn_started_at_ms,
                cancelling: inner.cancelling,
            }),
        };
        let open = inner
            .approvals
            .values_mut()
            .filter_map(|approval| approval.open.listed())
            .collect();
        self.shared
            .facts
            .get()
            .map(|facts| facts.snapshot(None, turn, open))
    }

    /// Sends `turn/start` and returns the id of the turn the message became.
    /// The slot is held as `Starting` until the acknowledgement, or a line
    /// that overtakes it, says which turn that is, so a second message is
    /// rejected as busy. If no acknowledgement arrives in time (30 s in
    /// production) the turn may be running untracked, so the
    /// session is shut down rather than left in an unknown state.
    ///
    /// Whatever fails after the request was sent, a message whose turn had
    /// begun by then is `Ok`: the session has settled that turn, or will.
    fn send_turn(&self, turn: TurnInput) -> BoxFuture<'_, Result<TurnId, AppError>> {
        let shared = Arc::clone(&self.shared);
        Box::pin(async move {
            let begun = Arc::new(OnceLock::new());
            {
                let mut inner = shared.state.lock();
                if inner.closing {
                    let refused = AppError::Ipc("codex session already shut down".to_string());
                    return Err(refused.of_a_session_stopped(inner.stopped));
                }
                if inner.turn != TurnSlot::Idle {
                    return Err(AppError::AgentSessionBusy);
                }
                inner.turn = TurnSlot::Starting;
                inner.origin = turn.origin();
                inner.begun = Arc::clone(&begun);
                inner.turn_started_at_ms = clock::unix_millis();
                inner.cancelling = false;
                // A turn that Codex runs by itself goes on, and may take the
                // message in.
                if inner.unasked.is_none() {
                    inner.blocks = BlockIndex::default();
                    inner.usage = None;
                    inner.turn_error = None;
                }
            }

            let params = TurnStartParams {
                thread_id: shared.thread_id(),
                input: [UserInput::Text {
                    text: &turn.prompt,
                    text_elements: [],
                }],
                client_user_message_id: turn.request_id,
            };
            let acknowledged = tokio::time::timeout(
                shared.timeouts.turn_ack,
                shared.request(method::TURN_START, params),
            )
            .await;
            // `Err` when nobody can say what the server does with the message.
            let refused = match acknowledged {
                Ok(Ok(result)) => match serde_json::from_value::<TurnStartResponse>(result) {
                    // The reader began the turn with this very answer, unless a
                    // line before it had.
                    Ok(response) => match begun.get() {
                        Some(turn_id) => return Ok(turn_id.clone()),
                        None => Err(format!(
                            "codex acknowledged turn/start with a turn that had ended ({})",
                            response.turn.id
                        )),
                    },
                    Err(error) => Err(format!(
                        "codex acknowledged turn/start without a turn: {error}"
                    )),
                },
                Ok(Err(failure)) => Ok(failure),
                Err(_) => Err(format!(
                    "codex did not acknowledge turn/start within {:?}",
                    shared.timeouts.turn_ack
                )),
            };
            if refused.is_err() {
                // The teardown goes on by itself when the app closes meanwhile:
                // the message must have its ending while the log is open.
                tokio::select! {
                    biased;
                    _ = teardown(&shared) => {}
                    () = shared.log_closes.cancelled() => {}
                }
            }
            if let Some(turn_id) = shared.release_start(&begun) {
                return Ok(turn_id);
            }
            // An error that Codex answered knows whether the stop came first. Any
            // other failure can be the stop's own doing, a write that broke off
            // included, and has no date: one just before the stop counts as
            // stopped. Read before the wait below, in which a person can still come.
            let stopped = match &refused {
                Ok(RequestFailure::Rejected(rejection)) => rejection.stopped,
                _ => shared.state.lock().stopped,
            };
            let refused = match refused {
                Ok(RequestFailure::Closed) => {
                    // A message that never began gets no `agent_turn_settled`
                    // from the session, so this error is the only place the
                    // cause can surface; the write-once `teardown_cause` is
                    // never consumed, so it is still there when teardown has
                    // already run.
                    let detail = shared.close_detail().await;
                    AppError::Ipc(format!(
                        "codex session closed before acknowledging the turn ({detail})"
                    ))
                }
                Ok(failure) => failure.into_app_error(method::TURN_START),
                Err(failure) => AppError::Ai(format!("{failure}; the session was shut down")),
            };
            Err(refused.of_a_session_stopped(stopped))
        })
    }

    fn await_turn_completion(&self, turn: TurnId) -> BoxFuture<'_, Result<(), AppError>> {
        let shared = Arc::clone(&self.shared);
        Box::pin(async move {
            wait_settled(&shared, &turn).await;
            Ok(())
        })
    }

    /// Interrupts `turn`, a message's or one that Codex runs by itself, with
    /// `turn/interrupt`; it then settles `interrupted`. A cancel for a turn that is not running is a no-op.
    /// The turn gets a bounded wait (10 s in production) to settle whether the
    /// interrupt was accepted or refused — a refusal (`no active turn to
    /// interrupt`) races a turn that is finishing on its own. If it does
    /// not settle, or the interrupt goes unanswered, the session is shut
    /// down instead (its teardown settles the turn).
    fn cancel(&self, turn: TurnId) -> BoxFuture<'_, Result<(), AppError>> {
        let shared = Arc::clone(&self.shared);
        Box::pin(async move {
            {
                let mut inner = shared.state.lock();
                // A turn that ends with its session already is not stopped by
                // this ([`Self::shutdown`]).
                let stops = !inner.closing;
                if matches!(&inner.turn, TurnSlot::Running(id) if *id == turn) {
                    inner.cancelling |= stops;
                } else if let Some(own) = inner.unasked.as_mut().filter(|own| own.id == turn) {
                    own.cancelling |= stops;
                } else {
                    return Ok(());
                }
            }
            let interrupt = tokio::time::timeout(
                shared.timeouts.request,
                shared.request(
                    method::TURN_INTERRUPT,
                    TurnInterruptParams {
                        thread_id: shared.thread_id(),
                        turn_id: &turn,
                    },
                ),
            )
            .await;
            match interrupt {
                // The teardown that closed it settles the turn.
                Ok(Err(RequestFailure::Closed)) => {}
                Ok(outcome) => {
                    if let Err(failure) = outcome {
                        tracing::debug!(worker_id = %shared.worker_id, turn_id = %turn, ?failure, "codex adapter: turn/interrupt refused, waiting for the turn to settle");
                    }
                    let settle = shared.timeouts.interrupt_settle;
                    if tokio::time::timeout(settle, wait_settled(&shared, &turn))
                        .await
                        .is_ok()
                    {
                        return Ok(());
                    }
                    tracing::warn!(worker_id = %shared.worker_id, turn_id = %turn, "codex adapter: the interrupted turn never settled, shutting the session down");
                }
                Err(_) => {
                    tracing::warn!(worker_id = %shared.worker_id, turn_id = %turn, "codex adapter: turn/interrupt went unanswered, shutting the session down");
                }
            }
            teardown(&shared).await;
            Ok(())
        })
    }

    /// Answers a pending approval on the wire; its question stays open until
    /// the answer is written. Commands and patches get
    /// `accept` / `decline` (one request only, even when a patch asked
    /// for a session-long `grantRoot`); a permissions request is granted
    /// exactly what it asked for, or nothing, for this turn.
    ///
    /// `true` exactly when the log says that this answer ended the question.
    /// An unknown, already-answered or withdrawn request, one whose own turn
    /// settled, or a closed session answers `false`. A `note` is refused before
    /// anything is sent: the protocol has no field for one. A write that Codex
    /// does not take in time (10 s in production) is an error to the caller;
    /// the answer goes on, and the question's row says how it ended.
    fn respond_permission(
        &self,
        req: PermissionId,
        decision: PermissionDecision,
        note: Option<String>,
    ) -> BoxFuture<'_, Result<bool, AppError>> {
        let shared = Arc::clone(&self.shared);
        Box::pin(async move {
            if note.is_some() {
                return Err(AppError::Ai(
                    "Codex Takes No Note With An Answer".to_owned(),
                ));
            }
            let limit = shared.timeouts.request;
            // A task of its own: a caller that leaves cannot stop it between
            // the write and the row that tells of it.
            let answered = tokio::spawn(answer(shared, req, decision));
            match tokio::time::timeout(limit, answered).await {
                Ok(joined) => joined.map_err(|error| AppError::Ipc(error.to_string()))?,
                Err(_) => Err(AppError::Ipc(
                    "The Answer Is Still On Its Way To Codex".to_owned(),
                )),
            }
        })
    }

    /// Whoever asks for this stops the turns that run and any that Codex still
    /// starts, so they settle as cancelled. A teardown that began first (the
    /// server died) is nobody's stop, and a later call changes nothing of it.
    fn shutdown(&self) -> BoxFuture<'_, Result<ExitSummary, AppError>> {
        let shared = Arc::clone(&self.shared);
        Box::pin(async move {
            shared.state.lock().close_for_a_person();
            Ok(teardown(&shared).await)
        })
    }

    fn kill(&self) -> BoxFuture<'_, Result<ExitSummary, AppError>> {
        self.shared.state.lock().killed = true;
        self.shutdown()
    }

    fn end_in_log(&self) {
        end_in_log(&self.shared);
    }
}
