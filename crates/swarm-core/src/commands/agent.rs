//! Provider-agent commands: `agent_turn_started`, `agent_spawn`,
//! `agent_send_turn`, `agent_cancel`, `agent_shutdown`, `agent_probe`,
//! `agent_permission_respond`, `set_agent_concurrency` and
//! `list_agent_sessions`.
//!
//! Only `with_adapter!` knows which Rust adapter serves which
//! [`ProviderId`]; `agent_spawn` and `agent_probe` use it. The commands
//! that act on a live session (`agent_send_turn`, `agent_cancel`,
//! `agent_permission_respond`, `agent_shutdown`) reach it through
//! `ctx.agent_session_registry`, keyed by worker id, never by provider;
//! `agent_send_turn` only queues the turn, and the scheduler looks the
//! session up when it dispatches it. `list_agent_sessions` asks every
//! session of that registry where it stands and acts on none.

use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use crate::agent::registry::AttachPermit;
use crate::agent::{
    AgentAdapter, AgentSession, AgentSessionSnapshot, AgentSpawnSpec, AgentTurnRequest,
    MAX_AGENT_CONCURRENCY, MIN_AGENT_CONCURRENCY, PermissionDecision, ProviderId, TurnInput,
    TurnPriority, TurnSlots,
};
use crate::error::AppError;
use crate::events::{AgentTurnStartedPayload, Provenance, SwarmEvent};
use crate::worker::handle::WorkerConfig;
use crate::worker::lifecycle;

use super::{Ctx, err_value, ok_value, parse_args, parse_provenance, parse_uuid};

/// How long `agent_turn_started` waits for the writer to assign a seq.
const AGENT_TURN_STARTED_ACK_TIMEOUT: Duration = Duration::from_secs(5);

/// Evaluates `$body` with `$adapter` bound to the Rust adapter serving
/// `$provider`, as `Some(result)`; `None` for a provider with no Rust
/// adapter (the webview chat path, or one not implemented yet). The
/// single provider-to-adapter mapping, written as a macro so each arm
/// is monomorphic: the adapters need not be object-safe.
macro_rules! with_adapter {
    ($ctx:expr, $provider:expr, |$adapter:ident| $body:expr) => {
        match $provider {
            ProviderId::ClaudeCode => {
                let $adapter = &*$ctx.claude_adapter;
                Some($body)
            }
            ProviderId::Codex => {
                let $adapter = &*$ctx.codex_adapter;
                Some($body)
            }
            ProviderId::OpenCode | ProviderId::Gemini | ProviderId::WebviewAnthropic => None,
        }
    };
}

/// The Title Case refusal for a provider `with_adapter!` has no
/// adapter for, naming it by its wire name.
fn no_adapter(provider: ProviderId) -> String {
    format!(
        "Provider Not Supported By The Backend: {}.",
        provider.as_str()
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgentTurnStartedArgs {
    worker_id: String,
    model: String,
    request_id: String,
}

/// Records `agent_turn_started` for a turn the webview chat path runs
/// itself, and resolves to its seq (the `causeSeq` the turn's later
/// events cite).
pub async fn agent_turn_started(ctx: Ctx, args: Value) -> Result<Value, Value> {
    let AgentTurnStartedArgs {
        worker_id,
        model,
        request_id,
    } = parse_args(args)?;
    let uuid = parse_uuid(&worker_id)?;

    let ack = ctx.sink.emit_awaiting_seq(
        SwarmEvent::AgentTurnStarted(AgentTurnStartedPayload {
            worker_id: uuid,
            model,
            request_id,
        }),
        Provenance::default(),
    );

    match tokio::time::timeout(AGENT_TURN_STARTED_ACK_TIMEOUT, ack).await {
        Ok(Ok(seq)) => ok_value(&seq),
        Ok(Err(_)) => Err(Value::String("Event Writer Unavailable.".to_owned())),
        Err(_elapsed) => Err(Value::String("Agent Turn Started Timed Out.".to_owned())),
    }
}

/// `agent_spawn`'s error: `{ workerId, message }`, where `workerId` is
/// set when the PTY worker was created but the agent session failed to
/// attach (the worker stays usable as a plain terminal), and `null` when
/// no worker remains (none was created, or it was killed, or was being
/// killed, before or during its session's attach).
fn agent_spawn_error(worker_id: Option<String>, message: String) -> Value {
    serde_json::json!({ "workerId": worker_id, "message": message })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgentSpawnArgs {
    config: WorkerConfig,
    provider: ProviderId,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    trust_tier: Option<String>,
    #[serde(default)]
    origin_worker: Option<String>,
    #[serde(default)]
    cause_seq: Option<u64>,
}

/// Spawns a PTY worker, then attaches a `provider` agent session to it.
/// Resolves to the worker id.
pub async fn agent_spawn(ctx: Ctx, args: Value) -> Result<Value, Value> {
    let AgentSpawnArgs {
        config,
        provider,
        model,
        trust_tier,
        origin_worker,
        cause_seq,
    } = parse_args(args)?;

    // Refuse before any side effect.
    if with_adapter!(ctx, provider, |_adapter| ()).is_none() {
        return Err(agent_spawn_error(None, no_adapter(provider)));
    }
    let provenance = parse_provenance(origin_worker, cause_seq)
        .map_err(|message| agent_spawn_error(None, message))?;
    let fallback_cwd = config.cwd.clone();

    let registry = ctx.registry.clone();
    let sink = ctx.sink.clone();
    let repo_locks = ctx.repo_locks.clone();
    let worker_id = tokio::task::spawn_blocking(move || {
        lifecycle::do_spawn_worker(&sink, &registry, &repo_locks, config, provenance)
    })
    .await
    .map_err(|e| agent_spawn_error(None, e.to_string()))?
    .map_err(|e| agent_spawn_error(None, e.to_string()))?;

    attach_session(&ctx, worker_id, fallback_cwd, provider, model, trust_tier).await
}

/// Attaches a `provider` agent session to the PTY worker `worker_id`
/// and resolves to the worker id. The session runs in the worker's
/// worktree when it has one, else in `fallback_cwd`.
///
/// The whole attach holds an [`AttachPermit`], so a `kill_worker` racing
/// it waits until this attach has ended, and the handshake runs under
/// [`AttachPermit::unless_closing`], so that kill does not wait it out:
/// the moment the kill marks the worker closing, the adapter's `spawn`
/// future is dropped, which kills the CLI it started, and the attach
/// fails as closing. A handshake that finished first leaves a session
/// that this attach either registers (the kill then stops it) or, when
/// the kill already began, stops itself before the permit lets the kill
/// go on. A kill never returns with this attach's provider still running.
async fn attach_session(
    ctx: &Ctx,
    worker_id: Uuid,
    fallback_cwd: String,
    provider: ProviderId,
    model: Option<String>,
    trust_tier: Option<String>,
) -> Result<Value, Value> {
    // A worker being killed gets no session.
    let permit = ctx
        .agent_session_registry
        .begin_attach(worker_id)
        .map_err(|e| agent_spawn_error(None, e.to_string()))?;
    // Nor does one already killed since its spawn returned.
    let info = ctx
        .registry
        .get_worker(&worker_id)
        .map_err(|e| agent_spawn_error(None, e.to_string()))?;
    let cwd = info.worktree_path.unwrap_or(fallback_cwd);
    let spec = AgentSpawnSpec {
        worker_id,
        cwd,
        model,
        resume: None,
        permission_mode: trust_tier,
    };

    let Some(spawned) = with_adapter!(ctx, provider, |adapter| {
        permit.unless_closing(adapter.spawn(spec)).await
    }) else {
        return Err(agent_spawn_error(
            Some(worker_id.to_string()),
            no_adapter(provider),
        ));
    };
    register_attached(ctx, &permit, worker_id, spawned).await
}

/// The rest of [`attach_session`] once its handshake has ended:
/// `spawned` is the adapter's result, or [`AppError::WorkerClosing`] when
/// a kill abandoned the handshake. Registers the session, or stops one
/// that a kill no longer lets register, while `permit` still holds that
/// kill back.
async fn register_attached(
    ctx: &Ctx,
    permit: &AttachPermit,
    worker_id: Uuid,
    spawned: Result<Result<Box<dyn AgentSession>, AppError>, AppError>,
) -> Result<Value, Value> {
    let spawned = match spawned {
        Ok(spawned) => spawned,
        Err(closing) => {
            tracing::info!(%worker_id, "agent_spawn: a kill abandoned the session's handshake");
            return Err(agent_spawn_error(None, closing.to_string()));
        }
    };
    match spawned {
        Ok(session) => {
            let session: std::sync::Arc<dyn AgentSession> = std::sync::Arc::from(session);
            // A kill that began during the handshake refuses the
            // registration; the session is stopped here, while the permit
            // still holds that kill back.
            if let Err(e) = permit.insert(session.clone()) {
                if let Err(err) = session.shutdown().await {
                    tracing::warn!(%worker_id, error = %err, "agent_spawn: session shutdown after a kill during attach failed");
                }
                return Err(agent_spawn_error(None, e.to_string()));
            }
            // Every removal runs through `kill_worker`, which the permit
            // holds back, so the worker is still here; the lookup keeps a
            // worker removed any other way from keeping a live session.
            if let Err(e) = ctx.registry.get_worker(&worker_id) {
                if let Some(session) = ctx.agent_session_registry.take_session(&worker_id)
                    && let Err(err) = session.shutdown().await
                {
                    tracing::warn!(%worker_id, error = %err, "agent_spawn: session shutdown after the worker vanished during attach failed");
                }
                return Err(agent_spawn_error(None, e.to_string()));
            }
            ok_value(&worker_id.to_string())
        }
        Err(e) => {
            // A kill waiting on this attach removes the worker next, so
            // it is reported gone, never usable as a plain terminal.
            let gone = ctx
                .agent_session_registry
                .ensure_open(&worker_id)
                .and_then(|()| ctx.registry.get_worker(&worker_id).map(drop));
            if let Err(gone) = gone {
                tracing::error!(%worker_id, error = %e, "agent_spawn: session attach failed while the worker was killed");
                return Err(agent_spawn_error(None, gone.to_string()));
            }
            tracing::error!(%worker_id, error = %e, "agent_spawn: session attach failed; the worker remains usable as a plain terminal");
            Err(agent_spawn_error(
                Some(worker_id.to_string()),
                e.to_string(),
            ))
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgentSendTurnArgs {
    worker_id: String,
    prompt: String,
}

/// Queues a turn on the scheduler for the worker's agent session,
/// refusing it with [`crate::error::AppError::WorkerClosing`] while a
/// kill is closing the worker. A turn queued before the kill began finds
/// no session when it is dispatched and settles as an error (see
/// `crate::agent::scheduler::execute_turn`).
pub async fn agent_send_turn(ctx: Ctx, args: Value) -> Result<Value, Value> {
    let AgentSendTurnArgs { worker_id, prompt } = parse_args(args)?;
    let uuid = parse_uuid(&worker_id)?;
    ctx.agent_session_registry
        .ensure_open(&uuid)
        .map_err(|e| err_value(&e))?;
    ctx.scheduler
        .enqueue(AgentTurnRequest {
            worker_id: uuid,
            turn: TurnInput {
                prompt,
                ..TurnInput::default()
            },
            priority: TurnPriority::Normal,
        })
        .map_err(|e| err_value(&e))?;
    ok_value(&())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgentCancelArgs {
    worker_id: String,
    turn_id: String,
}

/// Cancels an in-flight turn on the worker's agent session.
pub async fn agent_cancel(ctx: Ctx, args: Value) -> Result<Value, Value> {
    let AgentCancelArgs { worker_id, turn_id } = parse_args(args)?;
    let uuid = parse_uuid(&worker_id)?;
    let session = ctx
        .agent_session_registry
        .get(&uuid)
        .map_err(|e| err_value(&e))?;
    session.cancel(turn_id).await.map_err(|e| err_value(&e))?;
    ok_value(&())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgentShutdownArgs {
    worker_id: String,
}

/// Shuts down the worker's agent session, if it has one. The PTY worker
/// itself is untouched. A `kill_worker` racing this waits for the
/// shutdown to finish before it touches the worker.
pub async fn agent_shutdown(ctx: Ctx, args: Value) -> Result<Value, Value> {
    let AgentShutdownArgs { worker_id } = parse_args(args)?;
    let uuid = parse_uuid(&worker_id)?;
    if let Some(session) = ctx.agent_session_registry.take_session(&uuid) {
        session.shutdown().await.map_err(|e| err_value(&e))?;
    }
    ok_value(&())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgentProbeArgs {
    /// Which provider to probe; omitted or `null` means `claude_code`, so
    /// an argument-less `{}` call probes Claude Code.
    #[serde(default)]
    provider: Option<ProviderId>,
}

/// Probes whether `provider`'s CLI is installed and usable.
pub async fn agent_probe(ctx: Ctx, args: Value) -> Result<Value, Value> {
    let AgentProbeArgs { provider } = parse_args(args)?;
    let provider = provider.unwrap_or(ProviderId::ClaudeCode);
    match with_adapter!(ctx, provider, |adapter| adapter.probe().await) {
        Some(Ok(report)) => ok_value(&report),
        Some(Err(e)) => Err(err_value(&e)),
        None => Err(Value::String(no_adapter(provider))),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgentPermissionRespondArgs {
    worker_id: String,
    request_id: String,
    decision: PermissionDecision,
}

/// Answers a pending `agent_permission_request` on the worker's agent
/// session (see
/// [`crate::agent::adapter::AgentSession::respond_permission`]).
pub async fn agent_permission_respond(ctx: Ctx, args: Value) -> Result<Value, Value> {
    let AgentPermissionRespondArgs {
        worker_id,
        request_id,
        decision,
    } = parse_args(args)?;
    let uuid = parse_uuid(&worker_id)?;
    let session = ctx
        .agent_session_registry
        .get(&uuid)
        .map_err(|e| err_value(&e))?;
    session
        .respond_permission(request_id, decision, None)
        .await
        .map_err(|e| err_value(&e))?;
    ok_value(&())
}

#[derive(Deserialize)]
struct SetAgentConcurrencyArgs {
    limit: u32,
}

/// Sets how many agent turns run at once: persisted to
/// `swarm-config.json` (`agent_concurrency`, re-applied by
/// [`crate::runtime::Runtime::start`]) and applied live. Resolves to the
/// cap in force once this call has applied.
///
/// Validate, persist, then apply: a failed write must not leave the
/// scheduler enforcing a cap neither the UI nor the file agrees with.
/// Overlapping calls are serialized (see
/// [`crate::agent::AgentScheduler::lock_concurrency_setting`]): calls
/// apply in the order they reach the setting's lock, and the file and the
/// scheduler always end on the same value. Each request runs as its own
/// task, so two requests sent without waiting for the first reply can
/// reach the lock in either order.
pub async fn set_agent_concurrency(ctx: Ctx, args: Value) -> Result<Value, Value> {
    let SetAgentConcurrencyArgs { limit } = parse_args(args)?;

    if !(MIN_AGENT_CONCURRENCY..=MAX_AGENT_CONCURRENCY).contains(&limit) {
        return Err(Value::String(format!(
            "Agent Concurrency Must Be Between {MIN_AGENT_CONCURRENCY} And {MAX_AGENT_CONCURRENCY}, Got {limit}."
        )));
    }

    apply_agent_concurrency(&ctx, limit, move |paths| {
        crate::config::write_value(paths, "agent_concurrency", serde_json::json!(limit))
    })
    .await
}

/// Under the setting's lock, persists `limit` with `write` (on the
/// blocking pool), applies it to the scheduler and resolves to the cap
/// then in force. `write` is the config write, a parameter so tests can
/// hold it open while a second call queues on the lock.
async fn apply_agent_concurrency(
    ctx: &Ctx,
    limit: u32,
    write: impl FnOnce(&crate::Paths) -> Result<(), crate::error::AppError> + Send + 'static,
) -> Result<Value, Value> {
    let _setting = ctx.scheduler.lock_concurrency_setting().await;
    let paths = ctx.paths.clone();
    tokio::task::spawn_blocking(move || write(&paths))
        .await
        .map_err(|e| Value::String(e.to_string()))?
        .map_err(|e| err_value(&e))?;

    ctx.scheduler.set_concurrency(limit as usize);
    ok_value(&ctx.scheduler.concurrency())
}

/// Result of [`list_agent_sessions`].
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSessionList {
    /// The log head read before any session was asked: every session here is
    /// at least as new as the event with this seq.
    pub as_of_seq: u64,
    /// The scheduler's turn slots.
    pub turns: TurnSlots,
    /// Every live session, oldest first.
    pub sessions: Vec<AgentSessionSnapshot>,
}

/// Every live agent session with its running turn and open questions, and the
/// turn slots, from memory: nothing is read from the log and no provider is
/// asked. For a client that attaches after the events it would need.
pub async fn list_agent_sessions(ctx: Ctx, _args: Value) -> Result<Value, Value> {
    // First, and on its own line: a head read after the sessions could be
    // newer than they are, and a client would skip events they do not hold.
    let as_of_seq = ctx.engine.head_seq();
    let turns = ctx.scheduler.slots();
    ok_value(&AgentSessionList {
        as_of_seq,
        turns,
        sessions: ctx.agent_session_registry.snapshot_all(),
    })
}

#[cfg(test)]
mod tests {
    use std::assert_matches;
    use std::mem::DropGuard;
    use std::path::{Path, PathBuf};
    use std::sync::{Arc, OnceLock};

    use serde_json::json;
    use tokio::sync::oneshot::error::TryRecvError;
    use tokio::task::JoinHandle;

    use super::*;
    use crate::agent::ClaudeCodeAdapter;
    use crate::agent::adapter::{BoxFuture, ExitSummary};
    use crate::agent::child_leases::ChildLeases;
    use crate::agent::listed_session;
    use crate::commands::test_support::{test_ctx, test_ctx_with_claude, test_ctx_with_codex};
    use crate::commands::worker::{kill_worker, spawn_worker};
    use crate::events::{AgentSessionExitedPayload, EventSink};
    use crate::orchestration::DomainEvent;
    use crate::test_support::wait_for;

    /// Written by the fake CLI's `"held"` `initialize` once it is waiting
    /// (`tests/fixtures/claude_code/fake_claude_cli.mjs`).
    const HELD_MARKER: &str = "swarm-fake-claude.held";
    /// Releases the fake CLI's `"held"` `initialize` reply.
    const RELEASE_MARKER: &str = "swarm-fake-claude.release";

    /// A Claude Code adapter that runs the fake CLI with `scenario`.
    fn fake_claude(sink: EventSink, scenario: &str) -> ClaudeCodeAdapter {
        let fixture = |name: &str| {
            format!(
                "{}/tests/fixtures/claude_code/{name}",
                env!("CARGO_MANIFEST_DIR")
            )
        };
        ClaudeCodeAdapter::with_test_binary(
            sink,
            "node",
            vec![fixture("fake_claude_cli.mjs"), fixture(scenario)],
        )
    }

    /// Starts `agent_spawn` in `cwd` and waits until the fake CLI holds
    /// its `initialize` reply. Resolves to the new worker's id and the
    /// running `agent_spawn`.
    async fn attach_held(ctx: &Ctx, cwd: &Path) -> (Uuid, JoinHandle<Result<Value, Value>>) {
        let spawn = tokio::spawn(agent_spawn(
            ctx.clone(),
            json!({"config": {"name": "w", "cwd": cwd}, "provider": "claude_code"}),
        ));
        let id = wait_for("the PTY worker", || {
            ctx.registry.list_workers().first().map(|worker| worker.id)
        })
        .await;
        wait_for("the held initialize", || {
            cwd.join(HELD_MARKER).exists().then_some(())
        })
        .await;
        (id, spawn)
    }

    /// How long a kill during a Claude Code handshake may take: under the
    /// adapter's 5 s test handshake bound, so a kill that waits the
    /// handshake out fails it.
    const CLAUDE_KILL_BOUND: Duration = Duration::from_secs(4);
    /// How long a kill during a Codex handshake may take: a third of the
    /// adapter's 30 s production handshake bound, which the fake keeps.
    const CODEX_KILL_BOUND: Duration = Duration::from_secs(10);

    /// The pid file `handshake_silent.mjs` writes at start; the adapter
    /// passes the worker id as `--session-id`, which names it.
    fn claude_pid_file(worker_id: Uuid) -> PathBuf {
        std::env::temp_dir().join(format!("swarm-fake-claude-{worker_id}.pid"))
    }

    /// The Claude Code fake's pid for `worker_id`, once its pid file is
    /// written.
    fn claude_pid(worker_id: Uuid) -> Option<u32> {
        std::fs::read_to_string(claude_pid_file(worker_id))
            .ok()?
            .trim()
            .parse()
            .ok()
    }

    /// The `node <fake app-server> --script <script> --record <record>`
    /// arguments for [`test_ctx_with_codex`].
    fn fake_codex_args(record: &Path, script: &str) -> Vec<String> {
        let fixture =
            |name: &str| format!("{}/tests/fixtures/codex/{name}", env!("CARGO_MANIFEST_DIR"));
        vec![
            fixture("fake_codex_app_server.mjs"),
            "--script".to_owned(),
            fixture(script),
            "--record".to_owned(),
            record.display().to_string(),
        ]
    }

    /// The Codex fake's pid, from the `{"fake":"started"}` entry it
    /// records at start.
    fn codex_pid(record: &Path) -> Option<u32> {
        std::fs::read_to_string(record)
            .ok()?
            .lines()
            .filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .find(|entry| entry["fake"] == "started")
            .and_then(|entry| entry["pid"].as_u64())
            .and_then(|pid| u32::try_from(pid).ok())
    }

    /// Starts `agent_spawn` for `provider` in `cwd` and waits until
    /// `pid_of` reads the pid of the CLI it started for the new worker.
    /// Resolves to the worker id, that pid and the running `agent_spawn`.
    async fn attach_until_cli_runs(
        ctx: &Ctx,
        cwd: &Path,
        provider: &str,
        pid_of: impl Fn(Uuid) -> Option<u32>,
    ) -> (Uuid, u32, JoinHandle<Result<Value, Value>>) {
        attach_config_until_cli_runs(ctx, json!({"name": "w", "cwd": cwd}), provider, pid_of).await
    }

    /// [`attach_until_cli_runs`] for a worker spawned from `config`.
    async fn attach_config_until_cli_runs(
        ctx: &Ctx,
        config: Value,
        provider: &str,
        pid_of: impl Fn(Uuid) -> Option<u32>,
    ) -> (Uuid, u32, JoinHandle<Result<Value, Value>>) {
        let spawn = tokio::spawn(agent_spawn(
            ctx.clone(),
            json!({"config": config, "provider": provider}),
        ));
        let id = wait_for("the PTY worker", || {
            ctx.registry.list_workers().first().map(|worker| worker.id)
        })
        .await;
        let pid = wait_for("the CLI's pid", || pid_of(id)).await;
        (id, pid, spawn)
    }

    /// Kills `id` and fails unless the kill resolves within `bound`.
    async fn kill_within(ctx: &Ctx, id: Uuid, bound: Duration) -> Result<Value, Value> {
        tokio::time::timeout(
            bound,
            kill_worker(ctx.clone(), json!({"id": id.to_string()})),
        )
        .await
        .unwrap_or_else(|_| panic!("the kill waited on the attach's handshake for {bound:?}"))
    }

    /// Asserts that `agent_spawn` reports the cancelled attach in its
    /// existing shape (no surviving worker, the closing refusal) and that
    /// nothing of `id` stays registered: no worker, no session, no
    /// closing mark, no attach permit.
    fn assert_cancelled(ctx: &Ctx, id: Uuid, spawned: Result<Value, Value>) {
        let err = spawned.unwrap_err();
        assert_eq!(err["workerId"], Value::Null, "{err}");
        assert_eq!(
            err["message"],
            AppError::WorkerClosing { id: id.to_string() }.to_string()
        );
        assert_registry_clean(ctx, id);
    }

    /// Nothing of `id` stays registered: no worker, no session, no
    /// closing mark, no attach permit or session stop (no fence at all).
    fn assert_registry_clean(ctx: &Ctx, id: Uuid) {
        assert!(ctx.registry.get_worker(&id).is_err(), "the worker is gone");
        assert!(!ctx.agent_session_registry.is_closing(&id));
        assert!(
            !ctx.agent_session_registry.is_fenced(&id),
            "no closing mark, attach permit or session stop is left"
        );
        assert_matches!(
            ctx.agent_session_registry.get(&id).err(),
            Some(AppError::WorkerNotFound { .. }),
            "no session is registered"
        );
    }

    /// How many `agent_session_started` events `log` holds for `worker_id`.
    fn started_for(log: &[SwarmEvent], worker_id: Uuid) -> usize {
        log.iter()
            .filter(|event| {
                matches!(event, SwarmEvent::AgentSessionStarted(started) if started.worker_id == worker_id)
            })
            .count()
    }

    /// Every envelope the engine has emitted so far.
    async fn emitted(
        ctx: &Ctx,
        events: &std::sync::mpsc::Receiver<DomainEvent>,
    ) -> Vec<SwarmEvent> {
        ctx.engine.flush().await.unwrap();
        events.try_iter().map(|envelope| envelope.event).collect()
    }

    /// Two overlapping calls: the first holds its config write open until
    /// the second has queued on the setting's lock. The later call is the
    /// one in force, in the file and in the scheduler, and each reply names
    /// the cap in force when it was applied.
    #[tokio::test]
    async fn test_set_agent_concurrency_applies_the_last_call_to_start() {
        let (ctx, _dir, _events) = test_ctx();
        let (entered_tx, entered) = tokio::sync::oneshot::channel();
        let (release_tx, release) = std::sync::mpsc::channel::<()>();
        let first = tokio::spawn({
            let ctx = ctx.clone();
            async move {
                apply_agent_concurrency(&ctx, 2, move |paths| {
                    entered_tx.send(()).unwrap();
                    // A panicking test drops `release_tx`, which ends this wait.
                    release.recv().unwrap();
                    crate::config::write_value(paths, "agent_concurrency", json!(2))
                })
                .await
            }
        });
        entered.await.unwrap();

        let mut second = std::pin::pin!(apply_agent_concurrency(&ctx, 5, |paths| {
            assert_eq!(
                crate::config::read_value(paths, "agent_concurrency"),
                Some(json!(2)),
                "the second write starts only once the first has written"
            );
            crate::config::write_value(paths, "agent_concurrency", json!(5))
        }));
        // One poll queues the second call on the lock the first holds.
        tokio::select! {
            biased;
            _ = &mut second => unreachable!("the setting lock is held"),
            () = std::future::ready(()) => {}
        }
        release_tx.send(()).unwrap();
        let second = second.await.unwrap();
        let first = first.await.unwrap().unwrap();

        assert_eq!(
            crate::config::read_value(&ctx.paths, "agent_concurrency"),
            Some(json!(5)),
            "the file holds the later call's value"
        );
        assert_eq!(
            ctx.scheduler.concurrency(),
            5,
            "the scheduler holds the later call's value"
        );
        assert_eq!(second, json!(5));
        assert_eq!(first, json!(2), "the first reply names its own cap");
    }

    /// Through the dispatcher a remote client uses: nothing runs, a question
    /// is open, it is answered, the worker is killed.
    #[tokio::test]
    async fn test_list_agent_sessions_follows_a_session_from_question_to_kill() {
        let (ctx, dir, _events) =
            test_ctx_with_claude(|sink| fake_claude(sink, "interactive_permission.mjs"));
        let registry = crate::commands::Registry::new();
        let list = async || {
            registry
                .dispatch_remote("list_agent_sessions", ctx.clone(), Value::Null)
                .await
                .expect("the list")
        };
        let empty = list().await;
        assert_eq!(empty["sessions"], json!([]));
        assert_eq!(
            (&empty["turns"]["running"], &empty["turns"]["queued"]),
            (&json!(0), &json!(0))
        );

        let cwd = dir.join("cwd");
        std::fs::create_dir_all(&cwd).unwrap();
        let worker = agent_spawn(
            ctx.clone(),
            json!({ "config": { "name": "Asker", "cwd": cwd }, "provider": "claude_code" }),
        )
        .await
        .expect("spawned");
        agent_send_turn(
            ctx.clone(),
            json!({ "workerId": worker, "prompt": "Write probe1.txt" }),
        )
        .await
        .expect("queued");

        let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
        let asking = loop {
            let now = list().await;
            if now["sessions"][0]["openPermissions"][0]["seq"].is_u64() {
                break now;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "no question was listed: {now}"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        };
        let session = &asking["sessions"][0];
        let question = &session["openPermissions"][0];
        assert_eq!(session["workerId"], worker);
        assert_eq!(asking["turns"]["running"], 1);
        assert_eq!(question["turnId"], session["turn"]["turnId"]);
        assert!(question["seq"].as_u64() <= Some(ctx.engine.head_seq()));

        agent_permission_respond(
            ctx.clone(),
            json!({ "workerId": worker, "requestId": question["requestId"], "decision": "deny" }),
        )
        .await
        .expect("answered");
        assert_eq!(list().await["sessions"][0]["openPermissions"], json!([]));

        kill_worker(ctx.clone(), json!({ "id": worker }))
            .await
            .expect("killed");
        assert_eq!(list().await["sessions"], json!([]));
    }

    /// A session that emits an event while it is asked where it stands, and
    /// answers once the log head has passed that event.
    struct TalkingSession {
        key: String,
        listed: AgentSessionSnapshot,
        sink: EventSink,
        /// The seq of the event it emitted.
        said_at: OnceLock<u64>,
    }

    impl AgentSession for TalkingSession {
        fn session_key(&self) -> &String {
            &self.key
        }
        fn snapshot(&self) -> Option<AgentSessionSnapshot> {
            let mut written = self.sink.emit_awaiting_seq(
                SwarmEvent::AgentSessionExited(AgentSessionExitedPayload {
                    worker_id: Uuid::nil(),
                    exit_code: None,
                    signal: None,
                }),
                Provenance::default(),
            );
            let deadline = std::time::Instant::now() + Duration::from_secs(10);
            // The writer is its own thread, so waiting here cannot stop it.
            let seq = loop {
                match written.try_recv() {
                    Ok(seq) => break seq,
                    Err(error) => assert_eq!(error, TryRecvError::Empty),
                }
                assert!(std::time::Instant::now() < deadline, "never written");
                std::thread::sleep(Duration::from_millis(1));
            };
            self.said_at.set(seq).expect("asked once");
            Some(self.listed.clone())
        }
        fn send_turn(&self, _: TurnInput) -> BoxFuture<'_, Result<String, AppError>> {
            unreachable!("only listed")
        }
        fn await_turn_completion(&self, _: String) -> BoxFuture<'_, Result<(), AppError>> {
            unreachable!("only listed")
        }
        fn cancel(&self, _: String) -> BoxFuture<'_, Result<(), AppError>> {
            unreachable!("only listed")
        }
        fn respond_permission(
            &self,
            _: String,
            _: PermissionDecision,
            _: Option<String>,
        ) -> BoxFuture<'_, Result<bool, AppError>> {
            unreachable!("only listed")
        }
        fn shutdown(&self) -> BoxFuture<'_, Result<ExitSummary, AppError>> {
            unreachable!("only listed")
        }
    }

    /// A client applies only the events past `asOfSeq`, so it must not cover
    /// one that came while the sessions were being asked.
    #[tokio::test]
    async fn test_list_agent_sessions_reads_the_head_before_it_asks_a_session() {
        let (ctx, _dir, _events) = test_ctx();
        let id = Uuid::new_v4();
        let session = Arc::new(TalkingSession {
            key: id.to_string(),
            listed: listed_session(id, 1),
            sink: ctx.engine.sink(),
            said_at: OnceLock::new(),
        });
        ctx.agent_session_registry
            .begin_attach(id)
            .unwrap()
            .insert(Arc::clone(&session) as Arc<dyn AgentSession>)
            .unwrap();

        let list = list_agent_sessions(ctx.clone(), Value::Null).await.unwrap();

        assert_eq!(list["sessions"][0]["workerId"], id.to_string());
        let said_at = *session.said_at.get().expect("it was asked");
        let as_of_seq = list["asOfSeq"].as_u64().expect("a seq");
        assert!(as_of_seq < said_at, "{as_of_seq} covers event {said_at}");
    }

    #[test]
    fn test_no_adapter_names_the_provider_by_its_wire_name() {
        assert_eq!(
            no_adapter(ProviderId::WebviewAnthropic),
            "Provider Not Supported By The Backend: webview_anthropic."
        );
    }

    /// A provider without a Rust adapter is refused before a PTY worker
    /// is spawned for it.
    #[tokio::test]
    async fn test_agent_spawn_refuses_an_adapterless_provider_without_spawning() {
        let (ctx, _dir, _events) = test_ctx();
        let err = agent_spawn(
            ctx.clone(),
            json!({"config": {"name": "w"}, "provider": "gemini"}),
        )
        .await
        .unwrap_err();
        assert_eq!(err["workerId"], Value::Null);
        assert_eq!(
            err["message"],
            "Provider Not Supported By The Backend: gemini."
        );
        assert!(ctx.registry.list_workers().is_empty());
    }

    /// A malformed `originWorker` is refused in `agent_spawn`'s own shape,
    /// carrying the UUID parser's message, before a PTY worker is spawned.
    #[tokio::test]
    async fn test_agent_spawn_refuses_a_malformed_origin_worker_without_spawning() {
        let (ctx, _dir, _events) = test_ctx();
        let err = agent_spawn(
            ctx.clone(),
            json!({"config": {"name": "w"}, "provider": "claude_code", "originWorker": "nope"}),
        )
        .await
        .unwrap_err();
        assert_eq!(err["workerId"], Value::Null, "{err}");
        assert!(
            err["message"]
                .as_str()
                .is_some_and(|message| message.starts_with("Invalid UUID \"nope\"")),
            "{err}"
        );
        assert!(ctx.registry.list_workers().is_empty());
    }

    #[tokio::test]
    async fn test_agent_spawn_rejects_an_unknown_provider_name() {
        let (ctx, _dir, _events) = test_ctx();
        let err = agent_spawn(ctx, json!({"config": {"name": "w"}, "provider": "nope"}))
            .await
            .unwrap_err();
        assert!(
            err.as_str().unwrap().starts_with("Invalid Arguments: "),
            "{err}"
        );
    }

    #[tokio::test]
    async fn test_agent_probe_refuses_an_adapterless_provider() {
        let (ctx, _dir, _events) = test_ctx();
        let err = agent_probe(ctx, json!({"provider": "webview_anthropic"}))
            .await
            .unwrap_err();
        assert_eq!(
            err,
            "Provider Not Supported By The Backend: webview_anthropic."
        );
    }

    /// Index of `worker_id`'s first `agent_session_exited` in `log`.
    fn exited_at(log: &[SwarmEvent], worker_id: Uuid) -> Option<usize> {
        log.iter().position(|event| {
            matches!(event, SwarmEvent::AgentSessionExited(exited) if exited.worker_id == worker_id)
        })
    }

    /// Index of `worker_id`'s `worker_killed` in `log`.
    fn killed_at(log: &[SwarmEvent], worker_id: Uuid) -> Option<usize> {
        log.iter().position(
            |event| matches!(event, SwarmEvent::WorkerKilled(killed) if killed.worker_id == worker_id),
        )
    }

    /// A kill during a Claude Code handshake that never answers cancels
    /// the attach instead of waiting it out: the kill resolves inside the
    /// handshake bound, the CLI is killed, no session ever starts, and
    /// nothing of the worker stays registered.
    #[tokio::test]
    async fn test_a_kill_cancels_a_claude_code_attach_mid_handshake() {
        let (ctx, dir, events) =
            test_ctx_with_claude(|sink| fake_claude(sink, "handshake_silent.mjs"));
        let cwd = dir.join("cwd");
        std::fs::create_dir_all(&cwd).unwrap();
        let (id, pid, spawn) = attach_until_cli_runs(&ctx, &cwd, "claude_code", claude_pid).await;
        let _pid_file = DropGuard::new(claude_pid_file(id), |file| {
            let _ = std::fs::remove_file(file);
        });

        kill_within(&ctx, id, CLAUDE_KILL_BOUND).await.unwrap();

        assert_cancelled(&ctx, id, spawn.await.unwrap());
        assert!(
            !crate::test_support::is_running(pid),
            "the kill reaps the cancelled attach's claude CLI before it returns"
        );
        let log = emitted(&ctx, &events).await;
        assert_eq!(
            started_for(&log, id),
            0,
            "a cancelled attach starts no session"
        );
        assert_eq!(exited_at(&log, id), None, "nor tears one down");
        assert!(killed_at(&log, id).is_some());
    }

    /// The same for Codex, whose fake app-server ignores stdin EOF and
    /// never answers `initialize`: the kill resolves inside the 30 s
    /// handshake bound, the app-server is reaped before the worker's
    /// private home is deleted, and no session ever starts.
    #[tokio::test]
    async fn test_a_kill_cancels_a_codex_attach_mid_handshake() {
        let (scratch, _scratch_cleanup) = crate::test_support::temp_dir("codex-record");
        let record = scratch.join("wire.jsonl");
        let (ctx, dir, events) =
            test_ctx_with_codex(fake_codex_args(&record, "handshake_hang.script"));
        let cwd = dir.join("cwd");
        std::fs::create_dir_all(&cwd).unwrap();
        let (id, pid, spawn) =
            attach_until_cli_runs(&ctx, &cwd, "codex", |_| codex_pid(&record)).await;
        let home = ctx
            .paths
            .data_dir
            .join(crate::agent::codex::home::HOMES_DIR)
            .join(id.to_string());
        assert!(home.exists(), "the attach prepared the worker's home");

        kill_within(&ctx, id, CODEX_KILL_BOUND).await.unwrap();

        assert!(
            !crate::test_support::is_running(pid),
            "the app-server is reaped before the kill deletes its home"
        );
        assert!(!home.exists(), "the killed worker's home is deleted");
        assert_cancelled(&ctx, id, spawn.await.unwrap());
        let log = emitted(&ctx, &events).await;
        assert_eq!(
            started_for(&log, id),
            0,
            "a cancelled attach starts no session"
        );
        assert_eq!(exited_at(&log, id), None, "nor tears one down");
        assert!(killed_at(&log, id).is_some());
    }

    /// Kills an isolated worker of `repo` whose `provider` attach is mid-
    /// handshake (its CLI running in the worktree, `pid_of` reading its
    /// pid) while the test holds one more of the worker's child leases,
    /// standing in for a reap still running. The kill must stop at the
    /// lease wait with the worktree and the worker still there; once the
    /// lease drops it finishes inside `bound`, with the CLI reaped and the
    /// worktree removed (disposition `removed`), and no session started.
    /// Resolves to the worker id.
    async fn assert_kill_reaps_abandoned_child_before_worktree_removal(
        ctx: &Ctx,
        events: &std::sync::mpsc::Receiver<DomainEvent>,
        repo: &crate::git::test_support::TempRepo,
        provider: &str,
        leases: &ChildLeases,
        pid_of: impl Fn(Uuid) -> Option<u32>,
        bound: Duration,
    ) -> Uuid {
        ctx.registry.config.write().worktrees_root = Some(repo.base().join("worktrees"));
        let (id, pid, spawn) = attach_config_until_cli_runs(
            ctx,
            json!({"name": "w", "repoRoot": repo.root()}),
            provider,
            pid_of,
        )
        .await;
        let worktree = PathBuf::from(ctx.registry.get_worker(&id).unwrap().worktree_path.unwrap());
        assert_eq!(
            leases.held(id),
            1,
            "the running CLI holds the worker's lease"
        );
        let reaping = leases.lease(id);

        let kill = tokio::spawn(kill_worker(ctx.clone(), json!({"id": id.to_string()})));
        wait_for("the kill to wait on the worker's children", || {
            (leases.waiters(id) > 0 || kill.is_finished()).then_some(())
        })
        .await;
        assert!(
            !kill.is_finished() && worktree.exists() && ctx.registry.get_worker(&id).is_ok(),
            "the kill removed the worktree while a child of the worker was not yet reaped"
        );
        drop(reaping);
        tokio::time::timeout(bound, kill)
            .await
            .expect("the kill finishes once the children are reaped")
            .unwrap()
            .unwrap();

        assert!(
            !crate::test_support::is_running(pid),
            "the abandoned attach's CLI is reaped before the worktree goes"
        );
        assert!(!worktree.exists(), "the worktree is removed");
        assert_cancelled(ctx, id, spawn.await.unwrap());
        let log = emitted(ctx, events).await;
        let removed = log
            .iter()
            .find_map(|event| match event {
                SwarmEvent::WorktreeRemoved(removed) if removed.worker_id == id => Some(removed),
                _ => None,
            })
            .expect("worktree_removed is emitted");
        assert_eq!(removed.disposition, "removed", "{:?}", removed.reason);
        assert_eq!(
            started_for(&log, id),
            0,
            "a cancelled attach starts no session"
        );
        id
    }

    /// A kill of an isolated Claude Code worker mid-handshake reaps the
    /// abandoned CLI before it removes the worktree the CLI runs in.
    #[tokio::test]
    async fn test_a_kill_reaps_an_abandoned_claude_code_cli_before_removing_its_worktree() {
        let repo = crate::git::test_support::TempRepo::new("kill-reap-claude");
        let (ctx, _dir, events) =
            test_ctx_with_claude(|sink| fake_claude(sink, "handshake_silent.mjs"));
        let leases = ctx.claude_adapter.child_leases().clone();
        let id = assert_kill_reaps_abandoned_child_before_worktree_removal(
            &ctx,
            &events,
            &repo,
            "claude_code",
            &leases,
            claude_pid,
            CLAUDE_KILL_BOUND,
        )
        .await;
        let _ = std::fs::remove_file(claude_pid_file(id));
    }

    /// The same for an isolated Codex worker, whose fake app-server
    /// ignores stdin EOF and never answers `initialize`.
    #[tokio::test]
    async fn test_a_kill_reaps_an_abandoned_codex_app_server_before_removing_its_worktree() {
        let repo = crate::git::test_support::TempRepo::new("kill-reap-codex");
        let (scratch, _scratch_cleanup) = crate::test_support::temp_dir("codex-record");
        let record = scratch.join("wire.jsonl");
        let (ctx, _dir, events) =
            test_ctx_with_codex(fake_codex_args(&record, "handshake_hang.script"));
        let leases = ctx
            .codex_adapter
            .child_leases()
            .expect("the test adapter has homes")
            .clone();
        assert_kill_reaps_abandoned_child_before_worktree_removal(
            &ctx,
            &events,
            &repo,
            "codex",
            &leases,
            |_| codex_pid(&record),
            CODEX_KILL_BOUND,
        )
        .await;
    }

    /// Two kills during one attach's handshake both resolve inside the
    /// handshake bound: exactly one removes the worker, the other finds it
    /// gone, the CLI is killed, and nothing of the worker stays registered.
    #[tokio::test]
    async fn test_two_kills_during_an_attach_both_resolve_and_leave_the_registry_clean() {
        let (ctx, dir, _events) =
            test_ctx_with_claude(|sink| fake_claude(sink, "handshake_silent.mjs"));
        let cwd = dir.join("cwd");
        std::fs::create_dir_all(&cwd).unwrap();
        let (id, pid, spawn) = attach_until_cli_runs(&ctx, &cwd, "claude_code", claude_pid).await;
        let _pid_file = DropGuard::new(claude_pid_file(id), |file| {
            let _ = std::fs::remove_file(file);
        });

        let results = tokio::join!(
            kill_within(&ctx, id, CLAUDE_KILL_BOUND),
            kill_within(&ctx, id, CLAUDE_KILL_BOUND)
        );

        let results = [results.0, results.1];
        let not_found = Value::String(AppError::WorkerNotFound { id: id.to_string() }.to_string());
        assert_eq!(
            results.iter().filter(|result| result.is_ok()).count(),
            1,
            "exactly one kill removes the worker: {results:?}"
        );
        assert!(
            results
                .iter()
                .any(|result| result.as_ref().err() == Some(&not_found)),
            "the other finds it gone: {results:?}"
        );
        assert_cancelled(&ctx, id, spawn.await.unwrap());
        assert!(
            !crate::test_support::is_running(pid),
            "the kill reaps the cancelled attach's claude CLI before it returns"
        );
    }

    /// While a kill holds a worker closing (its first step), a new attach
    /// is refused before its CLI starts, and a new turn is refused too.
    #[tokio::test]
    async fn test_an_attach_on_a_closing_worker_is_refused_before_its_cli_starts() {
        let (ctx, dir, events) =
            test_ctx_with_claude(|sink| fake_claude(sink, "handshake_silent.mjs"));
        let cwd = dir.join("cwd");
        std::fs::create_dir_all(&cwd).unwrap();
        let id = spawn_worker(ctx.clone(), json!({"config": {"name": "w", "cwd": &cwd}}))
            .await
            .unwrap();
        let id: Uuid = id.as_str().unwrap().parse().unwrap();
        let _pid_file = DropGuard::new(claude_pid_file(id), |file| {
            let _ = std::fs::remove_file(file);
        });

        let closing_guard = ctx.agent_session_registry.begin_close(id).await;
        let closing = AppError::WorkerClosing { id: id.to_string() }.to_string();
        let turn = agent_send_turn(
            ctx.clone(),
            json!({"workerId": id.to_string(), "prompt": "p"}),
        )
        .await
        .unwrap_err();
        assert_eq!(turn, closing);
        let attach = attach_session(
            &ctx,
            id,
            cwd.display().to_string(),
            ProviderId::ClaudeCode,
            None,
            None,
        )
        .await
        .unwrap_err();
        assert_eq!(attach["workerId"], Value::Null, "{attach}");
        assert_eq!(attach["message"], closing);
        assert!(!claude_pid_file(id).exists(), "the CLI must not start");

        drop(closing_guard);
        kill_worker(ctx.clone(), json!({"id": id.to_string()}))
            .await
            .unwrap();
        assert_registry_clean(&ctx, id);
        assert_eq!(started_for(&emitted(&ctx, &events).await, id), 0);
    }

    /// A worker whose attach a closing cancelled takes a new attach once
    /// the closing ends. No command re-attaches an existing worker
    /// (`agent_spawn` attaches only the worker it just created, and no
    /// command passes `resume`), so this drives `attach_session` directly,
    /// as a kill abandoned after its closing step would leave the worker.
    /// Only the second attach starts a session.
    #[tokio::test]
    async fn test_a_worker_attaches_again_after_a_closing_cancelled_its_attach() {
        let (ctx, dir, events) =
            test_ctx_with_claude(|sink| fake_claude(sink, "handshake_held.mjs"));
        let cwd = dir.join("cwd");
        std::fs::create_dir_all(&cwd).unwrap();
        let (id, spawn) = attach_held(&ctx, &cwd).await;

        let closing = tokio::time::timeout(
            CLAUDE_KILL_BOUND,
            ctx.agent_session_registry.begin_close(id),
        )
        .await
        .expect("the closing cancels the held attach instead of waiting it out");
        let err = spawn.await.unwrap().unwrap_err();
        assert_eq!(
            err["message"],
            AppError::WorkerClosing { id: id.to_string() }.to_string()
        );
        drop(closing);
        assert!(!ctx.agent_session_registry.is_closing(&id));

        // The next CLI answers `initialize` at once.
        std::fs::write(cwd.join(RELEASE_MARKER), "").unwrap();
        let attached = attach_session(
            &ctx,
            id,
            cwd.display().to_string(),
            ProviderId::ClaudeCode,
            None,
            None,
        )
        .await
        .unwrap();
        assert_eq!(attached, json!(id.to_string()));
        assert!(ctx.agent_session_registry.get(&id).is_ok());

        kill_worker(ctx.clone(), json!({"id": id.to_string()}))
            .await
            .unwrap();
        assert_registry_clean(&ctx, id);
        let log = emitted(&ctx, &events).await;
        assert_eq!(started_for(&log, id), 1, "only the second attach starts");
        let (exited, killed) = (exited_at(&log, id), killed_at(&log, id));
        assert!(
            exited.is_some() && exited < killed,
            "the session exits before the worker is killed: exited at {exited:?}, killed at {killed:?}"
        );
    }

    /// A provider session standing in for an adapter's: its creator emits
    /// `agent_session_started` as an adapter's `spawn` does, and each
    /// `shutdown` emits `agent_session_exited` and waits for its seq.
    struct AnnouncedSession {
        key: crate::agent::SessionKey,
        worker_id: Uuid,
        sink: EventSink,
        shutdowns: std::sync::Arc<std::sync::atomic::AtomicUsize>,
    }

    impl AgentSession for AnnouncedSession {
        fn session_key(&self) -> &crate::agent::SessionKey {
            &self.key
        }

        fn snapshot(&self) -> Option<crate::agent::AgentSessionSnapshot> {
            None
        }

        fn send_turn(
            &self,
            _turn: TurnInput,
        ) -> crate::agent::BoxFuture<'_, Result<crate::agent::TurnId, AppError>> {
            Box::pin(async { Ok("t".to_owned()) })
        }
        fn await_turn_completion(
            &self,
            _turn: crate::agent::TurnId,
        ) -> crate::agent::BoxFuture<'_, Result<(), AppError>> {
            Box::pin(async { Ok(()) })
        }
        fn cancel(
            &self,
            _turn: crate::agent::TurnId,
        ) -> crate::agent::BoxFuture<'_, Result<(), AppError>> {
            Box::pin(async { Ok(()) })
        }
        fn respond_permission(
            &self,
            _req: crate::agent::PermissionId,
            _decision: PermissionDecision,
            _note: Option<String>,
        ) -> crate::agent::BoxFuture<'_, Result<bool, AppError>> {
            Box::pin(async { Ok(true) })
        }
        fn shutdown(
            &self,
        ) -> crate::agent::BoxFuture<'_, Result<crate::agent::ExitSummary, AppError>> {
            self.shutdowns
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let persisted = self.sink.emit_awaiting_seq(
                SwarmEvent::AgentSessionExited(crate::events::AgentSessionExitedPayload {
                    worker_id: self.worker_id,
                    exit_code: Some(0),
                    signal: None,
                }),
                Provenance::default(),
            );
            Box::pin(async move {
                let _ = persisted.await;
                Ok(crate::agent::ExitSummary {
                    exit_code: Some(0),
                    signal: None,
                })
            })
        }
    }

    /// A handshake that finishes in the same poll in which it sees the
    /// kill begin wins the race: the attach gets its session, cannot
    /// register it, and stops it before the kill goes on. The log holds
    /// exactly one `agent_session_started` and one `agent_session_exited`
    /// for the worker, the exit before `worker_killed`, and nothing of the
    /// worker stays registered.
    #[tokio::test]
    async fn test_a_session_whose_handshake_finishes_as_the_kill_begins_is_stopped_once() {
        let (ctx, dir, events) = test_ctx();
        let cwd = dir.join("cwd");
        std::fs::create_dir_all(&cwd).unwrap();
        let id = spawn_worker(ctx.clone(), json!({"config": {"name": "w", "cwd": &cwd}}))
            .await
            .unwrap();
        let id: Uuid = id.as_str().unwrap().parse().unwrap();
        let shutdowns = std::sync::Arc::default();
        let permit = ctx.agent_session_registry.begin_attach(id).unwrap();

        let (spawned, kill) = permit
            .unless_closing(async {
                let kill = tokio::spawn(kill_worker(ctx.clone(), json!({"id": id.to_string()})));
                while !ctx.agent_session_registry.is_closing(&id) {
                    tokio::task::yield_now().await;
                }
                ctx.sink.emit(SwarmEvent::AgentSessionStarted(
                    crate::events::AgentSessionStartedPayload {
                        worker_id: id,
                        provider: ProviderId::Codex,
                        session_key: "same-instant".to_owned(),
                        model: "m".to_owned(),
                        cwd: cwd.display().to_string(),
                        capabilities: ctx.codex_adapter.capabilities(),
                        trust_tier: None,
                        resumed: None,
                    },
                ));
                let session: Box<dyn AgentSession> = Box::new(AnnouncedSession {
                    key: "same-instant".to_owned(),
                    worker_id: id,
                    sink: ctx.sink.clone(),
                    shutdowns: std::sync::Arc::clone(&shutdowns),
                });
                (Ok(session), kill)
            })
            .await
            .expect("the finished handshake wins over the closing");
        let attached = register_attached(&ctx, &permit, id, Ok(spawned)).await;
        assert!(!kill.is_finished(), "the permit holds the kill back");
        drop(permit);
        kill.await.unwrap().unwrap();

        assert_cancelled(&ctx, id, attached);
        assert_eq!(shutdowns.load(std::sync::atomic::Ordering::SeqCst), 1);
        let log = emitted(&ctx, &events).await;
        assert_eq!(started_for(&log, id), 1);
        let exits = log
            .iter()
            .filter(|event| {
                matches!(event, SwarmEvent::AgentSessionExited(exited) if exited.worker_id == id)
            })
            .count();
        assert_eq!(exits, 1, "one teardown for the one session");
        let (exited, killed) = (exited_at(&log, id), killed_at(&log, id));
        assert!(
            exited.is_some() && exited < killed,
            "the session exits before the worker is killed: exited at {exited:?}, killed at {killed:?}"
        );
    }

    /// A Codex session that attached before the kill began is stopped by
    /// the kill: one `agent_session_started`, its `agent_session_exited`
    /// before `worker_killed`, the app-server reaped and the home deleted.
    #[tokio::test]
    async fn test_a_kill_stops_a_codex_session_that_attached_before_it() {
        let (scratch, _scratch_cleanup) = crate::test_support::temp_dir("codex-record");
        let record = scratch.join("wire.jsonl");
        let (ctx, dir, events) = test_ctx_with_codex(fake_codex_args(&record, "handshake.script"));
        let cwd = dir.join("cwd");
        std::fs::create_dir_all(&cwd).unwrap();
        let id = agent_spawn(
            ctx.clone(),
            json!({"config": {"name": "w", "cwd": &cwd}, "provider": "codex"}),
        )
        .await
        .unwrap();
        let id: Uuid = id.as_str().unwrap().parse().unwrap();
        let pid = codex_pid(&record).expect("the fake records its pid at start");
        let home = ctx
            .paths
            .data_dir
            .join(crate::agent::codex::home::HOMES_DIR)
            .join(id.to_string());

        kill_worker(ctx.clone(), json!({"id": id.to_string()}))
            .await
            .unwrap();

        assert!(
            !crate::test_support::is_running(pid),
            "the app-server is reaped"
        );
        assert!(!home.exists(), "the killed worker's home is deleted");
        assert_registry_clean(&ctx, id);
        let log = emitted(&ctx, &events).await;
        assert_eq!(started_for(&log, id), 1);
        let (exited, killed) = (exited_at(&log, id), killed_at(&log, id));
        assert!(
            exited.is_some() && exited < killed,
            "the session exits before the worker is killed: exited at {exited:?}, killed at {killed:?}"
        );
    }

    /// A worker killed before its session attaches gets none: the lookup
    /// fails before the CLI starts.
    #[tokio::test]
    async fn test_attach_session_refuses_a_worker_killed_before_attach() {
        let (ctx, dir, events) =
            test_ctx_with_claude(|sink| fake_claude(sink, "handshake_held.mjs"));
        let cwd = dir.join("cwd");
        std::fs::create_dir_all(&cwd).unwrap();
        // Were the CLI started, it would answer at once.
        std::fs::write(cwd.join(RELEASE_MARKER), "").unwrap();
        let id = spawn_worker(ctx.clone(), json!({"config": {"name": "w", "cwd": &cwd}}))
            .await
            .unwrap();
        let id: Uuid = id.as_str().unwrap().parse().unwrap();
        kill_worker(ctx.clone(), json!({"id": id.to_string()}))
            .await
            .unwrap();

        let err = attach_session(
            &ctx,
            id,
            cwd.display().to_string(),
            ProviderId::ClaudeCode,
            None,
            None,
        )
        .await
        .unwrap_err();

        assert_eq!(err["workerId"], Value::Null, "{err}");
        assert_eq!(
            err["message"],
            AppError::WorkerNotFound { id: id.to_string() }.to_string()
        );
        assert!(!cwd.join(HELD_MARKER).exists(), "the CLI must not start");
        assert!(ctx.agent_session_registry.get(&id).is_err());
        assert!(
            !emitted(&ctx, &events)
                .await
                .iter()
                .any(|event| matches!(event, SwarmEvent::AgentSessionStarted(_))),
            "no session may start"
        );
    }
}
