//! Test-only construction helpers for every `commands::*` test module.

use std::mem::DropGuard;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::mpsc::{self, Receiver};
use std::time::Duration;

use tokio::sync::watch;
use uuid::Uuid;

use super::{Ctx, CtxInner};
use crate::Paths;
use crate::agent::adapter::TurnOrigin;
use crate::agent::scheduler::execute_turn;
use crate::agent::{
    AgentScheduler, AgentSchedulerConfig, AgentSession, AgentSessionRegistry, AgentSessionSnapshot,
    AgentTurnStatus, BoxFuture, ClaudeCodeAdapter, CodexAdapter, ExitSummary, PermissionDecision,
    PermissionId, TurnId, TurnInput,
};
use crate::bus::channel::MessageBus;
use crate::bus::router::Router;
use crate::error::AppError;
use crate::events::{AgentTurnSettledPayload, EventSink, SwarmEvent};
use crate::git::RepoLocks;
use crate::metrics::SharedSystem;
use crate::orchestration::{DomainEvent, EventLog, OrchestrationEngine};
use crate::runtime::{Runtime, RuntimeConfig, StartupNotices};
use crate::session::SessionManager;
use crate::worker::registry::WorkerRegistry;

/// A fully wired `Ctx` over an in-memory event log and a fresh temp
/// data directory (removed when the returned guard drops), plus a
/// receiver of every envelope the engine emits. No single-instance
/// lock is taken, so any number can coexist.
pub(crate) fn test_ctx() -> (
    Ctx,
    DropGuard<PathBuf, impl FnOnce(PathBuf)>,
    Receiver<DomainEvent>,
) {
    test_ctx_with_claude(ClaudeCodeAdapter::new)
}

/// A started runtime, its log a file in a fresh temp data directory
/// (removed when the returned guard drops).
pub(crate) fn runtime(label: &str) -> (Runtime, DropGuard<PathBuf, impl FnOnce(PathBuf)>) {
    let (dir, cleanup) = crate::test_support::temp_dir(label);
    let config = RuntimeConfig {
        paths: Paths { data_dir: dir },
        shell_name: "swarm-desktop",
        bind: None,
    };
    (Runtime::start(config, |_| {}).unwrap(), cleanup)
}

/// What a fake CLI's handshake may take: longer than a test that kills it
/// meanwhile waits for the kill, so that a kill which waits the handshake out
/// does not come to its end.
pub(crate) const HANDSHAKE: Duration = Duration::from_mins(10);

/// [`test_ctx`] whose Claude Code adapter is built by `claude_adapter`
/// from the engine's sink, e.g. a [`ClaudeCodeAdapter::with_test_binary`]
/// stand-in for the CLI.
pub(crate) fn test_ctx_with_claude(
    claude_adapter: impl FnOnce(EventSink) -> ClaudeCodeAdapter,
) -> (
    Ctx,
    DropGuard<PathBuf, impl FnOnce(PathBuf)>,
    Receiver<DomainEvent>,
) {
    test_ctx_with_adapters(claude_adapter, |codex| codex)
}

/// [`test_ctx`] whose Codex adapter drives `node prefix_args...` (a fake
/// app-server) through [`CodexAdapter::driving_fake_for_test`], with the
/// production timeouts, but for [`HANDSHAKE`], and each worker's private home under the temp data
/// directory.
pub(crate) fn test_ctx_with_codex(
    prefix_args: Vec<String>,
) -> (
    Ctx,
    DropGuard<PathBuf, impl FnOnce(PathBuf)>,
    Receiver<DomainEvent>,
) {
    test_ctx_with_adapters(ClaudeCodeAdapter::new, |codex| {
        codex
            .driving_fake_for_test(prefix_args)
            .with_handshake_timeout(HANDSHAKE)
    })
}

/// [`test_ctx_with_claude`] and [`test_ctx_with_codex`] in one.
pub(crate) fn test_ctx_with_fakes(
    claude_adapter: impl FnOnce(EventSink) -> ClaudeCodeAdapter,
    codex_prefix_args: Vec<String>,
) -> (
    Ctx,
    DropGuard<PathBuf, impl FnOnce(PathBuf)>,
    Receiver<DomainEvent>,
) {
    test_ctx_with_adapters(claude_adapter, |codex| {
        codex.driving_fake_for_test(codex_prefix_args)
    })
}

/// The shared body of the constructors above: `codex_adapter` gets the
/// runtime-shaped Codex adapter and returns the one the `Ctx` holds.
fn test_ctx_with_adapters(
    claude_adapter: impl FnOnce(EventSink) -> ClaudeCodeAdapter,
    codex_adapter: impl FnOnce(CodexAdapter) -> CodexAdapter,
) -> (
    Ctx,
    DropGuard<PathBuf, impl FnOnce(PathBuf)>,
    Receiver<DomainEvent>,
) {
    let (dir, cleanup) = crate::test_support::temp_dir("cmd-test");

    let (events_tx, events) = mpsc::channel();
    let engine = OrchestrationEngine::start(EventLog::open_in_memory().unwrap(), None, move |e| {
        let _ = events_tx.send(e.clone());
    });
    let sink = engine.sink();
    let message_bus = MessageBus::new();
    // Built like the runtime's: each Codex worker's home sits under `dir`.
    let codex_adapter = codex_adapter(CodexAdapter::new(sink.clone()).with_data_dir(&dir));
    let agent_session_registry = AgentSessionRegistry::new();
    // As in the runtime, a queued turn runs on its worker's live session.
    let scheduler = AgentScheduler::new(AgentSchedulerConfig::default(), {
        let (sessions, sink) = (agent_session_registry.clone(), sink.clone());
        move |request| execute_turn(sessions.clone(), sink.clone(), request)
    });
    let ctx = CtxInner {
        paths: Paths { data_dir: dir },
        registry: WorkerRegistry::new(),
        session_manager: SessionManager::new(),
        repo_locks: RepoLocks::new(),
        router: Router::new(message_bus.clone(), sink.clone()),
        message_bus,
        shared_system: SharedSystem::new().unwrap(),
        claude_adapter: Arc::new(claude_adapter(sink.clone())),
        codex_adapter: Arc::new(codex_adapter),
        agent_session_registry,
        scheduler: Arc::new(scheduler),
        startup_notices: StartupNotices::default(),
        engine,
        sink,
    }
    .into();
    (ctx, cleanup, events)
}

/// What a [`GatedAgent`] was given, and the head of the log at that moment.
#[derive(Clone)]
pub(crate) struct Sent {
    pub(crate) prompt: String,
    pub(crate) origin: TurnOrigin,
    pub(crate) head: u64,
}

/// A session that takes every message and ends its turn when a test or a
/// shutdown says so, with the one settle an adapter owes for it.
pub(crate) struct GatedAgent {
    key: String,
    worker_id: Uuid,
    engine: OrchestrationEngine,
    sent: parking_lot::Mutex<Vec<Sent>>,
    /// Set by `shutdown`. From then on every message is refused as one that a
    /// person stopped, as an adapter refuses it, so none runs that nobody would
    /// end.
    stopped: parking_lot::Mutex<bool>,
    running: watch::Sender<Option<(TurnId, TurnOrigin)>>,
}

impl GatedAgent {
    pub(crate) fn sent(&self) -> Vec<Sent> {
        self.sent.lock().clone()
    }

    /// Settles the turn that runs, if one does. The settle is emitted before
    /// anybody who waits for the turn wakes.
    fn end(&self, cancelled: bool) {
        self.running.send_if_modified(|running| {
            let Some((turn_id, origin)) = running.take() else {
                return false;
            };
            let settled = AgentTurnSettledPayload {
                worker_id: self.worker_id,
                turn_id,
                status: if cancelled {
                    AgentTurnStatus::Error
                } else {
                    AgentTurnStatus::Ok
                },
                error: None,
                cost_usd: None,
                usage: None,
                duration_ms: 0,
                num_turns: None,
                cancelled: cancelled.then_some(true),
                request_id: origin.request_id,
            };
            self.engine
                .sink()
                .emit_with(SwarmEvent::AgentTurnSettled(settled), origin.provenance());
            true
        });
    }

    /// Lets one turn after the other finish until nothing waits.
    pub(crate) async fn let_all_finish(&self, ctx: &Ctx) {
        let mut idle = std::pin::pin!(ctx.scheduler.wait_idle());
        let finished = async {
            loop {
                tokio::select! {
                    () = &mut idle => return,
                    () = tokio::time::sleep(Duration::from_millis(5)) => self.end(false),
                }
            }
        };
        tokio::time::timeout(Duration::from_secs(10), finished)
            .await
            .expect("idle");
    }
}

impl AgentSession for GatedAgent {
    fn session_key(&self) -> &String {
        &self.key
    }
    fn snapshot(&self) -> Option<AgentSessionSnapshot> {
        None
    }
    fn send_turn(&self, turn: TurnInput) -> BoxFuture<'_, Result<TurnId, AppError>> {
        Box::pin(async move {
            let (origin, turn_id) = (turn.origin(), Uuid::new_v4().to_string());
            let stopped = self.stopped.lock();
            if *stopped {
                let refused = AppError::ChannelClosed("the session is stopped".to_owned());
                return Err(refused.of_a_session_stopped(true));
            }
            let head = self.engine.head_seq();
            self.sent.lock().push(Sent {
                prompt: turn.prompt,
                origin,
                head,
            });
            self.running.send_replace(Some((turn_id.clone(), origin)));
            Ok(turn_id)
        })
    }
    fn await_turn_completion(&self, turn: TurnId) -> BoxFuture<'_, Result<(), AppError>> {
        let mut running = self.running.subscribe();
        Box::pin(async move {
            let _ = running
                .wait_for(|now| now.as_ref().is_none_or(|(id, _)| *id != turn))
                .await;
            Ok(())
        })
    }
    fn cancel(&self, _: TurnId) -> BoxFuture<'_, Result<(), AppError>> {
        unreachable!("no test cancels its turn")
    }
    fn respond_permission(
        &self,
        _: PermissionId,
        _: PermissionDecision,
        _: Option<String>,
    ) -> BoxFuture<'_, Result<bool, AppError>> {
        unreachable!("it asks nothing")
    }
    fn shutdown(&self) -> BoxFuture<'_, Result<ExitSummary, AppError>> {
        Box::pin(async {
            *self.stopped.lock() = true;
            self.end(true);
            // A CLI takes a while to go after its turn ended. In that time the
            // dispatch loop would start a message that still waits.
            for _ in 0..64 {
                tokio::task::yield_now().await;
            }
            Ok(ExitSummary {
                exit_code: None,
                signal: None,
            })
        })
    }
}

/// Registers a [`GatedAgent`] for `worker_id`.
pub(crate) fn attach_gated(ctx: &Ctx, worker_id: Uuid) -> Arc<GatedAgent> {
    let agent = Arc::new(GatedAgent {
        key: worker_id.to_string(),
        worker_id,
        engine: ctx.engine.clone(),
        sent: parking_lot::Mutex::default(),
        stopped: parking_lot::Mutex::default(),
        running: watch::Sender::new(None),
    });
    let permit = ctx.agent_session_registry.begin_attach(worker_id).unwrap();
    permit
        .insert(Arc::clone(&agent) as Arc<dyn AgentSession>)
        .unwrap();
    agent
}
