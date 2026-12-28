//! Shared runtime construction and teardown for both shells.
//!
//! `swarm-desktop` and `swarmd` build their engine, registries,
//! adapters and scheduler through [`Runtime::start`] — one construction
//! site, so the two shells cannot drift apart (one forgetting the
//! scheduler's per-worker turn lock, say, or applying the persisted
//! `max_workers` differently) — and tear them down through
//! [`Runtime::shutdown`]. What stays shell-specific (the `emit`
//! closure's delivery mechanism, managed state, windows, signals) is the
//! caller's.

use std::sync::Arc;
use std::time::Duration;

use tokio::task::JoinSet;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::Paths;
use crate::agent::scheduler::execute_turn;
use crate::agent::{
    AgentScheduler, AgentSchedulerConfig, AgentSessionRegistry, ClaudeCodeAdapter, CodexAdapter,
    MAX_AGENT_CONCURRENCY, MIN_AGENT_CONCURRENCY,
};
use crate::bus::channel::MessageBus;
use crate::bus::router::Router;
use crate::commands::agent::end_waiting;
use crate::error::AppError;
use crate::events::{EventSink, SwarmEvent, SystemLogPayload};
use crate::git::{self, GitCapability, RepoLocks};
use crate::lock::{LockError, SingleInstanceLock};
use crate::metrics::SharedSystem;
use crate::orchestration::{DomainEvent, EventLog, OrchestrationEngine};
use crate::session::SessionManager;
use crate::session::persist::LoadReport;
use crate::worker::registry::WorkerRegistry;

/// Filename of the SQLite event log under [`Paths::data_dir`] — the one
/// name both shells must agree on (the single-instance lock exists
/// because two writers on this file would collide).
pub const EVENT_LOG_FILE: &str = "swarm-events.db";

/// Filename of the daemon's connect token under [`Paths::data_dir`].
/// `swarmd` writes and reads it; `swarm-core` owns the name so the file
/// commands' deny lists name the same file.
pub const DAEMON_TOKEN_FILE: &str = "daemon-token";

/// How long [`Runtime::shutdown`] waits, once its sessions had their time, for
/// the scheduler to give back the messages that still wait, and again for it to
/// go quiet once the turns are ended. It needs no process and no disk for
/// either: a send that waits for a provider to die gives its message back once
/// the log closes. The longest wait in it is 200 ms for the rest of a provider's
/// stderr.
const LATE_ENDINGS: Duration = Duration::from_millis(500);

/// The ending of a message that still waited when the app closed.
const CLOSED_BEFORE_SENT: &str = "The App Closed Before This Message Was Sent";

/// What the runtime found wrong while it started, oldest first. No client is
/// connected that early and `system_log` events are never replayed, so
/// each notice is also kept here, where the `startup_notices` command
/// serves it to every client that attaches later.
pub type StartupNotices = Arc<parking_lot::Mutex<Vec<SystemLogPayload>>>;

/// Inputs to [`Runtime::start`].
pub struct RuntimeConfig {
    /// Resolved data directory (event log, config, sessions, the
    /// single-instance lock files).
    pub paths: Paths,
    /// Identifies the caller in the lock's informational file —
    /// `"swarm-desktop"` or `"swarmd"`.
    pub shell_name: &'static str,
    /// The daemon's listen address, for the lock's informational file.
    /// `None` for the desktop shell (no network listener).
    pub bind: Option<String>,
}

/// Failure constructing a [`Runtime`].
#[derive(Debug, thiserror::Error)]
pub enum RuntimeStartError {
    /// Another process already holds the data directory (or the lock
    /// could not be acquired for another I/O reason). Its message is the
    /// user-facing "Swarm Is Already Running" text.
    #[error(transparent)]
    Lock(#[from] LockError),
    /// The event log could not be opened, or its writer not started.
    #[error("Failed To Open The Event Log: {0}")]
    EventLog(#[source] AppError),
    /// The host-metrics backend could not be initialised.
    #[error("Failed To Start Host Metrics: {0}")]
    Metrics(#[source] sysinfo::Error),
}

/// Every piece of shared, Tauri-free application state, wired together
/// once. The caller owns what happens to each field afterwards (managing
/// it as Tauri state, or handing it to the WebSocket RPC dispatcher's
/// [`crate::commands::Ctx`]).
pub struct Runtime {
    /// The data directory this runtime owns.
    pub paths: Paths,
    /// Held for the process's lifetime: dropping it releases the OS
    /// lock on [`Self::paths`]. Never read after construction.
    pub lock: SingleInstanceLock,
    /// Live PTY workers.
    pub registry: WorkerRegistry,
    /// Sessions and their worker membership (restored from disk).
    pub session_manager: SessionManager,
    /// Per-repository git operation locks.
    pub repo_locks: RepoLocks,
    /// The inter-agent bus's topic registry.
    pub message_bus: MessageBus,
    /// Routes bus messages onto the ordered event stream.
    pub router: Router,
    /// The `sysinfo` handle metrics are sampled from.
    pub shared_system: SharedSystem,
    /// The ordered event engine.
    pub engine: OrchestrationEngine,
    /// Records events into [`Self::engine`].
    pub sink: EventSink,
    /// The Claude Code provider adapter. `Arc`-wrapped (the other fields
    /// are internally shared and `Clone` already) so the shell's managed
    /// copy and [`crate::commands::Ctx`] share one instance.
    pub claude_adapter: Arc<ClaudeCodeAdapter>,
    /// The Codex provider adapter (`Arc`-wrapped, as above).
    pub codex_adapter: Arc<CodexAdapter>,
    /// Live provider-agent sessions, keyed by worker id.
    pub agent_session_registry: AgentSessionRegistry,
    /// The agent-turn scheduler (`Arc`-wrapped, as above).
    pub scheduler: Arc<AgentScheduler>,
    /// Problems found during start (see [`StartupNotices`]).
    pub startup_notices: StartupNotices,
    /// Stops the background metrics loop; [`Self::shutdown`] cancels it.
    pub metrics_cancel: CancellationToken,
}

impl Runtime {
    /// Acquires the single-instance lock, opens the event log and starts
    /// its writer (delivering through `emit`, the caller's primary,
    /// lossless path — see [`OrchestrationEngine::try_start`]), restores
    /// persisted sessions and the persisted worker and agent-turn caps,
    /// starts the metrics loop, and wires the agent scheduler and the
    /// provider adapters (the Codex one keeps each worker's private
    /// `CODEX_HOME` under the data directory). The git probe and the
    /// startup `git worktree prune` of the configured default repository
    /// run on a blocking task in the background, and so does the move of a
    /// legacy API key out of `swarm-config.json` and of a
    /// `swarm-secrets.json` key into the keychain
    /// ([`crate::config::migrate_secrets`]).
    ///
    /// # Errors
    ///
    /// [`RuntimeStartError::Lock`] if another process holds the data
    /// directory (exit with its message);
    /// [`RuntimeStartError::EventLog`] if the event log cannot be opened
    /// or its writer cannot start;
    /// [`RuntimeStartError::Metrics`] if the platform's system-information
    /// backend cannot be initialised.
    ///
    /// # Panics
    ///
    /// Outside a Tokio runtime: the metrics loop, the scheduler and the
    /// background git and key-migration tasks are spawned onto the current
    /// one.
    ///
    /// # Blocking
    ///
    /// Opens and migrates the SQLite log and reads the config and
    /// session files synchronously. From async code, call it through
    /// `tokio::task::spawn_blocking` (whose threads still see the
    /// runtime, so the spawns above work).
    pub fn start(
        config: RuntimeConfig,
        emit: impl FnMut(&DomainEvent) + Send + 'static,
    ) -> Result<Self, RuntimeStartError> {
        let RuntimeConfig {
            paths,
            shell_name,
            bind,
        } = config;
        let lock = SingleInstanceLock::acquire(&paths.data_dir, shell_name, bind)?;

        let db_path = paths.data_dir.join(EVENT_LOG_FILE);
        let engine = EventLog::open(&db_path)
            .inspect(remember_worktrees)
            .and_then(|log| OrchestrationEngine::try_start(log, Some(db_path), emit))
            .map_err(RuntimeStartError::EventLog)?;
        let sink = engine.sink();

        let registry = WorkerRegistry::new();
        let session_manager = SessionManager::new();
        let message_bus = MessageBus::new();
        let shared_system = SharedSystem::new().map_err(RuntimeStartError::Metrics)?;
        let router = Router::new(message_bus.clone(), sink.clone());

        let startup_notices = StartupNotices::default();
        let sessions = crate::session::persist::load(&paths, &session_manager);
        if let Err(e) = &sessions {
            tracing::warn!(error = %e, "failed to load persisted sessions");
        }
        // Kept only, never emitted: no client is listening yet.
        startup_notices.lock().extend(sessions_notice(&sessions));
        if let Err(e) = crate::config::check(&paths) {
            // The refusal is the page's: `spawnWorkerFromSpec` in src/lib/worker-spawn.ts.
            let instead = "The Defaults Are In Use And A Spawn That Needs The Saved Project Root \
                           Is Refused";
            let notice = crate::config::unread_notice(&e, instead);
            startup_notices.lock().push(notice);
        }
        if let Some(max) = read_u64(&paths, "max_workers")
            && let Err(e) = registry.set_max_workers(usize::try_from(max).unwrap_or(usize::MAX))
        {
            tracing::warn!(error = %e, "ignoring persisted max_workers");
        }

        spawn_git_startup(
            &paths,
            sink.clone(),
            Arc::clone(&startup_notices),
            git::probe_capability,
        );
        spawn_secret_migration(&paths);

        let metrics_cancel = CancellationToken::new();
        crate::metrics::start_metrics_loop(
            sink.clone(),
            registry.clone(),
            shared_system.clone(),
            metrics_cancel.clone(),
        );

        let claude_adapter = Arc::new(ClaudeCodeAdapter::new(sink.clone()));
        let codex_adapter =
            Arc::new(CodexAdapter::new(sink.clone()).with_data_dir(&paths.data_dir));
        // Under the data directory's lock, and before any worker exists.
        codex_adapter.sweep_homes();
        let agent_session_registry = AgentSessionRegistry::new();
        let scheduler = Arc::new(AgentScheduler::new(AgentSchedulerConfig::default(), {
            let (sessions, sink) = (agent_session_registry.clone(), sink.clone());
            move |request| execute_turn(sessions.clone(), sink.clone(), request)
        }));
        // The persisted agent-turn cap (Settings -> set_agent_concurrency).
        // Absent or out of range keeps the scheduler's default.
        if let Some(limit) = read_u64(&paths, "agent_concurrency") {
            match u32::try_from(limit) {
                Ok(limit) if (MIN_AGENT_CONCURRENCY..=MAX_AGENT_CONCURRENCY).contains(&limit) => {
                    scheduler.set_concurrency(limit as usize);
                }
                _ => tracing::warn!(limit, "ignoring out-of-range persisted agent_concurrency"),
            }
        }

        Ok(Self {
            paths,
            lock,
            registry,
            session_manager,
            repo_locks: RepoLocks::new(),
            message_bus,
            router,
            shared_system,
            engine,
            sink,
            claude_adapter,
            codex_adapter,
            agent_session_registry,
            scheduler,
            startup_notices,
            metrics_cancel,
        })
    }

    /// Stops background work and makes every recorded event durable:
    /// cancels the metrics loop, ends every message that waits for an agent
    /// session, shuts down every live provider-agent session (their final
    /// `agent_turn_settled`/`agent_session_exited` events are recorded),
    /// then drains the event engine (see
    /// [`OrchestrationEngine::shutdown`]) and returns its final head
    /// seq. PTY workers are not killed.
    ///
    /// Each worker's session is stopped in `kill_worker`'s order: every
    /// worker is marked closing before anything is waited for, and stays so
    /// until the engine has drained, so no message is dispatched once this
    /// began, also when the budget runs out. The attaches and sends in flight
    /// then end (see [`AgentSessionRegistry::begin_close`]; neither a
    /// handshake nor a slow log is waited for), the worker's waiting
    /// messages are ended, then its session is removed and shut down, so one
    /// an attach registers meanwhile is stopped too, and any other shutdown
    /// of it in progress is awaited. Then the scheduler is given time to go
    /// quiet, so an ending it writes itself, for a message it had just
    /// dispatched, is recorded as well.
    ///
    /// Agent sessions, attaches, sends, stops and that wait included, get up
    /// to `session_timeout` in total. When that is over (the kill of a hung
    /// provider can take seconds on a busy host), the messages that still wait
    /// are ended, and each session that is not down yet ends its questions and
    /// its turn in the log at once
    /// ([`crate::agent::adapter::AgentSession::end_in_log`]). What its provider
    /// does after that is in no log. This takes milliseconds, and at most 1 s
    /// more if the scheduler hangs. A slow log takes nothing from the budget: an
    /// ending needs only to be queued in it. A message that was on its way to
    /// the log is ended by the writer when its row lands (see
    /// `commands::agent::record`). The engine drain has no budget: it
    /// waits until the writer has committed the last event accepted before
    /// it, however slow the disk's flushes are, and gives up only at
    /// [`crate::orchestration::engine::DRAIN_CEILING`] (logged at error
    /// level with the count left unpersisted). Call it once, on exit —
    /// events recorded afterwards are dropped. The runtime (and its lock)
    /// stays alive until dropped.
    ///
    /// # Errors
    ///
    /// [`AppError::EventLog`] if the engine did not drain within its
    /// ceiling (the message counts the accepted events left unpersisted),
    /// its writer thread is gone, the event log could not be finalized, or
    /// an earlier shutdown failed; a repeat call after a clean shutdown
    /// returns the same head (see [`OrchestrationEngine::shutdown`]).
    pub async fn shutdown(&self, session_timeout: Duration) -> Result<u64, AppError> {
        self.metrics_cancel.cancel();

        let workers: Vec<Uuid> = self
            .registry
            .list_workers()
            .iter()
            .map(|worker| worker.id)
            .collect();
        // Dropped at the end of this function: see the doc.
        let _closing: Vec<_> = workers
            .iter()
            .map(|worker_id| self.agent_session_registry.mark_closing(*worker_id))
            .collect();
        let mut sessions = JoinSet::new();
        for &worker_id in &workers {
            let registry = self.agent_session_registry.clone();
            let (scheduler, sink) = (Arc::clone(&self.scheduler), self.sink.clone());
            sessions.spawn(async move {
                registry.wait_in_flight(worker_id).await;
                end_waiting(&scheduler, &sink, worker_id, CLOSED_BEFORE_SENT).await;
                if let Some(session) = registry.take_session(&worker_id)
                    && let Err(e) = session.shutdown().await
                {
                    tracing::warn!(%worker_id, error = %e, "agent session shutdown failed");
                }
                registry.wait_stopped(worker_id).await;
            });
        }
        // `join_next`, not `join_all`: `join_all` re-raises a panicked
        // session task, which would skip the engine drain below.
        let drain = async {
            while let Some(joined) = sessions.join_next().await {
                if let Err(e) = joined {
                    tracing::warn!(error = %e, "an agent session shutdown task failed");
                }
            }
            self.scheduler.wait_idle().await;
        };
        // Pinned here: dropped, it would abort the tasks, and nobody would stop a
        // session that an attach still under way registers.
        let mut drain = std::pin::pin!(drain);
        if tokio::time::timeout(session_timeout, &mut drain)
            .await
            .is_err()
        {
            tracing::warn!(
                "agent sessions did not all shut down in time; ending in the log what they left open"
            );
            // First what waits: the end of a running turn would dispatch it.
            let withdrawn = tokio::time::timeout(LATE_ENDINGS, async {
                for &worker_id in &workers {
                    end_waiting(&self.scheduler, &self.sink, worker_id, CLOSED_BEFORE_SENT).await;
                }
            })
            .await;
            self.agent_session_registry.end_all_in_log();
            let quiet = tokio::time::timeout(LATE_ENDINGS, self.scheduler.wait_idle()).await;
            if withdrawn.and(quiet).is_err() {
                tracing::error!("the agent scheduler hangs; a message may have no ending");
            }
        }

        let engine = self.engine.clone();
        tokio::task::spawn_blocking(move || engine.shutdown())
            .await
            .map_err(|e| {
                AppError::EventLog(format!("The Event Engine Shutdown Task Failed: {e}"))
            })?
    }
}

/// Raises this process's soft open-file limit (`RLIMIT_NOFILE`) to `target`
/// when it is lower, or to the hard limit when that is lower still, and
/// returns the soft limit in effect afterwards (`None` for unlimited). The
/// hard limit is left alone, and a soft limit already at or above `target`
/// is never lowered. Rust's std does not raise the limit, and a shell's
/// default can be as low as 256 (macOS), so a server that sizes its
/// connection pools in descriptors calls this before it binds.
///
/// # Errors
///
/// The OS error when `setrlimit` refuses the raise.
#[cfg(unix)]
pub fn raise_open_file_limit(target: u64) -> std::io::Result<Option<u64>> {
    use rustix::process::{Resource, Rlimit, getrlimit, setrlimit};

    let limit = getrlimit(Resource::Nofile);
    let Some(current) = limit.current else {
        return Ok(None);
    };
    let raised = limit.maximum.map_or(target, |maximum| maximum.min(target));
    if raised > current {
        setrlimit(
            Resource::Nofile,
            Rlimit {
                current: Some(raised),
                maximum: limit.maximum,
            },
        )
        .map_err(|errno| std::io::Error::from_raw_os_error(errno.raw_os_error()))?;
    }
    Ok(getrlimit(Resource::Nofile).current)
}

/// A persisted integer setting; `None` when absent or not an unsigned
/// integer.
fn read_u64(paths: &Paths, key: &str) -> Option<u64> {
    crate::config::read_value(paths, key).and_then(|v| v.as_u64())
}

/// The startup notice for sessions that `load` could not restore, or `None`
/// when it restored all of them. A kept file is given by name only, since it
/// sits beside `sessions.json` in the data directory; a load error is quoted
/// as it is, with the path it failed on.
fn sessions_notice(loaded: &Result<LoadReport, AppError>) -> Option<SystemLogPayload> {
    let message = match loaded {
        Err(e) => format!("Saved Sessions Could Not Be Loaded: {e}"),
        Ok(LoadReport { kept_as, skipped }) => {
            let kept_as = kept_as
                .as_deref()
                .and_then(std::path::Path::file_name)
                .map(std::ffi::OsStr::display);
            let lost = if *skipped == 1 {
                "1 Saved Session Could Not Be Read And Was Skipped".to_owned()
            } else {
                format!("{skipped} Saved Sessions Could Not Be Read And Were Skipped")
            };
            match (skipped, kept_as) {
                (0, None) => return None,
                (0, Some(name)) => {
                    format!("Saved Sessions Could Not Be Read — The Old File Was Kept As {name}")
                }
                (_, Some(name)) => format!("{lost} — A Copy Was Kept As {name}"),
                (_, None) => format!("{lost} — No Copy Could Be Kept"),
            }
        }
    };
    Some(SystemLogPayload {
        level: "error".to_owned(),
        message,
        target: "swarm_core::session".to_owned(),
        timestamp: crate::clock::unix_millis(),
    })
}

/// Has [`git::belongs`] know the worktrees of the workers in `log`: a person can
/// choose one as the folder of a new worker.
fn remember_worktrees(log: &EventLog) {
    let made = log.payloads_of("worktree_created").unwrap_or_else(|e| {
        tracing::warn!(error = %e, "cannot read which worktrees were made");
        Vec::new()
    });
    for payload in made {
        let path = |key: &str| Some(std::path::Path::new(payload.get(key)?.as_str()?));
        if let (Some(repo_root), Some(worktree)) = (path("repoRoot"), path("worktreePath")) {
            git::belongs::remember(repo_root, worktree);
        }
    }
}

/// Probes `git` and prunes stale worktree entries of the configured
/// default repository, off the startup path (both shell out to `git`).
/// A missing or too-old `git` is kept in `notices` and reported on the
/// event stream too, since isolated spawns will fail until it is fixed; the
/// notice is stored before its event is emitted, so a client that
/// subscribes and then pulls `startup_notices` gets it from at least one of
/// the two. A concurrent spawn is
/// safe: `git worktree add` locks a new worktree against `prune` while
/// it initializes it. An add killed before git can clean up (the end of its
/// job on Windows, or the `SIGKILL` after the grace on Unix) leaves that lock
/// behind, which no `prune` clears; `git::worktree::add` unlocks and
/// prunes its own timed-out entry.
fn spawn_git_startup(
    paths: &Paths,
    sink: EventSink,
    notices: StartupNotices,
    probe: impl FnOnce() -> GitCapability + Send + 'static,
) {
    let default_repo_root = crate::config::read_value(paths, "default_repo_root")
        .and_then(|v| v.as_str().map(str::to_owned));
    tokio::task::spawn_blocking(move || {
        match probe() {
            GitCapability::Available {
                version: (major, minor, patch),
            } => {
                tracing::info!(version = %format!("{major}.{minor}.{patch}"), "git worktree isolation available");
            }
            GitCapability::Unavailable { reason } => {
                tracing::warn!(%reason, "git worktree isolation unavailable");
                let notice = SystemLogPayload {
                    level: "warn".to_owned(),
                    message: format!(
                        "Git Unavailable — Isolated Spawns Will Fail Until Git Is Installed Or Upgraded: {reason}"
                    ),
                    target: "swarm_core::git".to_owned(),
                    timestamp: crate::clock::unix_millis(),
                };
                notices.lock().push(notice.clone());
                sink.emit(SwarmEvent::SystemLog(notice));
            }
        }

        if let Some(repo_root) = default_repo_root {
            // Never in a worker's worktree, where git would go where the `.git` says.
            let repository = git::belongs::repository_of(std::path::Path::new(&repo_root));
            match git::worktree::prune(&repository) {
                Ok(pruned) => tracing::info!(%repo_root, pruned, "startup worktree prune complete"),
                Err(e) => tracing::warn!(%repo_root, error = %e, "startup worktree prune failed"),
            }
        }
    });
}

/// Moves an API key an older build left in `swarm-config.json` into the
/// secret store, and one a keychain-less start left in
/// `swarm-secrets.json` into the keychain when this process has one,
/// once, off the startup path (a keychain can wait on an access
/// prompt). Otherwise a key nothing reads or writes, as on a
/// `swarmd --serve-ui` host whose browser cannot read it, would stay in
/// the file in plaintext. A refusal is logged, and the key keeps reading
/// from the file until a later access moves it.
fn spawn_secret_migration(paths: &Paths) {
    let paths = paths.clone();
    tokio::task::spawn_blocking(move || {
        if let Err(e) = crate::config::migrate_secrets(&paths) {
            tracing::warn!(error = %e, "could not move the API key into the secret store yet");
        }
    });
}

#[cfg(test)]
mod tests {
    use std::assert_matches;
    use std::path::Path;

    use serde_json::{Value, json};

    use super::*;
    use crate::agent::WorkFolder;
    use crate::agent::adapter::{AgentAdapter, AgentSpawnSpec};
    use crate::commands::Ctx;
    use crate::commands::agent::{SESSION_STOPPED, agent_send_turn, agent_shutdown};
    use crate::commands::test_support::{GatedAgent, attach_gated};
    use crate::commands::worker::{kill_worker, spawn_worker};
    use crate::events::Provenance;
    use crate::test_support::{temp_dir, wait_for};
    use crate::worker::lifecycle::do_kill_worker;

    fn config(dir: &std::path::Path, shell_name: &'static str) -> RuntimeConfig {
        RuntimeConfig {
            paths: Paths {
                data_dir: dir.to_path_buf(),
            },
            shell_name,
            bind: None,
        }
    }

    /// The soft open-file limit is raised to the target when the hard limit
    /// allows (to the hard limit when it is lower), never lowered, and the
    /// hard limit is left alone.
    #[cfg(unix)]
    #[test]
    fn test_open_file_limit_is_raised_to_the_target_within_the_hard_limit() {
        use rustix::process::{Resource, getrlimit};
        const TARGET: u64 = 4096;
        let before = getrlimit(Resource::Nofile);
        let soft = raise_open_file_limit(TARGET).unwrap();
        let after = getrlimit(Resource::Nofile);
        assert_eq!(soft, after.current);
        assert_eq!(after.maximum, before.maximum, "the hard limit is unchanged");
        let reachable = before.maximum.map_or(TARGET, |maximum| maximum.min(TARGET));
        assert_eq!(
            after.current,
            before.current.map(|current| current.max(reachable))
        );
    }

    #[tokio::test]
    async fn test_runtime_start_succeeds_on_a_fresh_data_dir() {
        let (dir, _cleanup) = temp_dir("runtime");
        assert!(Runtime::start(config(&dir, "swarmd"), |_| {}).is_ok());
    }

    #[tokio::test]
    async fn test_second_runtime_start_against_the_same_data_dir_fails_locked() {
        let (dir, _cleanup) = temp_dir("runtime");
        let first = Runtime::start(config(&dir, "swarm-desktop"), |_| {}).unwrap();
        let second = Runtime::start(config(&dir, "swarmd"), |_| {});
        // `.err()`: `Runtime` is not `Debug`.
        assert_matches!(second.err(), Some(RuntimeStartError::Lock(_)));
        drop(first);
    }

    /// The error chain is kept: `source()` reaches the wrapped `AppError`.
    #[test]
    fn test_runtime_start_error_keeps_its_source() {
        use std::error::Error;

        let err = RuntimeStartError::EventLog(AppError::EventLog("disk full".to_owned()));
        assert_eq!(
            err.to_string(),
            "Failed To Open The Event Log: Event Log: disk full"
        );
        assert!(err.source().is_some());
    }

    /// `shutdown` drains everything recorded before it (nothing queued is
    /// lost on exit), and a restart continues after the final seq.
    #[tokio::test(flavor = "multi_thread")]
    async fn test_shutdown_drains_the_engine_and_a_restart_continues_after_it() {
        let (dir, _cleanup) = temp_dir("runtime");
        let runtime = Runtime::start(config(&dir, "swarm-desktop"), |_| {}).unwrap();
        for i in 0..50 {
            let session = runtime
                .session_manager
                .create_session(format!("S{i}"), serde_json::json!({}));
            runtime.sink.emit(SwarmEvent::SessionCreated(
                crate::events::SessionCreatedPayload {
                    session_id: session.id,
                    name: session.name,
                },
            ));
        }

        let head = runtime.shutdown(Duration::from_secs(10)).await.unwrap();
        assert!(runtime.metrics_cancel.is_cancelled());
        let log = EventLog::open_readonly(&dir.join(EVENT_LOG_FILE)).unwrap();
        let persisted = log.events_since(0, 1000).unwrap();
        assert_eq!(
            persisted
                .iter()
                .filter(|e| e.event_type == "session_created")
                .count(),
            50
        );
        drop(runtime);

        let restarted = Runtime::start(config(&dir, "swarm-desktop"), |_| {}).unwrap();
        assert!(restarted.engine.head_seq() >= head);
        let seq = restarted
            .sink
            .emit_awaiting_seq(
                SwarmEvent::SessionDeleted(crate::events::SessionDeletedPayload {
                    session_id: uuid::Uuid::nil(),
                }),
                crate::events::Provenance::default(),
            )
            .await
            .unwrap();
        assert!(seq > head, "seq {seq} reused (final head was {head})");
    }

    /// A slow writer still has every event accepted before `shutdown`
    /// committed when `shutdown` returns: each delivery sleeps 10 ms,
    /// standing in for a disk whose flush is slow (the Windows CI runner's
    /// NTFS), so the 400-event backlog takes about 4 s, far past the
    /// 100 ms the agent sessions get. The last event's ack is the
    /// handshake: it resolves only once the writer has committed that
    /// seq, so it must be resolved by the time `shutdown` returns.
    #[tokio::test(flavor = "multi_thread")]
    async fn test_shutdown_waits_for_a_slow_writer_to_commit_its_backlog() {
        const RECORDED: usize = 400;
        const PER_EVENT: Duration = Duration::from_millis(10);
        let killed = || {
            SwarmEvent::WorkerKilled(crate::events::WorkerKilledPayload {
                worker_id: uuid::Uuid::nil(),
            })
        };
        let (dir, _cleanup) = temp_dir("runtime-slow-drain");
        let runtime = Runtime::start(config(&dir, "swarm-desktop"), |_| {
            std::thread::sleep(PER_EVENT);
        })
        .unwrap();
        for _ in 1..RECORDED {
            runtime.sink.emit(killed());
        }
        let mut last = runtime
            .sink
            .emit_awaiting_seq(killed(), crate::events::Provenance::default());

        let head = runtime.shutdown(Duration::from_millis(100)).await.unwrap();
        let last_seq = last
            .try_recv()
            .expect("shutdown returned before the writer committed the last accepted event");
        assert!(
            head >= last_seq,
            "head {head} is behind the last accepted seq {last_seq}"
        );
        let log = EventLog::open_readonly(&dir.join(EVENT_LOG_FILE)).unwrap();
        assert!(log.max_seq().unwrap() >= last_seq);
        let persisted = log.events_since(0, 1000).unwrap();
        assert_eq!(
            persisted
                .iter()
                .filter(|e| e.event_type == "worker_killed")
                .count(),
            RECORDED
        );
    }

    /// The runtime's Codex adapter has the data directory: a spawn against
    /// the fake app-server is not refused, and the child runs with
    /// `CODEX_HOME` at `<data dir>/codex-home/<worker id>`.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_a_codex_spawn_runs_in_the_workers_private_home_under_the_data_dir() {
        use crate::agent::{AgentAdapter, AgentSpawnSpec};

        let (dir, _cleanup) = temp_dir("runtime-codex");
        let runtime = Runtime::start(config(&dir, "swarmd"), |_| {}).unwrap();
        let fixtures = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/codex");
        let record = dir.join("codex-wire.jsonl");
        let adapter = runtime.codex_adapter.driving_fake_for_test(vec![
            format!("{fixtures}/fake_codex_app_server.mjs"),
            "--script".to_owned(),
            format!("{fixtures}/handshake.script"),
            "--record".to_owned(),
            record.display().to_string(),
        ]);
        let worker_id = uuid::Uuid::new_v4();
        let session = adapter
            .spawn(AgentSpawnSpec {
                worker_id,
                folder: WorkFolder::worktree(dir.display().to_string()),
                model: None,
                resume: None,
                permission_mode: None,
            })
            .await
            .expect("the runtime's Codex adapter spawns");
        let wire = std::fs::read_to_string(&record).unwrap();
        let started: serde_json::Value =
            serde_json::from_str(wire.lines().next().unwrap()).unwrap();
        assert_eq!(started["fake"], "started");
        let home = dir
            .join(crate::agent::codex::home::HOMES_DIR)
            .join(worker_id.to_string());
        assert_eq!(started["codexHome"], home.to_str().unwrap());
        session.shutdown().await.unwrap();
        runtime.shutdown(Duration::from_secs(10)).await.unwrap();
    }

    /// An API key an older build left in `swarm-config.json` is moved to
    /// the secret store once at startup, with no read or write of it, and
    /// the file keeps its other keys.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_start_moves_a_legacy_api_key_out_of_the_config_file() {
        let (dir, _cleanup) = temp_dir("runtime-migrate");
        let paths = Paths {
            data_dir: dir.to_path_buf(),
        };
        let file = dir.join(crate::config::CONFIG_FILE);
        std::fs::write(
            &file,
            r#"{"anthropic_api_key": "sk-ant-legacy", "theme": "dark"}"#,
        )
        .unwrap();
        let runtime = Runtime::start(config(&dir, "swarmd"), |_| {}).unwrap();

        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while std::fs::read_to_string(&file)
            .unwrap()
            .contains("sk-ant-legacy")
        {
            assert!(
                std::time::Instant::now() < deadline,
                "the legacy key is still in swarm-config.json"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(std::fs::read_to_string(&file).unwrap().contains("dark"));
        let key = tokio::task::spawn_blocking(move || {
            crate::config::read_value(&paths, "anthropic_api_key")
        })
        .await
        .unwrap();
        assert_eq!(key, Some(serde_json::json!("sk-ant-legacy")));
        drop(runtime);
    }

    /// A truncated `sessions.json` leaves a startup notice that names the
    /// file it was set aside as.
    #[tokio::test]
    async fn test_a_damaged_sessions_file_is_kept_as_a_startup_notice() {
        let (dir, _cleanup) = temp_dir("runtime-sessions-notice");
        std::fs::write(dir.join("sessions.json"), r#"{"sessions": [{"id": "#).unwrap();
        let runtime = Runtime::start(config(&dir, "swarmd"), |_| {}).unwrap();

        let kept = std::fs::read_dir(&dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .find(|name| name.starts_with("sessions.json.corrupt-"))
            .unwrap();
        let notices = runtime.startup_notices.lock();
        // The host's own git probe can add a notice where git is missing.
        let [notice] = notices
            .iter()
            .filter(|notice| notice.target == "swarm_core::session")
            .collect::<Vec<_>>()[..]
        else {
            panic!("expected one sessions notice: {notices:?}");
        };
        assert_eq!(notice.level, "error");
        assert_eq!(
            notice.message,
            format!("Saved Sessions Could Not Be Read — The Old File Was Kept As {kept}")
        );
    }

    /// A `swarm-config.json` that cannot be parsed, or is empty, leaves an
    /// error-level startup notice, starts with the defaults and is not touched.
    #[tokio::test]
    async fn test_a_damaged_config_file_is_told_as_a_startup_notice() {
        let (dir, _cleanup) = temp_dir("runtime-config-notice");
        let file = dir.join(crate::config::CONFIG_FILE);
        let notices = |runtime: &Runtime| {
            let notices = runtime.startup_notices.lock();
            notices
                .iter()
                .filter(|notice| notice.target == "swarm_core::config")
                .map(|notice| (notice.level.clone(), notice.message.clone()))
                .collect::<Vec<_>>()
        };
        for (damaged, why) in [
            (r#"{"max_workers": 3,}"#, "It Is Not A JSON Object"),
            ("", "It Is Empty"),
        ] {
            std::fs::write(&file, damaged).unwrap();
            let runtime = Runtime::start(config(&dir, "swarmd"), |_| {}).unwrap();
            assert_eq!(
                notices(&runtime),
                [(
                    "error".to_owned(),
                    format!(
                        "Saved Settings Could Not Be Read, So The Defaults Are In Use And A Spawn \
                         That Needs The Saved Project Root Is Refused: Config Error: Failed To \
                         Read {}: {why}",
                        file.display()
                    )
                )]
            );
            assert_eq!(std::fs::read_to_string(&file).unwrap(), damaged);
        }

        std::fs::write(&file, r#"{"max_workers": 3}"#).unwrap();
        let runtime = Runtime::start(config(&dir, "swarmd"), |_| {}).unwrap();
        assert_eq!(notices(&runtime), []);
    }

    /// Each way a load falls short has its own message; a clean one has none.
    #[test]
    fn test_sessions_notice_says_what_was_lost_and_where_it_is_kept() {
        let message = |loaded| sessions_notice(&loaded).map(|notice| notice.message);
        assert_eq!(message(Ok(LoadReport::default())), None);
        assert_eq!(
            message(Ok(LoadReport {
                kept_as: Some("/data/sessions.json.corrupt-7".into()),
                skipped: 2,
            }))
            .unwrap(),
            "2 Saved Sessions Could Not Be Read And Were Skipped — A Copy Was Kept As sessions.json.corrupt-7"
        );
        assert_eq!(
            message(Ok(LoadReport {
                kept_as: None,
                skipped: 2,
            }))
            .unwrap(),
            "2 Saved Sessions Could Not Be Read And Were Skipped — No Copy Could Be Kept"
        );
        assert_eq!(
            message(Ok(LoadReport {
                kept_as: None,
                skipped: 1,
            }))
            .unwrap(),
            "1 Saved Session Could Not Be Read And Was Skipped — No Copy Could Be Kept"
        );
        assert_eq!(
            message(Err(AppError::Io(std::io::Error::other("held")))).unwrap(),
            format!(
                "Saved Sessions Could Not Be Loaded: {}",
                AppError::Io(std::io::Error::other("held"))
            )
        );
    }

    /// A failed git probe stays readable through `startup_notices` after its
    /// ephemeral event is gone, and is already there when the event goes out.
    #[tokio::test(flavor = "multi_thread")]
    async fn test_an_unavailable_git_is_kept_as_a_startup_notice() {
        let (dir, _cleanup) = temp_dir("runtime-git-notice");
        let (events_tx, events) = std::sync::mpsc::channel();
        let runtime = Runtime::start(config(&dir, "swarmd"), move |event| {
            let _ = events_tx.send(event.event.clone());
        })
        .unwrap();
        spawn_git_startup(
            &runtime.paths,
            runtime.sink.clone(),
            Arc::clone(&runtime.startup_notices),
            || GitCapability::Unavailable {
                reason: "stub git".to_owned(),
            },
        );

        let live = loop {
            match events.recv_timeout(Duration::from_secs(10)).unwrap() {
                SwarmEvent::SystemLog(log) if log.message.ends_with("stub git") => break log,
                _ => {}
            }
        };
        assert_eq!(live.level, "warn");
        let kept = crate::commands::Registry::new()
            .dispatch_remote(
                "startup_notices",
                crate::commands::Ctx::from_runtime(&runtime),
                serde_json::Value::Null,
            )
            .await
            .unwrap();
        let live = serde_json::to_value(live).unwrap();
        // The host's own probe can add a notice where git is missing.
        assert!(kept.as_array().unwrap().contains(&live), "{kept}");
    }

    /// A persisted `max_workers` is restored at start, and one outside the
    /// accepted range is ignored with the default kept.
    #[tokio::test]
    async fn test_start_restores_a_persisted_worker_cap_and_ignores_an_out_of_range_one() {
        let (dir, _cleanup) = temp_dir("runtime");
        let paths = Paths {
            data_dir: dir.clone(),
        };
        crate::config::write_value(&paths, "max_workers", serde_json::json!(3)).unwrap();
        let runtime = Runtime::start(config(&dir, "swarmd"), |_| {}).unwrap();
        assert_eq!(runtime.registry.config.read().max_workers, 3);
        drop(runtime);

        crate::config::write_value(&paths, "max_workers", serde_json::json!(0)).unwrap();
        let runtime = Runtime::start(config(&dir, "swarmd"), |_| {}).unwrap();
        assert_eq!(
            runtime.registry.config.read().max_workers,
            crate::worker::registry::SystemConfig::default().max_workers
        );
    }

    /// A worker with a shell in `dir` and a [`GatedAgent`] as its session.
    async fn gated_worker(runtime: &Runtime, dir: &Path) -> (Ctx, Uuid, Arc<GatedAgent>) {
        let ctx = Ctx::from_runtime(runtime);
        let config = json!({ "config": { "name": "Closed", "cwd": dir } });
        let worker = spawn_worker(ctx.clone(), config).await.unwrap();
        let id = worker.as_str().unwrap().parse().unwrap();
        let agent = attach_gated(&ctx, id);
        (ctx, id, agent)
    }

    /// Sends `prompt` and resolves to the `requestId` it got.
    async fn send(ctx: &Ctx, id: Uuid, prompt: &str) -> Value {
        let args = json!({ "workerId": id, "prompt": prompt });
        let mut receipt = agent_send_turn(ctx.clone(), args).await.unwrap();
        receipt["requestId"].take()
    }

    /// `(error, cancelled)` of every settle that a closed runtime's log in
    /// `dir` holds for `request`.
    fn endings(dir: &Path, request: &Value) -> Vec<(Value, Value)> {
        let log = EventLog::open(&dir.join(EVENT_LOG_FILE)).unwrap();
        log.events_since(0, 1000)
            .unwrap()
            .into_iter()
            .filter(|row| row.event_type == "agent_turn_settled")
            .filter(|row| row.payload["requestId"] == *request)
            .map(|mut row| {
                let mut take = |key: &str| row.payload[key].take();
                (take("error"), take("cancelled"))
            })
            .collect()
    }

    /// Ends the shell that a close leaves running, so that nothing holds the
    /// worker's directory.
    fn end_shell(runtime: &Runtime, id: Uuid) {
        let (sink, workers, locks) = (&runtime.sink, &runtime.registry, &runtime.repo_locks);
        do_kill_worker(sink, workers, locks, id, Provenance::default()).unwrap();
    }

    /// One message runs and one waits when the app closes: both have an ending
    /// in the log that the close leaves behind.
    #[tokio::test]
    async fn test_a_close_ends_the_waiting_requests_before_the_log_is_drained() {
        let (dir, _cleanup) = temp_dir("runtime-close");
        let runtime = Runtime::start(config(&dir, "swarmd"), |_| {}).unwrap();
        let (ctx, id, agent) = gated_worker(&runtime, &dir).await;
        let running = send(&ctx, id, "a").await;
        let waiting = send(&ctx, id, "b").await;
        wait_for("the first message", || agent.sent().first().cloned()).await;

        runtime.shutdown(Duration::from_secs(5)).await.unwrap();

        assert_eq!(endings(&dir, &running), [(Value::Null, json!(true))]);
        let closed = json!("The App Closed Before This Message Was Sent");
        assert_eq!(endings(&dir, &waiting), [(closed, json!(true))]);
        end_shell(&runtime, id);
    }

    /// Homes that an earlier run could not delete, or left at its end, go at
    /// the next start. A worker's own stays, and so does what is no home.
    #[tokio::test]
    async fn test_start_deletes_the_codex_homes_whose_workers_are_gone() {
        let (dir, _cleanup) = temp_dir("runtime-sweep");
        let homes = dir.join(crate::agent::codex::home::HOMES_DIR);
        let left = [Uuid::new_v4(), Uuid::new_v4()].map(|id| homes.join(id.to_string()));
        for home in left.iter().chain([&homes.join("notes")]) {
            std::fs::create_dir_all(home.join("sessions")).unwrap();
            std::fs::write(home.join("sessions").join("rollout.jsonl"), "hello").unwrap();
        }
        let runtime = Runtime::start(config(&dir, "swarmd"), |_| {}).unwrap();
        let live = homes.join(Uuid::new_v4().to_string());
        std::fs::create_dir_all(&live).unwrap();

        wait_for("the sweep", || {
            left.iter().all(|home| !home.exists()).then_some(())
        })
        .await;
        assert!(live.exists(), "a home made after the start has an owner");
        assert!(homes.join("notes").join("sessions").exists());
        runtime.shutdown(Duration::from_secs(1)).await.unwrap();
    }

    /// A worker in `dir` whose Codex takes one message, which this sends, then
    /// says nothing more and does not go when its stdin closes. The adapter is
    /// for [`CodexAdapter::wait_worker_children`].
    async fn hung_codex(runtime: &Runtime, dir: &Path) -> (Ctx, Uuid, CodexAdapter, Value) {
        let hung = codex_running(runtime, dir, "turn_silent_after_ack.script", |a| a).await;
        wait_for("the turn", || {
            let session = hung.0.agent_session_registry.get(&hung.1).ok()?;
            session.snapshot()?.turn
        })
        .await;
        hung
    }

    /// A worker in `dir` on a fake Codex that runs `script`, with one message
    /// sent. `tune` is the last word on its adapter, which comes back for
    /// [`CodexAdapter::wait_worker_children`].
    async fn codex_running(
        runtime: &Runtime,
        dir: &Path,
        script: &str,
        tune: impl FnOnce(CodexAdapter) -> CodexAdapter,
    ) -> (Ctx, Uuid, CodexAdapter, Value) {
        let ctx = Ctx::from_runtime(runtime);
        let config = json!({ "config": { "name": "Hangs", "cwd": dir } });
        let worker = spawn_worker(ctx.clone(), config).await.unwrap();
        let id: Uuid = worker.as_str().unwrap().parse().unwrap();
        let fixtures = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/codex");
        let adapter = tune(runtime.codex_adapter.driving_fake_for_test(vec![
            format!("{fixtures}/fake_codex_app_server.mjs"),
            "--script".to_owned(),
            format!("{fixtures}/{script}"),
        ]));
        let spec = AgentSpawnSpec {
            worker_id: id,
            folder: WorkFolder::worktree(dir.display().to_string()),
            model: None,
            resume: None,
            permission_mode: None,
        };
        let session = Arc::from(adapter.spawn(spec).await.unwrap());
        ctx.agent_session_registry
            .begin_attach(id)
            .unwrap()
            .insert(session)
            .unwrap();
        let running = send(&ctx, id, "a").await;
        (ctx, id, adapter, running)
    }

    /// Within the 2.5 s both shells give a close, such a Codex is killed and its
    /// message ended. On a host too busy for that the close ends the message
    /// itself.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn test_a_close_ends_the_message_of_a_codex_that_hangs() {
        let (dir, _cleanup) = temp_dir("runtime-close-codex");
        let runtime = Runtime::start(config(&dir, "swarmd"), |_| {}).unwrap();
        let (_ctx, id, adapter, running) = hung_codex(&runtime, &dir).await;

        runtime.shutdown(Duration::from_millis(2500)).await.unwrap();

        let ended = endings(&dir, &running);
        adapter.wait_worker_children(id).await;
        end_shell(&runtime, id);
        let [(why, cancelled)] = &ended[..] else {
            panic!("one ending: {ended:?}");
        };
        assert_eq!(*cancelled, json!(true));
        assert!(
            [
                "Process Exited Without A Receipt (No Stderr Output)",
                "The App Closed Before This Turn Ended",
            ]
            .contains(&why.as_str().unwrap()),
            "{why}"
        );
    }

    /// The budget runs out before the Codex is dead, or before anybody could
    /// stop it, because an attach is still under way. The message it has and the
    /// one that waits are ended before the log closes.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn test_a_close_out_of_time_ends_every_message_itself() {
        for attaching in [false, true] {
            let (dir, _cleanup) = temp_dir("runtime-close-late-codex");
            let runtime = Runtime::start(config(&dir, "swarmd"), |_| {}).unwrap();
            let (ctx, id, adapter, running) = hung_codex(&runtime, &dir).await;
            let waiting = send(&ctx, id, "b").await;
            let registry = &runtime.agent_session_registry;
            let attach = attaching.then(|| registry.begin_attach(id).unwrap());

            // Less than the 1 s a Codex has to go before it is killed.
            runtime.shutdown(Duration::from_millis(100)).await.unwrap();

            let ended = [&running, &waiting].map(|request| endings(&dir, request));
            drop(attach);
            if let Some(session) = registry.take_session(&id) {
                session.shutdown().await.unwrap();
            }
            adapter.wait_worker_children(id).await;
            end_shell(&runtime, id);
            let closed = |why: &str| vec![(json!(why), json!(true))];
            assert_eq!(
                ended,
                [
                    closed("The App Closed Before This Turn Ended"),
                    closed("The App Closed Before This Message Was Sent"),
                ],
                "{attaching}"
            );
        }
    }

    /// `swarmd` gives its kills up after a while and drops them, then closes the
    /// runtime. The stop that such a kill began goes on, so the message of a Codex
    /// that does not go has its ending in the log.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn test_a_close_after_an_abandoned_kill_ends_the_message() {
        let (dir, _cleanup) = temp_dir("runtime-abandoned-kill");
        let runtime = Runtime::start(config(&dir, "swarmd"), |_| {}).unwrap();
        let (ctx, id, adapter, running) = hung_codex(&runtime, &dir).await;
        let kill = kill_worker(ctx.clone(), json!({ "id": id }));
        // Less than the 1 s a Codex has to go before it is killed.
        let given_up = tokio::time::timeout(Duration::from_millis(100), kill).await;
        assert!(given_up.is_err(), "the Codex went at once: {given_up:?}");

        runtime.shutdown(Duration::from_millis(100)).await.unwrap();

        let ended = endings(&dir, &running);
        adapter.wait_worker_children(id).await;
        end_shell(&runtime, id);
        let closed = json!("The App Closed Before This Turn Ended");
        assert_eq!(ended, [(closed, json!(true))]);
    }

    /// Codex never acknowledged the message, so its session is being torn down
    /// when a person closes the app or stops the worker. The message is ended
    /// once, before the log closes, also when the budget of the close runs out
    /// before that Codex is dead; nobody stopped it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn test_a_close_during_the_teardown_of_an_unacknowledged_message_ends_it() {
        for stop in [false, true] {
            let (dir, _cleanup) = temp_dir("runtime-close-unacknowledged");
            let runtime = Runtime::start(config(&dir, "swarmd"), |_| {}).unwrap();
            let (ctx, id, adapter, running) =
                codex_running(&runtime, &dir, "turn_ack_hang.script", |adapter| {
                    adapter.with_turn_ack_for_test(Duration::from_millis(200))
                })
                .await;
            let registry = &ctx.agent_session_registry;
            wait_for("the teardown", || {
                let session = registry.get(&id).ok()?;
                session.snapshot().is_none().then_some(())
            })
            .await;

            if stop {
                agent_shutdown(ctx.clone(), json!({ "workerId": id }))
                    .await
                    .unwrap();
            }
            // Less than the 1 s a Codex has to go before it is killed.
            let budget = Duration::from_millis(if stop { 5000 } else { 100 });
            runtime.shutdown(budget).await.unwrap();

            let ended = endings(&dir, &running);
            adapter.wait_worker_children(id).await;
            end_shell(&runtime, id);
            let [(why, cancelled)] = &ended[..] else {
                panic!("one ending: {ended:?}");
            };
            let why = why.as_str().unwrap();
            assert!(why.contains("did not acknowledge"), "{why}");
            assert_eq!(*cancelled, Value::Null, "stop: {stop}");
        }
    }

    /// A stop overtakes a send while another worker holds the only slot: the
    /// message ends now, not when that slot is free. The log hangs until the
    /// stop is done, so the message is queued only after it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn test_a_send_that_a_stop_overtakes_ends_without_a_free_slot() {
        let (dir, _cleanup) = temp_dir("runtime-overtaken");
        let mut workers = None;
        let (runtime, release) = stalled(&dir, async |runtime| {
            runtime.scheduler.set_concurrency(1);
            let (ctx, other, busy) = gated_worker(runtime, &dir).await;
            send(&ctx, other, "long").await;
            wait_for("the long turn", || busy.sent().first().cloned()).await;
            let (ctx, id, agent) = gated_worker(runtime, &dir).await;
            workers = Some((ctx, [other, id], busy, agent));
        })
        .await;
        let (ctx, [other, id], busy, agent) = workers.unwrap();
        let sent = sending(&runtime, &ctx, id, "x").await;
        agent_shutdown(ctx.clone(), json!({ "workerId": id }))
            .await
            .unwrap();
        drop(release);
        let receipt = tokio::time::timeout(Duration::from_secs(10), sent)
            .await
            .expect("the log goes on")
            .unwrap()
            .unwrap();

        let slots = runtime.scheduler.slots();
        assert_eq!((slots.running, slots.queued), (1, 0), "nothing waits");
        busy.let_all_finish(&ctx).await;
        assert_eq!(agent.sent().len(), 0);
        runtime.shutdown(Duration::from_secs(5)).await.unwrap();
        let [(why, cancelled)] = &endings(&dir, &receipt["requestId"])[..] else {
            panic!("one ending");
        };
        assert_eq!(*why, json!(SESSION_STOPPED));
        assert_eq!(*cancelled, json!(true));
        for id in [other, id] {
            end_shell(&runtime, id);
        }
    }

    /// A message that left the queue, but not yet for its session, is ended by
    /// the scheduler; the log is still open for that ending.
    #[tokio::test]
    async fn test_a_close_waits_for_an_ending_the_scheduler_writes() {
        let (dir, _cleanup) = temp_dir("runtime-close-late");
        let runtime = Runtime::start(config(&dir, "swarmd"), |_| {}).unwrap();
        let (ctx, id, agent) = gated_worker(&runtime, &dir).await;
        // The scheduler takes this lock before it looks the session up.
        let turn_lock = runtime.agent_session_registry.turn_lock(&id);
        let held = turn_lock.lock().await;
        let request = send(&ctx, id, "a").await;
        wait_for("the dispatch", || {
            (runtime.scheduler.slots().running == 1).then_some(())
        })
        .await;

        let (closed, ()) = tokio::join!(runtime.shutdown(Duration::from_secs(5)), async {
            wait_for("the end of the session", || {
                runtime.agent_session_registry.get(&id).err()
            })
            .await;
            // Time in which a close that does not wait would end the log.
            tokio::time::sleep(Duration::from_millis(300)).await;
            drop(held);
        });
        closed.unwrap();

        assert_eq!(agent.sent().len(), 0);
        let [(error, cancelled)] = &endings(&dir, &request)[..] else {
            panic!("one ending");
        };
        assert!(
            error.as_str().unwrap().starts_with("No Live Session"),
            "{error}"
        );
        assert_eq!(*cancelled, json!(true));
        end_shell(&runtime, id);
    }

    /// A runtime whose writer stops when it meets a `system_log` that says
    /// "Stall", as a disk does whose flush hangs, and goes on once the returned
    /// sender fires or drops. The writer has stopped when this returns.
    async fn stalled(dir: &Path, workers: impl AsyncFnOnce(&Runtime)) -> (Runtime, Release) {
        let (release, released) = std::sync::mpsc::channel::<()>();
        let (entered_tx, entered) = tokio::sync::oneshot::channel();
        let mut entered_tx = Some(entered_tx);
        let runtime = Runtime::start(config(dir, "swarmd"), move |envelope| {
            if let SwarmEvent::SystemLog(log) = &envelope.event
                && log.message == "Stall"
            {
                entered_tx.take().expect("one stall").send(()).unwrap();
                let _ = released.recv();
            }
        })
        .unwrap();
        workers(&runtime).await;
        runtime.sink.emit(SwarmEvent::SystemLog(SystemLogPayload {
            level: "info".to_owned(),
            message: "Stall".to_owned(),
            target: "test".to_owned(),
            timestamp: 0,
        }));
        entered.await.unwrap();
        (runtime, release)
    }

    type Release = std::sync::mpsc::Sender<()>;

    /// `(prompt's client id, error, cancelled)` of every request that a closed
    /// runtime's log in `dir` holds, once for each of its endings; one without
    /// an ending fails.
    fn endings_by_client_id(dir: &Path) -> Vec<(Value, Value, Value)> {
        let log = EventLog::open(&dir.join(EVENT_LOG_FILE)).unwrap();
        log.events_since(0, 1000)
            .unwrap()
            .into_iter()
            .filter(|row| row.event_type == "agent_turn_requested")
            .flat_map(|row| {
                let ended = endings(dir, &row.payload["requestId"]);
                assert!(!ended.is_empty(), "no ending: {}", row.payload);
                ended.into_iter().map(move |(error, cancelled)| {
                    (row.payload["clientRequestId"].clone(), error, cancelled)
                })
            })
            .collect()
    }

    /// A message whose client id is its prompt, sent from a task of its own;
    /// resolves once its request is on its way to the log.
    async fn sending(
        runtime: &Runtime,
        ctx: &Ctx,
        id: Uuid,
        prompt: &str,
    ) -> tokio::task::JoinHandle<Result<Value, Value>> {
        let queued = runtime.scheduler.slots().queued;
        let args = json!({ "workerId": id, "prompt": prompt, "clientRequestId": prompt });
        let send = tokio::spawn(agent_send_turn(ctx.clone(), args));
        wait_for("the place in the queue", || {
            (runtime.scheduler.slots().queued > queued).then_some(())
        })
        .await;
        send
    }

    /// The app closes while the log hangs with one message on its way to it.
    /// The running turn, the waiting message and that one each get their
    /// ending, because the disk recovers while the close still drains.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn test_a_close_that_meets_a_send_on_a_hanging_log_ends_every_message() {
        let (dir, _cleanup) = temp_dir("runtime-close-slow");
        let mut worker = None;
        let (runtime, release) = stalled(&dir, async |runtime| {
            let (ctx, id, agent) = gated_worker(runtime, &dir).await;
            for prompt in ["a", "b"] {
                let args = json!({ "workerId": id, "prompt": prompt, "clientRequestId": prompt });
                agent_send_turn(ctx.clone(), args).await.unwrap();
            }
            wait_for("the first message", || agent.sent().first().cloned()).await;
            worker = Some((ctx, id, agent));
        })
        .await;
        let (ctx, id, agent) = worker.unwrap();
        let send = sending(&runtime, &ctx, id, "c").await;

        let (closed, ()) = tokio::join!(runtime.shutdown(Duration::from_millis(500)), async {
            tokio::time::sleep(Duration::from_millis(1000)).await;
            drop(release);
        });
        closed.unwrap();
        send.await.unwrap().unwrap_err();

        assert_eq!(agent.sent().len(), 1, "nothing is sent after the close");
        assert!(runtime.agent_session_registry.get(&id).is_err());
        let rows = endings_by_client_id(&dir);
        let of = |id: &str| -> Vec<_> { rows.iter().filter(|row| row.0 == id).collect() };
        for prompt in ["a", "b", "c"] {
            assert_eq!(of(prompt).len(), 1, "{prompt}: {rows:?}");
            assert_eq!(of(prompt)[0].2, json!(true), "{prompt}: {rows:?}");
        }
        end_shell(&runtime, id);
    }

    /// The same close with nothing running: the message that was on its way to
    /// the log does not reach the provider once the budget is spent.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn test_a_message_the_close_overtook_is_ended_and_never_sent() {
        let (dir, _cleanup) = temp_dir("runtime-close-overtook");
        let mut worker = None;
        let (runtime, release) = stalled(&dir, async |runtime| {
            worker = Some(gated_worker(runtime, &dir).await);
        })
        .await;
        let (ctx, id, agent) = worker.unwrap();
        let send = sending(&runtime, &ctx, id, "a").await;
        let (closed, ()) = tokio::join!(runtime.shutdown(Duration::from_millis(500)), async {
            tokio::time::sleep(Duration::from_millis(1000)).await;
            drop(release);
        });
        closed.unwrap();
        send.await.unwrap().unwrap_err();
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(agent.sent().len(), 0);
        assert_eq!(endings_by_client_id(&dir).len(), 1);
        end_shell(&runtime, id);
    }
}
