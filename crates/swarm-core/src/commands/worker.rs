//! PTY worker commands: spawn, pause, resume, kill, list, input, resize,
//! and the worker cap. The blocking PTY work runs on Tokio's blocking pool.

use std::time::Duration;

use serde::Deserialize;
use serde_json::Value;

use crate::agent::codex::home::{REMOVE_LIMIT, STOP_REMOVE_LIMIT};
use crate::events::{InputSource, Provenance};
use crate::worker::handle::WorkerConfig;
use crate::worker::lifecycle;
use crate::worker::registry::Answers;

use super::agent::end_waiting;
use super::{Ctx, err_value, ok_value, parse_args, parse_provenance, parse_uuid};

/// How long [`kill_worker`] waits for an abandoned attach's provider child
/// to be reaped before it removes the worker anyway. The child is killed
/// when the attach is abandoned, so its reap takes milliseconds; the bound
/// covers a reap that hangs.
const CHILD_REAP_WAIT: Duration = Duration::from_secs(10);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SpawnArgs {
    config: WorkerConfig,
    #[serde(default)]
    origin_worker: Option<String>,
    #[serde(default)]
    cause_seq: Option<u64>,
}

/// Spawns a PTY worker and resolves to its id.
///
/// Logs only the worker's name, redacted, and how many environment variables it
/// gets, never `config` itself: its `env` carries secrets such as API
/// keys.
pub async fn spawn_worker(ctx: Ctx, args: Value) -> Result<Value, Value> {
    let SpawnArgs {
        config,
        origin_worker,
        cause_seq,
    } = parse_args(args)?;
    tracing::info!(name = %crate::redact::redact(&config.name), env_key_count = config.env.len(), "spawn_worker called");
    let provenance = parse_provenance(origin_worker, cause_seq)?;
    let sink = ctx.sink.clone();
    let registry = ctx.registry.clone();
    let repo_locks = ctx.repo_locks.clone();
    let id = tokio::task::spawn_blocking(move || {
        lifecycle::do_spawn_worker(&sink, &registry, &repo_locks, config, provenance)
    })
    .await
    .map_err(|e| Value::String(e.to_string()))?
    .map_err(|e| err_value(&e))?;
    ok_value(&id.to_string())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkerIdArgs {
    id: String,
    #[serde(default)]
    origin_worker: Option<String>,
    #[serde(default)]
    cause_seq: Option<u64>,
}

/// Marks a running worker paused (state only: no signal reaches its process; see [`lifecycle::do_pause_worker`]).
pub async fn pause_worker(ctx: Ctx, args: Value) -> Result<Value, Value> {
    let WorkerIdArgs {
        id,
        origin_worker,
        cause_seq,
    } = parse_args(args)?;
    let uuid = parse_uuid(&id)?;
    let provenance = parse_provenance(origin_worker, cause_seq)?;
    let sink = ctx.sink.clone();
    let registry = ctx.registry.clone();
    tokio::task::spawn_blocking(move || {
        lifecycle::do_pause_worker(&sink, &registry, uuid, provenance)
    })
    .await
    .map_err(|e| Value::String(e.to_string()))?
    .map_err(|e| err_value(&e))?;
    ok_value(&())
}

/// Marks a paused worker running again (state only; see [`lifecycle::do_resume_worker`]).
pub async fn resume_worker(ctx: Ctx, args: Value) -> Result<Value, Value> {
    let WorkerIdArgs {
        id,
        origin_worker,
        cause_seq,
    } = parse_args(args)?;
    let uuid = parse_uuid(&id)?;
    let provenance = parse_provenance(origin_worker, cause_seq)?;
    let sink = ctx.sink.clone();
    let registry = ctx.registry.clone();
    tokio::task::spawn_blocking(move || {
        lifecycle::do_resume_worker(&sink, &registry, uuid, provenance)
    })
    .await
    .map_err(|e| Value::String(e.to_string()))?
    .map_err(|e| err_value(&e))?;
    ok_value(&())
}

/// Kills a worker: stops its provider session first, then the worker and
/// its worktree, so no provider ever runs against a checkout being
/// removed.
///
/// 1. Marks the worker closing — from here a new attach or turn for it
///    fails with [`crate::error::AppError::WorkerClosing`] — and waits for
///    attaches and sends already in flight to end. The mark abandons an
///    attach still in its handshake at once: its `spawn` future is dropped,
///    which kills the CLI it started, so the kill never waits the handshake
///    out (see [`crate::agent::AgentSessionRegistry::begin_close`] for what
///    it does wait for).
/// 2. Takes the worker's waiting messages out of the scheduler's queue and
///    ends each. Step 1 waited for the sends, so every message written down
///    for the worker is in that queue or already dispatched; a dispatched one
///    is ended by its session, or by the scheduler if it never got there.
/// 3. Removes and kills its agent session, if it has one (one an
///    in-flight attach registered included), so the provider process is
///    stopped and reaped and nothing that it started writes on in the
///    worktree, also when it exits by itself
///    ([`crate::agent::AgentSession::kill`]). Best-effort: a failed shutdown is logged and
///    never changes the kill's own result. It then waits for any other
///    shutdown of the worker's session still running (an overlapping
///    kill's, or `agent_shutdown`'s; see
///    [`crate::agent::AgentSessionRegistry::wait_stopped`]).
/// 4. Waits, up to `CHILD_REAP_WAIT`, until every provider child started
///    for the worker has been reaped: an abandoned attach's CLI is killed
///    at once but reaped in the background, and it runs in the worktree
///    the next step removes. Each adapter counts a child from before it is
///    started until after it is reaped, so a child the abandoned attach
///    was still starting is waited for too.
/// 5. Kills the worker and reconciles its worktree per its isolation
///    policy ([`lifecycle::do_kill_worker`]).
/// 6. Clears the closing mark once that work has finished, even if this
///    future was dropped meanwhile; the worker is gone, so later calls
///    get [`crate::error::AppError::WorkerNotFound`].
/// 7. Once the worker is gone, deletes its private Codex home (its copy
///    of the operator's `auth.json` and its Codex threads; see
///    `CodexAdapter::remove_worker_home`), after every Codex child started
///    in it, an abandoned attach's included, has been reaped. A home that
///    something still holds is tried again for a few seconds; giving up is
///    logged, and the next start deletes the home, which holds no login by
///    then. A kill that failed with the worker still
///    registered keeps the home, so its threads stay resumable.
///
/// Once this returns, no session of the worker is registered, still
/// handshaking or still shutting down, no message waits for it, and every
/// CLI started for it has been reaped (unless a reap outlived
/// `CHILD_REAP_WAIT`, which is logged).
pub async fn kill_worker(ctx: Ctx, args: Value) -> Result<Value, Value> {
    let WorkerIdArgs {
        id,
        origin_worker,
        cause_seq,
    } = parse_args(args)?;
    let uuid = parse_uuid(&id)?;
    let provenance = parse_provenance(origin_worker, cause_seq)?;
    end_worker(ctx, uuid, provenance, true).await
}

/// Ends a worker as [`kill_worker`] does because the daemon stops: its session is
/// only shut down ([`crate::agent::AgentSession::shutdown`]), so an editor or a
/// server that an idle agent's command detached runs on, and a Codex home that
/// something holds is left to the next start after a moment, without the login.
///
/// # Errors
///
/// As `kill_worker`.
pub async fn stop_worker(ctx: Ctx, worker_id: uuid::Uuid) -> Result<Value, Value> {
    end_worker(ctx, worker_id, Provenance::default(), false).await
}

/// The body of [`kill_worker`], or of [`stop_worker`] without `killed`.
async fn end_worker(
    ctx: Ctx,
    uuid: uuid::Uuid,
    provenance: Provenance,
    killed: bool,
) -> Result<Value, Value> {
    let closing = ctx.agent_session_registry.begin_close(uuid).await;
    end_waiting(
        &ctx.scheduler,
        &ctx.sink,
        uuid,
        "The Worker Was Killed Before This Message Was Sent",
    )
    .await;
    if let Some(session) = ctx.agent_session_registry.take_session(&uuid) {
        let ended = if killed {
            session.kill().await
        } else {
            session.shutdown().await
        };
        if let Err(e) = ended {
            tracing::warn!(worker_id = %uuid, error = %e, "agent session shutdown failed during kill_worker");
        }
    }
    ctx.agent_session_registry.wait_stopped(uuid).await;
    // An abandoned attach's CLI was killed when its spawn future dropped,
    // but it is reaped in the background, and it runs in the worktree
    // `do_kill_worker` removes.
    let children = async {
        tokio::join!(
            ctx.claude_adapter.wait_worker_children(uuid),
            ctx.codex_adapter.wait_worker_children(uuid),
        );
    };
    if tokio::time::timeout(CHILD_REAP_WAIT, children)
        .await
        .is_err()
    {
        tracing::warn!(worker_id = %uuid, wait = ?CHILD_REAP_WAIT, "a provider child of the killed worker is still not reaped; removing the worker anyway");
    }

    let sink = ctx.sink.clone();
    let registry = ctx.registry.clone();
    let repo_locks = ctx.repo_locks.clone();
    // The closing mark moves into the blocking task, so it outlives
    // `do_kill_worker` even if this future is dropped while it runs.
    let kill_result = tokio::task::spawn_blocking(move || {
        let _closing = closing;
        lifecycle::do_kill_worker(&sink, &registry, &repo_locks, uuid, provenance)
    })
    .await
    .map_err(|e| Value::String(e.to_string()))?;

    // The session has ended; the removal waits for an abandoned attach's
    // child, so none holds files in the home.
    let limit = if killed {
        REMOVE_LIMIT
    } else {
        STOP_REMOVE_LIMIT
    };
    if ctx.registry.get_worker(&uuid).is_err()
        && let Err(e) = ctx.codex_adapter.remove_worker_home(uuid, limit).await
    {
        tracing::warn!(worker_id = %uuid, error = %e, "could not delete the killed worker's Codex home; the next start does");
    }

    kill_result.map_err(|e| err_value(&e))?;
    ok_value(&())
}

/// Every live worker.
pub async fn list_workers(ctx: Ctx, _args: Value) -> Result<Value, Value> {
    ok_value(&ctx.registry.list_workers())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkerInputArgs {
    id: String,
    data: String,
    source: InputSource,
    #[serde(default)]
    origin_worker: Option<String>,
    #[serde(default)]
    cause_seq: Option<u64>,
    #[serde(default)]
    answers: Option<Answers>,
}

/// Writes `data` to a worker's terminal, recording who typed it. A repeated
/// answer to a program's question succeeds and is written nowhere.
pub async fn worker_input(ctx: Ctx, args: Value) -> Result<Value, Value> {
    let WorkerInputArgs {
        id,
        data,
        source,
        origin_worker,
        cause_seq,
        answers,
    } = parse_args(args)?;
    if answers.is_some() && source != InputSource::Terminal {
        return Err(Value::String(
            "Invalid Arguments: Only Terminal Input Can Answer A Program".to_owned(),
        ));
    }
    let uuid = parse_uuid(&id)?;
    let provenance = parse_provenance(origin_worker, cause_seq)?;
    let sink = ctx.sink.clone();
    let registry = ctx.registry.clone();
    tokio::task::spawn_blocking(move || {
        lifecycle::do_worker_input(
            &sink,
            &registry,
            uuid,
            data.as_bytes(),
            source,
            provenance,
            answers,
        )
    })
    .await
    .map_err(|e| Value::String(e.to_string()))?
    .map_err(|e| err_value(&e))?;
    ok_value(&())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResizeArgs {
    id: String,
    rows: u16,
    cols: u16,
}

/// Resizes a worker's terminal to `rows` × `cols` character cells (see
/// [`lifecycle::do_resize_worker`]). Emits no event: the size is
/// terminal state, not history.
pub async fn resize_worker(ctx: Ctx, args: Value) -> Result<Value, Value> {
    let ResizeArgs { id, rows, cols } = parse_args(args)?;
    let uuid = parse_uuid(&id)?;
    let registry = ctx.registry.clone();
    tokio::task::spawn_blocking(move || lifecycle::do_resize_worker(&registry, uuid, rows, cols))
        .await
        .map_err(|e| Value::String(e.to_string()))?
        .map_err(|e| err_value(&e))?;
    ok_value(&())
}

#[derive(Deserialize)]
struct MaxWorkersArgs {
    max: usize,
}

/// Sets how many workers may run at once: persisted to
/// `swarm-config.json` (`max_workers`, re-applied by
/// [`crate::runtime::Runtime::start`]), then applied live. Resolves to
/// the cap in force once this call has applied.
///
/// Overlapping calls are serialized (see
/// [`crate::worker::registry::WorkerRegistry::lock_max_workers_setting`]):
/// calls apply in the order they reach the setting's lock, and the file
/// and the registry always end on the same value. Each request runs as
/// its own task, so two requests sent without waiting for the first
/// reply can reach the lock in either order.
pub async fn set_max_workers(ctx: Ctx, args: Value) -> Result<Value, Value> {
    use crate::worker::registry::{MAX_MAX_WORKERS, MIN_MAX_WORKERS};

    let MaxWorkersArgs { max } = parse_args(args)?;
    if !(MIN_MAX_WORKERS..=MAX_MAX_WORKERS).contains(&max) {
        return Err(Value::String(format!(
            "Max Workers Must Be Between {MIN_MAX_WORKERS} And {MAX_MAX_WORKERS}, Got {max}."
        )));
    }

    apply_max_workers(&ctx, max, move |paths| {
        crate::config::write_value(paths, "max_workers", serde_json::json!(max))
    })
    .await
}

/// Under the setting's lock, persists `max` with `write` (on the
/// blocking pool), applies it to the registry and resolves to the cap
/// then in force. `write` is the config write, a parameter so tests can
/// hold it open while a second call queues on the lock.
async fn apply_max_workers(
    ctx: &Ctx,
    max: usize,
    write: impl FnOnce(&crate::Paths) -> Result<(), crate::error::AppError> + Send + 'static,
) -> Result<Value, Value> {
    let _setting = ctx.registry.lock_max_workers_setting().await;
    let paths = ctx.paths.clone();
    tokio::task::spawn_blocking(move || write(&paths))
        .await
        .map_err(|e| Value::String(e.to_string()))?
        .map_err(|e| err_value(&e))?;

    ctx.registry
        .set_max_workers(max)
        .map_err(|e| err_value(&e))?;
    ok_value(&ctx.registry.config.read().max_workers)
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use serde_json::json;
    use tracing_subscriber::fmt::format::FmtSpan;

    use super::*;
    use crate::commands::test_support::test_ctx;
    use crate::test_support::capture_logs;

    /// `spawn_worker` is the first place a worker's `config` (with a name
    /// that may hold a token, and its secret-bearing `env`) is logged on the
    /// command path. Drives the real handler; an invalid `originWorker` makes
    /// it fail right after its log line, so no process is spawned.
    #[tokio::test]
    async fn test_spawn_worker_never_logs_a_secret_of_its_config() {
        const SECRET: &str = "sk-ant-registry-handler-secret-should-never-be-logged";
        let capture = capture_logs(tracing::Level::TRACE, FmtSpan::NONE);
        let (ctx, _dir, _events) = test_ctx();

        let result = spawn_worker(
            ctx.clone(),
            json!({
                "config": {
                    "name": format!("Registry Handler {SECRET} Bearer"),
                    "env": {"ANTHROPIC_API_KEY": SECRET},
                },
                "originWorker": "not-a-uuid",
            }),
        )
        .await;

        assert!(
            result.is_err(),
            "the bogus originWorker must stop the spawn"
        );
        assert!(ctx.registry.list_workers().is_empty());
        let captured = capture.text();
        assert!(!captured.contains(SECRET), "leaked: {captured}");
        assert!(
            captured.contains("Registry Handler [REDACTED] Bearer")
                && captured.contains("env_key_count=1"),
            "the handler's own log line must have been captured: {captured}"
        );
    }

    /// The wire form of `answers`: a repeat succeeds and writes nothing, only
    /// a terminal answers, and a client that leaves it out types as ever.
    #[tokio::test]
    async fn test_worker_input_takes_the_first_answer_of_a_terminal() {
        let (ctx, _dir, _events) = test_ctx();
        let written = crate::test_support::SharedBuf::default();
        let id = ctx
            .registry
            .register(crate::worker::handle::WorkerHandle {
                id: uuid::Uuid::new_v4(),
                state: crate::worker::handle::WorkerState::Running,
                name: "asked".to_owned(),
                pid: None,
                started_at: 0,
                pty_writer: Some(Arc::new(parking_lot::Mutex::new(Box::new(written.clone())))),
                child: None,
                worktree_path: None,
                repo_root: None,
                branch: None,
                base_commit: None,
                last_shipped_seq: None,
                last_shipped_commit: None,
            })
            .unwrap();
        let input = |data: &str, source: &str, answers: Value| {
            let mut args = json!({ "id": id, "data": data, "source": source });
            if !answers.is_null() {
                args["answers"] = answers;
            }
            worker_input(ctx.clone(), args)
        };

        let question = json!({ "seq": 7, "index": 0 });
        for _ in 0..2 {
            assert_eq!(
                input("A", "terminal", question.clone()).await,
                Ok(Value::Null)
            );
        }
        for _ in 0..2 {
            assert_eq!(input("k", "terminal", Value::Null).await, Ok(Value::Null));
        }
        for source in ["tool", "automation"] {
            assert_eq!(
                input("B", source, json!({ "seq": 8, "index": 0 })).await,
                Err(json!(
                    "Invalid Arguments: Only Terminal Input Can Answer A Program"
                ))
            );
        }
        for malformed in [
            json!(7),
            json!({ "seq": 8 }),
            json!({ "seq": -1, "index": 0 }),
        ] {
            let refused = input("C", "terminal", malformed).await.unwrap_err();
            assert!(
                refused
                    .as_str()
                    .is_some_and(|e| e.starts_with("Invalid Arguments: ")),
                "{refused}"
            );
        }
        assert_eq!(written.0.lock().as_slice(), b"Akk");
    }

    /// What [`RecordingSession::shutdown`] saw when it ran.
    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    struct AtShutdown {
        /// It was a kill, not a shutdown alone.
        killed: bool,
        worktree_existed: bool,
        worker_registered: bool,
    }

    /// A provider session whose end records which it was and whether its worker's
    /// worktree directory and registry entry still existed at that
    /// moment and signals `entered`, then, given a `release`, waits for it
    /// before it resolves.
    struct RecordingSession {
        key: crate::agent::SessionKey,
        worker_id: uuid::Uuid,
        worktree: std::path::PathBuf,
        registry: crate::worker::registry::WorkerRegistry,
        seen: Arc<parking_lot::Mutex<Option<AtShutdown>>>,
        entered: Arc<tokio::sync::Notify>,
        release: Option<Arc<tokio::sync::Notify>>,
    }

    impl crate::agent::AgentSession for RecordingSession {
        fn session_key(&self) -> &crate::agent::SessionKey {
            &self.key
        }

        fn snapshot(&self) -> Option<crate::agent::AgentSessionSnapshot> {
            None
        }

        fn send_turn(
            &self,
            _turn: crate::agent::TurnInput,
        ) -> crate::agent::BoxFuture<'_, Result<crate::agent::TurnId, crate::error::AppError>>
        {
            Box::pin(async { Ok("t".to_owned()) })
        }
        fn await_turn_completion(
            &self,
            _turn: crate::agent::TurnId,
        ) -> crate::agent::BoxFuture<'_, Result<(), crate::error::AppError>> {
            Box::pin(async { Ok(()) })
        }
        fn cancel(
            &self,
            _turn: crate::agent::TurnId,
        ) -> crate::agent::BoxFuture<'_, Result<(), crate::error::AppError>> {
            Box::pin(async { Ok(()) })
        }
        fn respond_permission(
            &self,
            _req: crate::agent::PermissionId,
            _decision: crate::agent::PermissionDecision,
            _note: Option<String>,
        ) -> crate::agent::BoxFuture<'_, Result<bool, crate::error::AppError>> {
            Box::pin(async { Ok(true) })
        }
        fn shutdown(
            &self,
        ) -> crate::agent::BoxFuture<'_, Result<crate::agent::ExitSummary, crate::error::AppError>>
        {
            self.end(false)
        }
        fn kill(
            &self,
        ) -> crate::agent::BoxFuture<'_, Result<crate::agent::ExitSummary, crate::error::AppError>>
        {
            self.end(true)
        }
    }

    impl RecordingSession {
        fn end(
            &self,
            killed: bool,
        ) -> crate::agent::BoxFuture<'_, Result<crate::agent::ExitSummary, crate::error::AppError>>
        {
            *self.seen.lock() = Some(AtShutdown {
                killed,
                worktree_existed: self.worktree.exists(),
                worker_registered: self.registry.get_worker(&self.worker_id).is_ok(),
            });
            self.entered.notify_one();
            let release = self.release.clone();
            Box::pin(async move {
                if let Some(release) = release {
                    release.notified().await;
                }
                Ok(crate::agent::ExitSummary {
                    exit_code: Some(0),
                    signal: None,
                })
            })
        }
    }

    /// Spawns an isolated worker of `repo` through the real handler, with
    /// worktrees under the repo's temp base, and attaches a
    /// [`RecordingSession`] to it whose shutdown waits for `release`, if
    /// given. Resolves to the worker id, its worktree, what the session's
    /// shutdown will record, and the signal that shutdown sends once it
    /// has recorded it.
    async fn isolated_worker_with_session(
        ctx: &Ctx,
        repo: &crate::git::test_support::TempRepo,
        release: Option<Arc<tokio::sync::Notify>>,
    ) -> (
        uuid::Uuid,
        std::path::PathBuf,
        Arc<parking_lot::Mutex<Option<AtShutdown>>>,
        Arc<tokio::sync::Notify>,
    ) {
        ctx.registry.config.write().worktrees_root = Some(repo.base().join("worktrees"));
        let id = spawn_worker(
            ctx.clone(),
            json!({"config": {"name": "w", "repoRoot": repo.root()}}),
        )
        .await
        .unwrap();
        let id: uuid::Uuid = id.as_str().unwrap().parse().unwrap();
        let worktree =
            std::path::PathBuf::from(ctx.registry.get_worker(&id).unwrap().worktree_path.unwrap());
        let seen = Arc::default();
        let entered = Arc::default();
        ctx.agent_session_registry
            .begin_attach(id)
            .unwrap()
            .insert(Arc::new(RecordingSession {
                key: "recording".to_owned(),
                worker_id: id,
                worktree: worktree.clone(),
                registry: ctx.registry.clone(),
                seen: Arc::clone(&seen),
                entered: Arc::clone(&entered),
                release,
            }))
            .unwrap();
        (id, worktree, seen, entered)
    }

    /// Every event the engine has emitted so far.
    async fn emitted(
        ctx: &Ctx,
        events: &std::sync::mpsc::Receiver<crate::orchestration::DomainEvent>,
    ) -> Vec<crate::events::SwarmEvent> {
        ctx.engine.flush().await.unwrap();
        events.try_iter().map(|envelope| envelope.event).collect()
    }

    /// A killed worker's private Codex home, with its copy of the
    /// operator's `auth.json`, is deleted once its session has been shut
    /// down; another worker's home stays.
    #[tokio::test]
    async fn test_kill_worker_deletes_the_workers_codex_home_after_its_session() {
        let repo = crate::git::test_support::TempRepo::new("kill-codex-home");
        let (ctx, _dir, _events) = test_ctx();
        let (id, _worktree, seen, _) = isolated_worker_with_session(&ctx, &repo, None).await;
        let homes = ctx
            .paths
            .data_dir
            .join(crate::agent::codex::home::HOMES_DIR);
        let home = homes.join(id.to_string());
        let other = homes.join(uuid::Uuid::new_v4().to_string());
        for dir in [&home, &other] {
            std::fs::create_dir_all(dir).unwrap();
            // A placeholder, never a credential.
            std::fs::write(dir.join("auth.json"), r#"{"placeholder":1}"#).unwrap();
        }

        kill_worker(ctx.clone(), json!({"id": id.to_string()}))
            .await
            .unwrap();

        assert!(seen.lock().is_some(), "the session was shut down");
        assert!(!home.exists(), "the killed worker's home is gone");
        assert!(other.join("auth.json").exists(), "only its own home goes");
    }

    /// The provider is stopped while its checkout still exists: kill
    /// shuts the session down before it touches the worker or its
    /// worktree, and only then removes both.
    #[tokio::test]
    async fn test_kill_worker_stops_the_provider_session_before_removing_the_worktree() {
        let repo = crate::git::test_support::TempRepo::new("kill-order");
        let (ctx, _dir, _events) = test_ctx();
        let (id, worktree, seen, _) = isolated_worker_with_session(&ctx, &repo, None).await;

        kill_worker(ctx.clone(), json!({"id": id.to_string()}))
            .await
            .unwrap();

        assert_eq!(
            *seen.lock(),
            Some(AtShutdown {
                killed: true,
                worktree_existed: true,
                worker_registered: true,
            }),
            "the session must be shut down before the worker and its worktree go"
        );
        assert!(!worktree.exists(), "a clean worktree is removed after");
        assert!(ctx.registry.get_worker(&id).is_err());
        assert!(ctx.agent_session_registry.get(&id).is_err());
    }

    /// The end of the daemon takes each worker and its worktree away as a kill
    /// does, but only shuts its session down: what an agent's command detached
    /// is not the daemon's to end.
    #[tokio::test]
    async fn test_stop_worker_shuts_the_session_down_and_removes_the_worktree() {
        let repo = crate::git::test_support::TempRepo::new("stop-order");
        let (ctx, _dir, _events) = test_ctx();
        let (id, worktree, seen, _) = isolated_worker_with_session(&ctx, &repo, None).await;

        stop_worker(ctx.clone(), id).await.unwrap();

        assert_eq!(
            *seen.lock(),
            Some(AtShutdown {
                killed: false,
                worktree_existed: true,
                worker_registered: true,
            })
        );
        assert!(!worktree.exists(), "a clean worktree is removed after");
        assert!(ctx.registry.get_worker(&id).is_err());
    }

    /// A worker whose Codex home cannot be deleted: a file where the home should
    /// be stands for what holds it. Resolves to the worker id and that file.
    async fn worker_with_a_held_home(
        ctx: &Ctx,
        dir: &std::path::Path,
    ) -> (uuid::Uuid, std::path::PathBuf) {
        let spawned = spawn_worker(ctx.clone(), json!({"config": {"name": "w", "cwd": dir}})).await;
        let id = spawned.unwrap().as_str().unwrap().parse().unwrap();
        let homes = dir.join(crate::agent::codex::home::HOMES_DIR);
        std::fs::create_dir_all(&homes).unwrap();
        let held = homes.join(uuid::Uuid::to_string(&id));
        std::fs::write(&held, "held").unwrap();
        (id, held)
    }

    /// The end of the daemon leaves a Codex home that something holds to the
    /// next start, because Windows gives it about 5 s once its console closes.
    #[tokio::test]
    async fn test_stop_worker_does_not_wait_for_a_codex_home_that_is_held() {
        let (ctx, dir, _events) = test_ctx();
        let (id, held) = worker_with_a_held_home(&ctx, &dir).await;

        let started = std::time::Instant::now();
        stop_worker(ctx.clone(), id).await.unwrap();

        let took = started.elapsed();
        assert!(took < REMOVE_LIMIT, "it took {took:?}");
        assert!(held.exists(), "nothing freed the home");
        assert!(ctx.registry.get_worker(&id).is_err());
    }

    /// A person's kill waits for a Codex home that something still holds.
    #[tokio::test]
    async fn test_kill_worker_deletes_a_codex_home_once_it_is_free() {
        let (ctx, dir, _events) = test_ctx();
        let (id, held) = worker_with_a_held_home(&ctx, &dir).await;
        let holder = std::thread::spawn({
            let held = held.clone();
            move || {
                std::thread::sleep(std::time::Duration::from_secs(1));
                std::fs::remove_file(held).unwrap();
            }
        });

        kill_worker(ctx.clone(), json!({"id": id.to_string()}))
            .await
            .unwrap();

        assert!(!held.exists(), "the kill gave the home up");
        holder.join().unwrap();
    }

    /// Waits for the session's shutdown to have begun (and recorded what
    /// it saw); fails after 10 s.
    async fn shutdown_entered(entered: &tokio::sync::Notify, what: &str) {
        tokio::time::timeout(std::time::Duration::from_secs(10), entered.notified())
            .await
            .unwrap_or_else(|_| panic!("timed out waiting for {what}"));
    }

    /// Asserts that, while the session's shutdown is held, `kill` has not
    /// returned and the worker and its worktree are untouched.
    async fn assert_kill_held(
        ctx: &Ctx,
        id: uuid::Uuid,
        worktree: &std::path::Path,
        kill: &tokio::task::JoinHandle<Result<Value, Value>>,
    ) {
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        assert!(
            !kill.is_finished(),
            "the kill must wait for the session shutdown in progress"
        );
        assert!(worktree.exists(), "the worktree must outlive the session");
        assert!(ctx.registry.get_worker(&id).is_ok());
    }

    /// Two overlapping kills: the second finds the session already taken
    /// by the first, and still waits for its shutdown to finish before it
    /// touches the worker or its worktree.
    #[tokio::test]
    async fn test_a_second_kill_waits_for_the_first_kills_session_shutdown() {
        let repo = crate::git::test_support::TempRepo::new("kill-twice");
        let (ctx, _dir, _events) = test_ctx();
        let release = Arc::new(tokio::sync::Notify::new());
        let (id, worktree, _seen, entered) =
            isolated_worker_with_session(&ctx, &repo, Some(Arc::clone(&release))).await;

        let first = tokio::spawn(kill_worker(ctx.clone(), json!({"id": id.to_string()})));
        shutdown_entered(&entered, "the first kill's session shutdown").await;
        let second = tokio::spawn(kill_worker(ctx.clone(), json!({"id": id.to_string()})));
        assert_kill_held(&ctx, id, &worktree, &second).await;

        release.notify_one();
        let results = [first.await.unwrap(), second.await.unwrap()];
        let not_found = Value::String(
            crate::error::AppError::WorkerNotFound { id: id.to_string() }.to_string(),
        );
        assert_eq!(
            results.iter().filter(|r| r.is_ok()).count(),
            1,
            "exactly one kill removes the worker: {results:?}"
        );
        assert!(
            results.iter().any(|r| r.as_ref().err() == Some(&not_found)),
            "the other finds it gone: {results:?}"
        );
        assert!(!worktree.exists());
    }

    /// A kill racing an `agent_shutdown` already in progress waits for
    /// that shutdown before it touches the worker or its worktree.
    #[tokio::test]
    async fn test_kill_worker_waits_for_an_agent_shutdown_in_progress() {
        let repo = crate::git::test_support::TempRepo::new("kill-after-shutdown");
        let (ctx, _dir, _events) = test_ctx();
        let release = Arc::new(tokio::sync::Notify::new());
        let (id, worktree, _seen, entered) =
            isolated_worker_with_session(&ctx, &repo, Some(Arc::clone(&release))).await;

        let shutdown = tokio::spawn(crate::commands::agent::agent_shutdown(
            ctx.clone(),
            json!({"workerId": id.to_string()}),
        ));
        shutdown_entered(&entered, "the agent_shutdown in progress").await;
        let kill = tokio::spawn(kill_worker(ctx.clone(), json!({"id": id.to_string()})));
        assert_kill_held(&ctx, id, &worktree, &kill).await;

        release.notify_one();
        shutdown.await.unwrap().unwrap();
        kill.await.unwrap().unwrap();
        assert!(!worktree.exists());
    }

    /// Preserve-on-dirty through the session-aware kill path: the
    /// session is shut down, and a worktree with uncommitted work
    /// survives as `preserved_dirty`, work included.
    #[tokio::test]
    async fn test_kill_worker_preserves_a_dirty_worktree_with_a_session_attached() {
        let repo = crate::git::test_support::TempRepo::new("kill-dirty");
        let (ctx, _dir, events) = test_ctx();
        let (id, worktree, seen, _) = isolated_worker_with_session(&ctx, &repo, None).await;
        std::fs::write(worktree.join("scratch.txt"), "uncommitted agent output").unwrap();

        kill_worker(ctx.clone(), json!({"id": id.to_string()}))
            .await
            .unwrap();

        assert!(seen.lock().is_some(), "the session must be shut down");
        let removed = emitted(&ctx, &events)
            .await
            .into_iter()
            .find_map(|event| match event {
                crate::events::SwarmEvent::WorktreeRemoved(p) if p.worker_id == id => Some(p),
                _ => None,
            })
            .expect("worktree_removed is emitted");
        assert_eq!(removed.disposition, "preserved_dirty");
        assert!(
            removed.reason.is_some(),
            "preserved_dirty carries git's refusal"
        );
        assert!(
            worktree.join("scratch.txt").exists(),
            "Swarm never force-removes"
        );
        assert!(ctx.agent_session_registry.get(&id).is_err());
    }

    /// Two overlapping calls: the first holds its config write open until
    /// the second has queued on the setting's lock. The later call is the
    /// one in force, in the file and in the registry, and each reply names
    /// the cap in force when it was applied.
    #[tokio::test]
    async fn test_set_max_workers_applies_the_last_call_to_start() {
        let (ctx, _dir, _events) = test_ctx();
        let (entered_tx, entered) = tokio::sync::oneshot::channel();
        let (release_tx, release) = std::sync::mpsc::channel::<()>();
        let first = tokio::spawn({
            let ctx = ctx.clone();
            async move {
                apply_max_workers(&ctx, 4, move |paths| {
                    entered_tx.send(()).unwrap();
                    // A panicking test drops `release_tx`, which ends this wait.
                    release.recv().unwrap();
                    crate::config::write_value(paths, "max_workers", json!(4))
                })
                .await
            }
        });
        entered.await.unwrap();

        let mut second = std::pin::pin!(apply_max_workers(&ctx, 7, |paths| {
            assert_eq!(
                crate::config::read_value(paths, "max_workers"),
                Some(json!(4)),
                "the second write starts only once the first has written"
            );
            crate::config::write_value(paths, "max_workers", json!(7))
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
            crate::config::read_value(&ctx.paths, "max_workers"),
            Some(json!(7)),
            "the file holds the later call's value"
        );
        assert_eq!(
            ctx.registry.config.read().max_workers,
            7,
            "the registry holds the later call's value"
        );
        assert_eq!(second, json!(7));
        assert_eq!(first, json!(4), "the first reply names its own cap");
    }

    #[tokio::test]
    async fn test_set_max_workers_rejects_out_of_range_in_title_case() {
        let (ctx, _dir, _events) = test_ctx();
        let err = set_max_workers(ctx, json!({"max": 0})).await.unwrap_err();
        assert!(
            err.as_str()
                .unwrap()
                .starts_with("Max Workers Must Be Between "),
            "{err}"
        );
    }

    /// Persists `max_workers` and applies it live; both bounds are
    /// inclusive and a rejected value changes nothing.
    #[tokio::test]
    async fn test_set_max_workers_persists_and_applies_live() {
        use crate::worker::registry::{MAX_MAX_WORKERS, MIN_MAX_WORKERS};
        let (ctx, _dir, _events) = test_ctx();
        let persisted = || crate::config::read_value(&ctx.paths, "max_workers");
        set_max_workers(ctx.clone(), json!({"max": 3}))
            .await
            .unwrap();
        assert_eq!(ctx.registry.config.read().max_workers, 3);
        assert_eq!(persisted(), Some(json!(3)));
        set_max_workers(ctx.clone(), json!({"max": MIN_MAX_WORKERS}))
            .await
            .unwrap();
        assert_eq!(ctx.registry.config.read().max_workers, MIN_MAX_WORKERS);
        assert_eq!(persisted(), Some(json!(MIN_MAX_WORKERS)));
        set_max_workers(ctx.clone(), json!({"max": MAX_MAX_WORKERS}))
            .await
            .unwrap();
        assert_eq!(ctx.registry.config.read().max_workers, MAX_MAX_WORKERS);
        let err = set_max_workers(ctx.clone(), json!({"max": MAX_MAX_WORKERS + 1}))
            .await
            .unwrap_err();
        assert!(
            err.as_str()
                .unwrap()
                .starts_with("Max Workers Must Be Between "),
            "{err}"
        );
        assert_eq!(ctx.registry.config.read().max_workers, MAX_MAX_WORKERS);
        assert_eq!(persisted(), Some(json!(MAX_MAX_WORKERS)));
    }
}
